/**
 * Account flip, the swap (#181, second slice): move an exhausted Claude Code seat's live login
 * to the account the dry run chose, at a seam, never mid-turn. The design is the #181 swap
 * comment, sections 1, 2, 3, 5 and 6; this module is those, proven on a fake process table
 * and planted dummy credentials in temp dirs. Not here: resuming the seat and proving the new
 * account (section 4), and the daemon's wiring. `accountFlip.swap.enabled` is refused by config
 * until both land (`SWAP_WIRED`), so nothing in a running daemon reaches this code yet.
 *
 * One swap, per ear, one phase at a time, written ahead to the ear's runtime state before each
 * step that touches anything:
 *
 *   armed → stopping → stopped → writing → written
 *
 * or `abandoned` (nothing written: the seat resumes on the old account), `rolled_back` (the
 * outgoing login restored), or `halted` (left stopped, the rez hold kept, for a person). A
 * daemon restart mid-swap is settled by `recover`, never forgotten. A stored state that can't be
 * read is never acted on and never overwritten: every entry point refuses until a person repairs
 * it.
 *
 * - **Preconditions** (§1) are checked when armed, again before the stop, and again
 *   immediately before the rename: the ear's source epoch, the seat's login (account uuid and
 *   the live file's generation, the one recorded after the stop at the rename), the target
 *   re-read uncached just before the stop, every stored file's shape at the byte read.
 * - **The seam** (§2) is the holder session's Stop, with the pid of its Claude Code among the
 *   holder shim's ancestors; then a settle wait, the pane resolved once to its %pane_id, its
 *   pid among the shim's ancestors, the pane read idle, and all of it re-read right before
 *   SIGTERM. Delivery is held from the first pane read. SIGTERM only, waited for, bounded.
 * - **The rez hold** (q2, 🌿 on #181): the seat-survival kit's SEAT_REZ_DISABLED file, the one
 *   path rez tests. One already there stops the swap before anything is touched; otherwise the
 *   swap records its intent (nonce and path), then sets its own before the stop. It releases by
 *   capture: an atomic rename to a private name, the nonce checked on the captured file, then an
 *   unlink; a captured file that isn't its own goes back with link() (never over a newer hold)
 *   and the swap halts. Ownership stays recorded until the release is proven, so a failed one is
 *   retried by `recover`; a halted swap's hold is kept for a person.
 * - **Nothing else on the seat's login** (§3). This supersedes the narrow q6 scope (only the
 *   shim's own pids): 🌿 answered on #181 that on one host his lanes run in their own tmux on the
 *   seat's config dir, so a swap would change their login mid-run. So, before the stop and
 *   again immediately before the rename, every process of the daemon's uid (`/proc/<pid>/status`
 *   real Uid) is looked at: its `environ` is read as bytes for the one key CLAUDE_CONFIG_DIR, the
 *   buffer dropped at once, no other variable kept or logged. Any process other than the seat's
 *   own (the holder shim's chain, Claude Code, its tree) whose CLAUDE_CONFIG_DIR resolves to the
 *   seat's dir refuses the swap; a same-uid process whose environment can't be read is "can't
 *   tell" and refuses too; other uids are skipped unread.
 * - **No live writer** after the stop, on top of that: immediately before SIGTERM, Claude Code's
 *   whole descendant tree is walked from it through `/proc/<pid>/task/<tid>/children` and
 *   recorded (a lane it started under setsid keeps its parent pid until Claude Code exits). No
 *   write while a shim holds the ear, while the stopped Claude Code's pid lives, or while any pid
 *   of that tree (or of the shim's chain below Claude Code) lives with the seat's
 *   CLAUDE_CONFIG_DIR or an environment that can't be read.
 * - **Still not seen**: a process that writes the seat's credentials without CLAUDE_CONFIG_DIR in
 *   its environment, which only Claude Code's default `~/.claude` would do; a seat on the default
 *   dir is refused (config and `isDefaultConfigDir`). And a process another user runs.
 * - **The write** (§3): one swap per seat dir across daemons by a kernel-released lock; the
 *   outgoing live file backed up from an O_NOFOLLOW fd; the target's bytes (from the checked fd)
 *   written to a 0600 temp beside the live file, its identity recorded before any byte, fsynced,
 *   renamed over it, the directory fsynced, and read back with `timingSafeEqual`. Only the
 *   boolean is kept. Whether a rename happened is read from the files, never inferred from a
 *   throw.
 * - **Rollback** (§5): the same procedure in reverse from the backup, once per swap. A flip
 *   back to an account with a backup newer than its stored file is refused until #181 q5 says
 *   which copy to use.
 * - **Never** (§6): a token, a digest of one, a stored file's path or any `.claude.json` field
 *   but the uuid is logged, said, stored or shown. Labels, phases, pids, file generations
 *   (device, inode, size, mtime), errno codes and the rez hold's own path only. Nothing here
 *   refreshes a token or starts a session. A room line, a log line or the delivery hold failing
 *   never changes what the swap does.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  flipViable,
  readLiveAccount,
  type AccountConfig,
  type AccountFlipConfig,
  type LiveAccount,
} from "./account-flip.ts";
import {
  ELECTIVE_LIMITS,
  paneIdle,
  readPaneIdentity,
  type TmuxRunner,
} from "./elective.ts";
import type { QuotaReading } from "./quota.ts";
import type { Clock } from "./types.ts";

export const SWAP_LIMITS = {
  /** How long an armed swap waits for a seam before it is abandoned. */
  armMs: ELECTIVE_LIMITS.armMs,
  /** After a Stop report, before the pane is read. */
  settleMs: ELECTIVE_LIMITS.settleMs,
  /** After SIGTERM, how long the process and its shim may take to go. */
  stopMs: 30_000,
  stopPollMs: 250,
  /** A descendant tree larger than this is not walked to its end: refused. */
  maxTree: 4096,
} as const;

const LIVE_NAME = ".credentials.json";
/**
 * The temp a target is written to, beside the live file. One fixed name: the outbound file
 * guard protects it by path (`seatCredentialPaths`), and a crash's leftover is found by name.
 */
export const SWAP_TEMP_NAME = ".credentials.json.frond-ear-swap";
/** The sidecar locked for one swap per seat dir across daemons (the `db-lock.ts` pattern). */
export const SWAP_LOCK_NAME = ".frond-ear-swap.lock";

// ---- the syscalls, injectable --------------------------------------------------------------

/** What the swap reads of a file: shape and generation, never contents. */
export interface SwapStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  uid: number;
  mode: number;
  nlink: number;
  mtimeMs: number;
  /** `dev:ino:size:mtimeNs`, as `readLiveGeneration` writes it. */
  generation: string;
  /** `dev:ino`. */
  identity: string;
}

/** The file operations the swap makes, one call each, so a test can watch and fault them. */
export interface SwapFs {
  open(path: string, flags: number, mode?: number): number;
  fstat(fd: number): SwapStat;
  /** Undefined when nothing is there; throws on any other failure. */
  lstat(path: string): SwapStat | undefined;
  readAll(fd: number): Buffer;
  writeAll(fd: number, bytes: Uint8Array): void;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  realpath(path: string): string;
  /** A directory's entry names. */
  list(dir: string): string[];
  link(from: string, to: string): void;
}

