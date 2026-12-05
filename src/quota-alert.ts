/**
 * Quota alerts to the room (figs, 2026-12-03): a Claude Code seat whose subscription quota is
 * exhausted goes silent, and can't take a turn to say so. The pressure hook (quota.ts) only tells
 * the seat itself, on its next tool call, which an exhausted seat never makes. So the daemon reads
 * the seat's usage itself, with the same reader (`readQuota`), and posts one plain line to a
 * configured chat when the level changes.
 *
 * - Off by default, per ear: `ears.<ear>.quotaAlert = { enabled, chatId, claudeConfigDir }`. The
 *   chat must be one of the ear's own channels.
 * - Reads every 10 minutes, every 2 while the last reading was `near` or `exhausted`; never more
 *   than one read in flight per ear. Each read is bounded by QUOTA_FETCH_TIMEOUT_MS (`readQuota`).
 * - Posts only on a change among `near`, `exhausted` and back (to `ok` or `burn`) after one of
 *   them; never `burn` itself, never a routine `ok`. `unknown` posts once, only after
 *   QUOTA_ALERT_UNKNOWN_READS unknown reads in a row that follow a known level, with the reason
 *   class from `problem` (never the response body).
 * - What the room was last told survives a daemon restart (runtime_state), so the same level is
 *   not posted again.
 *
 * The OAuth access token is read and sent by `readQuota` alone, only to api.anthropic.com. This
 * module never sees it: it is not in a line, a log, the stored state or ear_status.
 */
import type { Clock, Timers } from "./types.ts";
import type { QuotaLevel, QuotaReading } from "./quota.ts";

export const QUOTA_ALERT_POLL_MS = 10 * 60_000;
/** While the last reading was near or exhausted. */
export const QUOTA_ALERT_FAST_POLL_MS = 2 * 60_000;
/** Unknown reads in a row, after a known level, before the room is told the quota can't be read. */
export const QUOTA_ALERT_UNKNOWN_READS = 3;

/** An ear's `quotaAlert` config: off unless an operator turns it on and names the chat and the seat. */
export interface QuotaAlertConfig {
  enabled: boolean;
  /** The chat the line goes to: one of the ear's own channels. */
  chatId: string | null;
  /** The seat's Claude config directory (its CLAUDE_CONFIG_DIR), absolute. */
  claudeConfigDir: string | null;
}

export const QUOTA_ALERT_OFF: QuotaAlertConfig = {
  enabled: false,
  chatId: null,
  claudeConfigDir: null,
};

const KEYS = ["enabled", "chatId", "claudeConfigDir"];
const CHANNEL_ID = /^\d{1,25}$/u;

