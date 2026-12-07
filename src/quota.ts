/**
 * Subscription quota for a Claude Code seat (figs, 2026-11-26): "if you can rig quota check to talk to
 * frond-ear … and to send you quota bands". A seat that runs out mid-run goes silent, and silence reads
 * the same as a quiet room. A seat with most of its week unused near a reset is wasting it.
 *
 * The pressure hook (opt-in: FROND_EAR_QUOTA=claude) reads the seat's usage at most once per
 * QUOTA_TTL_MS, from the same endpoint Claude Code's own usage view reads
 * (GET https://api.anthropic.com/api/oauth/usage, with the seat's OAuth access token from
 * $CLAUDE_CONFIG_DIR/.credentials.json). The contract, as narrowed in review (🌫, 🪨, 🌿 on #129): a change of level is said in the session's
 * context, ordinarily once. When hooks run concurrently a line may be said more than once, and a line
 * from an older reading may arrive after a newer one: Claude Code orders concurrent hook output itself,
 * so nothing here can order it. What is guaranteed: the state on disk never goes back to an older
 * reading ("older" by when its request started, bounded by the 2 s fetch timeout), and every line says
 * when its reading was taken, so the latest reading time is the one to believe (to the second). Two
 * readings started in the same second are one race: both lines can be equally true of that moment,
 * the store keeps one of them, and the next change of level after the TTL settles it.
 *
 * The token is only ever sent to api.anthropic.com. It is never printed, logged or stored. The refresh
 * token is never used: refreshing would rotate it under the live session. An expired access token reads
 * as `unknown` until Claude Code renews it.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const QUOTA_URL = "https://api.anthropic.com/api/oauth/usage";
export const QUOTA_TTL_MS = 30 * 60_000;
export const QUOTA_FETCH_TIMEOUT_MS = 2_000;
/** Percent used at which long lanes may hit the wall mid-run. */
export const NEAR_PERCENT = 85;
/** A weekly reset this close … */
export const BURN_DAYS = 2;
/** … with at most this much used: most of the week is going unspent. */
export const BURN_PERCENT = 50;

export type QuotaLevel = "ok" | "burn" | "near" | "exhausted" | "unknown";

/** A usage window: the weekly one or the five-hour one. */
export type QuotaWindow = "weekly" | "five_hour";

export interface QuotaReading {
  level: QuotaLevel;
  weeklyPercent?: number;
  weeklyResetsAt?: string;
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  /**
   * For `near` and `exhausted`: the window(s) at that level, so a reset time can be the one
   * that lifts it (#181). A weekly `locked_reason` counts as the weekly window.
   */
  limitedBy?: QuotaWindow[];
  /** Why the level is unknown: never the token or the response body. */
  problem?: string;
}

export interface QuotaSample {
  /** When the reading was taken (epoch ms). */
  at: number;
  reading: QuotaReading;
}