function toStat(stat: BigIntStats): SwapStat {
  return {
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
    isSymbolicLink: stat.isSymbolicLink(),
    uid: Number(stat.uid),
    mode: Number(stat.mode),
    nlink: Number(stat.nlink),
    mtimeMs: Number(stat.mtimeMs),
    generation: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`,
    identity: `${stat.dev}:${stat.ino}`,
  };
}

export const systemSwapFs: SwapFs = {
  open: (path, flags, mode) => openSync(path, flags, mode),
  fstat: (fd) => toStat(fstatSync(fd, { bigint: true })),
  lstat: (path) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat === undefined ? undefined : toStat(stat);
  },
  readAll: (fd) => readFileSync(fd),
  writeAll: (fd, bytes) => {
    let at = 0;
    while (at < bytes.length) {
      at += writeSync(fd, bytes, at, bytes.length - at);
    }
  },
  fsync: (fd) => fsyncSync(fd),
  close: (fd) => closeSync(fd),
  rename: (from, to) => renameSync(from, to),
  unlink: (path) => unlinkSync(path),
  realpath: (path) => realpathSync(path),
  list: (dir) => readdirSync(dir),
  link: (from, to) => linkSync(from, to),
};

/** One process of the daemon's user, and its CLAUDE_CONFIG_DIR (null unset, undefined unreadable). */
export interface SameUserProcess {
  pid: number;
  configDir: string | null | undefined;
}

const CONFIG_KEY = Buffer.from("CLAUDE_CONFIG_DIR=");

/**
 * The CLAUDE_CONFIG_DIR in an environ file: read as bytes, only that one key looked for, the
 * buffer dropped on return. Null when unset; undefined when it can't be read; "gone" when the
 * process exited meanwhile.
 */
function readConfigDir(path: string): string | null | undefined | "gone" {
  let environ: Buffer;
  try {
    environ = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "gone" : undefined;
  }
  for (let from = 0; from < environ.length; ) {
    let end = environ.indexOf(0, from);
    if (end < 0) end = environ.length;
    if (
      end - from >= CONFIG_KEY.length &&
      environ.subarray(from, from + CONFIG_KEY.length).equals(CONFIG_KEY)
    ) {
      return environ.subarray(from + CONFIG_KEY.length, end).toString("utf8");
    }
    from = end + 1;
  }
  return null;
}

/**
 * Every process under `root` (`/proc`) whose real uid is `uid`, but `self`, with its
 * CLAUDE_CONFIG_DIR. Another uid's process is skipped without reading its environment; one that
 * exits during the scan is skipped. Undefined when `root` can't be listed.
 */
export function scanSameUser(
  root: string,
  uid: number,
  self: number,
): SameUserProcess[] | undefined {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  const found: SameUserProcess[] = [];
  for (const name of names) {
    if (!/^\d{1,10}$/u.test(name)) continue;
    const pid = Number(name);
    if (pid === self) continue;
    let status: string;
    try {
      status = readFileSync(join(root, name, "status"), "utf8");
    } catch {
      continue;
    }
    const real = /^Uid:\s+(\d+)/mu.exec(status)?.[1];
    if (real === undefined || Number(real) !== uid) continue;
    const configDir = readConfigDir(join(root, name, "environ"));
    if (configDir === "gone") continue;
    found.push({ pid, configDir });
  }
  return found;
}

/** The processes the swap looks at: only pids it was handed or walked to, never every one. */
export interface SwapProcs {
  /** `kill(pid, 0)`: false only on ESRCH (another user's pid reads alive: fail closed). */
  alive(pid: number): boolean;
  /** SIGTERM. Never SIGKILL. */
  terminate(pid: number): void;
  /**
   * That pid's CLAUDE_CONFIG_DIR, from its environment with every other variable dropped:
   * null when unset, undefined when it can't be read.
   */
  configDir(pid: number): string | null | undefined;
  /** That pid's children (every thread's), or undefined when they can't be read. */
  children(pid: number): number[] | undefined;
  /** Every other process of the daemon's user, with its CLAUDE_CONFIG_DIR (`scanSameUser`). */
  sameUser(): SameUserProcess[] | undefined;
  /** The daemon's uid. */
  uid(): number;
}

export const systemSwapProcs: SwapProcs = {
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
  terminate: (pid) => {
    process.kill(pid, "SIGTERM");
  },
  configDir: (pid) => {
    const dir = readConfigDir(`/proc/${pid}/environ`);
    return dir === "gone" ? undefined : dir;
  },
  sameUser: () =>
    scanSameUser(
      "/proc",
      typeof process.getuid === "function" ? process.getuid() : -1,
      process.pid,
    ),
  children: (pid) => {
    try {
      const found = new Set<number>();
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        const text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
        for (const part of text.split(/\s+/u)) {
          const child = Number(part);
          if (part !== "" && Number.isSafeInteger(child) && child > 1) {
            found.add(child);
          }
        }
      }
      return [...found];
    } catch {
      return undefined;
    }
  },
  uid: () => (typeof process.getuid === "function" ? process.getuid() : -1),
};

export interface SeatLock {
  release(): void;
}

/** Held connections stay reachable, so garbage collection can never close one. */
const heldLocks = new Set<DatabaseSync>();

/**
 * One swap per seat dir, across daemons: SQLite's own POSIX lock on a sidecar in the seat dir
 * (`db-lock.ts`), held by an open connection inside an exclusive transaction. The kernel drops
 * it when the process dies, however it dies, so a crash never leaves a stale lock. "held" when
 * another holds it; throws when the lock can't be tried at all.
 */
export function lockSeatSwap(seatDir: string): SeatLock | "held" {
  const connection = new DatabaseSync(
    join(realpathSync(seatDir), SWAP_LOCK_NAME),
  );
  try {
    connection.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
  } catch (error) {
    connection.close();
    const errcode = (error as { errcode?: unknown }).errcode;
    if (errcode === 5 || errcode === 6) return "held";
    throw error;
  }
  heldLocks.add(connection);
  return {
    release(): void {
      if (heldLocks.delete(connection)) connection.close();
    },
  };
}

// ---- the record ------------------------------------------------------------------------------

export type SwapPhase =
  | "armed"
  | "stopping"
  | "stopped"
  | "writing"
  | "written"
  | "rolling_back"
  | "rolled_back"
  | "halted"
  | "abandoned";

const PHASES: readonly string[] = [
  "armed",
  "stopping",
  "stopped",
  "writing",
  "written",
  "rolling_back",
  "rolled_back",
  "halted",
  "abandoned",
];
const SETTLED: readonly SwapPhase[] = ["rolled_back", "halted", "abandoned"];

/** One swap, as written ahead to runtime state. Labels, uuids, pids, generations, the hold's path. */
export interface SwapRecord {
  id: string;
  phase: SwapPhase;
  from: string;
  to: string;
  fromUuid: string;
  toUuid: string;
  /** The holder session whose Stop was the seam. */
  sessionId: string | null;
  claudePid: number | null;
  /** The holder shim's ancestor pids at the seam. */
  hostPids: number[];
  /** Claude Code's descendants, walked just before SIGTERM. */
  tree: number[];
  /** The live file's generation when armed, after the stop, and as written. */
  armedGeneration: string;
  stoppedGeneration: string | null;
  writtenGeneration: string | null;
  /** The temp's `dev:ino`, recorded before any byte: only that file is removed by that name. */
  temp: string | null;
  /** The outgoing login's backup: its name inside backupDir, never a path. */
  backup: string | null;
  /** The nonce this swap's rez hold holds (recorded before the file is made), or null. */
  hold: string | null;
  /** Where that hold is: released there, whatever the config says by then. */
  holdPath: string | null;
  rolledBack: boolean;
  armedAt: number;
  armExpiresAt: number;
  updatedAt: number;
  why: string | null;
}

export interface SwapState {
  swap: SwapRecord | null;
  /** Targets a rollback marked: never swapped to again until a person clears them. */
  ineligible: string[];
}

/** A stored state that can't be read: refused, never repaired or overwritten. Fixed words. */
export class SwapStateError extends Error {}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const GENERATION = /^\d+:\d+:\d+:\d+$|^absent$|^unreadable$/u;
const REAL_GENERATION = /^\d+:\d+:\d+:\d+$/u;
const IDENTITY = /^\d+:\d+$/u;
const HEX = /^[0-9a-f]{16,64}$/u;
const SESSION = /^[A-Za-z0-9-]{1,64}$/u;
const BACKUP =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}\.\d{8}T\d{6}Z\.[0-9a-f]{16}(?:\.failed)?\.credentials\.json$/u;
const PATH = (x: unknown): x is string =>
  typeof x === "string" &&
  x.startsWith("/") &&
  !x.split("/").includes("..") &&
  !/[\u0000-\u001f\u007f]/u.test(x);

/**
 * A stored state, read strictly: nothing stored is a fresh state; anything else that isn't
 * exactly a state, field by field, throws a SwapStateError (fixed words, no value in them).
 */
export function parseSwapState(raw: string | undefined): SwapState {
  if (raw === undefined) return { swap: null, ineligible: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SwapStateError("the swap's stored state is not JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SwapStateError("the swap's stored state is not an object");
  }
  const v = parsed as Record<string, unknown>;
  if (
    !Array.isArray(v.ineligible) ||
    !v.ineligible.every((x) => typeof x === "string" && LABEL.test(x))
  ) {
    throw new SwapStateError(
      "the swap's stored state has a malformed ineligible list",
    );
  }
  const ineligible = [...(v.ineligible as string[])];
  if (v.swap === null) return { swap: null, ineligible };
  const r = v.swap as Record<string, unknown>;
  const bad = (field: string) =>
    new SwapStateError(
      `the swap's stored state has a malformed swap record (${field})`,
    );
  if (!r || typeof r !== "object" || Array.isArray(r)) throw bad("record");
  const str = (field: string, re: RegExp): string => {
    const x = r[field];
    if (typeof x !== "string" || !re.test(x)) throw bad(field);
    return x;
  };
  const maybe = (field: string, re: RegExp): string | null =>
    r[field] === null ? null : str(field, re);
  const pidOk = (x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x > 1;
  const pids = (field: string): number[] => {
    const x = r[field];
    if (!Array.isArray(x) || !x.every(pidOk)) throw bad(field);
    return [...(x as number[])];
  };
  const time = (field: string): number => {
    const x = r[field];
    if (typeof x !== "number" || !Number.isFinite(x)) throw bad(field);
    return x;
  };
  if (typeof r.phase !== "string" || !PHASES.includes(r.phase)) {
    throw bad("phase");
  }
  if (r.claudePid !== null && !pidOk(r.claudePid)) throw bad("claudePid");
  if (r.holdPath !== null && !PATH(r.holdPath)) throw bad("holdPath");
  if (typeof r.rolledBack !== "boolean") throw bad("rolledBack");
  if (r.why !== null && typeof r.why !== "string") throw bad("why");
  return {
    ineligible,
    swap: {
      id: str("id", HEX),
      phase: r.phase as SwapPhase,
      from: str("from", LABEL),
      to: str("to", LABEL),
      fromUuid: str("fromUuid", UUID),
      toUuid: str("toUuid", UUID),
      sessionId: maybe("sessionId", SESSION),
      claudePid: r.claudePid as number | null,
      hostPids: pids("hostPids"),
      tree: pids("tree"),
      armedGeneration: str("armedGeneration", GENERATION),
      stoppedGeneration: maybe("stoppedGeneration", GENERATION),
      writtenGeneration: maybe("writtenGeneration", GENERATION),
      temp: maybe("temp", IDENTITY),
      backup: maybe("backup", BACKUP),
      hold: maybe("hold", HEX),
      holdPath: r.holdPath as string | null,
      rolledBack: r.rolledBack,
      armedAt: time("armedAt"),
      armExpiresAt: time("armExpiresAt"),
      updatedAt: time("updatedAt"),
      why: r.why as string | null,
    },
  };
}

// ---- the component -----------------------------------------------------------------------

/** What the swap needs of an ear's config now. */
export interface SwapEar {
  target: string;
  accounts: AccountConfig[];
  accountFlip: AccountFlipConfig;
  claudeConfigDir: string | null;
  tmuxTarget: string | null;
  tmuxSocket: string | null;
}

export interface AccountSwapDeps {
  clock: Clock;
  /** Waits (settle, the stop's polls). A test's advances its fake clock. */
  sleep(ms: number): Promise<void>;
  config(ear: string): SwapEar | undefined;
  fs: SwapFs;
  procs: SwapProcs;
  /** `lockSeatSwap`. May throw: the swap treats a throw as a lock not taken. */
  lock(seatDir: string): SeatLock | "held";
  tmux: TmuxRunner;
  /** The ear's source epoch now (`AccountFlip.origin`): compared only, never stored. */
  origin(ear: string): string;
  /** The seat's account now (`readLiveAccount`). */
  liveAccount?(claudeConfigDir: string): LiveAccount;
  /** One uncached usage read of a stored account (`readAccountQuota`). Never throws. */
  readTarget(
    credentialsFile: string,
    claudeConfigDir: string,
    now: number,
  ): Promise<QuotaReading>;
  /** The ancestor pids of the shim holding the ear for that session, or undefined. */
  hostPids(ear: string, sessionId: string): number[] | undefined;
  /** Whether any shim holds the ear now, for any session: a Claude Code for the seat runs. */
  attached(ear: string): boolean;
  /** An elective compaction armed or firing for the ear. */
  electiveBusy(ear: string): boolean;
  /** A hold_compaction stands for the ear. */
  holdActive(ear: string): boolean;
  /** Holds (or lets go) the ear's Discord batches. May throw: never fatal. */
  typing(ear: string, on: boolean): void;
  /** One room line. Labels and fixed words only. May throw: never fatal. */
  say(ear: string, text: string): void;
  load(ear: string): string | undefined;
  save(ear: string, value: string): void;
  /** May throw: never fatal. */
  log(level: "info" | "warn", event: string, fields: object): void;
}

/** Why a step can't go on; thrown inside the swap, caught at its edge. Fixed words only. */
class Refusal extends Error {}

const READ_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

const stamp = (at: number) =>
  new Date(at)
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z");

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && timingSafeEqual(a, b);

/** An error's errno code (or its class name): never its message, which can hold a path. */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/u.test(code)) {
    return code;
  }
  return error instanceof Error ? error.name.slice(0, 40) : "unknown";
}

