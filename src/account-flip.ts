/**
 * Account flip, dry run (#181, first slice): a Claude Code seat that exhausts its subscription is
 * moved to another account by hand, or by the swap (`src/account-swap.ts`, second slice) where
 * an ear turns it on. This part only decides and says what it would do: when the quota alert reads
 * the account the seat is on at the configured level, and the next stored account in order reads
 * not exhausted, the room hears one line, "would flip <ear> to account <label>; <label> resets
 * <time>". When every account reads exhausted, it hears that, once, and nothing else.
 *
 * - Config, per ear: `accounts = [{ label, credentialsFile, accountUuid }]` in order, and
 *   `accountFlip = { enabled, dryRun, on }`. It rides on the quota alert: no usage read of its
 *   own for the account in use, the same chat, the same post path.
 * - The account in use is established, never assumed (🩸 on #182): it is the configured account
 *   whose `accountUuid` is the `oauthAccount.accountUuid` in the seat's own
 *   `<claudeConfigDir>/.claude.json`, the file Claude Code keeps its login in when
 *   CLAUDE_CONFIG_DIR is set. Only that one field is taken from the file. When it can't be read,
 *   or names none of the accounts, nothing is posted, and ear_status says why.
 * - The others are tried in config order after the one in use, wrapping round.
 * - The other accounts are read with their own credentials file (`readAccountQuota`): usage
 *   endpoint only, token never stored, never refreshed; a missing, loose, expired or refused file
 *   reads `unknown` and is skipped for the one after it. At most one read per account per
 *   ACCOUNT_FLIP_READ_MS, and only while the account in use reads at the trigger level.
 * - Only labels are ever said, logged, stored or shown. A credentials file's path appears in
 *   nothing but the config; its token appears in nothing but the request.
 *
 * Nothing here stops a process, writes a credentials file or resumes a session: with the swap on,
 * a flip decision is only handed to the daemon (`flip`), which arms the swap with it.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { refuseUnknownKeys } from "./config-keys.ts";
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
  /**
   * The account's `oauthAccount.accountUuid` (not a secret), lower case: how the account in use
   * is recognised. Required on every account when the flip is enabled.
   */
  accountUuid: string | null;
}

export type AccountFlipOn = "exhausted" | "near";

/**
 * `accountFlip.swap` (#181, second slice): moving the seat's live login to the target at a
 * seam (`src/account-swap.ts`), driven by the daemon. Off by default, per ear.
 */
export interface SwapConfig {
  enabled: boolean;
  /**
   * A 0700 directory, outside every checkout, beside the stored accounts: the outgoing live
   * `.credentials.json` is copied here before it is replaced. Config only, never shown.
   */
  backupDir: string | null;
  /**
   * The seat's rez hold dir: `${SEAT_REZ_DISABLED}.d`. While it holds a regular non-dot file the
   * seat's resume path does not relaunch (frond-fleet >= 0.2.30). The swap writes and removes only
   * its own file there, `frond-ear-swap.<ear>`; it never touches the plain hold file.
   */
  rezHoldDir: string | null;
  /**
   * The seat's own `seat-rez.sh`: the swap asks it `--is-held` (frond-fleet >= 0.2.30) instead of
   * assuming what rez reads. An older one answers with a usage error, and the swap refuses.
   */
  rezScript: string | null;
  /**
   * The Claude Code versions the swap's resume and relabel (#181 §8 q3) were proved on, as
   * `x.y.z`. The swap refuses to arm on a seat running any other version. Empty by default: no
   * version is proved until the attended trial (§7.3) names one.
   */
  provedVersions: string[];
  /** How long, after the rez hold is released, the pinned session may take to come back. */
  resumeMs: number;
  /**
   * While a written swap is parked because a hold not the swap's keeps the seat down
   * (`held_elsewhere`), how often the seat's rez is asked again. A person's hold lasts minutes
   * or hours, so slower than the resume wait's own poll.
   */
  heldPollMs: number;
}

export const SWAP_RESUME_MS = {
  default: 15 * 60_000,
  min: 60_000,
  max: 60 * 60_000,
};

export const SWAP_HELD_POLL_MS = {
  default: 60_000,
  min: 5_000,
  max: 60 * 60_000,
};