const percent = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** The level of one usage response, read defensively: unknown shapes give `unknown`, never a throw. */
export function quotaReading(body: unknown, now: number): QuotaReading {
  if (!body || typeof body !== "object") {
    return { level: "unknown", problem: "unreadable usage response" };
  }
  const b = body as Record<string, unknown>;
  const weekly = (b.seven_day ?? undefined) as
    | Record<string, unknown>
    | undefined;
  const fiveHour = (b.five_hour ?? undefined) as
    | Record<string, unknown>
    | undefined;
  const weeklyPercent = percent(weekly?.utilization);
  const fiveHourPercent = percent(fiveHour?.utilization);
  const resets =
    typeof weekly?.resets_at === "string" ? weekly.resets_at : undefined;
  const fiveHourResets =
    typeof fiveHour?.resets_at === "string" ? fiveHour.resets_at : undefined;
  const out: QuotaReading = {
    level: "ok",
    ...(weeklyPercent !== undefined ? { weeklyPercent } : {}),
    ...(resets ? { weeklyResetsAt: resets } : {}),
    ...(fiveHourPercent !== undefined ? { fiveHourPercent } : {}),
    ...(fiveHourResets ? { fiveHourResetsAt: fiveHourResets } : {}),
  };
  const used = [weeklyPercent, fiveHourPercent].filter(
    (v): v is number => v !== undefined,
  );
  if (used.length === 0) {
    return { level: "unknown", problem: "no usage window in the response" };
  }
  const locked =
    typeof weekly?.locked_reason === "string" &&
    weekly.locked_reason.length > 0;
  const at = (floor: number): QuotaWindow[] => [
    ...((weeklyPercent ?? -1) >= floor ? (["weekly"] as const) : []),
    ...((fiveHourPercent ?? -1) >= floor ? (["five_hour"] as const) : []),
  ];
  if (locked || used.some((v) => v >= 100)) {
    out.level = "exhausted";
    const full = at(100);
    out.limitedBy =
      locked && !full.includes("weekly") ? ["weekly", ...full] : full;
  } else if (used.some((v) => v >= NEAR_PERCENT)) {
    out.level = "near";
    out.limitedBy = at(NEAR_PERCENT);
  } else if (weeklyPercent !== undefined && resets) {
    const days = (Date.parse(resets) - now) / 86_400_000;
    if (
      Number.isFinite(days) &&
      days <= BURN_DAYS &&
      weeklyPercent <= BURN_PERCENT
    ) {
      out.level = "burn";
    }
  }
  return out;
}

/** The numbers alone: what `frond-ear quota` prints, and the head of the hook's line. */
export function quotaSummary(reading: QuotaReading, now: number): string {
  const bits: string[] = [];
  if (reading.weeklyPercent !== undefined) {
    let weekly = `weekly ${reading.weeklyPercent}% used`;
    if (reading.weeklyResetsAt) {
      const days = (Date.parse(reading.weeklyResetsAt) - now) / 86_400_000;
      weekly += `, resets ${reading.weeklyResetsAt.slice(0, 16)}Z`;
      if (Number.isFinite(days)) weekly += ` (${days.toFixed(1)} d)`;
    }
    bits.push(weekly);
  }
  if (reading.fiveHourPercent !== undefined) {
    bits.push(`5-hour ${reading.fiveHourPercent}%`);
  }
  return bits.join("; ");
}

/** The line said in the session's context on a change of level. */
export function quotaLine(
  reading: QuotaReading,
  now: number,
  readAt?: number,
): string {
  const summary = quotaSummary(reading, now);
  const what: Record<QuotaLevel, string> = {
    ok: "back to ok.",
    burn: "burn: the reset is close and most of the week is unused. Spend it on something you want.",
    near: "near a limit: a long lane may stop mid-run. Push your work and leave a letter.",
    exhausted:
      "exhausted: no turns until the reset. Push what you have and leave a letter.",
    unknown: `unknown (${reading.problem ?? "the check failed"}). It is retried every 30 min.`,
  };
  // Each line says when its reading was taken (🌫 on #129): two hooks racing can deliver lines out of
  // order, and no lock can order them in the session's context, so the reading time is the order.
  const at =
    readAt !== undefined && Number.isFinite(readAt)
      ? ` (read ${new Date(readAt).toISOString().slice(11, 19)}Z)`
      : "";
  return `frond-ear quota${at}: ${summary ? `${summary}; ` : ""}${what[reading.level]}`;
}

/**
 * Whether a level is said now to a session that last heard `said`. A first reading says nothing when it
 * is ok; after that, every change of level is said once.
 */
export function quotaStep(
  level: QuotaLevel,
  said: QuotaLevel | undefined,
): boolean {
  return level !== said && !(said === undefined && level === "ok");
}

export function quotaConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/**
 * Where a Claude config's quota state lives: one directory per config, holding one file per reading
 * (`r-<at>-<pid>.json`) and one per session's last-said level (`a-<session>.json`). Nothing is ever
 * rewritten in place, so concurrent hooks can't lose each other's writes (🌫, 🪨 on #129): an older
 * reading can't replace a newer one, because the newest file by `at` wins, and each session writes
 * only its own announcement.
 */