const reason = (error: unknown, otherwise: string) =>
  error instanceof Refusal
    ? error.message
    : `${otherwise} (${errorCode(error)})`;

/**
 * An outgoing backup of `label` (`.` escaped). A `.failed` file is not one: it holds whatever was
 * live when a rollback ran, which may not be that account's login at all.
 */
const backupOf = (label: string) =>
  new RegExp(
    `^${label.replace(/\./gu, "\\.")}\\.\\d{8}T\\d{6}Z\\.[0-9a-f]{16}\\.credentials\\.json$`,
    "u",
  );

type Ready = SwapEar & { claudeConfigDir: string; tmuxTarget: string };

/**
 * Whether a seat dir is Claude Code's default `~/.claude`, by spelling only (nothing under it is
 * opened). A process with no CLAUDE_CONFIG_DIR uses that dir, so no environment scan can see it:
 * the swap is refused for such a seat (config refuses it too).
 */
export function isDefaultConfigDir(dir: string): boolean {
  return (
    dir.replace(/\/+$/u, "") === join(homedir(), ".claude").replace(/\/+$/u, "")
  );
}

export class AccountSwap {
  private readonly deps: AccountSwapDeps;
  /** Only states that were read: nothing saves an ear whose state could not be. */
  private readonly states = new Map<string, SwapState>();
  /** The epoch each armed swap was planned under: memory only (it holds config). */
  private readonly origins = new Map<string, string>();
  private readonly busy = new Set<string>();
  private readonly holding = new Set<string>();

  public constructor(deps: AccountSwapDeps) {
    this.deps = deps;
  }

  // ---- notifications: never fatal ------------------------------------------------------------

  private log(level: "info" | "warn", event: string, fields: object): void {
    try {
      this.deps.log(level, event, fields);
    } catch {
      // A log line can't change what the swap does.
    }
  }

  /** An unexpected throw, caught: its errno code is logged, nothing else of it. */
  private unexpected(ear: string, where: string, error: unknown): void {
    this.log("warn", "account_swap.unexpected", {
      ear,
      where,
      code: errorCode(error),
    });
  }

  private say(ear: string, text: string): void {
    try {
      this.deps.say(ear, text);
    } catch (error) {
      this.unexpected(ear, "say", error);
    }
  }

  private setTyping(ear: string, on: boolean): void {
    if (on === this.holding.has(ear)) return;
    if (on) this.holding.add(ear);
    else this.holding.delete(ear);
    try {
      this.deps.typing(ear, on);
    } catch (error) {
      this.unexpected(ear, "typing", error);
    }
  }

  private configOf(ear: string): SwapEar | undefined {
    try {
      return this.deps.config(ear);
    } catch (error) {
      this.unexpected(ear, "config", error);
      return undefined;
    }
  }

  // ---- state ---------------------------------------------------------------------------------

  /** The ear's state, or why it can't be read: then nothing acts, and nothing saves over it. */
  private load(ear: string): SwapState | { unreadable: string } {
    const kept = this.states.get(ear);
    if (kept) return kept;
    let raw: string | undefined;
    try {
      raw = this.deps.load(ear);
    } catch (error) {
      this.unexpected(ear, "load", error);
      const why = "the swap's stored state could not be loaded";
      this.log("warn", "account_swap.state_unreadable", { ear, why });
      return { unreadable: why };
    }
    try {
      const state = parseSwapState(raw);
      this.states.set(ear, state);
      return state;
    } catch (error) {
      const why =
        error instanceof SwapStateError
          ? error.message
          : "the swap's stored state could not be read";
      this.log("warn", "account_swap.state_unreadable", { ear, why });
      return { unreadable: why };
    }
  }

  /** Writes a state that was read; false (logged) when it could not be written. */
  private save(ear: string): boolean {
    const state = this.states.get(ear);
    if (!state) return false;
    if (state.swap) state.swap.updatedAt = this.deps.clock.now();
    try {
      this.deps.save(ear, JSON.stringify(state));
      return true;
    } catch (error) {
      this.unexpected(ear, "save", error);
      return false;
    }
  }

  /** A phase, written ahead (one retry). Throws a refusal, the phase unchanged, when it can't be. */
  private enter(ear: string, record: SwapRecord, phase: SwapPhase): void {
    const prior = record.phase;
    record.phase = phase;
    if (!this.save(ear) && !this.save(ear)) {
      // Not entered: the step it was written ahead for never runs.
      record.phase = prior;
      throw new Refusal("the swap's state could not be written ahead");
    }
    this.log("info", "account_swap.phase", {
      ear,
      id: record.id,
      phase,
      from: record.from,
      to: record.to,
    });
  }

  /** Whether the config lets the swap act for this ear at all. */
  private ready(config: SwapEar | undefined): config is Ready {
    return (
      config !== undefined &&
      config.target === "claude-channel" &&
      config.accountFlip.enabled &&
      !config.accountFlip.dryRun &&
      config.accountFlip.swap.enabled &&
      config.accountFlip.swap.backupDir !== null &&
      config.accountFlip.swap.rezHoldFile !== null &&
      config.accounts.length >= 2 &&
      config.accounts.every((account) => account.accountUuid !== null) &&
      config.claudeConfigDir !== null &&
      !isDefaultConfigDir(config.claudeConfigDir) &&
      config.tmuxTarget !== null
    );
  }

  private live(dir: string): LiveAccount {
    try {
      return (this.deps.liveAccount ?? readLiveAccount)(dir);
    } catch {
      return { problem: "no readable .claude.json in the seat's config dir" };
    }
  }

  /** The live file's generation, by lstat (a symlink reads as its own, never followed). */
  private generation(ear: string, dir: string): string {
    try {
      const stat = this.deps.fs.lstat(join(dir, LIVE_NAME));
      return stat === undefined ? "absent" : stat.generation;
    } catch (error) {
      this.unexpected(ear, "generation", error);
      return "unreadable";
    }
  }

  private account(
    config: SwapEar,
    label: string,
    uuid: string,
  ): AccountConfig | undefined {
    return config.accounts.find(
      (a) => a.label === label && a.accountUuid === uuid,
    );
  }

