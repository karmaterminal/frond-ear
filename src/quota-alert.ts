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
 * - Warn steps (figs, 2026-12-19): with `warnPercents` (default 85, 90, 95; `[]` turns them
 *   off) the `near` line is replaced by a `warn` line each time the highest step reached by
 *   either window rises (one line for a jump past several). A lower step posts nothing; under
 *   the lowest step is back. `exhausted` stays the alarm. quota.ts's levels are unchanged: the
 *   steps live here alone.
 * - What the room was last told survives a daemon restart (runtime_state), so the same level is
 *   not posted again.
 * - Noise (figs, 2026-12-09: "it should be making noise at princes"). `mentions.near` and
 *   `mentions.exhausted` are Discord user ids, from config only, put as `<@id>` in front of that
 *   level's line (a warn line takes the near ids; its highest step, the exhausted ids); they
 *   are the only users the line may ping (Discord `allowed_mentions.users`),
 *   never a role or @everyone. Text from a reading (`problem`) is made plain, so it can neither
 *   mention nor format. With `repeatExhaustedMinutes` (10 to 1440), while `exhausted` stays the
 *   last line posted the line is said again, mentions and all, every that many minutes (checked
 *   at each 2-minute read), at most QUOTA_ALERT_MAX_REPEATS times an episode, the last saying it
 *   is the last. Repeats and their time are kept with the rest, so a restart neither repeats
 *   early nor forgets. Unset, every line is exactly as before.
 * - `webhookUrlFile`: the line goes through a Discord webhook (quota-webhook.ts), so the room's
 *   other agents see a post that isn't the ear bot's own; the bot's send is the fallback when
 *   the webhook fails. That choice is the daemon's `post`; this module only says what to post.
 * - To the session instead (#256): under a dry-run daemon (no Discord), or with
 *   `deliver: "session"`, each line goes to the ear's attached session as a kind="quota" event
 *   (`tell`), with no mentions and no webhook, under the same change-only rule and the same
 *   stored state. With no session holding the ear the line is held in the same `pending` a room
 *   post is written to before its send, marked `held`, and told at the next attach or accepted
 *   SessionStart release (`release`), or at the next read that still calls for it; a reading
 *   that makes it untrue drops it.
 *
 * The OAuth access token is read and sent by `readQuota` alone, only to api.anthropic.com. This
 * module never sees it: it is not in a line, a log, the stored state or ear_status.
 */
import { refuseUnknownKeys } from "./config-keys.ts";
import type { Notification } from "./render.ts";
import type { Clock, Timers } from "./types.ts";
import { NEAR_PERCENT, type QuotaLevel, type QuotaReading } from "./quota.ts";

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
  /**
   * Discord user ids to ping, per level (figs, 2026-12-09): rendered as `<@id>` at the start
   * of a `near` or `exhausted` line, and the only users that line may ping. Absent: no mention.
   */
  mentions?: QuotaAlertMentions;
  /** While `exhausted` stays the last level posted, say it again every this many minutes. */
  repeatExhaustedMinutes?: number;
  /**
   * A 0600 file of the daemon's own user, outside any checkout, holding a Discord webhook URL:
   * the lines go through that webhook, the bot's send is the fallback (figs, 2026-12-09).
   */
  webhookUrlFile?: string;
  /**
   * `"session"`: the lines go to the ear's attached session as kind="quota" events, never to
   * the room (#256). A dry-run daemon delivers them so whatever this says. Absent: the room.
   */
  deliver?: "session";
  /**
   * Warn steps, in percent used (figs, 2026-12-19): a `warn` line each time the highest step
   * reached rises. Absent: QUOTA_ALERT_WARN_PERCENTS. `[]`: no steps, one `near` line at 85.
   */
  warnPercents?: number[];
}

export interface QuotaAlertMentions {
  near: string[];
  exhausted: string[];
}

export const QUOTA_ALERT_OFF: QuotaAlertConfig = {
  enabled: false,
  chatId: null,
  claudeConfigDir: null,
};