export function quotaDir(env: NodeJS.ProcessEnv): string {
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const key = createHash("sha256")
    .update(quotaConfigDir(env))
    .digest("hex")
    .slice(0, 16);
  return join(stateHome, "frond-ear", "quota", key);
}

/** Readings kept per config (the newest by `at`); older files are pruned. */
export const KEEP_READINGS = 4;
/** A session's announcement file older than this is pruned. */
export const SESSION_TTL_MS = 7 * 86_400_000;

const READING = /^r-(\d+)-\d+\.json$/u;

function writeAtomic(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, file);
}

/** The newest readable reading, by when it was taken. */
export function latestSample(dir: string): QuotaSample | undefined {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const byAt = names
    .map((name) => ({ name, at: Number(READING.exec(name)?.[1]) }))
    .filter((f) => Number.isFinite(f.at))
    .sort((x, y) => y.at - x.at);
  for (const f of byAt) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(dir, f.name), "utf8"),
      ) as QuotaSample;
      if (
        typeof parsed.at === "number" &&
        typeof parsed.reading?.level === "string"
      ) {
        return parsed;
      }
    } catch {
      // Pruned or torn under us: try the next one.
    }
  }
  return undefined;
}

export function saveSample(dir: string, sample: QuotaSample): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, `r-${sample.at}-${process.pid}.json`), sample);
  try {
    const old = readdirSync(dir)
      .map((name) => ({ name, at: Number(READING.exec(name)?.[1]) }))
      .filter((f) => Number.isFinite(f.at))
      .sort((x, y) => y.at - x.at)
      .slice(KEEP_READINGS);
    for (const f of old) rmSync(join(dir, f.name), { force: true });
  } catch {
    // Pruning is housekeeping only.
  }
}

function sessionPrefix(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "_";
  return `a-${safe}~`;
}

/**
 * A session's announcements are files too, one per write (`a-<session>~<at>-<pid>-<nonce>.json`), so two
 * hooks of the same session racing (🪨 on #129) can't replace each other's newer level: the newest by
 * `at`, then by name, is what the session last heard.
 */
function announcements(dir: string, sessionId: string): string[] {
  const prefix = sessionPrefix(sessionId);
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .map((name) => ({
        name,
        at: Number(name.slice(prefix.length).split("-")[0]),
      }))
      .filter((f) => Number.isFinite(f.at))
      .sort(
        (x, y) =>
          y.at - x.at || (y.name < x.name ? -1 : y.name > x.name ? 1 : 0),
      )
      .map((f) => f.name);
  } catch {
    return [];
  }
}

export function loadAnnounced(
  dir: string,
  sessionId: string,
): QuotaLevel | undefined {
  for (const name of announcements(dir, sessionId)) {
    try {
      const level = (
        JSON.parse(readFileSync(join(dir, name), "utf8")) as { level?: unknown }
      ).level;
      if (typeof level === "string") return level as QuotaLevel;
    } catch {
      // Pruned under us: the next one.
    }
  }
  return undefined;
}

/**
 * Record that this session heard `level`. Returns whether this write is now the session's newest. A
 * hook says the line only then, so a change is said once in the ordinary case. Concurrent hooks can
 * each see themselves newest and each say it: duplicates are possible, and so is an older line arriving
 * last (the module header has the contract).
 */
