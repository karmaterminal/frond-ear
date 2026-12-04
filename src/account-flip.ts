/**
 * Account flip, dry run (#181, first slice): a Claude Code seat that exhausts its subscription is
 * moved to another account by hand today. The flip itself (a letter, a seam, a stop, the swap,
 * the resume) is the next step. This one only says what it would do: when the quota alert reads
 * the account the seat is on at the configured level, and the next stored account in order reads
 * not exhausted, the room hears one line, "would flip <ear> to account <label>; <label> resets
 * <time>". When every account reads exhausted, it hears that, once, and nothing else.
 *
 * - Config, per ear: `accounts = [{ label, credentialsFile }]` in order, the first being the one
 *   the seat is on now, and `accountFlip = { enabled, dryRun, on }`. It rides on the quota
 *   alert: no read of its own for the account in use, the same chat, the same post path.
 * - The other accounts are read with their own credentials file (`readAccountQuota`): usage
 *   endpoint only, token never stored, never refreshed; a missing, loose, expired or refused file
 *   reads `unknown` and is skipped for the one after it. At most one read per account per
 *   ACCOUNT_FLIP_READ_MS, and only while the account in use reads at the trigger level.
 * - Only labels are ever said, logged, stored or shown. A credentials file's path appears in
 *   nothing but the config; its token appears in nothing but the request.
 *
 * Nothing here stops a process, writes a credentials file or resumes a session.
 */
import type { Clock } from "./types.ts";
import type { QuotaLevel, QuotaReading } from "./quota.ts";

/** How long a stored account's reading is reused before it is read again. */
export const ACCOUNT_FLIP_READ_MS = 10 * 60_000;
export const MAX_ACCOUNTS = 8;

/** One stored login a seat may use. The label is what anyone ever sees. */
export interface AccountConfig {
  label: string;
  /** A copy of that account's `.credentials.json`, 0600, outside every checkout. Config only. */
  credentialsFile: string;
}

export type AccountFlipOn = "exhausted" | "near";

/** An ear's `accountFlip` config. This version only ever runs as a dry run. */
export interface AccountFlipConfig {
  enabled: boolean;
  dryRun: boolean;
  /** The level of the account in use that triggers: `exhausted`, or `near` (and exhausted). */
  on: AccountFlipOn;
}

export const ACCOUNT_FLIP_OFF: AccountFlipConfig = {
  enabled: false,
  dryRun: true,
  on: "exhausted",
};

const FLIP_KEYS = ["enabled", "dryRun", "on"];
const ACCOUNT_KEYS = ["label", "credentialsFile"];
/** A label is said in the room: short, plain, no mention or markup can be in it. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u;

const absoluteFile = (file: unknown): file is string =>
  typeof file === "string" &&
  file.startsWith("/") &&
  !file.endsWith("/") &&
  !file.split("/").includes("..") &&
  !/[\u0000-\u001f\u007f]/u.test(file);

/**
 * `ears.<ear>.accounts`. Errors name an account by its place and label, never by its file:
 * a config error can end up in a log.
 */