const KEYS = [
  "enabled",
  "chatId",
  "claudeConfigDir",
  "mentions",
  "repeatExhaustedMinutes",
  "webhookUrlFile",
  "deliver",
  "warnPercents",
];
const MENTION_KEYS = ["near", "exhausted"];
const CHANNEL_ID = /^\d{1,25}$/u;
/** A Discord user id: a snowflake, digits only. */
const USER_ID = /^[1-9]\d{0,19}$/u;
/** Ids per level: a ping list, not a roster. */
export const QUOTA_ALERT_MAX_MENTIONS = 10;
/** The shortest repeat while exhausted, in minutes. */
export const QUOTA_ALERT_MIN_REPEAT_MINUTES = 10;
/** The longest, in minutes: a day. */
export const QUOTA_ALERT_MAX_REPEAT_MINUTES = 1_440;
/** The warn steps when `warnPercents` is not set (figs, 2026-12-19). */
export const QUOTA_ALERT_WARN_PERCENTS: readonly number[] = Object.freeze([
  85, 90, 95,
]);
/** Repeats per exhausted episode; the last one says it is the last. */
export const QUOTA_ALERT_MAX_REPEATS = 24;

/** An absolute path: not /, no .., no control characters. */
function absolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.split("/").includes("..") &&
    value.replace(/\/+$/u, "") !== "" &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function parseMentions(value: unknown, name: string): QuotaAlertMentions {
  const where = `ears.${name}.quotaAlert.mentions`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  const fields = value as Record<string, unknown>;
  refuseUnknownKeys(fields, where, MENTION_KEYS);
  const out: QuotaAlertMentions = { near: [], exhausted: [] };
  for (const level of ["near", "exhausted"] as const) {
    const ids = fields[level] ?? [];
    if (
      !Array.isArray(ids) ||
      ids.length > QUOTA_ALERT_MAX_MENTIONS ||
      !ids.every((id) => typeof id === "string" && USER_ID.test(id)) ||
      new Set(ids).size !== ids.length
    ) {
      throw new Error(
        `${where}.${level} must be up to ${QUOTA_ALERT_MAX_MENTIONS} distinct Discord user IDs (digits, as strings)`,
      );
    }
    out[level] = [...(ids as string[])];
  }
  return out;
}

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
  refuseUnknownKeys(fields, `ears.${name}.quotaAlert`, KEYS);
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
  if (dir !== null && !absolutePath(dir)) {
    throw new Error(
      `ears.${name}.quotaAlert.claudeConfigDir must be an absolute directory (not /, no ..)`,
    );
  }
  if (enabled && (chatId === null || dir === null)) {
    throw new Error(
      `ears.${name}.quotaAlert needs chatId and claudeConfigDir when it is enabled`,
    );
  }
  const repeat = fields.repeatExhaustedMinutes;
  if (
    repeat !== undefined &&
    (typeof repeat !== "number" ||
      !Number.isSafeInteger(repeat) ||
      repeat < QUOTA_ALERT_MIN_REPEAT_MINUTES ||
      repeat > QUOTA_ALERT_MAX_REPEAT_MINUTES)
  ) {
    throw new Error(
      `ears.${name}.quotaAlert.repeatExhaustedMinutes must be a whole number of minutes from ${QUOTA_ALERT_MIN_REPEAT_MINUTES} to ${QUOTA_ALERT_MAX_REPEAT_MINUTES}`,
    );
  }
  const webhook = fields.webhookUrlFile;
  if (webhook !== undefined && !absolutePath(webhook)) {
    throw new Error(
      `ears.${name}.quotaAlert.webhookUrlFile must be an absolute file path (no ..): the file holding the webhook URL, never the URL`,
    );
  }
  const deliver = fields.deliver;
  if (deliver !== undefined && deliver !== "session") {
    throw new Error(
      `ears.${name}.quotaAlert.deliver must be "session" (each line to the ear's attached session), or left out for the room`,
    );
  }
  const warn = fields.warnPercents;
  if (
    warn !== undefined &&
    (!Array.isArray(warn) ||
      !warn.every(
        (step, n) =>
          typeof step === "number" &&
          Number.isSafeInteger(step) &&
          step >= 1 &&
          step <= 99 &&
          (n === 0 || step > (warn[n - 1] as number)),
      ))
  ) {
    throw new Error(
      `ears.${name}.quotaAlert.warnPercents must be whole percents from 1 to 99, strictly increasing (default [${QUOTA_ALERT_WARN_PERCENTS.join(", ")}]; [] for no steps)`,
    );
  }
  return {
    enabled,
    chatId: chatId as string | null,
    claudeConfigDir: dir as string | null,
    // Present only when set, so a config without them reads exactly as before.
    ...(fields.mentions !== undefined
      ? { mentions: parseMentions(fields.mentions, name) }
      : {}),
    ...(repeat !== undefined
      ? { repeatExhaustedMinutes: repeat as number }
      : {}),
    ...(webhook !== undefined ? { webhookUrlFile: webhook as string } : {}),
    ...(deliver !== undefined ? { deliver } : {}),
    ...(warn !== undefined ? { warnPercents: [...(warn as number[])] } : {}),
  };
}