export function saveAnnounced(
  dir: string,
  sessionId: string,
  level: QuotaLevel,
  now: number,
): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${sessionPrefix(sessionId)}${now}-${process.pid}-${Math.random().toString(36).slice(2, 10)}.json`;
  writeAtomic(join(dir, name), { level, at: now });
  const mine = announcements(dir, sessionId);
  const newest = mine[0] === name;
  try {
    for (const old of mine.slice(2)) rmSync(join(dir, old), { force: true });
    for (const file of readdirSync(dir)) {
      if (!file.startsWith("a-") || !file.endsWith(".json")) continue;
      const path = join(dir, file);
      if (now - statSync(path).mtimeMs > SESSION_TTL_MS)
        rmSync(path, { force: true });
    }
  } catch {
    // Pruning is housekeeping only.
  }
  return newest;
}

export type QuotaFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One usage read. Never throws: every failure is an `unknown` reading with a short reason. */
export async function readQuota(
  env: NodeJS.ProcessEnv,
  now: number,
  fetchImpl: QuotaFetch = fetch,
): Promise<QuotaReading> {
  let token: string;
  try {
    const credentials = JSON.parse(
      readFileSync(join(quotaConfigDir(env), ".credentials.json"), "utf8"),
    ) as { claudeAiOauth?: { accessToken?: unknown } };
    const value = credentials.claudeAiOauth?.accessToken;
    if (typeof value !== "string" || value === "") {
      return { level: "unknown", problem: "no OAuth access token" };
    }
    token = value;
  } catch {
    return { level: "unknown", problem: "no readable .credentials.json" };
  }
  return readUsage(token, now, fetchImpl);
}

/**
 * One usage read for a stored account (#181): a credentials file a seat may move to, not the
 * one it runs on. The same rules as `readQuota`, stricter:
 *
 * - the file is opened without following a symlink (O_NOFOLLOW), and everything after is
 *   checked on that one open descriptor, then read from it: no check-then-read race;
 * - it must be a regular file owned by the daemon's user, unreadable by group and others;
 * - it must not be the seat's live `.credentials.json` under another name (a symlinked
 *   directory, a hard link): its device and inode are compared with the live file's, and when
 *   the live file can't be compared the stored one is not read (🩸 on #182);
 * - an access token past its `expiresAt` is not sent at all.
 *
 * Nothing is ever refreshed: an expired or revoked account reads `unknown` until a person logs
 * it in again. Never throws, and no reason names a file.
 */
export async function readAccountQuota(
  credentialsFile: string,
  liveCredentialsFile: string,
  now: number,
  fetchImpl: QuotaFetch = fetch,
): Promise<QuotaReading> {
  let token: string;
  let fd: number;
  try {
    fd = openSync(
      credentialsFile,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    return {
      level: "unknown",
      problem:
        (error as NodeJS.ErrnoException).code === "ELOOP"
          ? "credentials file is a symlink"
          : "no readable credentials file",
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        level: "unknown",
        problem: "credentials file is not a regular file",
      };
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return {
        level: "unknown",
        problem: "credentials file is not owned by the daemon's user",
      };
    }
    if ((stat.mode & 0o077) !== 0) {
      return {
        level: "unknown",
        problem: "credentials file is readable by group or others (not 0600)",
      };
    }
    let live: { dev: number; ino: number } | undefined;
    try {
      live = statSync(liveCredentialsFile);
    } catch (error) {
      // No live file: nothing to be an alias of. Anything else: can't tell, so not read.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          level: "unknown",
          problem: "the seat's live credentials can't be compared with it",
        };
      }
    }
    if (live !== undefined && live.dev === stat.dev && live.ino === stat.ino) {
      return {
        level: "unknown",
        problem: "credentials file is the seat's live credentials file",
      };
    }
    const credentials = JSON.parse(readFileSync(fd, "utf8")) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const value = credentials.claudeAiOauth?.accessToken;
    if (typeof value !== "string" || value === "") {
      return { level: "unknown", problem: "no OAuth access token" };
    }
    const expiresAt = credentials.claudeAiOauth?.expiresAt;
    if (typeof expiresAt === "number" && expiresAt <= now) {
      return {
        level: "unknown",
        problem: "stored access token expired; frond-ear never refreshes it",
      };
    }
    token = value;
  } catch {
    return { level: "unknown", problem: "no readable credentials file" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed: nothing to do.
    }
  }
  // No Claude Code runs on a stored account to renew it: say so, not that it will be renewed.
  return readUsage(token, now, fetchImpl, "stored");
}

/**
 * One usage read with a live token the caller already holds in memory, read from a descriptor
 * it checked (the swap's verify step, #181 §4): the same request and rules as `readQuota`.
 * Never throws; the token goes only to QUOTA_URL.
 */
export function readUsageWithToken(
  token: string,
  now: number,
  fetchImpl: QuotaFetch,
): Promise<QuotaReading> {
  return readUsage(token, now, fetchImpl, "live");
}

/** The OAuth profile endpoint Claude Code itself reads at start (#181 §8 q3). */
export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/**
 * Whose account a token is (#181 §8 q3): `match` when the profile's `account.uuid` is `uuid`,
 * `mismatch` when it names another, `refused` on HTTP 401, `unnamed` when a successful answer
 * names no account (a definite answer, not a failed read), `unknown` on anything else (another
 * status, an error, a timeout, a body that isn't JSON). Only
 * that one field is looked at, compared, and dropped: the email, names and the rest of the
 * response are never read into anything kept. The token goes only to PROFILE_URL. Never throws.
 */
export async function readProfileMatches(
  token: string,
  uuid: string,
  fetchImpl: QuotaFetch,
): Promise<"match" | "mismatch" | "refused" | "unnamed" | "unknown"> {
  try {
    const response = await fetchImpl(PROFILE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "frond-ear-quota",
      },
      signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
    });
    if (response.status === 401) return "refused";
    if (!response.ok) return "unknown";
    const body = (await response.json()) as unknown;
    const account =
      body && typeof body === "object"
        ? (body as { account?: unknown }).account
        : undefined;
    const found =
      account && typeof account === "object"
        ? (account as { uuid?: unknown }).uuid
        : undefined;
    if (typeof found !== "string" || found === "") return "unnamed";
    return found.toLowerCase() === uuid.toLowerCase() ? "match" : "mismatch";
  } catch {
    return "unknown";
  }
}

/** A live token the usage endpoint refused (HTTP 401): its reading's `problem`, exactly. */
export const LIVE_TOKEN_REFUSED =
  "access token expired; Claude Code renews it on its next request";

/** The request itself: the token goes only to QUOTA_URL, and never into a reason. */
async function readUsage(
  token: string,
  now: number,
  fetchImpl: QuotaFetch,
  source: "live" | "stored" = "live",
): Promise<QuotaReading> {
  try {
    const response = await fetchImpl(QUOTA_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "frond-ear-quota",
      },
      signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
    });
    if (response.status === 401) {
      return {
        level: "unknown",
        problem:
          source === "live"
            ? LIVE_TOKEN_REFUSED
            : "stored access token refused (HTTP 401); frond-ear never refreshes it",
      };
    }
    if (!response.ok) {
      return { level: "unknown", problem: `HTTP ${response.status}` };
    }
    return quotaReading(await response.json(), now);
  } catch {
    return { level: "unknown", problem: "usage request failed or timed out" };
  }
}

/**
 * The pressure hook's quota notice, if one is due: reads (at most once per QUOTA_TTL_MS), keeps
 * the cache, and returns the line to add, or undefined. Opt-in by FROND_EAR_QUOTA=claude; never
 * throws.
 */
export async function quotaNotice(
  env: NodeJS.ProcessEnv,
  now: number,
  fetchImpl: QuotaFetch = fetch,
  sessionId = "",
): Promise<string | undefined> {
  if (env.FROND_EAR_QUOTA !== "claude") return undefined;
  try {
    const dir = quotaDir(env);
    let sample = latestSample(dir);
    if (!sample || now - sample.at >= QUOTA_TTL_MS || now < sample.at) {
      saveSample(dir, {
        at: now,
        reading: await readQuota(env, now, fetchImpl),
      });
      // Another hook may have saved a newer reading meanwhile: the newest by `at` is the one used.
      sample = latestSample(dir);
    }
    if (!sample) return undefined;
    const level = sample.reading.level;
    const said = loadAnnounced(dir, sessionId);
    if (level === said) return undefined;
    const newest = saveAnnounced(dir, sessionId, level, now);
    return newest && quotaStep(level, said)
      ? quotaLine(sample.reading, now, sample.at)
      : undefined;
  } catch {
    return undefined;
  }
}