  /**
   * Null when no backup of `account` is newer than its stored file, else why: which copy a
   * flip back must use is #181 q5, still open, so such a target is refused rather than given
   * the stale stored copy.
   */
  private staleStored(
    ear: string,
    config: SwapEar,
    account: AccountConfig,
  ): string | null {
    const dir = config.accountFlip.swap.backupDir as string;
    try {
      const mine = this.deps.fs
        .list(dir)
        .filter((name) => backupOf(account.label).test(name));
      if (mine.length === 0) return null;
      const stored = this.deps.fs.lstat(account.credentialsFile);
      const newer = mine.some((name) => {
        const backup = this.deps.fs.lstat(join(dir, name));
        return (
          backup !== undefined &&
          (stored === undefined || backup.mtimeMs > stored.mtimeMs)
        );
      });
      return newer
        ? `account ${account.label} has a backup newer than its stored file; which copy a flip back uses is open (#181 q5), so it is refused until a person re-stores it`
        : null;
    } catch (error) {
      this.unexpected(ear, "backups", error);
      return `the backups of account ${account.label} can't be compared with its stored file (${errorCode(error)})`;
    }
  }

  /**
   * Every plan check again (§1), at a commit point. Null to go on, else why not. `generation`
   * is the live file's generation the step expects: the armed one before the stop, the one
   * recorded after the stop at the rename.
   */
  private recheck(
    ear: string,
    record: SwapRecord,
    generation: string,
  ): string | null {
    const config = this.configOf(ear);
    if (!this.ready(config)) {
      return "the swap was turned off or its config changed";
    }
    if (
      !this.account(config, record.from, record.fromUuid) ||
      !this.account(config, record.to, record.toUuid)
    ) {
      return "the accounts changed in the config";
    }
    if (this.deps.origin(ear) !== this.origins.get(ear)) {
      return "the ear's config changed since the plan";
    }
    const live = this.live(config.claudeConfigDir);
    if (!("uuid" in live) || live.uuid !== record.fromUuid) {
      return "the seat's login changed since the plan";
    }
    if (this.generation(ear, config.claudeConfigDir) !== generation) {
      return "the seat's live credentials file changed since the plan";
    }
    const state = this.states.get(ear);
    if (state?.ineligible.includes(record.to)) {
      return `account ${record.to} is marked ineligible`;
    }
    if (this.deps.electiveBusy(ear))
      return "an elective compaction is in flight";
    if (this.deps.holdActive(ear)) return "a hold_compaction stands";
    return null;
  }

  // ---- arm ---------------------------------------------------------------------------------

  /**
   * A flip decision from the dry run's reading (`origin` is the epoch it was taken under).
   * Arms the swap, or says why not. Touches no file.
   */
  public arm(ear: string, input: { target: string; origin: string }): string {
    const state = this.load(ear);
    if ("unreadable" in state) {
      return `not armed: ${state.unreadable}; nothing acts until a person repairs it`;
    }
    const config = this.configOf(ear);
    if (!this.ready(config)) return "not armed: the swap is off for this ear";
    const current = state.swap;
    if (
      current?.phase === "armed" &&
      this.deps.clock.now() >= current.armExpiresAt &&
      !this.busy.has(ear)
    ) {
      this.abandon(ear, current, "no idle seam within the arm window");
    }
    if (current && !SETTLED.includes(current.phase)) {
      return `not armed: a swap is already ${current.phase} for this ear; one at a time`;
    }
    if (this.deps.electiveBusy(ear)) {
      return "not armed: an elective compaction is in flight";
    }
    if (this.deps.holdActive(ear)) return "not armed: a hold_compaction stands";
    if (state.ineligible.includes(input.target)) {
      return `not armed: account ${input.target} is marked ineligible until a person clears it`;
    }
    if (this.deps.origin(ear) !== input.origin) {
      return "not armed: the reading is stale (the ear's config changed since)";
    }
    const live = this.live(config.claudeConfigDir);
    const from =
      "uuid" in live
        ? config.accounts.find((a) => a.accountUuid === live.uuid)
        : undefined;
    const to = config.accounts.find((a) => a.label === input.target);
    if (!from) return "not armed: the account in use is not established";
    if (!to || to === from) {
      return "not armed: the target is not another configured account";
    }
    const generation = this.generation(ear, config.claudeConfigDir);
    if (!REAL_GENERATION.test(generation)) {
      return "not armed: the seat's live credentials file is absent or unreadable";
    }
    const stale = this.staleStored(ear, config, to);
    if (stale !== null) return `not armed: ${stale}`;
    const now = this.deps.clock.now();
    state.swap = {
      id: randomBytes(8).toString("hex"),
      phase: "armed",
      from: from.label,
      to: to.label,
      fromUuid: from.accountUuid as string,
      toUuid: to.accountUuid as string,
      sessionId: null,
      claudePid: null,
      hostPids: [],
      tree: [],
      armedGeneration: generation,
      stoppedGeneration: null,
      writtenGeneration: null,
      temp: null,
      backup: null,
      hold: null,
      holdPath: null,
      rolledBack: false,
      armedAt: now,
      armExpiresAt: now + SWAP_LIMITS.armMs,
      updatedAt: now,
      why: null,
    };
    this.origins.set(ear, input.origin);
    if (!this.save(ear)) {
      state.swap = current;
      return "not armed: its state could not be written";
    }
    this.log("info", "account_swap.armed", {
      ear,
      from: from.label,
      to: to.label,
    });
    return `armed: ${ear} moves from ${from.label} to ${to.label} at its next seam`;
  }

  // ---- the seam and the stop (§2) ----------------------------------------------------------

  /**
   * The holder session's Stop hook, with the pid of its Claude Code. Runs the swap to its end
   * or back to armed, and returns the phase it left ("unreadable": its state can't be read, so
   * nothing was done). Never throws.
   */
  public async seam(
    ear: string,
    sessionId: string,
    claudePid: number,
  ): Promise<SwapPhase | "none" | "unreadable"> {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    if (!record || record.phase !== "armed") return "none";
    if (this.busy.has(ear)) return record.phase;
    if (this.deps.clock.now() >= record.armExpiresAt) {
      return this.abandon(ear, record, "no idle seam within the arm window");
    }
    const pids = this.deps.hostPids(ear, sessionId);
    if (pids === undefined) {
      return this.skip(
        ear,
        record,
        "the Stop is not from the session holding the ear",
      );
    }
    if (
      !Number.isSafeInteger(claudePid) ||
      claudePid <= 1 ||
      !pids.includes(claudePid)
    ) {
      return this.skip(
        ear,
        record,
        "the Stop's Claude Code pid is not among the holder shim's ancestors",
      );
    }
    this.busy.add(ear);
    try {
      return await this.commit(ear, record, sessionId, claudePid, pids);
    } catch (error) {
      // Every step settles its own failures; this is only what none of them expected.
      this.unexpected(ear, "seam", error);
      const why = reason(error, "an unexpected failure");
      if (
        record.phase === "armed" ||
        record.phase === "stopping" ||
        record.phase === "stopped"
      ) {
        return this.abandon(ear, record, why);
      }
      if (record.phase === "writing" || record.phase === "rolling_back") {
        return this.halt(ear, record, why);
      }
      return record.phase;
    } finally {
      this.busy.delete(ear);
    }
  }

  private skip(ear: string, record: SwapRecord, why: string): SwapPhase {
    this.setTyping(ear, false);
    record.why = why;
    this.save(ear);
    this.log("info", "account_swap.skipped", { ear, why });
    return record.phase;
  }

  /** Claude Code's descendants, walked down from it; null when the walk can't be completed. */
  private walk(claudePid: number): number[] | null {
    const seen = new Set<number>();
    const queue = [claudePid];
    while (queue.length > 0) {
      const pid = queue.shift() as number;
      const children = this.deps.procs.children(pid);
      if (children === undefined) {
        // A child that exited mid-walk has none left; anything else can't be told.
        if (pid === claudePid || this.deps.procs.alive(pid)) return null;
        continue;
      }
      for (const child of children) {
        if (child === claudePid || seen.has(child)) continue;
        seen.add(child);
        if (seen.size > SWAP_LIMITS.maxTree) return null;
        queue.push(child);
      }
    }
    return [...seen];
  }