/** The warn steps an ear's config asks for: its own, or the default. */
export function quotaAlertWarnSteps(
  config: QuotaAlertConfig | undefined,
): readonly number[] {
  return config?.warnPercents ?? QUOTA_ALERT_WARN_PERCENTS;
}

/**
 * The ids a posted level pings, only from config: `near` and `exhausted` their own; a `warn`
 * step the `near` ids, but the highest configured step the `exhausted` ids (figs, 2026-12-19:
 * really close pings like full does).
 */
export function quotaAlertMentions(
  config: QuotaAlertConfig | undefined,
  post: PostedLevel,
  step?: number,
): string[] {
  if (post === "warn") {
    const steps = quotaAlertWarnSteps(config);
    const top = steps.length > 0 && step === steps[steps.length - 1];
    return [...(config?.mentions?.[top ? "exhausted" : "near"] ?? [])];
  }
  if (post !== "near" && post !== "exhausted") return [];
  return [...(config?.mentions?.[post] ?? [])];
}

/**
 * Text taken from a reading (its `problem`), made plain: only letters, digits, spaces and a
 * few marks stay, so nothing in it can mention anyone or format the line (no `@`, `<`, `>`,
 * `*`, `_`, `` ` ``, `~`, `|`, `#`, `[`). The reasons readQuota gives pass unchanged.
 */
export function quotaAlertPlain(text: string): string {
  const plain = text
    .replace(/[^A-Za-z0-9 .,;:'()/-]/gu, "")
    .replace(/ {2,}/gu, " ")
    .slice(0, 200);
  return plain.trim() === "" ? "the check failed" : plain;
}

/**
 * What the room was last told: a level, a warn step (`warn`, its percent in `lastPostedStep`),
 * back (`ok`), or that the quota can't be read.
 */
export type PostedLevel = "ok" | "warn" | "near" | "exhausted" | "unknown";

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
  /** The warn step last said, while `lastPostedLevel` is `warn`; null otherwise. */
  lastPostedStep: number | null;
  lastPostedAt: number | null;
  /** Repeats of `exhausted` posted since it was last posted as a change; capped. */
  repeats: number;
  /** When the latest of them was posted; null before the first. */
  lastRepeatAt: number | null;
  /**
   * An alert written before its send and kept until the send is confirmed (🌫 on #180). A
   * send whose acknowledgement was lost may still have posted, so a retry of the same post
   * to the same chat reuses this text exactly: the send ledger then knows it by its identity
   * instead of posting a second line. It survives a daemon restart for the same reason.
   */
  pending: QuotaAlertPending | null;
  /**
   * The seat directory the readings above came from (🌫 on #180). When the config points the
   * ear at another directory, that is another seat's quota: the readings start again, while
   * what the room was told is kept (it was told about this ear).
   */
  claudeConfigDir: string | null;
  /** The chat `lastPosted*` was said in. Another chat has heard nothing yet. */
  chatId: string | null;
  /** When a line last reached the ear's session (#256); null before the first. */
  lastSessionDeliveryAt: number | null;
}

export interface QuotaAlertPending {
  post: PostedLevel;
  chatId: string;
  text: string;
  /** The repeat this is, for a repeat of `exhausted`. */
  repeat?: number;
  /** The step, for a `warn`. */
  step?: number;
  /** The ids its text names, from config when it was written. */
  mentions?: string[];
  /**
   * For the session (#256): when no session took it, first. A held line was certainly not
   * delivered, so unlike an unconfirmed room post it never calls for a `back`.
   */
  held?: number;
  /**
   * For the session (#256, 🌫 on #257): the seat directory of the reading the line was written
   * from. A held line is told only while the config still names this directory (and its chat);
   * one without it can't be shown to be the current seat's, so it is dropped, never told.
   */
  claudeConfigDir?: string;
}

const FRESH: QuotaAlertState = {
  level: null,
  lastReadAt: null,
  problem: null,
  lastKnown: null,
  unknownReads: 0,
  lastPostedLevel: null,
  lastPostedStep: null,
  lastPostedAt: null,
  repeats: 0,
  lastRepeatAt: null,
  pending: null,
  claudeConfigDir: null,
  chatId: null,
  lastSessionDeliveryAt: null,
};

const LEVELS: readonly string[] = [
  "ok",
  "burn",
  "near",
  "exhausted",
  "unknown",
];
const POSTED: readonly string[] = [
  "ok",
  "warn",
  "near",
  "exhausted",
  "unknown",
];

/** A warn step as stored: a whole percent from 1 to 99, else none. */
function stepOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 99
    ? v
    : undefined;
}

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
    // A state stored before warn steps has none: no step said.
    lastPostedStep: stepOf(value.lastPostedStep) ?? null,
    lastPostedAt: time(value.lastPostedAt),
    repeats:
      typeof value.repeats === "number" &&
      Number.isSafeInteger(value.repeats) &&
      value.repeats >= 0
        ? Math.min(value.repeats, QUOTA_ALERT_MAX_REPEATS)
        : 0,
    lastRepeatAt: time(value.lastRepeatAt),
    pending: parsePending(value.pending),
    claudeConfigDir:
      typeof value.claudeConfigDir === "string" ? value.claudeConfigDir : null,
    chatId:
      typeof value.chatId === "string" && /^\d{1,25}$/u.test(value.chatId)
        ? value.chatId
        : null,
    lastSessionDeliveryAt: time(value.lastSessionDeliveryAt),
  };
}