export const SWAP_OFF: SwapConfig = {
  enabled: false,
  backupDir: null,
  rezHoldDir: null,
  rezScript: null,
  provedVersions: [],
  resumeMs: SWAP_RESUME_MS.default,
  heldPollMs: SWAP_HELD_POLL_MS.default,
};

/**
 * Whether this build lets a config turn the swap on. The daemon drives `AccountSwap` (#181):
 * armed on the dry run's flip decision, its seam the holder's Stop hook, its resume the
 * SessionStart hook and a poll, `recover` at start. Every other check above still refuses a
 * swap config that lacks a piece; off by default per ear.
 */
export const SWAP_WIRED = true;

/** An ear's `accountFlip` config. Without `swap`, only ever a dry run. */
export interface AccountFlipConfig {
  enabled: boolean;
  dryRun: boolean;
  /** The level of the account in use that triggers: `exhausted`, or `near` (and exhausted). */
  on: AccountFlipOn;
  swap: SwapConfig;
}

export const ACCOUNT_FLIP_OFF: AccountFlipConfig = {
  enabled: false,
  dryRun: true,
  on: "exhausted",
  swap: SWAP_OFF,
};

const FLIP_KEYS = ["enabled", "dryRun", "on", "swap"];
const SWAP_KEYS = [
  "enabled",
  "backupDir",
  "rezHoldDir",
  "rezScript",
  "provedVersions",
  "resumeMs",
  "heldPollMs",
];
/** A Claude Code version as the swap pins it. */
export const CLAUDE_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/u;
const ACCOUNT_KEYS = ["label", "credentialsFile", "accountUuid"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A path's real path, or undefined when it doesn't resolve (yet). */
function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}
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
  const liveReal = live === null ? undefined : real(live);
  const labels = new Set<string>();
  const files = new Set<string>();
  const uuids = new Set<string>();
  return value.map((entry: unknown, index) => {
    const at = `ears.${name}.accounts[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${at} must be an object { label, credentialsFile }`);
    }
    const fields = entry as Record<string, unknown>;
    refuseUnknownKeys(fields, at, ACCOUNT_KEYS);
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
    if (
      live !== null &&
      (file === live || (liveReal !== undefined && real(file) === liveReal))
    ) {
      // A symlink to the live file is the live file (🩸 on #182). The read checks again, by
      // device and inode, since either path can change after load.
      throw new Error(
        `${at}.credentialsFile (${label}) is the seat's live .credentials.json: name a stored copy, which a flip copies in`,
      );
    }
    const uuid = fields.accountUuid ?? null;
    if (uuid !== null && (typeof uuid !== "string" || !UUID.test(uuid))) {
      throw new Error(
        `${at}.accountUuid (${label}) must be a UUID (the account's oauthAccount.accountUuid)`,
      );
    }
    const accountUuid = uuid === null ? null : uuid.toLowerCase();
    if (accountUuid !== null) {
      if (uuids.has(accountUuid)) {
        throw new Error(
          `${at}.accountUuid (${label}) is another account's too`,
        );
      }
      uuids.add(accountUuid);
    }
    return { label, credentialsFile: file, accountUuid };
  });
}

/** Whether `child` is `parent` or below it, by spelling (both absolute, no `..`). */
function within(child: string, parent: string): boolean {
  const p = parent.replace(/\/+$/u, "");
  const c = child.replace(/\/+$/u, "");
  return c === p || c.startsWith(`${p}/`);
}

/** The rez hold dir is the hold file's name with `.d`: the plain file is that, without it. */
/**
 * Absolute, with no `.` or `..` segment, no repeated or trailing slash: the one spelling rez and
 * the swap both use (a symlink in it is refused where the swap acts, since it can't be seen
 * here).
 */
export function canonicalPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    path !== "/" &&
    !path.endsWith("/") &&
    !path.includes("//") &&
    path
      .split("/")
      .slice(1)
      .every((part) => part !== "." && part !== "..") &&
    !/[\u0000-\u001f\u007f]/u.test(path)
  );
}

function holdDir(dir: string | null, name: string): string | null {
  if (dir === null) return null;
  const trimmed = dir;
  if (!trimmed.endsWith(".d") || trimmed.length <= "/.d".length) {
    throw new Error(
      `ears.${name}.accountFlip.swap.rezHoldDir must be the seat's SEAT_REZ_DISABLED path with .d appended`,
    );
  }
  return trimmed;
}