  private async commit(
    ear: string,
    record: SwapRecord,
    sessionId: string,
    claudePid: number,
    pids: number[],
  ): Promise<SwapPhase> {
    await this.deps.sleep(SWAP_LIMITS.settleMs);
    const before = this.recheck(ear, record, record.armedGeneration);
    if (before !== null) return this.abandon(ear, record, before);
    const config = this.configOf(ear) as Ready;
    const socket = config.tmuxSocket;
    const argv = (...rest: string[]) =>
      socket === null ? rest : ["-S", socket, ...rest];

    // Delivery is held from the first pane read: no event starts a turn in a seat about to stop.
    this.setTyping(ear, true);
    const pane = await readPaneIdentity(
      this.deps.tmux,
      argv,
      config.tmuxTarget,
    );
    if (pane.kind === "unreadable") {
      return this.skip(ear, record, "tmux could not resolve the pane");
    }
    if (!pids.includes(pane.panePid)) {
      return this.abandon(
        ear,
        record,
        "the configured pane does not run the session holding the ear",
      );
    }
    const idle = await this.idle(argv, pane.paneId);
    if (idle !== null) return this.skip(ear, record, idle);

    // The target, read again uncached, just before the stop (§1).
    const to = this.account(config, record.to, record.toUuid) as AccountConfig;
    let reading: QuotaReading;
    try {
      reading = await this.deps.readTarget(
        to.credentialsFile,
        config.claudeConfigDir,
        this.deps.clock.now(),
      );
    } catch (error) {
      this.unexpected(ear, "read_target", error);
      reading = { level: "unknown", problem: "usage read failed" };
    }
    if (!flipViable(config.accountFlip.on, reading.level)) {
      return this.abandon(
        ear,
        record,
        `account ${record.to} reads ${reading.level} just before the stop`,
      );
    }
    const again = this.recheck(ear, record, record.armedGeneration);
    if (again !== null) return this.abandon(ear, record, again);

    // The rez hold: one already set means held down on purpose (sps#84).
    const held = this.takeHold(ear, record, config);
    if (held !== null) return this.abandon(ear, record, held);

    // The commit point: the same pane, the same process, still the holder's, still idle,
    // every plan check again. Anything else: back to armed, nothing done.
    const same = await readPaneIdentity(this.deps.tmux, argv, pane.paneId);
    const holder = this.deps.hostPids(ear, sessionId);
    if (
      same.kind !== "pane" ||
      same.paneId !== pane.paneId ||
      same.panePid !== pane.panePid
    ) {
      return this.unhold(ear, record, "the pane changed before the stop");
    }
    if (
      holder === undefined ||
      !holder.includes(pane.panePid) ||
      !holder.includes(claudePid)
    ) {
      return this.unhold(ear, record, "the session no longer holds the ear");
    }
    const still = await this.idle(argv, pane.paneId);
    if (still !== null) return this.unhold(ear, record, still);
    const last = this.recheck(ear, record, record.armedGeneration);
    if (last !== null) return this.abandon(ear, record, last);
    // Claude Code's whole tree, while it still runs: after it exits, its children are
    // reparented and can't be found from it.
    const tree = this.walk(claudePid);
    if (tree === null) {
      return this.abandon(
        ear,
        record,
        "Claude Code's process tree can't be read, so a writer it leaves behind could not be found",
      );
    }

    const others = this.othersOnSeat(ear, config.claudeConfigDir, [
      ...holder,
      claudePid,
      ...tree,
    ]);
    if (others !== null) return this.abandon(ear, record, others);

    record.sessionId = sessionId;
    record.claudePid = claudePid;
    record.hostPids = [...holder];
    record.tree = tree;
    try {
      this.enter(ear, record, "stopping");
    } catch (error) {
      return this.abandon(ear, record, reason(error, "an unexpected failure"));
    }
    try {
      this.deps.procs.terminate(claudePid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        this.unexpected(ear, "terminate", error);
        return this.abandon(
          ear,
          record,
          `SIGTERM could not be sent (${errorCode(error)})`,
        );
      }
    }
    const deadline = this.deps.clock.now() + SWAP_LIMITS.stopMs;
    while (this.deps.procs.alive(claudePid) || this.deps.attached(ear)) {
      if (this.deps.clock.now() >= deadline) {
        return this.abandon(
          ear,
          record,
          `the seat's Claude Code outlived SIGTERM by ${SWAP_LIMITS.stopMs / 1000} s`,
        );
      }
      await this.deps.sleep(SWAP_LIMITS.stopPollMs);
    }
    record.stoppedGeneration = this.generation(ear, config.claudeConfigDir);
    try {
      this.enter(ear, record, "stopped");
    } catch (error) {
      return this.abandon(ear, record, reason(error, "an unexpected failure"));
    }
    return this.write(ear, record);
  }

  /** Null when the pane reads idle now, else why not. */
  private async idle(
    argv: (...rest: string[]) => string[],
    paneId: string,
  ): Promise<string | null> {
    const capture = await this.deps.tmux(
      argv("capture-pane", "-p", "-e", "-t", paneId),
    );
    if (capture.code !== 0) return "tmux could not capture the pane";
    const verdict = paneIdle(capture.stdout);
    return verdict.idle ? null : verdict.why;
  }

  /** Back to armed with the hold released: nothing was stopped. */
  private unhold(ear: string, record: SwapRecord, why: string): SwapPhase {
    const released = this.releaseHold(ear, record);
    if (released === "not_ours") return this.holdLost(ear, record, why);
    if (released === "failed") return this.abandon(ear, record, why);
    return this.skip(ear, record, why);
  }

  /** The hold at the recorded path proved not to be this swap's: put back, left for a person. */
  private holdLost(ear: string, record: SwapRecord, why: string): SwapPhase {
    return this.halt(
      ear,
      record,
      `${why}; the rez hold is no longer this swap's (someone else's was put back where it was)`,
    );
  }

  // ---- files: small steps that clean up after themselves ---------------------------------------