export function parseQuotaAlert(
  value: unknown,
  name: string,
  channels: Record<string, unknown>,
): QuotaAlertConfig {
  if (value === undefined) {
    return { ...QUOTA_ALERT_OFF };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ears.${name}.quotaAlert must be an object`);
  }
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!KEYS.includes(key)) {
      throw new Error(
        `ears.${name}.quotaAlert.${key}: unknown key (it takes ${KEYS.join(", ")})`,
      );
    }
  }
  const enabled = fields.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error(`ears.${name}.quotaAlert.enabled must be true or false`);
  }
  const chatId = fields.chatId ?? null;
  if (chatId !== null) {
    if (typeof chatId !== "string" || !CHANNEL_ID.test(chatId)) {
      throw new Error(
        `ears.${name}.quotaAlert.chatId must be a Discord channel ID (digits, as a string)`,
      );
    }
    if (!Object.hasOwn(channels, chatId)) {
      throw new Error(
        `ears.${name}.quotaAlert.chatId ${chatId} is not one of ears.${name}.channels: the alert posts only to a channel this ear serves`,
      );
    }
  }
  const dir = fields.claudeConfigDir ?? null;
  if (
    dir !== null &&
    (typeof dir !== "string" ||
      !dir.startsWith("/") ||
      dir.split("/").includes("..") ||
      dir.replace(/\/+$/u, "") === "" ||
      /[\u0000-\u001f\u007f]/u.test(dir))
  ) {
    throw new Error(
      `ears.${name}.quotaAlert.claudeConfigDir must be an absolute directory (not /, no ..)`,
    );
  }
  if (enabled && (chatId === null || dir === null)) {
    throw new Error(
      `ears.${name}.quotaAlert needs chatId and claudeConfigDir when it is enabled`,
    );
  }
  return {
    enabled,
    chatId: chatId as string | null,
    claudeConfigDir: dir as string | null,
  };
}

/** What the room was last told: a level, back (`ok`), or that the quota can't be read. */
export type PostedLevel = "ok" | "near" | "exhausted" | "unknown";

/** Per ear, kept in the daemon's runtime_state as JSON. Never the token, never a response body. */
export interface QuotaAlertState {
  /** The latest reading's level; null before the first. */
  level: QuotaLevel | null;
  lastReadAt: number | null;
  problem: string | null;
  /** The latest level other than unknown. */
  lastKnown: QuotaLevel | null;
  /** Unknown reads in a row. */
  unknownReads: number;
  lastPostedLevel: PostedLevel | null;
  lastPostedAt: number | null;
  /**
   * An alert written before its send and kept until the send is confirmed (🌫 on #180). A
   * send whose acknowledgement was lost may still have posted, so a retry of the same post
   * to the same chat reuses this text exactly: the send ledger then knows it by its identity
   * instead of posting a second line. It survives a daemon restart for the same reason.
   */
  pending: { post: PostedLevel; chatId: string; text: string } | null;
  /**
   * The seat directory the readings above came from (🌫 on #180). When the config points the
   * ear at another directory, that is another seat's quota: the readings start again, while
   * what the room was told is kept (it was told about this ear).
   */
  claudeConfigDir: string | null;
  /** The chat `lastPosted*` was said in. Another chat has heard nothing yet. */
  chatId: string | null;
}

const FRESH: QuotaAlertState = {
  level: null,
  lastReadAt: null,
  problem: null,
  lastKnown: null,
  unknownReads: 0,
  lastPostedLevel: null,
  lastPostedAt: null,
  pending: null,
  claudeConfigDir: null,
  chatId: null,
};

const LEVELS: readonly string[] = [
  "ok",
  "burn",
  "near",
  "exhausted",
  "unknown",
];
const POSTED: readonly string[] = ["ok", "near", "exhausted", "unknown"];

/** A stored state, read defensively: anything malformed is dropped, field by field. */
export function parseQuotaAlertState(raw: string | undefined): QuotaAlertState {
  if (raw === undefined) return { ...FRESH };
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { ...FRESH };
    value = parsed as Record<string, unknown>;
  } catch {
    return { ...FRESH };
  }
  const time = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const of = <T extends string>(v: unknown, allowed: readonly string[]) =>
    typeof v === "string" && allowed.includes(v) ? (v as T) : null;
  return {
    level: of<QuotaLevel>(value.level, LEVELS),
    lastReadAt: time(value.lastReadAt),
    problem: typeof value.problem === "string" ? value.problem : null,
    lastKnown: of<QuotaLevel>(value.lastKnown, LEVELS),
    unknownReads:
      typeof value.unknownReads === "number" &&
      Number.isSafeInteger(value.unknownReads) &&
      value.unknownReads >= 0
        ? value.unknownReads
        : 0,
    lastPostedLevel: of<PostedLevel>(value.lastPostedLevel, POSTED),
    lastPostedAt: time(value.lastPostedAt),
    pending: parsePending(value.pending),
    claudeConfigDir:
      typeof value.claudeConfigDir === "string" ? value.claudeConfigDir : null,
    chatId:
      typeof value.chatId === "string" && /^\d{1,25}$/u.test(value.chatId)
        ? value.chatId
        : null,
  };
}

function parsePending(v: unknown): QuotaAlertState["pending"] {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  return typeof p.post === "string" &&
    POSTED.includes(p.post) &&
    typeof p.chatId === "string" &&
    /^\d{1,20}$/u.test(p.chatId) &&
    typeof p.text === "string" &&
    p.text !== ""
    ? { post: p.post as PostedLevel, chatId: p.chatId, text: p.text }
    : null;
}

/**
 * What one reading does to an ear's state: what to post, if anything. `burn` counts as back:
 * it is a level below `near`, never posted for itself.
 */
export function quotaAlertDecide(
  state: Pick<
    QuotaAlertState,
    "lastPostedLevel" | "lastKnown" | "unknownReads"
  >,
  level: QuotaLevel,
): {
  post: PostedLevel | undefined;
  lastKnown: QuotaLevel | null;
  unknownReads: number;
} {
  if (level === "unknown") {
    const unknownReads = state.unknownReads + 1;
    const post =
      unknownReads >= QUOTA_ALERT_UNKNOWN_READS &&
      state.lastKnown !== null &&
      state.lastPostedLevel !== "unknown"
        ? "unknown"
        : undefined;
    return { post, lastKnown: state.lastKnown, unknownReads };
  }
  const posted = state.lastPostedLevel;
  let post: PostedLevel | undefined;
  if (level === "near" || level === "exhausted") {
    post = posted === level ? undefined : level;
  } else if (
    posted === "near" ||
    posted === "exhausted" ||
    posted === "unknown"
  ) {
    post = "ok";
  }
  return { post, lastKnown: level, unknownReads: 0 };
}

const iso = (at: number) => `${new Date(at).toISOString().slice(0, 16)}Z`;
const clockTime = (at: number) =>
  `${new Date(at).toISOString().slice(11, 16)}Z`;
const percent = (value: number) => `${Math.floor(value)}%`;

/**
 * The one line posted: the ear, the level, the weekly and five-hour percent when known, the
 * weekly reset (ISO, UTC) and when the reading was taken. Plain text: no mention can be in it
 * (the ear name is config-validated, the rest is numbers and fixed words).
 */
export function quotaAlertLine(
  ear: string,
  post: PostedLevel,
  reading: QuotaReading,
  readAt: number,
  context: { lastKnown?: QuotaLevel | null; unknownReads?: number } = {},
): string {
  const read = `(read ${clockTime(readAt)})`;
  if (post === "unknown") {
    const since = context.lastKnown ? ` since ${context.lastKnown}` : "";
    return `${ear} quota can't be read: ${reading.problem ?? "the check failed"}; ${context.unknownReads ?? QUOTA_ALERT_UNKNOWN_READS} reads in a row${since} ${read}`;
  }
  const windows: string[] = [];
  if (reading.weeklyPercent !== undefined) {
    windows.push(`weekly ${percent(reading.weeklyPercent)}`);
  }
  if (reading.fiveHourPercent !== undefined) {
    windows.push(`5h ${percent(reading.fiveHourPercent)}`);
  }
  const resets =
    reading.weeklyResetsAt !== undefined
      ? Date.parse(reading.weeklyResetsAt)
      : Number.NaN;
  const parts = [windows.join(", ")];
  if (Number.isFinite(resets)) parts.push(`weekly resets ${iso(resets)}`);
  const head = post === "ok" ? `${ear} quota back` : `${ear} quota ${post}`;
  return `${head}: ${parts.filter((part) => part !== "").join("; ")} ${read}`;
}