export function parseAccounts(
  value: unknown,
  name: string,
  claudeConfigDir: string | null,
): AccountConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      `ears.${name}.accounts must be an array of { label, credentialsFile }`,
    );
  }
  if (value.length > MAX_ACCOUNTS) {
    throw new Error(
      `ears.${name}.accounts has ${value.length} accounts; at most ${MAX_ACCOUNTS}`,
    );
  }
  const live =
    claudeConfigDir === null
      ? null
      : `${claudeConfigDir.replace(/\/+$/u, "")}/.credentials.json`;
  const labels = new Set<string>();
  const files = new Set<string>();
  return value.map((entry: unknown, index) => {
    const at = `ears.${name}.accounts[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${at} must be an object { label, credentialsFile }`);
    }
    const fields = entry as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      if (!ACCOUNT_KEYS.includes(key)) {
        throw new Error(
          `${at}.${key}: unknown key (it takes ${ACCOUNT_KEYS.join(", ")})`,
        );
      }
    }
    const label = fields.label;
    if (typeof label !== "string" || !LABEL.test(label)) {
      throw new Error(
        `${at}.label must be 1-32 letters, digits, _ . or -, starting with a letter or digit`,
      );
    }
    if (labels.has(label)) {
      throw new Error(`${at}.label ${label} is used twice`);
    }
    labels.add(label);
    const file = fields.credentialsFile;
    if (!absoluteFile(file)) {
      throw new Error(
        `${at}.credentialsFile (${label}) must be an absolute file path (no .., no control characters)`,
      );
    }
    if (files.has(file)) {
      throw new Error(
        `${at}.credentialsFile (${label}) is another account's file too`,
      );
    }
    files.add(file);
    if (live !== null && file === live) {
      throw new Error(
        `${at}.credentialsFile (${label}) is the seat's live .credentials.json: name a stored copy, which a flip copies in`,
      );
    }
    return { label, credentialsFile: file };
  });
}