  private fsyncDir(dir: string): void {
    const { fs } = this.deps;
    const fd = fs.open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      fs.fsync(fd);
    } finally {
      fs.close(fd);
    }
  }

  private closeQuietly(ear: string, fd: number): void {
    try {
      this.deps.fs.close(fd);
    } catch (error) {
      this.unexpected(ear, "close", error);
    }
  }

  /** Removes `path` only while it is still the file `identity` names; whether it is gone. */
  private removeIfSame(ear: string, path: string, identity: string): boolean {
    try {
      const stat = this.deps.fs.lstat(path);
      if (stat === undefined) return true;
      if (stat.identity !== identity) return false;
      this.deps.fs.unlink(path);
      return true;
    } catch (error) {
      this.unexpected(ear, "remove", error);
      return false;
    }
  }

  /**
   * A new file, created exclusively, never through a symlink, 0600 and the daemon's own before
   * any byte goes in. `record`, if given, is told its `dev:ino` (and must keep it) before any
   * byte. Written, fsynced. On any failure after the open, the file is removed by identity.
   */
  private createFile(
    ear: string,
    path: string,
    bytes: Uint8Array,
    record?: (identity: string) => boolean,
  ): string {
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, CREATE_FLAGS, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Refusal(
          "a file the swap writes already exists (a leftover from an earlier swap)",
        );
      }
      this.unexpected(ear, "create", error);
      throw new Refusal(
        `a file the swap writes could not be created (${errorCode(error)})`,
      );
    }
    let identity: string | null = null;
    try {
      const stat = fs.fstat(fd);
      identity = stat.identity;
      if (
        !stat.isFile ||
        stat.uid !== this.deps.procs.uid() ||
        (stat.mode & 0o777) !== 0o600
      ) {
        throw new Refusal(
          "a file the swap created is not the daemon's own 0600 file",
        );
      }
      if (record && !record(identity)) {
        throw new Refusal("the swap's state could not be written ahead");
      }
      fs.writeAll(fd, bytes);
      fs.fsync(fd);
    } catch (error) {
      this.closeQuietly(ear, fd);
      if (identity !== null) this.removeIfSame(ear, path, identity);
      if (error instanceof Refusal) throw error;
      this.unexpected(ear, "create", error);
      throw new Refusal(
        `a file the swap writes could not be written (${errorCode(error)})`,
      );
    }
    this.closeQuietly(ear, fd);
    return identity;
  }

  /** A file the swap reads: no symlink, regular, the daemon's own, 0600-tight, one name. */
  private checked(fd: number, what: string): SwapStat {
    const stat = this.deps.fs.fstat(fd);
    if (!stat.isFile) throw new Refusal(`${what} is not a regular file`);
    if (stat.uid !== this.deps.procs.uid()) {
      throw new Refusal(`${what} is not owned by the daemon's user`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Refusal(`${what} is readable by group or others (not 0600)`);
    }
    if (stat.nlink !== 1) {
      throw new Refusal(`${what} has another name (a hard link)`);
    }
    return stat;
  }

  /** Reads a file the swap checked on the same descriptor it reads from. */
  private readChecked(
    ear: string,
    path: string,
    what: string,
  ): { bytes: Buffer; stat: SwapStat } {
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, READ_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new Refusal(`${what} is a symlink`);
      }
      this.unexpected(ear, "open", error);
      throw new Refusal(`${what} can't be opened (${errorCode(error)})`);
    }
    try {
      const stat = this.checked(fd, what);
      return { bytes: fs.readAll(fd), stat };
    } catch (error) {
      if (error instanceof Refusal) throw error;
      this.unexpected(ear, "read", error);
      throw new Refusal(`${what} can't be read (${errorCode(error)})`);
    } finally {
      this.closeQuietly(ear, fd);
    }
  }

  /** The backup dir: a real directory, not a symlink, the daemon's own, 0700-tight. */
  private checkBackupDir(ear: string, dir: string): void {
    let stat: SwapStat | undefined;
    try {
      stat = this.deps.fs.lstat(dir);
    } catch (error) {
      this.unexpected(ear, "backup_dir", error);
      stat = undefined;
    }
    if (stat === undefined || !stat.isDirectory || stat.isSymbolicLink) {
      throw new Refusal("the backup dir is missing or not a plain directory");
    }
    if (stat.uid !== this.deps.procs.uid() || (stat.mode & 0o077) !== 0) {
      throw new Refusal(
        "the backup dir is not the daemon's own 0700 directory",
      );
    }
  }

  /** The outgoing live bytes into backupDir under a fresh name; the name. */
  private backup(
    ear: string,
    dir: string,
    label: string,
    id: string,
    bytes: Uint8Array,
    failed: boolean,
  ): string {
    const name = `${label}.${stamp(this.deps.clock.now())}.${id}${failed ? ".failed" : ""}.credentials.json`;
    this.createFile(ear, join(dir, name), bytes);
    try {
      this.fsyncDir(dir);
    } catch (error) {
      this.unexpected(ear, "fsync_dir", error);
      throw new Refusal(
        `the backup dir could not be fsynced (${errorCode(error)})`,
      );
    }
    const back = this.readChecked(ear, join(dir, name), "the backup");
    if (!sameBytes(back.bytes, bytes)) {
      throw new Refusal("the backup did not read back the same");
    }
    return name;
  }

  /** Removes this swap's temp, found by its fixed name, only if it is the one it made. */
  private dropTemp(ear: string, dir: string, record: SwapRecord): void {
    if (record.temp === null) return;
    if (this.removeIfSame(ear, join(dir, SWAP_TEMP_NAME), record.temp)) {
      record.temp = null;
      this.save(ear);
    } else {
      this.log("warn", "account_swap.temp_left", { ear, id: record.id });
    }
  }

  /** Whether the temp was renamed over the live file, read from the files. */
  private renamed(
    ear: string,
    dir: string,
    identity: string,
  ): "yes" | "no" | "unknown" {
    try {
      const temp = this.deps.fs.lstat(join(dir, SWAP_TEMP_NAME));
      const live = this.deps.fs.lstat(join(dir, LIVE_NAME));
      if (temp?.identity === identity) return "no";
      if (temp === undefined && live?.identity === identity) return "yes";
      return "unknown";
    } catch (error) {
      this.unexpected(ear, "renamed", error);
      return "unknown";
    }
  }

  /** The target's stored bytes, from one checked descriptor, never the live file renamed. */
  private targetBytes(
    ear: string,
    config: SwapEar,
    record: SwapRecord,
    liveIdentity: string | null,
    usable: boolean,
  ): Buffer {
    const to = this.account(config, record.to, record.toUuid);
    if (!to) throw new Refusal("the target is no longer configured");
    const { bytes, stat } = this.readChecked(
      ear,
      to.credentialsFile,
      "the target's stored file",
    );
    if (liveIdentity !== null && stat.identity === liveIdentity) {
      throw new Refusal(
        "the target's stored file is the seat's live credentials file",
      );
    }
    if (!usable) return bytes;
    let oauth: { accessToken?: unknown; expiresAt?: unknown } | undefined;
    try {
      oauth = (
        JSON.parse(bytes.toString("utf8")) as { claudeAiOauth?: typeof oauth }
      ).claudeAiOauth;
    } catch {
      throw new Refusal("the target's stored file is not readable credentials");
    }
    if (typeof oauth?.accessToken !== "string" || oauth.accessToken === "") {
      throw new Refusal("the target's stored file has no OAuth access token");
    }
    if (
      typeof oauth.expiresAt === "number" &&
      oauth.expiresAt <= this.deps.clock.now()
    ) {
      throw new Refusal(
        "the target's stored access token expired; frond-ear never refreshes it",
      );
    }
    return bytes;
  }

  /** The seat dir's lock, or why not (a throw is a lock not taken, its code logged). */
  private lockSeat(
    ear: string,
    dir: string,
    during: string,
  ): SeatLock | { why: string } {
    let lock: SeatLock | "held";
    try {
      lock = this.deps.lock(dir);
    } catch (error) {
      this.unexpected(ear, `lock:${during}`, error);
      return {
        why: `the seat dir's lock could not be taken (${errorCode(error)})`,
      };
    }
    if (lock === "held") {
      this.log("info", "account_swap.lock_held", { ear, during });
      return { why: "another swap holds the seat dir's lock" };
    }
    return lock;
  }

  private unlock(ear: string, lock: SeatLock): void {
    try {
      lock.release();
    } catch (error) {
      this.unexpected(ear, "unlock", error);
    }
  }

  // ---- the rez hold (q2) -------------------------------------------------------------------

  /** Where a hold is captured to be checked: beside it (one filesystem), a name rez never reads. */
  private captureName(path: string, nonce: string): string {
    return `${path}.frond-ear-release-${nonce}`;
  }

  private holdText(nonce: string): Buffer {
    return Buffer.from(`frond-ear account swap ${nonce}\n`);
  }

  /**
   * Sets this swap's own rez hold, its nonce and path recorded first. Null when set; else why
   * not, with no file of its own left behind.
   */
  private takeHold(
    ear: string,
    record: SwapRecord,
    config: Ready,
  ): string | null {
    const path = config.accountFlip.swap.rezHoldFile as string;
    const nonce = randomBytes(8).toString("hex");
    record.hold = nonce;
    record.holdPath = path;
    if (!this.save(ear)) {
      record.hold = null;
      record.holdPath = null;
      return "the swap's state could not be written ahead";
    }
    const forget = () => {
      record.hold = null;
      record.holdPath = null;
      this.save(ear);
    };
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, CREATE_FLAGS, 0o600);
    } catch (error) {
      forget();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ELOOP") {
        return "the seat's rez hold is already set: held down on purpose; ask whoever set it";
      }
      this.unexpected(ear, "hold", error);
      return `the seat's rez hold could not be set (${errorCode(error)})`;
    }
    let identity: string | null = null;
    try {
      identity = fs.fstat(fd).identity;
      fs.writeAll(fd, this.holdText(nonce));
      fs.fsync(fd);
      this.closeQuietly(ear, fd);
      this.fsyncDir(dirname(path));
      return null;
    } catch (error) {
      this.unexpected(ear, "hold", error);
      this.closeQuietly(ear, fd);
      const gone = identity !== null && this.removeIfSame(ear, path, identity);
      if (gone) {
        try {
          this.fsyncDir(dirname(path));
        } catch (fsync) {
          this.unexpected(ear, "hold", fsync);
        }
        forget();
      }
      return `the seat's rez hold could not be written (${errorCode(error)})`;
    }
  }

  /**
   * Releases the rez hold this swap recorded, at the path it recorded, without ever removing a
   * file it hasn't proven its own. Linux has no unlink-by-descriptor, so the hold is captured
   * first: renamed (atomic) to a private name beside it that rez never reads, its nonce checked
   * on the captured file, and only then unlinked. A captured file that isn't this swap's is put
   * back with link(), which refuses if a new hold appeared meanwhile; then both are kept.
   *
   * The cost: between the capture and the put-back (a few syscalls) the hold path is empty, and
   * a rez that tests it in that moment starts the seat. That happens only when someone replaced
   * the hold in the instant of release, and then only if rez lands in that moment too; the
   * unlink-by-name it replaces deleted such a replacement outright, every time.
   *
   * Ownership stays recorded until the release (or the hold's absence) is proven: "failed"
   * leaves it for `recover` to retry. "not_ours" clears it (nothing of this swap's is there).
   */
  private releaseHold(
    ear: string,
    record: SwapRecord,
  ): "released" | "absent" | "not_ours" | "failed" {
    if (record.hold === null) return "released";
    const path = record.holdPath;
    if (path === null) return "failed";
    const nonce = record.hold;
    const captured = this.captureName(path, nonce);
    const { fs } = this.deps;
    let outcome: "released" | "absent" | "not_ours" | "failed";
    try {
      // A capture an earlier attempt made and didn't finish is checked first.
      let have = fs.lstat(captured) !== undefined;
      if (!have) {
        try {
          fs.rename(path, captured);
          have = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (!have) {
        outcome = "absent";
      } else {
        let ours = false;
        try {
          const fd = fs.open(captured, READ_FLAGS);
          try {
            ours = sameBytes(fs.readAll(fd), this.holdText(nonce));
          } finally {
            this.closeQuietly(ear, fd);
          }
        } catch (error) {
          // A symlink planted at the hold path is not this swap's (O_NOFOLLOW).
          if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
        }
        if (ours) {
          fs.unlink(captured);
          outcome = "released";
        } else {
          try {
            fs.link(captured, path);
            fs.unlink(captured);
          } catch (error) {
            // EEXIST: a newer hold is at the path. Theirs stays captured, never deleted.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            this.log("warn", "account_swap.hold_kept_aside", {
              ear,
              id: record.id,
            });
          }
          outcome = "not_ours";
        }
        this.fsyncDir(dirname(path));
      }
    } catch (error) {
      this.unexpected(ear, "release_hold", error);
      outcome = "failed";
    }
    if (outcome === "failed") {
      this.log("warn", "account_swap.hold_release_failed", {
        ear,
        id: record.id,
      });
      return outcome;
    }
    if (outcome === "not_ours") {
      this.log("warn", "account_swap.hold_not_ours", { ear, id: record.id });
    }
    record.hold = null;
    record.holdPath = null;
    this.save(ear);
    return outcome;
  }

  // ---- no live writer, and the write (§3) --------------------------------------------------

  /**
   * Null when nothing known can write the seat's credentials now, else why: no shim on the ear,
   * the stopped Claude Code gone, and no pid of its walked tree or of the shim's chain below it
   * alive with the seat's CLAUDE_CONFIG_DIR or with an environment that can't be read.
   */
  private liveWriter(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    if (this.deps.attached(ear)) {
      return "a shim holds the ear: a Claude Code for the seat runs";
    }
    const claude = record.claudePid;
    if (claude === null) return "no stopped Claude Code is on record";
    if (this.deps.procs.alive(claude)) {
      return "the stopped Claude Code's pid is alive";
    }
    const at = record.hostPids.indexOf(claude);
    const below = at < 0 ? [] : record.hostPids.slice(0, at);
    const scan = [...new Set([...below, ...record.tree])].filter(
      (pid) => pid !== claude,
    );
    let seat = dir;
    try {
      seat = this.deps.fs.realpath(dir);
    } catch (error) {
      this.unexpected(ear, "realpath", error);
    }
    let alive = 0;
    let found: string | null = null;
    for (const pid of scan) {
      if (!this.deps.procs.alive(pid)) continue;
      alive += 1;
      const its = this.deps.procs.configDir(pid);
      if (its === undefined) {
        found ??= "a process of Claude Code's tree can't be read";
        continue;
      }
      if (its === null) continue;
      let real = its;
      try {
        real = this.deps.fs.realpath(its);
      } catch {
        // Compared as written: a dir that doesn't resolve is not the seat's.
      }
      if (real === seat || its === dir) {
        found ??=
          "a process of Claude Code's tree runs with the seat's CLAUDE_CONFIG_DIR";
      }
    }
    this.log("info", "account_swap.writer_scan", {
      ear,
      scanned: scan.length,
      alive,
    });
    return found;
  }

  /**
   * Null when no process of the daemon's user, other than the seat's own (the holder shim's
   * chain, Claude Code, its walked tree), runs with CLAUDE_CONFIG_DIR resolving to the seat's
   * dir; else why. 🌿 on #181: lanes on one host run in their own tmux on the seat's dir, and a
   * swap would change their login mid-run. A same-user process whose environment can't be read,
   * or a process list that can't be read, is "can't tell": refused.
   */
  private othersOnSeat(
    ear: string,
    dir: string,
    own: Iterable<number>,
  ): string | null {
    const mine = new Set(own);
    const list = this.deps.procs.sameUser();
    if (list === undefined) {
      return "the daemon's processes can't be listed, so another one on the seat's dir can't tell";
    }
    let seat = dir;
    try {
      seat = this.deps.fs.realpath(dir);
    } catch (error) {
      this.unexpected(ear, "realpath", error);
    }
    let onSeat = 0;
    let unreadable = 0;
    for (const { pid, configDir } of list) {
      if (mine.has(pid)) continue;
      if (configDir === undefined) {
        unreadable += 1;
        continue;
      }
      if (configDir === null) continue;
      let real = configDir;
      try {
        real = this.deps.fs.realpath(configDir);
      } catch {
        // Compared as written: a dir that doesn't resolve is not the seat's.
      }
      if (real === seat || configDir === dir) onSeat += 1;
    }
    this.log("info", "account_swap.seat_scan", {
      ear,
      scanned: list.length,
      onSeat,
      unreadable,
    });
    if (onSeat > 0) {
      return "another process runs with the seat's CLAUDE_CONFIG_DIR (a lane or another Claude Code): a swap would change its login mid-run";
    }
    if (unreadable > 0) {
      return "a process of the daemon's user can't be read, so whether it uses the seat's dir can't tell";
    }
    return null;
  }

  private ownPids(record: SwapRecord): number[] {
    return [
      ...record.hostPids,
      ...record.tree,
      ...(record.claudePid === null ? [] : [record.claudePid]),
    ];
  }

  private async write(ear: string, record: SwapRecord): Promise<SwapPhase> {
    const config = this.configOf(ear);
    if (!this.ready(config)) {
      return this.abandon(
        ear,
        record,
        "the swap was turned off or its config changed",
      );
    }
    const dir = config.claudeConfigDir;
    const livePath = join(dir, LIVE_NAME);
    const tempPath = join(dir, SWAP_TEMP_NAME);
    const backups = config.accountFlip.swap.backupDir as string;
    const writer = this.liveWriter(ear, record, dir);
    if (writer !== null) return this.abandon(ear, record, writer);
    const lock = this.lockSeat(ear, dir, "write");
    if ("why" in lock) return this.abandon(ear, record, lock.why);
    try {
      let target: Buffer;
      try {
        this.checkBackupDir(ear, backups);
        const outgoing = this.readChecked(
          ear,
          livePath,
          "the seat's live credentials file",
        );
        if (outgoing.stat.generation !== record.stoppedGeneration) {
          throw new Refusal(
            "the seat's live credentials file changed after the stop",
          );
        }
        record.backup = this.backup(
          ear,
          backups,
          record.from,
          record.id,
          outgoing.bytes,
          false,
        );
        if (!this.save(ear)) {
          throw new Refusal("the swap's state could not be written ahead");
        }
        const to = this.account(config, record.to, record.toUuid);
        const stale = to ? this.staleStored(ear, config, to) : null;
        if (stale !== null) throw new Refusal(stale);
        target = this.targetBytes(
          ear,
          config,
          record,
          outgoing.stat.identity,
          true,
        );
        this.createFile(ear, tempPath, target, (identity) => {
          record.temp = identity;
          return this.save(ear);
        });
        this.enter(ear, record, "writing");
        // Immediately before the rename: no writer, the live file as it was after the stop,
        // every plan check again.
        const late =
          this.liveWriter(ear, record, dir) ??
          this.othersOnSeat(ear, dir, this.ownPids(record)) ??
          this.recheck(ear, record, record.stoppedGeneration as string);
        if (late !== null) throw new Refusal(late);
      } catch (error) {
        if (!(error instanceof Refusal)) this.unexpected(ear, "write", error);
        this.dropTemp(ear, dir, record);
        return this.abandon(
          ear,
          record,
          reason(error, "an unexpected failure before the rename"),
        );
      }
      // The rename. Whether it happened is read from the files, never assumed from a throw.
      const identity = record.temp as string;
      try {
        this.deps.fs.rename(tempPath, livePath);
      } catch (error) {
        this.unexpected(ear, "rename", error);
        const where = this.renamed(ear, dir, identity);
        if (where === "no") {
          this.dropTemp(ear, dir, record);
          return this.abandon(
            ear,
            record,
            `the rename failed (${errorCode(error)})`,
          );
        }
        if (where === "unknown") {
          return this.halt(
            ear,
            record,
            `the rename failed (${errorCode(error)}) and the files can't tell whether it happened`,
          );
        }
      }
      record.temp = null;
      try {
        this.fsyncDir(dir);
      } catch (error) {
        this.unexpected(ear, "fsync_dir", error);
        return this.restore(
          ear,
          record,
          `the seat dir could not be fsynced after the rename (${errorCode(error)})`,
        );
      }
      // Read back: a boolean, nothing else kept.
      let same = false;
      try {
        const fd = this.deps.fs.open(livePath, READ_FLAGS);
        try {
          same = sameBytes(this.deps.fs.readAll(fd), target);
          record.writtenGeneration = this.deps.fs.fstat(fd).generation;
        } finally {
          this.closeQuietly(ear, fd);
        }
      } catch (error) {
        this.unexpected(ear, "read_back", error);
        same = false;
      }
      if (!same) {
        return this.restore(
          ear,
          record,
          "the live file did not read back as the target",
        );
      }
      record.why = null;
      try {
        this.enter(ear, record, "written");
      } catch {
        // The swap is good; only its record isn't. Never rolled back for that: said, left for
        // a person, and a restart's recover reads the files and finds it written.
        return this.halt(
          ear,
          record,
          "the swap was written, but its state could not be saved",
        );
      }
      this.log("info", "account_swap.written", {
        ear,
        from: record.from,
        to: record.to,
      });
      return "written";
    } finally {
      this.unlock(ear, lock);
    }
  }

  // ---- rollback (§5) -----------------------------------------------------------------------

  /**
   * Restores the outgoing login after a written swap failed (§5's triggers that come later,
   * from the resume and verify step, call this too). Only while no Claude Code runs for the
   * seat; once per swap. Never throws.
   */
  public async rollback(
    ear: string,
    why: string,
  ): Promise<SwapPhase | "none" | "unreadable"> {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    if (!record || record.phase !== "written") return "none";
    try {
      return this.rollbackNow(ear, record, why);
    } catch (error) {
      this.unexpected(ear, "rollback", error);
      return record.phase;
    }
  }

  private rollbackNow(ear: string, record: SwapRecord, why: string): SwapPhase {
    const config = this.configOf(ear);
    if (!config?.claudeConfigDir) {
      return this.halt(ear, record, `${why}; the seat's config is gone`);
    }
    if (record.rolledBack) {
      return this.halt(
        ear,
        record,
        `${why}; a rollback already ran for this swap`,
      );
    }
    const writer = this.liveWriter(ear, record, config.claudeConfigDir);
    if (writer !== null) {
      // Not consumed: a rollback while a Claude Code runs waits for a seam (§5).
      this.log("warn", "account_swap.rollback_waits", { ear, why: writer });
      return record.phase;
    }
    const lock = this.lockSeat(ear, config.claudeConfigDir, "rollback");
    if ("why" in lock) return record.phase;
    try {
      return this.restore(ear, record, why);
    } finally {
      this.unlock(ear, lock);
    }
  }

  /** The reverse write, under a lock the caller holds. Never throws. */
  private restore(ear: string, record: SwapRecord, why: string): SwapPhase {
    const config = this.configOf(ear);
    const dir = config?.claudeConfigDir ?? null;
    const backups = config?.accountFlip.swap.backupDir ?? null;
    if (record.rolledBack) {
      return this.halt(
        ear,
        record,
        `${why}; a rollback already ran for this swap`,
      );
    }
    const state = this.states.get(ear);
    if (state && !state.ineligible.includes(record.to)) {
      state.ineligible.push(record.to);
    }
    record.rolledBack = true;
    record.why = why;
    try {
      this.enter(ear, record, "rolling_back");
    } catch {
      return this.halt(
        ear,
        record,
        `${why}; the rollback could not be written ahead`,
      );
    }
    if (dir === null || backups === null || record.backup === null) {
      return this.halt(
        ear,
        record,
        `${why}; no backup of the outgoing login to restore`,
      );
    }
    const livePath = join(dir, LIVE_NAME);
    const tempPath = join(dir, SWAP_TEMP_NAME);
    try {
      this.checkBackupDir(ear, backups);
      // The live bytes first, so nothing is lost.
      let present: SwapStat | undefined;
      try {
        present = this.deps.fs.lstat(livePath);
      } catch (error) {
        this.unexpected(ear, "restore", error);
        throw new Refusal(
          `the live file can't be looked at (${errorCode(error)})`,
        );
      }
      if (present !== undefined) {
        const now = this.readChecked(
          ear,
          livePath,
          "the seat's live credentials file",
        );
        this.backup(ear, backups, record.to, record.id, now.bytes, true);
      }
      const old = this.readChecked(
        ear,
        join(backups, record.backup),
        "the backup",
      );
      const identity = this.createFile(ear, tempPath, old.bytes, (made) => {
        record.temp = made;
        return this.save(ear);
      });
      try {
        this.deps.fs.rename(tempPath, livePath);
      } catch (error) {
        this.unexpected(ear, "rename", error);
        if (this.renamed(ear, dir, identity) !== "yes") {
          throw new Refusal(
            `the restoring rename failed (${errorCode(error)})`,
          );
        }
      }
      record.temp = null;
      this.fsyncDir(dir);
      const fd = this.deps.fs.open(livePath, READ_FLAGS);
      let same: boolean;
      try {
        same = sameBytes(this.deps.fs.readAll(fd), old.bytes);
      } finally {
        this.closeQuietly(ear, fd);
      }
      if (!same) {
        throw new Refusal("the restored file did not read back as the backup");
      }
    } catch (error) {
      if (!(error instanceof Refusal)) this.unexpected(ear, "restore", error);
      this.dropTemp(ear, dir, record);
      return this.halt(
        ear,
        record,
        `${why}; the rollback failed: ${reason(error, "an unexpected failure")}`,
      );
    }
    record.phase = "rolled_back";
    const released = this.releaseHold(ear, record);
    if (released === "not_ours") {
      return this.holdLost(
        ear,
        record,
        `${why}; rolled back to ${record.from}`,
      );
    }
    this.setTyping(ear, false);
    this.save(ear);
    this.log("warn", "account_swap.rolled_back", {
      ear,
      from: record.from,
      to: record.to,
      why,
      holdReleased: released !== "failed",
    });
    this.say(
      ear,
      `account swap for ${ear} rolled back to ${record.from}: ${why}. ${record.to} is not swapped to again until a person clears it${released === "failed" ? ". Its rez hold could not be released yet; the seat stays down until a restart's recover releases it" : ""}`,
    );
    return "rolled_back";
  }

  // ---- endings: never throw -------------------------------------------------------------------

  /**
   * Nothing written (or nothing left written): the rez hold released, so the seat's own resume
   * brings it back on the old account. Said in the room only once the stop was under way:
   * before it, the dry run's line is the only output.
   */
  private abandon(ear: string, record: SwapRecord, why: string): SwapPhase {
    const stopped = record.phase !== "armed";
    const config = this.configOf(ear);
    if (config?.claudeConfigDir)
      this.dropTemp(ear, config.claudeConfigDir, record);
    const released = this.releaseHold(ear, record);
    if (released === "not_ours") return this.holdLost(ear, record, why);
    this.setTyping(ear, false);
    record.phase = "abandoned";
    record.why = why;
    this.origins.delete(ear);
    this.save(ear);
    this.log("warn", "account_swap.abandoned", {
      ear,
      from: record.from,
      to: record.to,
      why,
      holdReleased: released !== "failed",
    });
    if (released === "failed") {
      // Never "it resumes": the seat stays held until recover releases the hold.
      this.say(
        ear,
        `account swap for ${ear} abandoned: ${why}. Nothing was written, but its rez hold could not be released yet; the seat stays down until a restart's recover releases it`,
      );
    } else if (stopped) {
      this.say(
        ear,
        `account swap for ${ear} abandoned: ${why}. Nothing was written; it resumes on ${record.from}`,
      );
    }
    return "abandoned";
  }

  /** Left stopped, the rez hold kept, for a person. Said once. */
  private halt(ear: string, record: SwapRecord, why: string): SwapPhase {
    record.phase = "halted";
    record.why = why;
    this.setTyping(ear, false);
    this.origins.delete(ear);
    this.save(ear);
    this.log("warn", "account_swap.halted", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    this.say(
      ear,
      `account swap for ${ear} halted: ${why}. The seat is left stopped, its rez hold kept, for a person`,
    );
    return "halted";
  }

  // ---- after a daemon restart --------------------------------------------------------------

  /**
   * Settles a swap a daemon restart left mid-way (its seam and epoch were memory only). Never
   * resumes a stop: everything before the rename is abandoned; a rename that happened is kept
   * (`written`) only when the live file is the target's stored bytes (compared as bytes: a
   * token that expired since doesn't change what was written). Returns the phase it left.
   * Never throws.
   */
  public recover(ear: string): SwapPhase | "none" | "unreadable" {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    if (
      record &&
      (record.phase === "abandoned" || record.phase === "rolled_back") &&
      record.hold !== null
    ) {
      // A release that failed earlier: retried, ownership still on record. (A halted swap's
      // hold is kept on purpose, for a person, and never released here.)
      try {
        const released = this.releaseHold(ear, record);
        if (released === "not_ours") {
          return this.holdLost(ear, record, "a retried hold release");
        }
      } catch (error) {
        this.unexpected(ear, "recover", error);
      }
      return record.phase;
    }
    if (
      !record ||
      SETTLED.includes(record.phase) ||
      record.phase === "written"
    ) {
      return record?.phase ?? "none";
    }
    try {
      return this.recoverNow(ear, record);
    } catch (error) {
      this.unexpected(ear, "recover", error);
      return record.phase;
    }
  }

  private recoverNow(ear: string, record: SwapRecord): SwapPhase {
    const why = `the daemon restarted while the swap was ${record.phase}`;
    if (record.phase === "armed" || record.phase === "stopping") {
      return this.abandon(ear, record, why);
    }
    const config = this.configOf(ear);
    const dir = config?.claudeConfigDir ?? null;
    if (dir === null || config === undefined) {
      return this.halt(ear, record, `${why}; the seat's config is gone`);
    }
    const lock = this.lockSeat(ear, dir, "recover");
    if ("why" in lock) return record.phase;
    try {
      if (record.phase === "stopped") return this.abandon(ear, record, why);
      const backups = config.accountFlip.swap.backupDir;
      if (record.backup === null || backups === null) {
        return this.halt(ear, record, `${why}; no backup on record`);
      }
      let live: Buffer;
      let old: Buffer;
      try {
        live = this.readChecked(
          ear,
          join(dir, LIVE_NAME),
          "the seat's live credentials file",
        ).bytes;
        old = this.readChecked(
          ear,
          join(backups, record.backup),
          "the backup",
        ).bytes;
      } catch (error) {
        return this.halt(
          ear,
          record,
          `${why}; ${reason(error, "an unexpected failure")}`,
        );
      }
      if (sameBytes(live, old)) {
        // The outgoing login is what is live: the rename never happened, or the rollback's did.
        if (record.phase === "rolling_back") {
          this.dropTemp(ear, dir, record);
          record.phase = "rolled_back";
          this.save(ear);
          if (this.releaseHold(ear, record) === "not_ours") {
            return this.holdLost(ear, record, why);
          }
          return "rolled_back";
        }
        return this.abandon(ear, record, why);
      }
      if (record.phase === "rolling_back") {
        return this.halt(ear, record, `${why}; the rollback did not finish`);
      }
      // writing: the rename happened if the live file is now the target's stored bytes.
      let target: Buffer | null = null;
      try {
        target = this.targetBytes(ear, config, record, null, false);
      } catch (error) {
        this.log("warn", "account_swap.recover_target", {
          ear,
          why: reason(error, "an unexpected failure"),
        });
        target = null;
      }
      if (target !== null && sameBytes(live, target)) {
        this.dropTemp(ear, dir, record);
        record.writtenGeneration = this.generation(ear, dir);
        try {
          this.enter(ear, record, "written");
        } catch {
          return this.halt(
            ear,
            record,
            `${why}; the swap was written, but its state could not be saved`,
          );
        }
        return "written";
      }
      return this.halt(
        ear,
        record,
        `${why}; the live file is neither the outgoing login nor the target`,
      );
    } finally {
      this.unlock(ear, lock);
    }
  }

  /** A person clears a target a rollback marked. */
  public clearIneligible(ear: string, label: string): boolean {
    const state = this.load(ear);
    if ("unreadable" in state) return false;
    const before = state.ineligible.length;
    state.ineligible = state.ineligible.filter((one) => one !== label);
    if (state.ineligible.length === before) return false;
    return this.save(ear);
  }

  /** ear_status's view: labels, phase, times, why. No generation, pid set, file name or path. */
  public view(ear: string): object {
    const state = this.load(ear);
    if ("unreadable" in state) {
      return {
        enabled: this.ready(this.configOf(ear)),
        unreadable: state.unreadable,
      };
    }
    const record = state.swap;
    return {
      enabled: this.ready(this.configOf(ear)),
      phase: record?.phase ?? null,
      from: record?.from ?? null,
      to: record?.to ?? null,
      armedAt: record?.armedAt ?? null,
      armExpiresAt: record?.armExpiresAt ?? null,
      updatedAt: record?.updatedAt ?? null,
      rolledBack: record?.rolledBack ?? false,
      why: record?.why ?? null,
      ineligible: [...state.ineligible],
    };
  }
}