/**
 * Whether `dir` is Claude Code's default `~/.claude`, by real path (a symlink alias is the same
 * dir). False when `~/.claude` doesn't exist (ENOENT): the seat's dir can't be it. Undefined when
 * the seat's dir can't be resolved, or `~/.claude` fails any other way: the caller refuses then.
 */
export function sameAsDefaultConfigDir(
  dir: string,
  home: string = homedir(),
): boolean | undefined {
  let seat: string;
  try {
    seat = realpathSync(dir);
  } catch {
    return undefined;
  }
  let fallback: string;
  try {
    fallback = realpathSync(join(home, ".claude"));
  } catch (error) {
    // No ~/.claude at all: the seat's dir can't be it. Any other error can't tell.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? false
      : undefined;
  }
  return seat === fallback;
}

/** `ears.<ear>.accountFlip.swap`: its shape only. Errors never name a path. */
function parseSwap(value: unknown, name: string): SwapConfig {
  if (value === undefined) return { ...SWAP_OFF };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ears.${name}.accountFlip.swap must be an object`);
  }
  const fields = value as Record<string, unknown>;
  refuseUnknownKeys(fields, `ears.${name}.accountFlip.swap`, SWAP_KEYS);
  const enabled = fields.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error(
      `ears.${name}.accountFlip.swap.enabled must be true or false`,
    );
  }
  const path = (
    key: "backupDir" | "rezHoldDir" | "rezScript",
    what: string,
  ) => {
    const raw = fields[key] ?? null;
    if (raw !== null && !absoluteFile(raw)) {
      throw new Error(
        `ears.${name}.accountFlip.swap.${key} must be an absolute ${what} path (no .., no control characters)`,
      );
    }
    return raw as string | null;
  };
  const canonical = (key: "rezHoldDir") => {
    const raw = fields[key] ?? null;
    if (raw !== null && (typeof raw !== "string" || !canonicalPath(raw))) {
      throw new Error(
        `ears.${name}.accountFlip.swap.${key} must be a canonical absolute path (no ., .., repeated or trailing slashes), spelled as SEAT_REZ_DISABLED is with .d appended`,
      );
    }
    return raw as string | null;
  };
  const versions = fields.provedVersions ?? [];
  if (
    !Array.isArray(versions) ||
    versions.length > 32 ||
    !versions.every((v) => typeof v === "string" && CLAUDE_VERSION.test(v))
  ) {
    throw new Error(
      `ears.${name}.accountFlip.swap.provedVersions must be a list of Claude Code versions (x.y.z), at most 32`,
    );
  }
  const resumeMs = fields.resumeMs ?? SWAP_RESUME_MS.default;
  if (
    typeof resumeMs !== "number" ||
    !Number.isSafeInteger(resumeMs) ||
    resumeMs < SWAP_RESUME_MS.min ||
    resumeMs > SWAP_RESUME_MS.max
  ) {
    throw new Error(
      `ears.${name}.accountFlip.swap.resumeMs must be whole milliseconds from ${SWAP_RESUME_MS.min} to ${SWAP_RESUME_MS.max}`,
    );
  }
  const heldPollMs = fields.heldPollMs ?? SWAP_HELD_POLL_MS.default;
  if (
    typeof heldPollMs !== "number" ||
    !Number.isSafeInteger(heldPollMs) ||
    heldPollMs < SWAP_HELD_POLL_MS.min ||
    heldPollMs > SWAP_HELD_POLL_MS.max
  ) {
    throw new Error(
      `ears.${name}.accountFlip.swap.heldPollMs must be whole milliseconds from ${SWAP_HELD_POLL_MS.min} to ${SWAP_HELD_POLL_MS.max}`,
    );
  }
  return {
    enabled,
    backupDir: path("backupDir", "directory"),
    rezHoldDir: holdDir(canonical("rezHoldDir"), name),
    rezScript: path("rezScript", "file"),
    provedVersions: [...new Set(versions as string[])],
    resumeMs,
    heldPollMs,
  };
}

/** `ears.<ear>.accountFlip`, validated against the ear's target, accounts and quota alert. */
export function parseAccountFlip(
  value: unknown,
  name: string,
  ear: {
    target: string;
    accounts: AccountConfig[];
    quotaAlertEnabled: boolean;
    /** The quota alert's seat directory: the swap's backups and hold stay out of it. */
    claudeConfigDir?: string | null;
    /** `compaction.tmuxTarget`: the swap reads the seam in that pane. */
    tmuxTarget?: string | null;
  },
): AccountFlipConfig {
  if (value === undefined) return structuredClone(ACCOUNT_FLIP_OFF);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ears.${name}.accountFlip must be an object`);
  }
  const fields = value as Record<string, unknown>;
  refuseUnknownKeys(fields, `ears.${name}.accountFlip`, FLIP_KEYS);
  const enabled = fields.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error(`ears.${name}.accountFlip.enabled must be true or false`);
  }
  const dryRun = fields.dryRun ?? true;
  if (typeof dryRun !== "boolean") {
    throw new Error(`ears.${name}.accountFlip.dryRun must be true or false`);
  }
  const on = fields.on ?? "exhausted";
  if (on !== "exhausted" && on !== "near") {
    throw new Error(`ears.${name}.accountFlip.on must be exhausted or near`);
  }
  const swap = parseSwap(fields.swap, name);
  if (!dryRun && !swap.enabled) {
    throw new Error(
      `ears.${name}.accountFlip.dryRun must be true unless accountFlip.swap is enabled: without the swap there is only the dry run`,
    );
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
    const missing = ear.accounts.findIndex((a) => a.accountUuid === null);
    if (missing >= 0) {
      throw new Error(
        `ears.${name}.accounts[${missing}].accountUuid is required when accountFlip is enabled: the account in use is recognised by it, never assumed`,
      );
    }
  }
  if (swap.enabled) {
    const at = `ears.${name}.accountFlip.swap`;
    if (!enabled) {
      throw new Error(`${at} needs ears.${name}.accountFlip.enabled`);
    }
    if (dryRun) {
      throw new Error(
        `${at} needs ears.${name}.accountFlip.dryRun false: a dry run never swaps`,
      );
    }
    if (!ear.tmuxTarget) {
      throw new Error(
        `${at} needs ears.${name}.compaction.tmuxTarget: the seam is read in the seat's own pane, never a guessed one`,
      );
    }
    if (swap.backupDir === null) {
      throw new Error(
        `${at}.backupDir is required: the outgoing login is copied there before it is replaced`,
      );
    }
    if (swap.rezHoldDir === null) {
      throw new Error(
        `${at}.rezHoldDir is required: the seat's resume path must be held down while its login is replaced (its rez and pulse need frond-fleet >= 0.2.30)`,
      );
    }
    if (swap.rezScript === null) {
      throw new Error(
        `${at}.rezScript is required: the swap asks the seat's own seat-rez.sh --is-held (frond-fleet >= 0.2.30) whether the seat is held`,
      );
    }
    const dir = ear.claudeConfigDir ?? null;
    if (dir !== null && within(swap.backupDir, dir)) {
      throw new Error(
        `${at}.backupDir must be outside the seat's config dir: a backup is a stored login, not the live one`,
      );
    }
    if (
      ear.accounts.some((account) =>
        within(account.credentialsFile, swap.backupDir as string),
      )
    ) {
      throw new Error(
        `${at}.backupDir must not hold a stored account's file: backups and stored logins are kept apart`,
      );
    }
    // A process with no CLAUDE_CONFIG_DIR uses ~/.claude, and no environment scan can see it:
    // a seat there could have another Claude Code on its login that the swap can't rule out.
    // Compared by real path (a symlink alias is the same dir); either path not resolving fails
    // closed. Nothing under either dir is opened.
    if (dir !== null) {
      const same = sameAsDefaultConfigDir(dir);
      if (same !== false) {
        throw new Error(
          same === true
            ? `${at} needs a seat on its own CLAUDE_CONFIG_DIR, not the default ~/.claude: a process with no CLAUDE_CONFIG_DIR uses the default, and the swap can't see it`
            : `${at} needs the seat's config dir and ~/.claude both to resolve, so it can tell the seat is not on the default dir`,
        );
      }
    }
    if (!SWAP_WIRED) {
      throw new Error(
        `${at}.enabled must be false: the swap and its resume and verify step (#181 section 4) are built and tested on fakes, but the daemon's wiring is not, so no seat can turn it on yet`,
      );
    }
  }
  return { enabled, dryRun, on, swap };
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
 * Whether an account reading so could take the seat: below the trigger (🩸 on #182). Under
 * `on: "exhausted"` anything not exhausted (a `near` account is allowed); under `on: "near"`
 * only `ok` or `burn` (burn is ok with most of the week left), never another `near` one.
 */
export function flipViable(on: AccountFlipOn, level: QuotaLevel): boolean {
  return level !== "unknown" && !flipTriggered(on, level);
}

/**
 * The trigger table. `others` are the stored accounts after the one in use, in order, as read
 * so far: the first below the trigger (`flipViable`) is the target; if every one reads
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
  const target = others.find((other) => flipViable(on, other.reading.level));
  if (target) return { kind: "flip", target: target.label };
  if (
    others.length > 0 &&
    others.every((other) => other.reading.level === "exhausted")
  ) {
    return { kind: "all_exhausted" };
  }
  return {
    kind: "none",
    reason: others.some((other) => other.reading.level === "near")
      ? "no other account is below the trigger"
      : "no other account can be read",
  };
}

const iso = (at: number) => `${new Date(at).toISOString().slice(0, 16)}Z`;
const clockTime = (at: number) =>
  `${new Date(at).toISOString().slice(11, 16)}Z`;

/**
 * When the window(s) that put an account at its level reset (🩸 on #182): the five-hour one
 * for a five-hour exhaustion, the weekly one for a weekly one, the later of the two when both.
 * Any of them without a known time, or a reading that doesn't say which: unknown.
 */
export function resetOf(reading: QuotaReading): number | undefined {
  const windows = reading.limitedBy ?? [];
  if (windows.length === 0) return undefined;
  let latest = Number.NEGATIVE_INFINITY;
  for (const window of windows) {
    const raw =
      window === "weekly" ? reading.weeklyResetsAt : reading.fiveHourResetsAt;
    const at = raw === undefined ? Number.NaN : Date.parse(raw);
    if (!Number.isFinite(at)) return undefined;
    latest = Math.max(latest, at);
  }
  return latest;
}

function resets(label: string, reading: QuotaReading): string {
  const at = resetOf(reading);
  return at !== undefined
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
  /** What the room last heard: its kind, from which account in use, to which target. */
  lastPosted: {
    kind: PostedKind;
    from: string | null;
    target: string | null;
    at: number;
  } | null;
  /** A line written before its send, retried with the very same text (as quotaAlert). */
  pending: {
    kind: PostedKind;
    from: string | null;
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
            from: label(posted.from),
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
            from: label(pending.from),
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
  /** The quota alert's seat directory: its `.claude.json` names the account in use. */
  claudeConfigDir: string | null;
}

/**
 * Which generation of the seat's live `.credentials.json` is there (🌫 on #182): its device,
 * inode, size and modification time in nanoseconds. Never its contents. A login writes a new
 * file or rewrites it, and either shows here. Never throws.
 */
export function readLiveGeneration(claudeConfigDir: string): string {
  try {
    const stat = statSync(join(claudeConfigDir, ".credentials.json"), {
      bigint: true,
    });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "absent"
      : "unreadable";
  }
}

/** What the seat's `.claude.json` says of its login: its account uuid, or why not. */
export type LiveAccount = { uuid: string } | { problem: string };

/**
 * The account a seat is logged in as now: `oauthAccount.accountUuid` from
 * `<claudeConfigDir>/.claude.json`, where Claude Code keeps it when CLAUDE_CONFIG_DIR is set.
 * (A seat on the default directory keeps it at `~/.claude.json`, beside `~/.claude`, which
 * frond-ear doesn't guess: such a seat reads as not established.) Nothing else in the file is
 * kept, logged or shown: it holds the account's email and more. Never throws.
 */
export function readLiveAccount(claudeConfigDir: string): LiveAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(claudeConfigDir, ".claude.json"), "utf8"),
    );
  } catch {
    return { problem: "no readable .claude.json in the seat's config dir" };
  }
  const account =
    parsed && typeof parsed === "object"
      ? (parsed as { oauthAccount?: { accountUuid?: unknown } }).oauthAccount
      : undefined;
  const uuid =
    account && typeof account === "object" ? account.accountUuid : undefined;
  return typeof uuid === "string" && UUID.test(uuid)
    ? { uuid: uuid.toLowerCase() }
    : { problem: "no oauthAccount.accountUuid in the seat's .claude.json" };
}