/** `ears.<ear>.accountFlip`, validated against the ear's target, accounts and quota alert. */
export function parseAccountFlip(
  value: unknown,
  name: string,
  ear: {
    target: string;
    accounts: AccountConfig[];
    quotaAlertEnabled: boolean;
  },
): AccountFlipConfig {
  if (value === undefined) return { ...ACCOUNT_FLIP_OFF };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ears.${name}.accountFlip must be an object`);
  }
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!FLIP_KEYS.includes(key)) {
      throw new Error(
        `ears.${name}.accountFlip.${key}: unknown key (it takes ${FLIP_KEYS.join(", ")})`,
      );
    }
  }
  const enabled = fields.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error(`ears.${name}.accountFlip.enabled must be true or false`);
  }
  const dryRun = fields.dryRun ?? true;
  if (typeof dryRun !== "boolean") {
    throw new Error(`ears.${name}.accountFlip.dryRun must be true or false`);
  }
  if (!dryRun) {
    throw new Error(
      `ears.${name}.accountFlip.dryRun must be true: this version only says what it would do; the flip itself is not built yet`,
    );
  }
  const on = fields.on ?? "exhausted";
  if (on !== "exhausted" && on !== "near") {
    throw new Error(`ears.${name}.accountFlip.on must be exhausted or near`);
  }
  if (enabled) {
    if (ear.target !== "claude-channel") {
      throw new Error(
        `ears.${name}.accountFlip is for Claude Code seats only (target claude-channel), not ${ear.target}`,
      );
    }
    if (!ear.quotaAlertEnabled) {
      throw new Error(
        `ears.${name}.accountFlip needs ears.${name}.quotaAlert enabled: it reads the account in use through it`,
      );
    }
    if (ear.accounts.length < 2) {
      throw new Error(
        `ears.${name}.accountFlip needs at least two ears.${name}.accounts: the one in use and one to move to`,
      );
    }
  }
  return { enabled, dryRun, on };
}

// ---- the decision ------------------------------------------------------------------------

export interface LabelledReading {
  label: string;
  reading: QuotaReading;
}

export type FlipDecision =
  | { kind: "none"; reason: string }
  | { kind: "flip"; target: string }
  | { kind: "all_exhausted" };

/** Whether the account in use reads at the configured trigger level. */
export function flipTriggered(on: AccountFlipOn, level: QuotaLevel): boolean {
  return level === "exhausted" || (on === "near" && level === "near");
}

/**
 * The trigger table. `others` are the stored accounts after the one in use, in order, as read
 * so far: the first that reads neither exhausted nor unknown is the target; if every one reads
 * exhausted, that is said; an unknown one is skipped, and if nothing else is left, nothing is
 * said.
 */
export function accountFlipDecide(
  on: AccountFlipOn,
  inUse: QuotaLevel,
  others: readonly LabelledReading[],
): FlipDecision {
  if (!flipTriggered(on, inUse)) {
    return {
      kind: "none",
      reason:
        inUse === "unknown"
          ? "the account in use can't be read"
          : "the account in use is below the trigger",
    };
  }
  const target = others.find(
    (other) =>
      other.reading.level !== "exhausted" && other.reading.level !== "unknown",
  );
  if (target) return { kind: "flip", target: target.label };
  if (
    others.length > 0 &&
    others.every((other) => other.reading.level === "exhausted")
  ) {
    return { kind: "all_exhausted" };
  }
  return { kind: "none", reason: "no other account can be read" };
}

const iso = (at: number) => `${new Date(at).toISOString().slice(0, 16)}Z`;
const clockTime = (at: number) =>
  `${new Date(at).toISOString().slice(11, 16)}Z`;

function resets(label: string, reading: QuotaReading): string {
  const at =
    reading.weeklyResetsAt !== undefined
      ? Date.parse(reading.weeklyResetsAt)
      : Number.NaN;
  return Number.isFinite(at)
    ? `${label} resets ${iso(at)}`
    : `${label} reset time unknown`;
}

/**
 * The one line posted. Plain text: the ear name and labels are config-validated, the rest is
 * fixed words and times, so no mention or path can be in it. The read time keeps a later line
 * apart from an earlier one in the send ledger.
 */
export function accountFlipLine(
  ear: string,
  decision: Exclude<FlipDecision, { kind: "none" }>,
  inUse: LabelledReading,
  others: readonly LabelledReading[],
  readAt: number,
): string {
  const read = `(read ${clockTime(readAt)})`;
  if (decision.kind === "flip") {
    return `would flip ${ear} to account ${decision.target}; ${resets(inUse.label, inUse.reading)} ${read}`;
  }
  const all = [inUse, ...others].map((one) => resets(one.label, one.reading));
  return `would not flip ${ear}: every account is exhausted; ${all.join(", ")} ${read}`;
}

// ---- the component -----------------------------------------------------------------------

type PostedKind = "flip" | "all_exhausted";

/** Per ear, kept in the daemon's runtime_state as JSON. Labels only: never a path or token. */
export interface AccountFlipState {
  /** The account in use's label and level at the latest reading. */
  inUse: string | null;
  level: QuotaLevel | null;
  lastReadAt: number | null;
  /** What it would do now. */
  wouldFlipTo: string | null;
  allExhausted: boolean;
  reason: string | null;
  /** The other accounts' latest readings, by label. */
  accounts: Array<{
    label: string;
    level: QuotaLevel;
    readAt: number;
    problem?: string;
  }>;
  lastPosted: { kind: PostedKind; target: string | null; at: number } | null;
  /** A line written before its send, retried with the very same text (as quotaAlert). */
  pending: {
    kind: PostedKind;
    target: string | null;
    chatId: string;
    text: string;
  } | null;
  /** The chat `lastPosted` was said in. */
  chatId: string | null;
}

const FRESH: AccountFlipState = {
  inUse: null,
  level: null,
  lastReadAt: null,
  wouldFlipTo: null,
  allExhausted: false,
  reason: null,
  accounts: [],
  lastPosted: null,
  pending: null,
  chatId: null,
};

const LEVELS: readonly string[] = [
  "ok",
  "burn",
  "near",
  "exhausted",
  "unknown",
];
const KINDS: readonly string[] = ["flip", "all_exhausted"];
const CHAT = /^\d{1,25}$/u;

/** A stored state, read defensively: anything malformed is dropped, field by field. */
export function parseAccountFlipState(
  raw: string | undefined,
): AccountFlipState {
  if (raw === undefined) return structuredClone(FRESH);
  let v: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return structuredClone(FRESH);
    v = parsed as Record<string, unknown>;
  } catch {
    return structuredClone(FRESH);
  }
  const time = (x: unknown) =>
    typeof x === "number" && Number.isFinite(x) ? x : null;
  const label = (x: unknown) =>
    typeof x === "string" && LABEL.test(x) ? x : null;
  const level = (x: unknown) =>
    typeof x === "string" && LEVELS.includes(x) ? (x as QuotaLevel) : null;
  const posted = v.lastPosted as Record<string, unknown> | null | undefined;
  const pending = v.pending as Record<string, unknown> | null | undefined;
  return {
    inUse: label(v.inUse),
    level: level(v.level),
    lastReadAt: time(v.lastReadAt),
    wouldFlipTo: label(v.wouldFlipTo),
    allExhausted: v.allExhausted === true,
    reason: typeof v.reason === "string" ? v.reason : null,
    accounts: Array.isArray(v.accounts)
      ? v.accounts.flatMap((a: unknown) => {
          const x = (a ?? {}) as Record<string, unknown>;
          const l = label(x.label);
          const lv = level(x.level);
          const at = time(x.readAt);
          return l && lv && at !== null
            ? [
                {
                  label: l,
                  level: lv,
                  readAt: at,
                  ...(typeof x.problem === "string"
                    ? { problem: x.problem }
                    : {}),
                },
              ]
            : [];
        })
      : [],
    lastPosted:
      posted &&
      typeof posted === "object" &&
      typeof posted.kind === "string" &&
      KINDS.includes(posted.kind) &&
      time(posted.at) !== null
        ? {
            kind: posted.kind as PostedKind,
            target: label(posted.target),
            at: posted.at as number,
          }
        : null,
    pending:
      pending &&
      typeof pending === "object" &&
      typeof pending.kind === "string" &&
      KINDS.includes(pending.kind) &&
      typeof pending.chatId === "string" &&
      CHAT.test(pending.chatId) &&
      typeof pending.text === "string" &&
      pending.text !== ""
        ? {
            kind: pending.kind as PostedKind,
            target: label(pending.target),
            chatId: pending.chatId,
            text: pending.text,
          }
        : null,
    chatId:
      typeof v.chatId === "string" && CHAT.test(v.chatId) ? v.chatId : null,
  };
}

/** What the component needs of an ear's config now. */
export interface AccountFlipEar {
  target: string;
  accounts: AccountConfig[];
  accountFlip: AccountFlipConfig;
  /** The quota alert's chat: where the line goes. */
  chatId: string | null;
}

export interface AccountFlipDeps {
  clock: Clock;
  /** An ear's config now, or undefined for an ear no longer configured. */
  config: (ear: string) => AccountFlipEar | undefined;
  /** One usage read of a stored account (`readAccountQuota`). Never throws by contract. */
  read: (credentialsFile: string, now: number) => Promise<QuotaReading>;
  /** Posts one line through the daemon's own outbound path. Throws when nothing was posted. */
  post: (ear: string, chatId: string, text: string) => Promise<void>;
  load: (ear: string) => string | undefined;
  save: (ear: string, value: string) => void;
  log: (level: "info" | "warn", event: string, fields: object) => void;
}

/**
 * Driven by the quota alert: `afterRead` runs inside the alert's own read, for each reading of
 * the account in use, so it is never more than one at a time per ear and the daemon's shutdown
 * drain covers it.
 */
export class AccountFlip {
  private readonly deps: AccountFlipDeps;
  private readonly states = new Map<string, AccountFlipState>();
  /** Stored accounts' readings, in memory only, keyed by ear then label (with the file read). */
  private readonly readings = new Map<
    string,
    Map<string, { file: string; at: number; reading: QuotaReading }>
  >();
  private stopping = false;
  private closed = false;

  public constructor(deps: AccountFlipDeps) {
    this.deps = deps;
  }

  /** No new post starts; one already sent finishes and records its outcome until `close`. */
  public shutdown(): void {
    this.stopping = true;
  }

  public close(): void {
    this.stopping = true;
    this.closed = true;
  }

  public view(ear: string): object {
    const config = this.deps.config(ear);
    const state = this.state(ear);
    return {
      enabled: this.enabled(config),
      dryRun: config?.accountFlip.dryRun ?? true,
      on: config?.accountFlip.on ?? "exhausted",
      accounts: (config?.accounts ?? []).map((account) => account.label),
      inUse: state.inUse,
      level: state.level,
      lastReadAt: state.lastReadAt,
      wouldFlipTo: state.wouldFlipTo,
      allExhausted: state.allExhausted,
      reason: state.reason,
      readings: state.accounts,
      lastPosted: state.lastPosted,
    };
  }

  private enabled(config: AccountFlipEar | undefined): boolean {
    return (
      config !== undefined &&
      config.accountFlip.enabled &&
      config.accountFlip.dryRun &&
      // Copilot and other seats are not Claude logins: never flipped (config refuses it too).
      config.target === "claude-channel" &&
      config.accounts.length >= 2 &&
      config.chatId !== null
    );
  }

  private state(ear: string): AccountFlipState {
    let state = this.states.get(ear);
    if (!state) {
      let raw: string | undefined;
      try {
        raw = this.deps.load(ear);
      } catch {
        raw = undefined;
      }
      state = parseAccountFlipState(raw);
      this.states.set(ear, state);
    }
    return state;
  }

  /** A fingerprint of what the decision depends on, compared only, never shown. */
  private source(config: AccountFlipEar): string {
    return JSON.stringify([
      config.accounts,
      config.chatId,
      config.accountFlip.on,
      this.enabled(config),
    ]);
  }

  /** One reading of the account in use, from the quota alert. Never throws. */
  public async afterRead(
    ear: string,
    reading: QuotaReading,
    at: number,
  ): Promise<void> {
    try {
      await this.step(ear, reading, at);
    } catch (error) {
      this.deps.log("warn", "account_flip.failed", {
        ear,
        failure: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private async step(
    ear: string,
    reading: QuotaReading,
    at: number,
  ): Promise<void> {
    if (this.stopping) return;
    const config = this.deps.config(ear);
    if (!this.enabled(config) || config === undefined) return;
    const chatId = config.chatId as string;
    const source = this.source(config);
    const [current, ...rest] = config.accounts as [
      AccountConfig,
      ...AccountConfig[],
    ];
    const state = this.state(ear);
    if (state.chatId !== null && state.chatId !== chatId) {
      // Another chat has heard nothing of this yet.
      state.lastPosted = null;
      state.pending = null;
    }
    state.chatId = chatId;
    state.inUse = current.label;
    state.level = reading.level;
    state.lastReadAt = at;
    const inUse = { label: current.label, reading };

    const others: LabelledReading[] = [];
    if (flipTriggered(config.accountFlip.on, reading.level)) {
      // In order after the one in use: stop at the first that could take the seat.
      for (const account of rest) {
        const other = {
          label: account.label,
          reading: await this.readAccount(ear, account),
        };
        others.push(other);
        if (
          other.reading.level !== "exhausted" &&
          other.reading.level !== "unknown"
        ) {
          break;
        }
      }
      if (this.stopping) return;
      // Reloaded while the accounts were read: these readings may be of accounts no longer
      // configured, or for another chat. Dropped; the next reading of the seat decides.
      const now = this.deps.config(ear);
      if (now === undefined || this.source(now) !== source) {
        this.deps.log("info", "account_flip.read_discarded", { ear });
        return;
      }
    }
    const decision = accountFlipDecide(
      config.accountFlip.on,
      reading.level,
      others,
    );
    state.wouldFlipTo = decision.kind === "flip" ? decision.target : null;
    state.allExhausted = decision.kind === "all_exhausted";
    state.reason = decision.kind === "none" ? decision.reason : null;
    if (others.length > 0) {
      const read = new Map(
        others.map((other) => [
          other.label,
          {
            label: other.label,
            level: other.reading.level,
            readAt: this.readings.get(ear)?.get(other.label)?.at ?? at,
            ...(other.reading.problem
              ? { problem: other.reading.problem }
              : {}),
          },
        ]),
      );
      const labels = new Set(rest.map((account) => account.label));
      state.accounts = [
        ...state.accounts.filter(
          (old) => labels.has(old.label) && !read.has(old.label),
        ),
        ...read.values(),
      ].sort(
        (x, y) =>
          rest.findIndex((a) => a.label === x.label) -
          rest.findIndex((a) => a.label === y.label),
      );
    }

    if (decision.kind === "none") {
      if (
        reading.level !== "unknown" &&
        !flipTriggered(config.accountFlip.on, reading.level)
      ) {
        // Below the trigger: what was said is over. The next time it triggers is said again.
        state.lastPosted = null;
        state.pending = null;
      }
      // Unknown, or no other account readable: says nothing, and forgets nothing.
      this.save(ear, state);
      return;
    }

    const target = decision.kind === "flip" ? decision.target : null;
    if (
      state.lastPosted?.kind === decision.kind &&
      state.lastPosted.target === target
    ) {
      state.pending = null;
      this.save(ear, state);
      return;
    }
    if (decision.kind === "flip") {
      this.deps.log("info", "account_flip.would_flip", { ear, target });
    }
    const pending =
      state.pending?.kind === decision.kind &&
      state.pending.target === target &&
      state.pending.chatId === chatId
        ? state.pending
        : {
            kind: decision.kind,
            target,
            chatId,
            text: accountFlipLine(ear, decision, inUse, others, at),
          };
    state.pending = pending;
    if (!this.save(ear, state)) return;
    try {
      await this.deps.post(ear, chatId, pending.text);
      state.pending = null;
      state.lastPosted = {
        kind: decision.kind,
        target,
        at: this.deps.clock.now(),
      };
      this.deps.log("info", "account_flip.posted", {
        ear,
        chatId,
        kind: decision.kind,
        ...(target ? { target } : {}),
      });
    } catch (error) {
      // Not marked posted: the next reading, still triggered, tries again with the same text.
      this.deps.log("warn", "account_flip.post_failed", {
        ear,
        chatId,
        kind: decision.kind,
        failure: error instanceof Error ? error.name : "unknown",
      });
    }
    this.save(ear, state);
  }

  /** A stored account's reading: reused for ACCOUNT_FLIP_READ_MS, else read now. */
  private async readAccount(
    ear: string,
    account: AccountConfig,
  ): Promise<QuotaReading> {
    let byLabel = this.readings.get(ear);
    if (!byLabel) {
      byLabel = new Map();
      this.readings.set(ear, byLabel);
    }
    const now = this.deps.clock.now();
    const kept = byLabel.get(account.label);
    if (
      kept &&
      kept.file === account.credentialsFile &&
      now - kept.at < ACCOUNT_FLIP_READ_MS
    ) {
      return kept.reading;
    }
    let reading: QuotaReading;
    try {
      reading = await this.deps.read(account.credentialsFile, now);
    } catch {
      reading = { level: "unknown", problem: "usage read failed" };
    }
    byLabel.set(account.label, {
      file: account.credentialsFile,
      at: now,
      reading,
    });
    if (reading.level === "unknown") {
      this.deps.log("info", "account_flip.account_unknown", {
        ear,
        label: account.label,
        ...(reading.problem ? { problem: reading.problem } : {}),
      });
    }
    return reading;
  }

  /** Writes an ear's state; false (logged) when it could not be written. */
  private save(ear: string, state: AccountFlipState): boolean {
    if (this.closed) return false;
    try {
      this.deps.save(ear, JSON.stringify(state));
      return true;
    } catch {
      this.deps.log("warn", "account_flip.save_failed", { ear });
      return false;
    }
  }
}