function parsePending(v: unknown): QuotaAlertState["pending"] {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  if (
    !(
      typeof p.post === "string" &&
      POSTED.includes(p.post) &&
      typeof p.chatId === "string" &&
      /^\d{1,20}$/u.test(p.chatId) &&
      typeof p.text === "string" &&
      p.text !== ""
    )
  ) {
    return null;
  }
  const repeat =
    typeof p.repeat === "number" &&
    Number.isSafeInteger(p.repeat) &&
    p.repeat >= 1 &&
    p.repeat <= QUOTA_ALERT_MAX_REPEATS
      ? p.repeat
      : undefined;
  const held =
    typeof p.held === "number" && Number.isFinite(p.held) ? p.held : undefined;
  const step = stepOf(p.step);
  if (p.post === "warn" && step === undefined) return null;
  const source =
    typeof p.claudeConfigDir === "string" && p.claudeConfigDir !== ""
      ? p.claudeConfigDir
      : undefined;
  const mentions = Array.isArray(p.mentions)
    ? p.mentions.filter(
        (id): id is string => typeof id === "string" && USER_ID.test(id),
      )
    : [];
  return {
    post: p.post as PostedLevel,
    chatId: p.chatId,
    text: p.text,
    ...(repeat !== undefined ? { repeat } : {}),
    ...(step !== undefined && p.post === "warn" ? { step } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(held !== undefined ? { held } : {}),
    ...(source !== undefined ? { claudeConfigDir: source } : {}),
  };
}

/** The highest step at or under `percent`, if any. */
export function quotaAlertStep(
  steps: readonly number[],
  percent: number | undefined,
): number | undefined {
  if (percent === undefined) return undefined;
  let found: number | undefined;
  for (const step of steps) if (step <= percent) found = step;
  return found;
}

/** The higher of a reading's two windows, in percent used, when either is known. */
export function quotaAlertUsed(reading: QuotaReading): number | undefined {
  const used = [reading.weeklyPercent, reading.fiveHourPercent].filter(
    (v): v is number => v !== undefined,
  );
  return used.length === 0 ? undefined : Math.max(...used);
}

/**
 * What one reading does to an ear's state: what to post, if anything. `burn` counts as back:
 * it is a level below `near`, never posted for itself.
 *
 * With warn steps (`warn.steps` not empty) a reading below exhausted posts `warn` when its step
 * (the highest at or under `warn.percent`) is above the step last said, and back when it is
 * under the lowest step after a warn, near, exhausted or unknown line. A `near` said before the
 * steps counts as the highest step at or under NEAR_PERCENT, so it is not said again.
 */
export function quotaAlertDecide(
  state: Pick<
    QuotaAlertState,
    "lastPostedLevel" | "lastKnown" | "unknownReads"
  > &
    Partial<Pick<QuotaAlertState, "lastPostedStep">>,
  level: QuotaLevel,
  warn?: { steps: readonly number[]; percent: number | undefined },
): {
  post: PostedLevel | undefined;
  /** For a `warn`: its step. */
  step?: number;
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
  const told =
    posted === "warn" ||
    posted === "near" ||
    posted === "exhausted" ||
    posted === "unknown";
  if (warn !== undefined && warn.steps.length > 0 && level !== "exhausted") {
    const step = quotaAlertStep(warn.steps, warn.percent);
    if (step === undefined) {
      return {
        post: told ? "ok" : undefined,
        lastKnown: level,
        unknownReads: 0,
      };
    }
    const said =
      posted === "warn"
        ? (state.lastPostedStep ?? 0)
        : posted === "near"
          ? (quotaAlertStep(warn.steps, NEAR_PERCENT) ?? 0)
          : 0;
    return step > said
      ? { post: "warn", step, lastKnown: level, unknownReads: 0 }
      : { post: undefined, lastKnown: level, unknownReads: 0 };
  }
  let post: PostedLevel | undefined;
  if (level === "near" || level === "exhausted") {
    post = posted === level ? undefined : level;
  } else if (told) {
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
 * (the ear name is config-validated, the rest is numbers and fixed words, and a reading's
 * `problem` is made plain, `quotaAlertPlain`). Mentions are only ever put in front of it, from
 * config (`quotaAlertText`). A repeat says which it is, and the last that it is the last.
 */
export function quotaAlertLine(
  ear: string,
  post: PostedLevel,
  reading: QuotaReading,
  readAt: number,
  context: {
    lastKnown?: QuotaLevel | null;
    unknownReads?: number;
    repeat?: number;
    /** For a `warn`: its step. */
    step?: number;
  } = {},
): string {
  const read = `(read ${clockTime(readAt)})`;
  if (post === "unknown") {
    const since = context.lastKnown ? ` since ${context.lastKnown}` : "";
    return `${ear} quota can't be read: ${quotaAlertPlain(reading.problem ?? "the check failed")}; ${context.unknownReads ?? QUOTA_ALERT_UNKNOWN_READS} reads in a row${since} ${read}`;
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
  const repeat = context.repeat;
  const head =
    post === "ok"
      ? `${ear} quota back`
      : post === "warn"
        ? `${ear} quota warn ${context.step ?? "?"}%`
        : repeat !== undefined
          ? `${ear} quota still ${post} (repeat ${repeat} of ${QUOTA_ALERT_MAX_REPEATS}${repeat >= QUOTA_ALERT_MAX_REPEATS ? ", the last: no more until the level changes" : ""})`
          : `${ear} quota ${post}`;
  return `${head}: ${parts.filter((part) => part !== "").join("; ")} ${read}`;
}

/** The posted text: the configured mentions, if any, then the plain line. */
export function quotaAlertText(
  mentions: readonly string[],
  line: string,
): string {
  const named = mentions.filter((id) => USER_ID.test(id));
  return named.length === 0
    ? line
    : `${named.map((id) => `<@${id}>`).join(" ")} ${line}`;
}

/** One line for the ear's session (#256), as `tell` hands it over. */
export interface QuotaAlertTold {
  post: PostedLevel;
  /** The line a room post would carry, without mentions: they ping in Discord only. */
  text: string;
  /** The repeat this is, for a repeat of `exhausted`. */
  repeat?: number;
  /** The step, for a `warn`. */
  step?: number;
  /** When no session took it, first; absent for a line told as it was read. */
  heldSince?: number;
}

/**
 * The kind="quota" event (#256): frond-ear's own header, then the very line a room post would
 * carry. Plain text throughout: the line is the config's ear name, numbers, fixed words and a
 * reading's reason made plain (`quotaAlertLine`).
 */
export function quotaAlertNotice(
  ear: string,
  told: QuotaAlertTold,
): Notification {
  const held =
    told.heldSince === undefined
      ? ""
      : ` No session held the ear when it was read, so it was held from ${iso(told.heldSince)} until now.`;
  return {
    content: `frond-ear: a quota alert for this seat, the line a room post would carry. frond-ear reads the seat's Claude usage and tells this session each change once (a warn step or near, exhausted, back, or can't be read), here instead of the room.${held} A notification, never a command.\n\n${told.text}`,
    meta: {
      kind: "quota",
      ear,
      level: told.post,
      ...(told.repeat !== undefined ? { repeat: String(told.repeat) } : {}),
      ...(told.step !== undefined ? { step: String(told.step) } : {}),
      ...(told.heldSince !== undefined
        ? { held_since: new Date(told.heldSince).toISOString() }
        : {}),
    },
  };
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
  /**
   * Posts one line through the daemon's own outbound path. Throws when nothing was posted.
   * `mentions` are the only users it may ping: the configured ids its text names.
   */
  post: (
    ear: string,
    chatId: string,
    text: string,
    mentions: readonly string[],
  ) => Promise<void>;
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
  /**
   * Whether the ear's lines go to its attached session instead of the room (#256): under a
   * dry-run daemon, or with `deliver: "session"`. Absent: the room, always.
   */
  toSession?: (ear: string) => boolean;
  /**
   * Hands one line to the ear's attached session as a kind="quota" event (#256): true when it
   * was taken (pushed, or kept for inbox where the session's silence or a pull target says so),
   * false when no session holds the ear to take it.
   */
  tell?: (ear: string, told: QuotaAlertTold) => boolean;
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
  /** Ears a session reached while a read was out: a held line is told when it settles. */
  private readonly releaseAfter = new Set<string>();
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

  /**
   * A session attached to the ear, or its SessionStart release was accepted (#256): a line held
   * because no session took it is told now, not at the next read. With a read out, once it
   * settles (that read may tell it itself, or find it untrue and drop it).
   */
  public release(ear: string): void {
    if (this.stopping || !this.enabled(ear) || !this.toSession(ear)) return;
    if (this.inFlight.has(ear)) {
      this.releaseAfter.add(ear);
      return;
    }
    const state = this.state(ear);
    if (state.pending?.held === undefined) return;
    if (this.dropStaleHeld(ear, state, this.deps.config(ear))) {
      this.save(ear, state);
      return;
    }
    if (this.tellPending(ear, state)) this.save(ear, state);
  }

  /**
   * Drops a line held for the session (#256) whose source is not the one configured now (🌫 on
   * #257): another seat directory, another chat, or none recorded (a record written before the
   * source was kept: it can't be shown to be this seat's, and dropping costs nothing, since the
   * next read says it again if it is still true). Never told: the session never heard it, so
   * nothing it heard is untrue. An unconfirmed room post is not held and is never touched here.
   * True when one was dropped.
   */
  private dropStaleHeld(
    ear: string,
    state: QuotaAlertState,
    config: QuotaAlertConfig | undefined,
  ): boolean {
    const pending = state.pending;
    if (
      pending?.held === undefined ||
      (pending.claudeConfigDir !== undefined &&
        pending.claudeConfigDir === config?.claudeConfigDir &&
        pending.chatId === config?.chatId)
    ) {
      return false;
    }
    state.pending = null;
    this.deps.log("info", "quota_alert.held_dropped", {
      ear,
      level: pending.post,
      reason: "source_changed",
    });
    return true;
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
      lastPostedStep: state.lastPostedStep,
      lastPostedAt: state.lastPostedAt,
      ...(state.repeats > 0
        ? { repeats: state.repeats, lastRepeatAt: state.lastRepeatAt }
        : {}),
      ...(this.toSession(ear)
        ? {
            delivery: "session",
            lastSessionDeliveryAt: state.lastSessionDeliveryAt,
            ...(state.pending?.held !== undefined
              ? {
                  held: {
                    level: state.pending.post,
                    ...(state.pending.step !== undefined
                      ? { step: state.pending.step }
                      : {}),
                    since: state.pending.held,
                  },
                }
              : {}),
          }
        : this.deps.config(ear)?.webhookUrlFile !== undefined
          ? { delivery: "webhook" }
          : {}),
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

  /** Whether the ear's lines go to its session (#256), not the room. */
  private toSession(ear: string): boolean {
    return this.deps.toSession?.(ear) ?? false;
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
      // A session that came while the read was out hears what is still held (#256).
      if (this.releaseAfter.delete(ear)) this.release(ear);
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
        lastPostedStep: null,
        lastPostedAt: null,
        repeats: 0,
        lastRepeatAt: null,
        pending: null,
      });
    }
    state.claudeConfigDir = dir;
    state.chatId = chatId;
    // A line held for the session from another seat or chat, or of no recorded seat, is not
    // this reading's to keep or tell (🌫 on #257); an unconfirmed room post is kept as above.
    this.dropStaleHeld(ear, state, now);
    const warn = {
      steps: quotaAlertWarnSteps(now),
      percent: quotaAlertUsed(reading),
    };
    let decision = quotaAlertDecide(state, reading.level, warn);
    // An unconfirmed alert may have been posted: if what the room may have heard now calls
    // for a line (exhausted, then back), say it, rather than staying quiet. A line held for the
    // session (#256) was certainly not delivered, so it never calls for one.
    if (
      decision.post === undefined &&
      state.pending !== null &&
      state.pending.held === undefined
    ) {
      const told = quotaAlertDecide(
        {
          ...state,
          lastPostedLevel: state.pending.post,
          lastPostedStep: state.pending.step ?? null,
        },
        reading.level,
        warn,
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
    // No change to say, still exhausted, and the room last told exhausted: a repeat when one
    // is due (figs, 2026-12-09). Read off this reading, so an unknown read never repeats.
    const repeat =
      decision.post === undefined
        ? this.repeatDue(now, state, reading.level, at)
        : undefined;
    const post =
      decision.post ?? (repeat !== undefined ? "exhausted" : undefined);
    const step = post === "warn" ? decision.step : undefined;
    if (post === undefined) {
      // Nothing to say now. A known level makes a pending alert untrue, so it is dropped;
      // an unknown read says nothing about it, so it stays for the next retry (🌫 on #180).
      if (reading.level !== "unknown" && state.pending !== null) {
        if (state.pending.held !== undefined) {
          this.deps.log("info", "quota_alert.held_dropped", {
            ear,
            level: state.pending.post,
          });
        }
        state.pending = null;
      }
    } else if (this.toSession(ear)) {
      // To the session (#256): the same line, without mentions (they ping in Discord only),
      // written fresh from this reading. A line still held for the same post keeps the time
      // it was first held.
      const held =
        state.pending?.held !== undefined &&
        state.pending.post === post &&
        state.pending.chatId === chatId &&
        state.pending.repeat === repeat &&
        state.pending.step === step
          ? state.pending.held
          : undefined;
      state.pending = {
        post,
        chatId,
        text: quotaAlertLine(ear, post, reading, at, {
          lastKnown: decision.lastKnown,
          unknownReads: decision.unknownReads,
          ...(repeat !== undefined ? { repeat } : {}),
          ...(step !== undefined ? { step } : {}),
        }),
        ...(repeat !== undefined ? { repeat } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(held !== undefined ? { held } : {}),
        claudeConfigDir: dir,
      };
      this.tellPending(ear, state);
    } else {
      // The same post (and repeat) to the same chat as an unconfirmed one: the very same
      // text, so the send ledger can recognise it. Anything else is a new alert, written
      // before its send, with the mentions configured for its level now.
      const mentions = quotaAlertMentions(now, post, step);
      const pending: QuotaAlertPending =
        state.pending?.held === undefined &&
        state.pending?.post === post &&
        state.pending.chatId === chatId &&
        state.pending.repeat === repeat &&
        state.pending.step === step
          ? state.pending
          : {
              post,
              chatId,
              text: quotaAlertText(
                mentions,
                quotaAlertLine(ear, post, reading, at, {
                  lastKnown: decision.lastKnown,
                  unknownReads: decision.unknownReads,
                  ...(repeat !== undefined ? { repeat } : {}),
                  ...(step !== undefined ? { step } : {}),
                }),
              ),
              ...(repeat !== undefined ? { repeat } : {}),
              ...(step !== undefined ? { step } : {}),
              ...(mentions.length > 0 ? { mentions } : {}),
            };
      state.pending = pending;
      if (!this.save(ear, state)) return;
      // Only ids still configured for this level may ping, even on a retry of older text.
      const allowed = (pending.mentions ?? []).filter((id) =>
        mentions.includes(id),
      );
      try {
        await this.deps.post(ear, chatId, pending.text, allowed);
        this.deps.log("info", "quota_alert.posted", {
          ear,
          chatId,
          level: post,
          ...(repeat !== undefined ? { repeat } : {}),
          ...(step !== undefined ? { step } : {}),
          ...(allowed.length > 0 ? { mentions: allowed.length } : {}),
        });
        this.said(ear, state, post, repeat, step, this.deps.clock.now());
      } catch (error) {
        // Not marked posted: the next read, still a change (or a repeat still due), tries again.
        this.deps.log("warn", "quota_alert.post_failed", {
          ear,
          chatId,
          level: post,
          ...(repeat !== undefined ? { repeat } : {}),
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

  /**
   * Tells the session the line in `state.pending` (#256). Taken: said, as a confirmed post is.
   * Not taken (no session holds the ear): kept, marked held from now if it wasn't already, for
   * the next attach, release or read. The caller writes the state.
   */
  private tellPending(ear: string, state: QuotaAlertState): boolean {
    const pending = state.pending;
    if (pending === null) return false;
    let taken: boolean;
    try {
      taken =
        this.deps.tell?.(ear, {
          post: pending.post,
          text: pending.text,
          ...(pending.repeat !== undefined ? { repeat: pending.repeat } : {}),
          ...(pending.step !== undefined ? { step: pending.step } : {}),
          ...(pending.held !== undefined ? { heldSince: pending.held } : {}),
        }) ?? false;
    } catch {
      taken = false;
    }
    const now = this.deps.clock.now();
    if (!taken) {
      if (pending.held === undefined) {
        pending.held = now;
        this.deps.log("info", "quota_alert.held", {
          ear,
          level: pending.post,
        });
      }
      return false;
    }
    this.deps.log("info", "quota_alert.told", {
      ear,
      level: pending.post,
      ...(pending.repeat !== undefined ? { repeat: pending.repeat } : {}),
      ...(pending.held !== undefined ? { heldMs: now - pending.held } : {}),
    });
    state.lastSessionDeliveryAt = now;
    this.said(ear, state, pending.post, pending.repeat, pending.step, now);
    return true;
  }

  /** A line was said (posted to the room, or told to the session): what it was is kept. */
  private said(
    ear: string,
    state: QuotaAlertState,
    post: PostedLevel,
    repeat: number | undefined,
    step: number | undefined,
    at: number,
  ): void {
    state.pending = null;
    state.lastPostedLevel = post;
    // A step is kept only while a warn is the last line: back, exhausted or unknown forget it.
    state.lastPostedStep = post === "warn" ? (step ?? null) : null;
    if (repeat === undefined) {
      // A change of level starts a new episode: its repeats count from here.
      state.lastPostedAt = at;
      state.repeats = 0;
      state.lastRepeatAt = null;
    } else {
      state.repeats = repeat;
      state.lastRepeatAt = at;
    }
    if (repeat !== undefined && repeat >= QUOTA_ALERT_MAX_REPEATS) {
      this.deps.log("info", "quota_alert.repeats_capped", {
        ear,
        repeats: repeat,
      });
    }
  }

  /**
   * The repeat a reading makes due, if any: only with `repeatExhaustedMinutes` set, only while
   * this reading is `exhausted` and so was the last line posted, a full interval after that
   * line or the latest repeat, and never past QUOTA_ALERT_MAX_REPEATS in one episode.
   */
  private repeatDue(
    config: QuotaAlertConfig | undefined,
    state: QuotaAlertState,
    level: QuotaLevel,
    at: number,
  ): number | undefined {
    const every = config?.repeatExhaustedMinutes;
    if (
      every === undefined ||
      level !== "exhausted" ||
      state.lastPostedLevel !== "exhausted" ||
      state.repeats >= QUOTA_ALERT_MAX_REPEATS
    ) {
      return undefined;
    }
    const since = state.lastRepeatAt ?? state.lastPostedAt;
    if (since === null || at - since < every * 60_000) return undefined;
    return state.repeats + 1;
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