export interface QuotaAlertDeps {
  clock: Clock;
  timers: Timers;
  /** The ears in the config now. */
  ears: () => string[];
  /** An ear's quotaAlert config now, or undefined for an ear no longer configured. */
  config: (ear: string) => QuotaAlertConfig | undefined;
  /** One usage read for a Claude config directory (`readQuota`). Never throws by contract. */
  read: (claudeConfigDir: string, now: number) => Promise<QuotaReading>;
  /** Posts one line through the daemon's own outbound path. Throws when nothing was posted. */
  post: (ear: string, chatId: string, text: string) => Promise<void>;
  load: (ear: string) => string | undefined;
  save: (ear: string, value: string) => void;
  log: (level: "info" | "warn", event: string, fields: object) => void;
  /**
   * Runs after each reading is settled and stored, inside the same read (#181's account flip,
   * dry run): one at a time per ear, and drained with it at shutdown. Not for a discarded read.
   * `origin` is what `origin(ear)` said when the reading was taken, unchanged since (🌫 on
   * #182): the hook checks it against the config it finds after each of its own waits.
   * `provenance` is what `provenance(ear)` said just before the usage request and just after
   * it returned: which login the reading is of, if it held still.
   */
  afterRead?: (
    ear: string,
    reading: QuotaReading,
    at: number,
    origin: string,
    provenance: { before: string; after: string } | undefined,
  ) => Promise<void>;
  /** A fingerprint of the source a reading is taken for, captured as it is taken. */
  origin?: (ear: string) => string;
  /**
   * Which login the seat is on, as a non-secret fingerprint (never a token), or undefined when
   * the hook doesn't need it: taken on both sides of the usage request (🌫 on #182).
   */
  provenance?: (ear: string) => string | undefined;
}