export interface AccountFlipDeps {
  clock: Clock;
  /** An ear's config now, or undefined for an ear no longer configured. */
  config: (ear: string) => AccountFlipEar | undefined;
  /**
   * One usage read of a stored account (`readAccountQuota`), never of the seat's live file
   * under `claudeConfigDir`. Never throws by contract.
   */
  read: (
    credentialsFile: string,
    claudeConfigDir: string,
    now: number,
  ) => Promise<QuotaReading>;
  /** The seat's account now (`readLiveAccount`). Never throws by contract. */
  liveAccount: (claudeConfigDir: string) => LiveAccount;
  /** The live credentials file's generation (`readLiveGeneration`); absent: not compared. */
  liveGeneration?: (claudeConfigDir: string) => string;
  /**
   * Asks the quota alert to read the ear again at once, on its source now (`rereadSoon`):
   * after a reading was dropped because its source changed under it.
   */
  reread?: (ear: string) => void;
  /**
   * False while an account swap left the seat's `.claude.json` naming an account it may not be
   * on (#181 §8 q3: Claude Code relabels itself at start, or doesn't): then `.claude.json` is
   * not trusted to say which account is in use (`AccountSwap.liveTrusted`). Absent: trusted.
   */
  liveTrusted?: (ear: string) => boolean;
  /**
   * A flip decision, for an ear whose swap is on (`accountFlip.swap.enabled`, #181): the
   * daemon arms its `AccountSwap` with it (`origin`: the epoch the reading was taken under;
   * `resetsAt`: when the account in use's limiting window resets). Never called for a dry run.
   * Its failure is logged and changes nothing here.
   */
  flip?: (
    ear: string,
    decision: { target: string; origin: string; resetsAt?: number },
  ) => Promise<void>;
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
  /**
   * Per ear, a count that only goes up (🩸 on #182): one more each time the ear's source is
   * seen to differ from the last one seen, at a reload (`reconfigured`) or when a reading is
   * taken or checked. A to B and back to A is two steps, never a return to the same epoch, so
   * a reading from before is stale even when the values match again.
   */
  private readonly epochs = new Map<
    string,
    { epoch: number; source: string }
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
      // A dry run, or the swap (#181): its config refuses dryRun false without it.
      (config.accountFlip.dryRun || config.accountFlip.swap.enabled) &&
      // Copilot and other seats are not Claude logins: never flipped (config refuses it too).
      config.target === "claude-channel" &&
      config.accounts.length >= 2 &&
      config.accounts.every((account) => account.accountUuid !== null) &&
      config.chatId !== null &&
      config.claudeConfigDir !== null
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
      config.claudeConfigDir,
      config.chatId,
      config.accountFlip.on,
      this.enabled(config),
    ]);
  }

  /**
   * After every config reload, before any reading is taken under it: each ear whose source
   * changed moves to its next epoch. A reload that changes nothing for an ear leaves it be.
   */
  public reconfigured(ears: readonly string[]): void {
    for (const ear of new Set([...this.epochs.keys(), ...ears])) {
      this.observe(ear);
    }
  }

  /** The ear's epoch now, moved on if its source differs from the last one seen. */
  private observe(ear: string): { epoch: number; source: string } {
    const config = this.deps.config(ear);
    const source = config === undefined ? "" : this.source(config);
    const seen = this.epochs.get(ear);
    if (seen === undefined) {
      const first = { epoch: 0, source };
      this.epochs.set(ear, first);
      return first;
    }
    if (seen.source !== source) {
      seen.epoch += 1;
      seen.source = source;
    }
    return seen;
  }

  /**
   * The seat's login now, as one comparable string: the account uuid from `.claude.json` (or
   * why there is none) and the live credentials file's generation. Never a token. The quota
   * alert takes it on both sides of its usage request (`provenance`); the flip takes it again
   * after each of its own waits.
   */
  private capture(dir: string): string {
    let live: LiveAccount;
    try {
      live = this.deps.liveAccount(dir);
    } catch {
      live = { problem: "no readable .claude.json in the seat's config dir" };
    }
    let generation: string;
    try {
      generation = this.deps.liveGeneration?.(dir) ?? "";
    } catch {
      generation = "unreadable";
    }
    return JSON.stringify([
      "uuid" in live ? live.uuid : null,
      "problem" in live ? live.problem : null,
      generation,
    ]);
  }

  /** The seat's login now, for the quota alert to bind to a reading; undefined when off. */
  public provenance(ear: string): string | undefined {
    const config = this.deps.config(ear);
    if (!this.enabled(config) || config === undefined) return undefined;
    return this.capture(config.claudeConfigDir as string);
  }

  /** The account a captured login names, or why it names none. */
  private static liveOf(taken: string): LiveAccount {
    try {
      const [uuid, problem] = JSON.parse(taken) as [unknown, unknown];
      if (typeof uuid === "string") return { uuid };
      return {
        problem:
          typeof problem === "string"
            ? problem
            : "no oauthAccount.accountUuid in the seat's .claude.json",
      };
    } catch {
      return { problem: "no readable .claude.json in the seat's config dir" };
    }
  }

  /**
   * Whether the seat's login moved off the one the reading was taken under (🌫 on #182): a
   * manual login in the same directory changes no config and no epoch. Then the reading is
   * not that account's: dropped, nothing said, and the seat read again at once.
   */
  private loginMoved(ear: string, dir: string, taken: string): boolean {
    if (this.capture(dir) === taken) return false;
    this.deps.log("info", "account_flip.read_discarded", {
      ear,
      why: "the seat's login changed",
    });
    this.deps.reread?.(ear);
    return true;
  }

  /**
   * What a reading's decision depends on, now: the ear's epoch and source. The quota alert
   * captures it as the reading is taken and hands it back with the reading (`afterRead`'s
   * `origin`).
   */
  public origin(ear: string): string {
    const { epoch, source } = this.observe(ear);
    return JSON.stringify([epoch, source]);
  }

  /**
   * Whether the source changed since the reading was taken (🌫, 🩸 on #182): another epoch,
   * even with the same values, is stale. Then the reading, and anything read for it, is
   * dropped, nothing is said, and the ear is read again at once on its source now.
   */
  private stale(ear: string, origin: string): boolean {
    if (this.origin(ear) === origin) return false;
    this.deps.log("info", "account_flip.read_discarded", { ear });
    if (this.enabled(this.deps.config(ear))) this.deps.reread?.(ear);
    return true;
  }

  /**
   * One reading of the account in use, from the quota alert, with the `origin` captured when
   * it was taken (absent: the source now). Never throws.
   */
  public async afterRead(
    ear: string,
    reading: QuotaReading,
    at: number,
    origin: string = this.origin(ear),
    provenance?: { before: string; after: string },
  ): Promise<void> {
    try {
      await this.step(ear, reading, at, origin, provenance);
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
    origin: string,
    provenance?: { before: string; after: string },
  ): Promise<void> {
    if (this.stopping) return;
    // The quota alert's own post was awaited before this: checked first, before anything.
    if (this.stale(ear, origin)) return;
    const config = this.deps.config(ear);
    if (!this.enabled(config) || config === undefined) return;
    const chatId = config.chatId as string;
    const dir = config.claudeConfigDir as string;
    // The login the reading is of (🌫 on #182): the one on both sides of its usage request.
    // One that moved while it was out leaves the reading nobody's; one that moved since (the
    // alert's post was awaited) leaves it not the seat's now. Either: dropped, read again.
    if (provenance !== undefined && provenance.before !== provenance.after) {
      this.deps.log("info", "account_flip.read_discarded", {
        ear,
        why: "the seat's login changed during the usage read",
      });
      this.deps.reread?.(ear);
      return;
    }
    const taken = provenance?.before ?? this.capture(dir);
    if (this.loginMoved(ear, dir, taken)) return;
    // The seat's files were just read: the config may have moved meanwhile too.
    if (this.stale(ear, origin)) return;
    const state = this.state(ear);
    if (state.chatId !== null && state.chatId !== chatId) {
      // Another chat has heard nothing of this yet.
      state.lastPosted = null;
      state.pending = null;
    }
    state.chatId = chatId;
    state.level = reading.level;
    state.lastReadAt = at;

    // Which account the seat is on: the one the reading was taken under, or nothing is said.
    let trusted = true;
    try {
      trusted = this.deps.liveTrusted?.(ear) ?? true;
    } catch {
      trusted = false;
    }
    const live: LiveAccount = trusted
      ? AccountFlip.liveOf(taken)
      : {
          problem:
            "the seat's .claude.json has not relabelled since an account swap",
        };
    const index =
      "uuid" in live
        ? config.accounts.findIndex((a) => a.accountUuid === live.uuid)
        : -1;
    if (index < 0) {
      const why =
        "problem" in live
          ? live.problem
          : "the seat's account is none of the configured accounts";
      if (state.reason !== `in-use account not established: ${why}`) {
        this.deps.log("warn", "account_flip.in_use_unknown", { ear, why });
      }
      state.inUse = null;
      state.wouldFlipTo = null;
      state.allExhausted = false;
      state.reason = `in-use account not established: ${why}`;
      // Says nothing, and forgets nothing it said.
      this.save(ear, state);
      return;
    }
    const current = config.accounts[index] as AccountConfig;
    // The others in config order after the one in use, wrapping round; never the one in use.
    const rest = [
      ...config.accounts.slice(index + 1),
      ...config.accounts.slice(0, index),
    ];
    const inUse = { label: current.label, reading };

    const others: LabelledReading[] = [];
    if (flipTriggered(config.accountFlip.on, reading.level)) {
      // In order after the one in use: stop at the first that could take the seat.
      for (const account of rest) {
        const other = {
          label: account.label,
          reading: await this.readAccount(ear, account, dir),
        };
        if (this.stopping) return;
        // Reloaded while it was read: these readings may be for another seat, accounts no
        // longer configured, or another chat. Dropped, and read again on the source now.
        if (this.stale(ear, origin)) return;
        if (this.loginMoved(ear, dir, taken)) return;
        others.push(other);
        if (flipViable(config.accountFlip.on, other.reading.level)) break;
      }
    }
    state.inUse = current.label;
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
    const from = current.label;
    if (
      decision.kind === "flip" &&
      config.accountFlip.swap.enabled &&
      !config.accountFlip.dryRun &&
      this.deps.flip !== undefined
    ) {
      // The swap arms on every flip decision (it refuses one already under way itself), before
      // the line is said or found said already: an abandoned swap is armed again next reading.
      const resetsAt = resetOf(reading);
      try {
        await this.deps.flip(ear, {
          target: decision.target,
          origin,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
      } catch (error) {
        this.deps.log("warn", "account_flip.arm_failed", {
          ear,
          failure: error instanceof Error ? error.name : "unknown",
        });
      }
      if (this.stopping) return;
    }
    if (
      state.lastPosted?.kind === decision.kind &&
      state.lastPosted.from === from &&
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
      state.pending.from === from &&
      state.pending.target === target &&
      state.pending.chatId === chatId
        ? state.pending
        : {
            kind: decision.kind,
            from,
            target,
            chatId,
            text: accountFlipLine(ear, decision, inUse, others, at),
          };
    // Last look before anything is written ahead or sent.
    if (this.stale(ear, origin)) return;
    if (this.loginMoved(ear, dir, taken)) return;
    state.pending = pending;
    if (!this.save(ear, state)) return;
    try {
      await this.deps.post(ear, chatId, pending.text);
      state.pending = null;
      state.lastPosted = {
        kind: decision.kind,
        from,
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
    dir: string,
  ): Promise<QuotaReading> {
    let byLabel = this.readings.get(ear);
    if (!byLabel) {
      byLabel = new Map();
      this.readings.set(ear, byLabel);
    }
    const now = this.deps.clock.now();
    const kept = byLabel.get(account.label);
    const source = `${dir}\u0000${account.credentialsFile}`;
    if (kept && kept.file === source && now - kept.at < ACCOUNT_FLIP_READ_MS) {
      return kept.reading;
    }
    let reading: QuotaReading;
    try {
      reading = await this.deps.read(account.credentialsFile, dir, now);
    } catch {
      reading = { level: "unknown", problem: "usage read failed" };
    }
    byLabel.set(account.label, {
      file: source,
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