export class QuotaAlert {
  private readonly deps: QuotaAlertDeps;
  private readonly states = new Map<string, QuotaAlertState>();
  private readonly timers = new Map<string, unknown>();
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Ears whose read was discarded because their source changed: read again at once. */
  private readonly reread = new Set<string>();
  /** Set by shutdown: no new read starts and no read in flight posts; a post in flight ends. */
  private stopping = false;
  /** Set by close, once the daemon's drain is over: nothing more is written. */
  private closed = false;

  public constructor(deps: QuotaAlertDeps) {
    this.deps = deps;
  }

  /** Starts a read for every enabled ear now. */
  public start(): void {
    this.reconfigured();
  }

  /** After a config reload: ears turned off stop, ears turned on start. */
  public reconfigured(): void {
    if (this.stopping) return;
    for (const ear of [...this.timers.keys()]) {
      if (!this.enabled(ear)) {
        this.deps.timers.clearTimeout(this.timers.get(ear));
        this.timers.delete(ear);
      }
    }
    for (const ear of this.deps.ears()) {
      if (!this.enabled(ear) || this.inFlight.has(ear)) {
        // A read in flight checks its source when it lands (readOnce).
        continue;
      }
      if (!this.timers.has(ear) || this.sourceChanged(ear)) {
        // Newly on, or pointed at another seat or chat: read it now, not at the next poll.
        this.schedule(ear, 0);
      }
    }
  }

  /**
   * Reads the ear again at once, on the source configured now (🌫 on #182): when a read in
   * flight settles, if one is, else now. Never a second timer: one already set is moved up.
   */
  public rereadSoon(ear: string): void {
    if (this.stopping || !this.enabled(ear)) return;
    if (this.inFlight.has(ear)) {
      this.reread.add(ear);
    } else {
      this.schedule(ear, 0);
    }
  }

  /** Every read in flight, settled: for tests. */
  public async settled(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /** The runs in flight now, for the daemon's bounded shutdown drain. */
  public running(): Promise<void>[] {
    return [...this.inFlight.values()];
  }

  public view(ear: string): object {
    const state = this.state(ear);
    return {
      enabled: this.enabled(ear),
      level: state.level,
      lastReadAt: state.lastReadAt,
      lastPostedLevel: state.lastPostedLevel,
      lastPostedAt: state.lastPostedAt,
      ...(state.level === "unknown" && state.problem !== null
        ? { problem: state.problem }
        : {}),
    };
  }

  /**
   * Stops polling. A read still out posts nothing when it lands; a post already sent is let
   * finish, and records its outcome, until `close` (the daemon drains `running()` between).
   */
  public shutdown(): void {
    this.stopping = true;
    for (const timer of this.timers.values()) {
      this.deps.timers.clearTimeout(timer);
    }
    this.timers.clear();
  }

  /** After the drain, before the store closes: from here nothing is written. */
  public close(): void {
    this.stopping = true;
    this.closed = true;
  }

  /** Whether the config names another seat directory or chat than the ear's state was read for. */
  private sourceChanged(ear: string): boolean {
    const config = this.deps.config(ear);
    const state = this.state(ear);
    return (
      (state.claudeConfigDir !== null &&
        state.claudeConfigDir !== config?.claudeConfigDir) ||
      (state.chatId !== null && state.chatId !== config?.chatId)
    );
  }

  private enabled(ear: string): boolean {
    const config = this.deps.config(ear);
    return (
      config !== undefined &&
      config.enabled &&
      config.chatId !== null &&
      config.claudeConfigDir !== null
    );
  }

  private state(ear: string): QuotaAlertState {
    let state = this.states.get(ear);
    if (!state) {
      let raw: string | undefined;
      try {
        raw = this.deps.load(ear);
      } catch {
        raw = undefined;
      }
      state = parseQuotaAlertState(raw);
      this.states.set(ear, state);
    }
    return state;
  }

  private schedule(ear: string, ms: number): void {
    const existing = this.timers.get(ear);
    if (existing !== undefined) this.deps.timers.clearTimeout(existing);
    this.timers.set(
      ear,
      this.deps.timers.setTimeout(() => this.fire(ear), ms),
    );
  }

  private fire(ear: string): void {
    this.timers.delete(ear);
    if (this.stopping || !this.enabled(ear)) return;
    if (this.inFlight.has(ear)) {
      // One read per ear at a time: the read in flight schedules the next when it settles.
      return;
    }
    const run = this.readOnce(ear).finally(() => {
      this.inFlight.delete(ear);
      const again = this.reread.delete(ear);
      // A re-read asked for replaces a timer already set (schedule clears it): never two.
      if (
        !this.stopping &&
        this.enabled(ear) &&
        (again || !this.timers.has(ear))
      ) {
        const level = this.state(ear).level;
        this.schedule(
          ear,
          again
            ? 0
            : level === "near" || level === "exhausted"
              ? QUOTA_ALERT_FAST_POLL_MS
              : QUOTA_ALERT_POLL_MS,
        );
      }
    });
    this.inFlight.set(ear, run);
  }

  private async readOnce(ear: string): Promise<void> {
    const config = this.deps.config(ear);
    const dir = config?.claudeConfigDir;
    const chatId = config?.chatId;
    if (!dir || !chatId) return;
    const at = this.deps.clock.now();
    // Bound to this reading for good: whatever reloads while it is out, the hook judges the
    // reading against the source it was taken for, never the one it finds.
    const origin = this.deps.origin?.(ear) ?? "";
    // The login on both sides of the request: a login changed by hand in the same directory
    // while it was out leaves the reading's account unknown (🌫 on #182). Only the hook acts
    // on that; this alert's own lines are as before.
    const before = this.deps.provenance?.(ear);
    let reading: QuotaReading;
    try {
      reading = await this.deps.read(dir, at);
    } catch {
      reading = { level: "unknown", problem: "usage read failed" };
    }
    const after =
      before === undefined ? undefined : this.deps.provenance?.(ear);
    const provenance =
      before === undefined || after === undefined
        ? undefined
        : { before, after };
    // Turned off, or the daemon stopping, while the read was out: it posts nothing.
    if (this.stopping || !this.enabled(ear)) return;
    // Reloaded onto another seat or chat while the read was out (🌫 on #180): this reading
    // is of the old seat, or for a chat no longer configured. Dropped before it touches
    // anything; the new source is read at once (the run's `finally`).
    const now = this.deps.config(ear);
    if (now?.claudeConfigDir !== dir || now.chatId !== chatId) {
      this.reread.add(ear);
      this.deps.log("info", "quota_alert.read_discarded", { ear });
      return;
    }
    const state = this.state(ear);
    if (state.claudeConfigDir !== null && state.claudeConfigDir !== dir) {
      // Another seat's quota: its readings start again. What the room was told stays, and
      // so does an unconfirmed alert, which it may have been told too (🩸 on #180): a new
      // seat with room to spare then says back, not nothing.
      Object.assign(state, {
        level: null,
        lastReadAt: null,
        problem: null,
        lastKnown: null,
        unknownReads: 0,
      });
      this.deps.log("info", "quota_alert.source_changed", { ear });
    }
    if (state.chatId !== null && state.chatId !== chatId) {
      // Another chat has heard nothing of this ear's quota yet.
      Object.assign(state, {
        lastPostedLevel: null,
        lastPostedAt: null,
        pending: null,
      });
    }
    state.claudeConfigDir = dir;
    state.chatId = chatId;
    let decision = quotaAlertDecide(state, reading.level);
    // An unconfirmed alert may have been posted: if what the room may have heard now calls
    // for a line (exhausted, then back), say it, rather than staying quiet.
    if (decision.post === undefined && state.pending !== null) {
      const told = quotaAlertDecide(
        { ...state, lastPostedLevel: state.pending.post },
        reading.level,
      );
      if (told.post !== undefined) decision = told;
    }
    if (state.level !== reading.level) {
      this.deps.log("info", "quota_alert.level", {
        ear,
        level: reading.level,
        ...(reading.problem ? { problem: reading.problem } : {}),
      });
    }
    state.level = reading.level;
    state.lastReadAt = at;
    state.problem = reading.problem ?? null;
    state.lastKnown = decision.lastKnown;
    state.unknownReads = decision.unknownReads;
    if (decision.post === undefined) {
      // Nothing to say now. A known level makes a pending alert untrue, so it is dropped;
      // an unknown read says nothing about it, so it stays for the next retry (🌫 on #180).
      if (reading.level !== "unknown") state.pending = null;
    } else {
      // The same post to the same chat as an unconfirmed one: the very same text, so the
      // send ledger can recognise it. Anything else is a new alert, written before its send.
      const pending =
        state.pending?.post === decision.post && state.pending.chatId === chatId
          ? state.pending
          : {
              post: decision.post,
              chatId,
              text: quotaAlertLine(ear, decision.post, reading, at, {
                lastKnown: decision.lastKnown,
                unknownReads: decision.unknownReads,
              }),
            };
      state.pending = pending;
      if (!this.save(ear, state)) return;
      try {
        await this.deps.post(ear, chatId, pending.text);
        state.pending = null;
        state.lastPostedLevel = decision.post;
        state.lastPostedAt = this.deps.clock.now();
        this.deps.log("info", "quota_alert.posted", {
          ear,
          chatId,
          level: decision.post,
        });
      } catch (error) {
        // Not marked posted: the next read, still a change, tries again.
        this.deps.log("warn", "quota_alert.post_failed", {
          ear,
          chatId,
          level: decision.post,
          failure: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    this.save(ear, state);
    if (this.deps.afterRead && !this.stopping && this.enabled(ear)) {
      // The post above was awaited: a reload in that time is the hook's to see, by `origin`.
      await this.deps.afterRead(ear, reading, at, origin, provenance);
    }
  }

  /** Writes an ear's state; false (logged) when it could not be written. */
  private save(ear: string, state: QuotaAlertState): boolean {
    // After close the store may be gone: a late outcome stays in memory, and the `pending`
    // written before its send is what a restart retries with.
    if (this.closed) return false;
    try {
      this.deps.save(ear, JSON.stringify(state));
      return true;
    } catch {
      this.deps.log("warn", "quota_alert.save_failed", { ear });
      return false;
    }
  }
}
