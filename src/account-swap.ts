/**
 * Account flip, the swap (#181, second slice): move an exhausted Claude Code seat's live login
 * to the account the dry run chose, at a seam, never mid-turn. The design is the #181 swap
 * comment, sections 1 to 6, with section 4's verification as the "§8 q3" comment changed it;
 * this module is those, proven on a fake process table, a fake fetch and planted dummy
 * credentials in temp dirs. The daemon (`src/daemon.ts`) drives it for an ear whose
 * `accountFlip.swap.enabled` is on (off by default): `arm` on the dry run's flip decision,
 * `seam` from the holder session's Stop hook (with its CLAUDE_PID), `sessionStart` from the
 * SessionStart hook, `resume`, `rollback` and `expire` from its poll, `recover` at its start.
 *
 * One swap, per ear, one phase at a time, written ahead to the ear's runtime state before each
 * step that touches anything:
 *
 *   armed → stopping → stopped → writing → written                       (`seam`)
 *         → relabelling → resuming → verifying → verified                (`resume`)
 *
 * or `abandoned` (before the write, nothing written: the seat resumes on the old account; after
 * it, a different session or a second Claude Code came up: nothing more is written while a
 * process runs), `rolled_back` (the outgoing login restored), `rollback_due` (a §5 trigger after
 * the resume: the swap's own rez hold taken first, the resumed Claude Code stopped at an idle
 * seam, then restored once no Claude Code runs for the seat), `verified_unlabelled` (the login
 * proven, `.claude.json` not yet relabelled), `unconfirmed` (not proven either way within the
 * bound: nothing rolled back), `held_elsewhere` (written, but a hold not the swap's keeps the
 * seat down: parked, no bound runs, nothing rolled back or barred, rez asked again on each poll
 * and in `recover`), or `halted` (left stopped, the rez hold kept, for a person). Every bound
 * is decided first: what arrives after it never makes a swap verified. From the write on,
 * `.claude.json` is untrusted (`liveTrusted`) until it names the account whose login is live. A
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
 * - **The rez hold** (q2, 🌿 on #181), in a file of its own. rez (frond-fleet >= 0.2.30) holds
 *   a seat while its plain SEAT_REZ_DISABLED file exists or `${SEAT_REZ_DISABLED}.d/` holds a
 *   regular non-dot file. The dir must be a 0700 directory of the daemon's user, every ancestor of
 *   it one no one else can rename it out of, its path canonical and alias-free (no symlink in
 *   it: rez and the swap use that spelling), each component's identity unchanged since arm
 *   (checked at arm, at the take and right before the stop). The
 *   swap writes only `frond-ear-swap.<ear>` in that dir (config
 *   `rezHoldDir`) and removes only that name, after checking its nonce: it never reads, renames
 *   or removes the plain file a person uses, so it can never remove a person's hold. The seat's
 *   own `seat-rez.sh --is-held` (config `rezScript`) is asked, never assumed: at arm (a reader
 *   that can't answer, an older rez, refuses: it would ignore the dir), before the hold is taken
 *   (held means held down on purpose), after it is taken (it must read held, or the swap
 *   releases and abandons without stopping anything), and after every release (what it says is
 *   recorded and is what the room hears). Ownership stays recorded until the release, or the
 *   file's absence, is proven; a failed release is retried by `recover`; a halted swap's hold is
 *   kept for a person.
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
 *   its environment, which only Claude Code's default `~/.claude` would do; a seat whose dir is
 *   `~/.claude` by real path (a symlink alias included) is refused, at config and wherever the
 *   swap acts. A `~/.claude` that doesn't exist can't be the seat's dir; any other failure to
 *   resolve either path refuses. And a process another user runs.
 * - **Documented limits.** On a host whose `/proc` is mounted with `hidepid=1`, other users'
 *   status files can't be read, so the same-uid scan reads them as "can't tell" and the swap
 *   always refuses there. A hold file holding a prefix of the swap's own nonce text (a write a
 *   crash cut short) is released as its own: safe only because nothing else writes that name.
 * - **The write** (§3): one swap per seat dir across daemons by a kernel-released lock; the
 *   outgoing live file backed up from an O_NOFOLLOW fd; the target's bytes (from the checked fd)
 *   written to a 0600 temp beside the live file, its identity recorded before any byte, fsynced,
 *   renamed over it, the directory fsynced, and read back with `timingSafeEqual`. Only the
 *   boolean is kept. Whether a rename happened is read from the files, never inferred from a
 *   throw.
 * - **Rollback** (§5): the same procedure in reverse from the backup, once per swap. A flip
 *   back to an account with a backup newer than its stored file is refused until #181 q5 says
 *   which copy to use. The swap's own rez hold is proven first, before the seat is read or
 *   touched (open question 1 on #185, 🌿's race: without it rez could relaunch the seat between
 *   polls): one on record must hold its nonce at its canonical name (gone: taken again; anything
 *   else waits), none on record is taken only while rez reads the seat as not held (held: a hold
 *   not the swap's keeps it down; it waits, said once, nothing taken, read or stopped), in the
 *   hold dir pinned at arm (path and `dev:ino`, kept in the state across a restart), and rez must
 *   read it held. It is kept through the wait, the stop and the restore. Any other hold (the
 *   plain file, looked at by lstat only, or another entry in the hold dir) parks it whenever it
 *   appears, before the stop, after the seam and right before the reverse rename and the reverse
 *   relabel: nothing stopped or written, the swap's own hold kept, said once, looked at again on
 *   later polls (🌿 on #186: a person's account move writes a fresh login). A resumed Claude Code
 *   that still runs is stopped at an idle seam with the forward stop's steps (delivery held from
 *   the first pane read, the pane read idle twice, the version pin, custody and the hold read
 *   again right before SIGTERM, `stopMs`), within `rollbackSeamMs` of the hold; none by then, or
 *   a refusal, halts for a person with the hold kept and nothing written. rez is asked every
 *   `swap.heldPollMs` while it waits, at once in `recover` and before any write; the hold file
 *   and the seat are read on every poll. The
 *   target stays the expected label until the reverse rename lands, the outgoing one after;
 *   `recover` finishes a cut-short reverse relabel only with that same hold proven first, never
 *   under a running Claude Code.
 * - **Relabel** (§8 q3): Claude Code 2.1.316 keeps `.claude.json`'s `oauthAccount` on the old
 *   account after a byte swap while its `profileFetchedAt` is fresh. So, still stopped, after the
 *   rename and its read-back, only `oauthAccount.profileFetchedAt` is removed: the file opened
 *   O_NOFOLLOW (regular, the daemon's own, one name), parsed (a number that would not be
 *   rewritten exactly refuses), written to a temp beside it (O_CREAT|O_EXCL|O_NOFOLLOW, its
 *   mode kept, its identity recorded first), fsynced, the no-writer scan run again, renamed
 *   over, the dir fsynced, re-parsed and compared with the old object minus that one key; any
 *   difference restores the old bytes and halts. Nothing missing (no `oauthAccount`, no stamp)
 *   is skipped and recorded. On its next start Claude Code fetches the profile with the new
 *   token and relabels itself; frond-ear never writes an account field or an email.
 * - **Resume** (§4, 🌿's hold contract): the swap's own rez hold released (`--is-held` asked
 *   after), and frond-ear never starts a session: it waits, bounded (`swap.resumeMs`), for the
 *   pinned session's SessionStart (with its Claude Code's pid) and the shim re-attaching for it.
 *   The bound starts only once rez reads the seat as not held, and rez is asked on each poll
 *   until the seat is back: held (or no answer) parks the swap (`held_elsewhere`), with no
 *   bound running and nothing rolled back or barred; parked, rez is asked again only every
 *   `swap.heldPollMs` (a minute by default), and at once by `recover`. Another session, or a second process on
 *   the seat's dir, abandons: said once, nothing written while a process runs.
 * - **Verify** (§8 q3): (a) the live file read through the same checked descriptor, its token
 *   sent only to the profile endpoint by the injected fetch, and only whether `account.uuid` is
 *   the target's kept; (b) `.claude.json` names the target, polled within a bound; (c) a usage
 *   read with that token is a known level below the trigger (only such a reading is kept; an
 *   unknown or failed one, or one at the trigger, is asked again next poll). All three: `verified`, one room
 *   line. (a) without (b): `verified_unlabelled`, and `liveTrusted` reads false for the ear
 *   until `.claude.json` names the target. (a) false, `.claude.json` naming neither account, an
 *   exhausted reading or repeated refusals: the rollback (§5), once no process runs.
 * - **Version pin** (§8 q3): the relabel holds for the Claude Code versions it was proved on.
 *   `swap.provedVersions` names them (empty by default: nothing arms); the seat's version is
 *   read at arm and must be the stopped process's at the seam.
 * - **Never** (§6): a token, a digest of one, a stored file's path or any `.claude.json` field
 *   but the uuid is logged, said, stored or shown. Labels, phases, pids, file generations
 *   (device, inode, size, mtime), errno codes and the rez hold's own path only (its dir's path
 *   pinned only as a sha-256). Nothing here
 *   refreshes a token or starts a session. A room line, a log line or the delivery hold failing
 *   never changes what the swap does.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import {
  canonicalPath,
  CLAUDE_VERSION,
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
import {
  LIVE_TOKEN_REFUSED,
  readProfileMatches,
  readUsageWithToken,
  type QuotaFetch,
  type QuotaReading,
} from "./quota.ts";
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
  /** While waiting for the pinned session to come back, how often to look. */
  resumePollMs: 5_000,
  /** After it is back, how long the verify may take (Claude Code relabels itself at start). */
  verifyMs: 3 * 60_000,
  verifyPollMs: 10_000,
  /** HTTP 401s in a row on the live login's reads that are a rollback trigger (§5). */
  refusals: 3,
  /**
   * A due rollback (§5) whose resumed Claude Code still runs: how long, from the swap's own rez
   * hold taken for it, the seat may take to reach an idle seam to be stopped at. Past it: halted
   * for a person, the hold kept, nothing written. The forward swap's arm window.
   */
  rollbackSeamMs: ELECTIVE_LIMITS.armMs,
} as const;

const LIVE_NAME = ".credentials.json";
/**
 * The temp a target is written to, beside the live file. One fixed name: the outbound file
 * guard protects it by path (`seatCredentialPaths`), and a crash's leftover is found by name.
 */
export const SWAP_TEMP_NAME = ".credentials.json.frond-ear-swap";
/** The sidecar locked for one swap per seat dir across daemons (the `db-lock.ts` pattern). */
export const SWAP_LOCK_NAME = ".frond-ear-swap.lock";
const CLAUDE_JSON = ".claude.json";
/** The temp the relabelled `.claude.json` is written to, beside it. Protected like the other. */
export const RELABEL_TEMP_NAME = ".claude.json.frond-ear-relabel";

/**
 * The Claude Code version a pid runs, from its executable's path: the native install keeps each
 * version at `…/versions/<x.y.z>`. Undefined when that can't be read or isn't that shape (an
 * npm install runs as node): the swap then refuses. Never throws.
 */
export function claudeVersionOf(pid: number): string | undefined {
  try {
    const exe = readlinkSync(`/proc/${pid}/exe`);
    const version = /\/versions\/([^/]+)$/u.exec(exe)?.[1];
    return version !== undefined && CLAUDE_VERSION.test(version)
      ? version
      : undefined;
  } catch {
    return undefined;
  }
}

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
  /** A new directory (not recursive). */
  mkdir(path: string, mode: number): void;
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
  mkdir: (path, mode) => {
    mkdirSync(path, { mode });
  },
};

/** One process of the daemon's user, and its CLAUDE_CONFIG_DIR (null unset, undefined unreadable). */
export interface SameUserProcess {
  pid: number;
  configDir: string | null | undefined;
}

const CONFIG_KEY = Buffer.from("CLAUDE_CONFIG_DIR=");

/** Reads one /proc file whole. Injectable so a test can fault it. */
export type ProcRead = (path: string) => Buffer;
const procRead: ProcRead = (path) => readFileSync(path);

/** A read error that means the process is gone (it exited meanwhile), not that it hides. */
const gone = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
};

/**
 * The CLAUDE_CONFIG_DIR in an environ file: read as bytes, only that one key looked for, the
 * buffer dropped on return. Null when unset; undefined when it can't be read; "gone" when the
 * process exited meanwhile.
 */
function readConfigDir(
  path: string,
  read: ProcRead = procRead,
): string | null | undefined | "gone" {
  let environ: Buffer;
  try {
    environ = read(path);
  } catch (error) {
    return gone(error) ? "gone" : undefined;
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
 * CLAUDE_CONFIG_DIR. Another uid's process is skipped without reading its environment. Only a
 * process that exited during the scan (ENOENT, ESRCH) is skipped; any other error reading its
 * status or environ, or a status with no Uid line, is listed with an unreadable
 * (`undefined`) dir: whose it is and what it uses can't tell. Undefined when `root` can't be
 * listed.
 */
export function scanSameUser(
  root: string,
  uid: number,
  self: number,
  read: ProcRead = procRead,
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
      status = read(join(root, name, "status")).toString("utf8");
    } catch (error) {
      if (!gone(error)) found.push({ pid, configDir: undefined });
      continue;
    }
    const real = /^Uid:\s+(\d+)/mu.exec(status)?.[1];
    if (real === undefined) {
      found.push({ pid, configDir: undefined });
      continue;
    }
    if (Number(real) !== uid) continue;
    const configDir = readConfigDir(join(root, name, "environ"), read);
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
  | "relabelling"
  | "resuming"
  | "held_elsewhere"
  | "verifying"
  | "verified"
  | "verified_unlabelled"
  | "unconfirmed"
  | "rollback_due"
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
  "relabelling",
  "resuming",
  "held_elsewhere",
  "verifying",
  "verified",
  "verified_unlabelled",
  "unconfirmed",
  "rollback_due",
  "rolling_back",
  "rolled_back",
  "halted",
  "abandoned",
];
const SETTLED: readonly SwapPhase[] = [
  "rolled_back",
  "halted",
  "abandoned",
  "verified",
  "verified_unlabelled",
  "unconfirmed",
];
/** After the write, before it settles: what `resume` carries on. */
const RESUMING: readonly SwapPhase[] = [
  "written",
  "relabelling",
  "resuming",
  "held_elsewhere",
  "verifying",
];
/** What the relabel did: removed the stamp, found none to remove, or refused (nothing written). */
export type RelabelOutcome = "removed" | "no_account" | "no_stamp" | "refused";
const RELABELS: readonly string[] = [
  "removed",
  "no_account",
  "no_stamp",
  "refused",
];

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
  /** Where that hold is (the swap's own file in the rez hold dir): released there. */
  holdPath: string | null;
  /**
   * The rez hold dir as pinned at arm: its canonical path (as a sha-256, so the state keeps no
   * second path), and its path components' identities
   * (`dev:ino`; the dir's own from when it was made). Every later take, the rollback's included,
   * must find the same path and the same identities.
   */
  holdPin: HoldPin | null;
  /** What the seat's rez answered `--is-held` after the hold was last released. */
  rezAfter: "held" | "not-held" | "unknown" | null;
  rolledBack: boolean;
  /** The Claude Code version the seat ran at arm (one of `swap.provedVersions`). */
  claudeVersion: string | null;
  /** The resumed Claude Code's version, as read when it came back. */
  resumedVersion: string | null;
  /** When the outgoing account's exhausted window resets (from the dry run's reading). */
  fromResetsAt: number | null;
  /** What the relabel of `.claude.json` did (§8 q3); null until it ran. */
  relabel: RelabelOutcome | null;
  /** The relabel temp's `dev:ino`, recorded before any byte. */
  relabelTemp: string | null;
  /** The bound on the pinned session coming back, and on the verify. */
  resumeBy: number | null;
  verifyBy: number | null;
  /** A due rollback's bound on the resumed seat reaching a seam to stop at; null until it runs. */
  rollbackBy: number | null;
  /**
   * The live credentials file's generation when a due rollback first parked on a hold not the
   * swap's (🌿 on #186); null when not parked. Changed by the time that hold is lifted: halted.
   */
  parkGeneration: string | null;
  /**
   * The live credentials file's generation at the rollback stop's last check before SIGTERM
   * (🪨 on #186); null when no stop is in flight. The reverse write runs only onto that same
   * generation: changed (or unreadable) by then, halted.
   */
  stopGeneration: string | null;
  /**
   * The live credentials file's generation since a rollback poll first saw no Claude Code (and
   * nothing else) running for the seat; null while one runs. Only a running Claude Code
   * refreshes its own token, so while none does, the login changing between polls is someone
   * else's write: halted. Kept across a restart.
   */
  idleGeneration: string | null;
  /**
   * What a due rollback's last poll waited on (fixed words: a seam, a hold condition, a writer,
   * a profile read with no answer); null before any wait. A halt past its bound names it, kept
   * across a restart, so the halt says what it was actually waiting on.
   */
  waitingOn: string | null;
  /** The resumed Claude Code (from its SessionStart) and the shim's ancestors when it came back. */
  resumedPid: number | null;
  resumedHostPids: number[];
  armedAt: number;
  armExpiresAt: number;
  updatedAt: number;
  why: string | null;
}

export interface SwapState {
  swap: SwapRecord | null;
  /** Targets a rollback marked: never swapped to again until a person clears them. */
  ineligible: string[];
  /**
   * The account uuid the seat's `.claude.json` must name before it is trusted again to say
   * which account is in use (a swap whose relabel had not landed); null: trusted.
   */
  expect: string | null;
}

/** A stored state that can't be read: refused, never repaired or overwritten. Fixed words. */
export class SwapStateError extends Error {}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const GENERATION = /^\d+:\d+:\d+:\d+$|^absent$|^unreadable$/u;
const REAL_GENERATION = /^\d+:\d+:\d+:\d+$/u;
const IDENTITY = /^\d+:\d+$/u;
/** A recorded wait's words: one line of printable text, bounded. */
const WAITING = /^[^\u0000-\u001f\u007f]{1,600}$/u;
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
  if (raw === undefined) return { swap: null, ineligible: [], expect: null };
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
  // Fields this slice added read as null when absent (a state from before it).
  const expectRaw = v.expect ?? null;
  if (
    expectRaw !== null &&
    (typeof expectRaw !== "string" || !UUID.test(expectRaw))
  ) {
    throw new SwapStateError(
      "the swap's stored state has a malformed expected account",
    );
  }
  const expect = expectRaw as string | null;
  if (v.swap === null) return { swap: null, ineligible, expect };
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
  const later = (field: string, re: RegExp): string | null =>
    (r[field] ?? null) === null ? null : str(field, re);
  const laterTime = (field: string): number | null =>
    (r[field] ?? null) === null ? null : time(field);
  const pinRaw = r.holdPin ?? null;
  let holdPin: SwapRecord["holdPin"] = null;
  if (pinRaw !== null) {
    const pin = pinRaw as { at?: unknown; ancestors?: unknown; dir?: unknown };
    if (
      typeof pinRaw !== "object" ||
      Array.isArray(pinRaw) ||
      typeof pin.at !== "string" ||
      !SHA256.test(pin.at) ||
      !Array.isArray(pin.ancestors) ||
      pin.ancestors.length > 256 ||
      !pin.ancestors.every((x) => typeof x === "string" && IDENTITY.test(x)) ||
      (pin.dir !== null &&
        (typeof pin.dir !== "string" || !IDENTITY.test(pin.dir)))
    ) {
      throw bad("holdPin");
    }
    holdPin = {
      at: pin.at,
      ancestors: [...(pin.ancestors as string[])],
      dir: pin.dir as string | null,
    };
  }
  const resumedPid = r.resumedPid ?? null;
  if (resumedPid !== null && !pidOk(resumedPid)) throw bad("resumedPid");
  const relabel = r.relabel ?? null;
  if (
    relabel !== null &&
    (typeof relabel !== "string" || !RELABELS.includes(relabel))
  ) {
    throw bad("relabel");
  }
  if (r.holdPath !== null && !PATH(r.holdPath)) throw bad("holdPath");
  if (typeof r.rolledBack !== "boolean") throw bad("rolledBack");
  if (r.why !== null && typeof r.why !== "string") throw bad("why");
  if (
    r.rezAfter !== null &&
    r.rezAfter !== "held" &&
    r.rezAfter !== "not-held" &&
    r.rezAfter !== "unknown"
  ) {
    throw bad("rezAfter");
  }
  return {
    ineligible,
    expect,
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
      holdPin,
      rezAfter: r.rezAfter as SwapRecord["rezAfter"],
      rolledBack: r.rolledBack,
      claudeVersion: later("claudeVersion", CLAUDE_VERSION),
      resumedVersion: later("resumedVersion", CLAUDE_VERSION),
      fromResetsAt: laterTime("fromResetsAt"),
      relabel: relabel as RelabelOutcome | null,
      relabelTemp: later("relabelTemp", IDENTITY),
      resumeBy: laterTime("resumeBy"),
      verifyBy: laterTime("verifyBy"),
      rollbackBy: laterTime("rollbackBy"),
      parkGeneration: later("parkGeneration", GENERATION),
      stopGeneration: later("stopGeneration", GENERATION),
      idleGeneration: later("idleGeneration", GENERATION),
      waitingOn: later("waitingOn", WAITING),
      resumedPid: resumedPid as number | null,
      resumedHostPids:
        r.resumedHostPids === undefined ? [] : pids("resumedHostPids"),
      armedAt: time("armedAt"),
      armExpiresAt: time("armExpiresAt"),
      updatedAt: time("updatedAt"),
      why: r.why as string | null,
    },
  };
}

/**
 * A JSON object, parsed so that a rewrite keeps every value: "inexact" when any number's text
 * would not come back the same from JSON.stringify (a value past 2^53, `1.0`, `1e3`), and the
 * caller then writes nothing. Never throws.
 */
function parseExact(
  bytes: Buffer,
): Record<string, unknown> | "not_object" | "inexact" {
  let exact = true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      bytes.toString("utf8"),
      (_key: string, value: unknown, context?: { source?: string }) => {
        if (
          typeof value === "number" &&
          (context?.source === undefined ||
            JSON.stringify(value) !== context.source)
        ) {
          exact = false;
        }
        return value;
      },
    );
  } catch {
    return "not_object";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "not_object";
  }
  return exact ? (parsed as Record<string, unknown>) : "inexact";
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
  /** The seat's rez reader: `<rezScript> --is-held` (`rezIsHeld`). Never throws by contract. */
  isHeld(rezScript: string, plainHold: string): Promise<RezAnswer>;
  /** The home dir whose `.claude` is Claude Code's default config dir (`os.homedir`). */
  home?(): string;
  /** The verify's reads (profile, usage): injected, like the quota alert's. */
  fetch: QuotaFetch;
  /** The Claude Code version the seat runs now (the attached shim's Claude Code), or undefined. */
  seatVersion(ear: string): string | undefined;
  /** The Claude Code version a pid runs (`claudeVersionOf`), or undefined. */
  versionOf(pid: number): string | undefined;
}

/** What the seat's rez reader says: `held`, `not-held`, or why it gave no such answer. */
export type RezAnswer = "held" | "not-held" | { unsupported: string };

export const REZ_READER_TIMEOUT_MS = 5_000;

/**
 * Asks the seat's own `seat-rez.sh --is-held` (frond-fleet >= 0.2.30) whether rez reads the seat
 * as held: argv only, no shell, an environment of SEAT_REZ_DISABLED (the plain hold file), PATH
 * and HOME only, bounded. An older rez answers with a usage error: `unsupported`. Never throws.
 */
export function rezIsHeld(
  rezScript: string,
  plainHold: string,
  timeoutMs: number = REZ_READER_TIMEOUT_MS,
): Promise<RezAnswer> {
  return new Promise((resolve) => {
    try {
      execFile(
        rezScript,
        ["--is-held"],
        {
          env: {
            SEAT_REZ_DISABLED: plainHold,
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? homedir(),
          },
          timeout: timeoutMs,
          maxBuffer: 4096,
          encoding: "utf8",
        },
        (error, stdout) => {
          const word = typeof stdout === "string" ? stdout.trim() : "";
          if (error === null && (word === "held" || word === "not-held")) {
            resolve(word);
            return;
          }
          const code = (error as { code?: unknown } | null)?.code;
          resolve({
            unsupported:
              error === null
                ? "no held or not-held answer"
                : typeof code === "number"
                  ? `exit ${code}`
                  : errorCode(error),
          });
        },
      );
    } catch (error) {
      resolve({ unsupported: errorCode(error) });
    }
  });
}

/** Why a step can't go on; thrown inside the swap, caught at its edge. Fixed words only. */
class Refusal extends Error {}

/** A hold not the swap's, found right before a reverse write that may park. Fixed words only. */
class Parked extends Error {}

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
 * The rez hold dir as pinned at arm: `at`, the sha-256 of its canonical path (the state keeps
 * no second path), and its components' `dev:ino`.
 */
type HoldPin = { at: string; ancestors: string[]; dir: string | null };

const SHA256 = /^[0-9a-f]{64}$/u;

/** What a hold pin keeps of the hold dir's path. */
const pathPin = (dir: string): string =>
  createHash("sha256").update(dir).digest("hex");

/** The swap's own hold file in the rez hold dir, and the plain hold file it never touches. */
function holdPaths(
  config: Ready,
  ear: string,
): { dir: string; file: string; plain: string } {
  const dir = (config.accountFlip.swap.rezHoldDir as string).replace(
    /\/+$/u,
    "",
  );
  return {
    dir,
    file: join(dir, `frond-ear-swap.${ear}`),
    plain: dir.slice(0, -".d".length),
  };
}

/** Why a login changed under a hold, or during the stop, halts: never explained, never guessed. */
const PARK_MOVED =
  "the seat's live login changed (or can't be read) while a hold not the swap's stood: a person or the running seat touched it, and which is not guessed, so nothing is written over it";
const STOP_MOVED =
  "the seat's live login changed (or can't be read) during the rollback's stop: a person or the stopping seat touched it, and which is not guessed, so nothing is written over it";
const IDLE_MOVED =
  "the seat's live login changed (or can't be read) between two polls while no Claude Code ran for it: a person or a process wrote it, and which is not guessed, so nothing is written over it";
const POLL_MOVED =
  "the seat's live login changed (or can't be read) while the rollback checked the seat: a person or a process touched it, and which is not guessed, so nothing is written over it";
/**
 * A rollback's live login not proven to be the target's (`targetProven`): fixed words, one
 * clause per outcome, never an account's name, email, uuid or token.
 */
const UNPROVEN = {
  mismatch: "its profile names another account",
  refused: "its profile read was refused (HTTP 401)",
  unnamed: "its profile names no account",
  unread: "no token could be read from its live credentials file",
} as const;
/**
 * A profile read that got no answer (an error, a timeout, another HTTP status, a body that isn't
 * JSON): not an answer about whose login it is, so a rollback waits and asks again on its next
 * poll, within its bound (🌿 on #187, F4). Fixed words.
 */
const PROFILE_UNREAD =
  "whose login is live could not be read from its profile (an error, a timeout or no answer); asked again on the next poll";
const unproven = (outcome: keyof typeof UNPROVEN): string =>
  `the seat's live login is not proven to be the account the swap moved it to (${UNPROVEN[outcome]}): a person may have logged in, and which account is live is not guessed, so nothing is written over it`;

/** A rollback's recorded bound passed while it waited: names what it waited on (fixed words). */
const boundPassed = (cause: string): string =>
  `the rollback's recorded bound passed while it waited (${cause})`;

const READER_TOO_OLD =
  "the seat's rez reader doesn't support the hold dir (needs frond-fleet >= 0.2.30)";

/** What the daemon drives of an `AccountSwap` (a test passes a fake with the same shape). */
export type AccountSwapDriver = Pick<
  AccountSwap,
  | "arm"
  | "seam"
  | "resume"
  | "rollback"
  | "sessionStart"
  | "liveTrusted"
  | "recover"
  | "expire"
  | "active"
  | "view"
>;

export class AccountSwap {
  private readonly deps: AccountSwapDeps;
  /** Only states that were read: nothing saves an ear whose state could not be. */
  private readonly states = new Map<string, SwapState>();
  /** The epoch each armed swap was planned under: memory only (it holds config). */
  private readonly origins = new Map<string, string>();
  private readonly busy = new Set<string>();
  /**
   * A SessionStart that breaks the resumed seat's custody, heard after the write: another
   * session's, or the pinned session's from another Claude Code than the one on record.
   */
  private readonly heard = new Map<string, { why: string }>();
  private readonly holding = new Set<string>();
  /** When rez was last asked for a parked (`held_elsewhere`) swap: memory only. */
  private readonly heldAsked = new Map<string, number>();
  /**
   * When rez was last asked for a rollback's hold, for which swap, and why it waited then (null:
   * it read the swap's own hold as held): memory only, so recover asks at once.
   */
  private readonly rollbackAsked = new Map<
    string,
    { id: string; at: number; why: string | null }
  >();
  /** Rollbacks (`ear:id`) whose park under a hold not the swap's the room has heard: memory only. */
  private readonly parkSaid = new Set<string>();
  /**
   * The hold dir's path and the identities (device, inode) of its path components as checked at
   * arm, and the hold dir's own once it exists. Kept in the swap's state too (`holdPin`), so a
   * restart checks against the same pin.
   */
  private readonly holdIds = new Map<string, HoldPin>();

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
      config.accountFlip.swap.rezHoldDir !== null &&
      config.accountFlip.swap.rezScript !== null &&
      config.accounts.length >= 2 &&
      config.accounts.every((account) => account.accountUuid !== null) &&
      config.claudeConfigDir !== null &&
      !this.onDefaultDir(config.claudeConfigDir) &&
      config.tmuxTarget !== null
    );
  }

  /**
   * Whether the seat dir is Claude Code's default `~/.claude` by real path (a symlink alias is
   * the same dir). A `~/.claude` that doesn't exist (ENOENT) can't be the seat's dir: false. The
   * seat dir not resolving, or `~/.claude` failing any other way, fails closed: true.
   */
  private onDefaultDir(dir: string): boolean {
    let seat: string;
    try {
      seat = this.deps.fs.realpath(dir);
    } catch {
      return true;
    }
    try {
      const home = (this.deps.home ?? homedir)();
      return seat === this.deps.fs.realpath(join(home, ".claude"));
    } catch (error) {
      // No ~/.claude at all: the seat's dir can't be it. Any other error can't tell: refused.
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /** The seat's rez reader, asked now; never throws. */
  private async ask(
    ear: string,
    config: Ready,
  ): Promise<"held" | "not-held" | { unsupported: string }> {
    try {
      return await this.deps.isHeld(
        config.accountFlip.swap.rezScript as string,
        holdPaths(config, ear).plain,
      );
    } catch (error) {
      this.unexpected(ear, "is_held", error);
      return { unsupported: errorCode(error) };
    }
  }

  /** What rez reads now, nothing recorded: an answer it can't give is "unknown". */
  private async heldNow(ear: string): Promise<"held" | "not-held" | "unknown"> {
    const config = this.configOf(ear);
    if (!this.ready(config)) return "unknown";
    const answer = await this.ask(ear, config);
    return answer === "held" || answer === "not-held" ? answer : "unknown";
  }

  /** After a release: what rez reads now, recorded. */
  private async rezNow(
    ear: string,
    record: SwapRecord,
  ): Promise<"held" | "not-held" | "unknown"> {
    const config = this.configOf(ear);
    let said: "held" | "not-held" | "unknown" = "unknown";
    if (this.ready(config)) {
      const answer = await this.ask(ear, config);
      if (answer === "held" || answer === "not-held") said = answer;
    }
    record.rezAfter = said;
    this.save(ear);
    return said;
  }

  /** A version reader's answer, only when it is a version: never throws. */
  private versionNow(
    ear: string,
    read: () => string | undefined,
  ): string | undefined {
    try {
      const version = read();
      return typeof version === "string" && CLAUDE_VERSION.test(version)
        ? version
        : undefined;
    } catch (error) {
      this.unexpected(ear, "version", error);
      return undefined;
    }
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
    if (
      record.claudeVersion === null ||
      !config.accountFlip.swap.provedVersions.includes(record.claudeVersion)
    ) {
      return "the seat's Claude Code version is no longer listed as proved";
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
  public async arm(
    ear: string,
    input: { target: string; origin: string; resetsAt?: number },
  ): Promise<string> {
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
      await this.abandon(ear, current, "no idle seam within the arm window");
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
    if (!this.liveTrusted(ear)) {
      return "not armed: the seat's .claude.json has not relabelled since the last swap, so the account in use is not established";
    }
    // §8 q3: the relabel was read from one Claude Code version; it holds only where proved.
    const proved = config.accountFlip.swap.provedVersions;
    if (proved.length === 0) {
      return "not armed: no Claude Code version is listed as proved for the swap (accountFlip.swap.provedVersions)";
    }
    const version = this.versionNow(ear, () => this.deps.seatVersion(ear));
    if (version === undefined || !proved.includes(version)) {
      return `not armed: the seat's Claude Code version (${version ?? "unreadable"}) is not one the swap was proved on`;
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
    if (current && current.hold !== null) {
      return "not armed: the last swap's rez hold is not released yet (a restart's recover retries it)";
    }
    const dirWhy = this.checkHoldDir(ear, holdPaths(config, ear).dir, "arm");
    if (dirWhy !== null) return `not armed: ${dirWhy}`;
    // The seat's own rez, asked: an older one that ignores the hold dir can't be armed against.
    const answer = await this.ask(ear, config);
    if (answer === "held") {
      return "not armed: the seat's rez reads it as held: held down on purpose";
    }
    if (answer !== "not-held") {
      return `not armed: ${READER_TOO_OLD} (${answer.unsupported})`;
    }
    if (state.swap !== current || this.busy.has(ear)) {
      return "not armed: the swap's state changed while rez was asked";
    }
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
      holdPin: this.holdIds.get(ear) ?? null,
      rezAfter: null,
      rolledBack: false,
      claudeVersion: version,
      resumedVersion: null,
      fromResetsAt:
        typeof input.resetsAt === "number" && Number.isFinite(input.resetsAt)
          ? input.resetsAt
          : null,
      relabel: null,
      relabelTemp: null,
      resumeBy: null,
      verifyBy: null,
      rollbackBy: null,
      parkGeneration: null,
      stopGeneration: null,
      idleGeneration: null,
      waitingOn: null,
      resumedPid: null,
      resumedHostPids: [],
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
      return await this.abandon(
        ear,
        record,
        "no idle seam within the arm window",
      );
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
        return await this.abandon(ear, record, why);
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
    const first = this.recheck(ear, record, record.armedGeneration);
    if (first !== null) return await this.abandon(ear, record, first);
    const running = this.versionNow(ear, () => this.deps.versionOf(claudePid));
    if (running !== record.claudeVersion) {
      return await this.abandon(
        ear,
        record,
        "the Claude Code at the seam is not the version the swap was armed on",
      );
    }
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
      return await this.abandon(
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
      return await this.abandon(
        ear,
        record,
        `account ${record.to} reads ${reading.level} just before the stop`,
      );
    }
    const again = this.recheck(ear, record, record.armedGeneration);
    if (again !== null) return await this.abandon(ear, record, again);

    // The rez hold, in the swap's own file. Someone else holding the seat means held down on
    // purpose (sps#84); a reader that can't say means it can't be relied on to honour ours.
    const before = await this.ask(ear, config);
    if (before !== "not-held") {
      return await this.abandon(
        ear,
        record,
        before === "held"
          ? "the seat's rez reads it as held: held down on purpose"
          : `${READER_TOO_OLD} (${before.unsupported})`,
      );
    }
    const held = this.takeHold(ear, record, config);
    if (held !== null) return await this.abandon(ear, record, held);
    const holding = await this.ask(ear, config);
    if (holding !== "held") {
      return await this.abandon(
        ear,
        record,
        "with the swap's hold set, the seat's rez does not read it as held",
      );
    }

    // The commit point: the same pane, the same process, still the holder's, still idle,
    // every plan check again. Anything else: back to armed, nothing done.
    const same = await readPaneIdentity(this.deps.tmux, argv, pane.paneId);
    const holder = this.deps.hostPids(ear, sessionId);
    if (
      same.kind !== "pane" ||
      same.paneId !== pane.paneId ||
      same.panePid !== pane.panePid
    ) {
      return await this.unhold(ear, record, "the pane changed before the stop");
    }
    if (
      holder === undefined ||
      !holder.includes(pane.panePid) ||
      !holder.includes(claudePid)
    ) {
      return await this.unhold(
        ear,
        record,
        "the session no longer holds the ear",
      );
    }
    const still = await this.idle(argv, pane.paneId);
    if (still !== null) return await this.unhold(ear, record, still);
    const last = this.recheck(ear, record, record.armedGeneration);
    if (last !== null) return await this.abandon(ear, record, last);
    // Claude Code's whole tree, while it still runs: after it exits, its children are
    // reparented and can't be found from it.
    const tree = this.walk(claudePid);
    if (tree === null) {
      return await this.abandon(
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
    if (others !== null) return await this.abandon(ear, record, others);
    // The hold dir again, right before the stop: loosened since the take, the swap's hold could
    // be removed by someone else before rez reads it.
    const dirNow = this.checkHoldDir(ear, holdPaths(config, ear).dir, "stop");
    if (dirNow !== null) return await this.abandon(ear, record, dirNow);

    record.sessionId = sessionId;
    record.claudePid = claudePid;
    record.hostPids = [...holder];
    record.tree = tree;
    try {
      this.enter(ear, record, "stopping");
    } catch (error) {
      return await this.abandon(
        ear,
        record,
        reason(error, "an unexpected failure"),
      );
    }
    try {
      this.deps.procs.terminate(claudePid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        this.unexpected(ear, "terminate", error);
        return await this.abandon(
          ear,
          record,
          `SIGTERM could not be sent (${errorCode(error)})`,
        );
      }
    }
    const deadline = this.deps.clock.now() + SWAP_LIMITS.stopMs;
    while (this.deps.procs.alive(claudePid) || this.deps.attached(ear)) {
      if (this.deps.clock.now() >= deadline) {
        return await this.abandon(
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
      return await this.abandon(
        ear,
        record,
        reason(error, "an unexpected failure"),
      );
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
  private async unhold(
    ear: string,
    record: SwapRecord,
    why: string,
  ): Promise<SwapPhase> {
    const released = this.releaseHold(ear, record);
    if (released === "not_ours") return this.holdLost(ear, record, why);
    if (released === "failed") return await this.abandon(ear, record, why);
    return this.skip(ear, record, why);
  }

  /** The file at the swap's own hold name isn't its own: left in place, for a person. */
  private holdLost(ear: string, record: SwapRecord, why: string): SwapPhase {
    return this.halt(
      ear,
      record,
      `${why}; the file at the swap's own rez hold name is not its own, so it was left in place`,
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
    mode = 0o600,
  ): string {
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, CREATE_FLAGS, mode);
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
        (stat.mode & 0o777) !== mode
      ) {
        throw new Refusal(
          mode === 0o600
            ? "a file the swap created is not the daemon's own 0600 file"
            : "a file the swap created is not the daemon's own, with the mode it replaces",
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

  /**
   * Null when nobody but the daemon's user can remove the swap's hold, else why. The configured
   * rez hold dir is walked as spelled, component by component from `/` with lstat, because that
   * spelling is what rez and the swap use (a realpath would drop the entries used to reach a
   * symlink, and those could be renamed). So it must be canonical and alias-free: every
   * component a real directory, never a symlink (one is named), and realpath of it is itself.
   * Every ancestor must be the daemon's user's or root's and not writable by group or others,
   * unless it is sticky and root's (like /tmp); the hold dir itself the daemon's user's with no
   * group or other permissions. Each component's identity (device, inode) is recorded at arm and
   * must be the same at the take and right before the stop (the hold dir's from when it exists).
   * `when`: at arm an absent hold dir is fine; at the take it is made 0700 (its parent fsynced)
   * and checked the same way; right before the stop it must be there. Never throws.
   */
  private checkHoldDir(
    ear: string,
    dir: string,
    when: "arm" | "take" | "stop",
  ): string | null {
    const { fs } = this.deps;
    const uid = this.deps.procs.uid();
    if (!canonicalPath(dir)) {
      return "the rez hold dir's path is not canonical (no ., .., repeated or trailing slashes)";
    }
    try {
      const parts = dir.split("/").slice(1);
      const ancestors = [
        "/",
        ...parts
          .slice(0, -1)
          .map((_, i) => `/${parts.slice(0, i + 1).join("/")}`),
      ];
      const ids: string[] = [];
      for (const ancestor of ancestors) {
        const stat = fs.lstat(ancestor);
        if (stat === undefined) {
          return `the rez hold dir's ancestor ${ancestor} is missing`;
        }
        if (stat.isSymbolicLink) {
          return `the rez hold dir's path has a symlink at ${ancestor}: rezHoldDir and SEAT_REZ_DISABLED must be spelled without one`;
        }
        const writable = (stat.mode & 0o022) !== 0;
        const sticky = (stat.mode & 0o1000) !== 0;
        if (
          !stat.isDirectory ||
          (stat.uid !== uid && stat.uid !== 0) ||
          (writable && !(sticky && stat.uid === 0))
        ) {
          return `the rez hold dir's ancestor ${ancestor} lets another user rename it away (each must be the daemon's user's or root's, and not writable by group or others unless sticky and root's)`;
        }
        ids.push(stat.identity);
      }
      let stat = fs.lstat(dir);
      if (stat === undefined) {
        if (when === "stop") {
          return "the rez hold dir is gone (renamed or removed), so the swap's hold is not where rez reads it";
        }
        if (when === "take") {
          try {
            fs.mkdir(dir, 0o700);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          this.fsyncDir(dirname(dir));
          stat = fs.lstat(dir);
        }
      }
      if (stat !== undefined) {
        if (stat.isSymbolicLink) {
          return `the rez hold dir's path has a symlink at ${dir}: rezHoldDir and SEAT_REZ_DISABLED must be spelled without one`;
        }
        if (
          !stat.isDirectory ||
          stat.uid !== uid ||
          (stat.mode & 0o077) !== 0
        ) {
          return "the rez hold dir must be a 0700 directory of the daemon's user (not a symlink, no group or other permissions)";
        }
      }
      // A cross-check: an alias-free path is its own real path.
      const resolved = stat === undefined ? dirname(dir) : dir;
      if (fs.realpath(resolved) !== resolved) {
        return "the rez hold dir's path is not its own real path: rezHoldDir and SEAT_REZ_DISABLED must be spelled without an alias";
      }
      const seen = {
        at: pathPin(dir),
        ancestors: ids,
        dir: stat?.identity ?? null,
      };
      const armed = this.holdIds.get(ear) ?? this.pinned(ear);
      if (when === "arm") {
        this.holdIds.set(ear, seen);
      } else if (
        armed === undefined ||
        armed.at !== pathPin(dir) ||
        armed.ancestors.join(",") !== ids.join(",") ||
        (armed.dir !== null && armed.dir !== seen.dir)
      ) {
        return "the rez hold dir's path changed since arm (its spelling, or a component replaced)";
      } else if (armed.dir === null) {
        // Made (or first seen) at the take: from here it must stay the same dir.
        armed.dir = seen.dir;
        this.save(ear);
      }
      return null;
    } catch (error) {
      this.unexpected(ear, "hold_dir", error);
      return `the rez hold dir can't be checked (${errorCode(error)})`;
    }
  }

  /**
   * The arm pin as the ear's state keeps it (after a restart, memory has none): the same object
   * from here on, so a dir first made at a take is kept in both.
   */
  private pinned(ear: string): HoldPin | undefined {
    const pin = this.states.get(ear)?.swap?.holdPin ?? null;
    if (pin === null) return undefined;
    this.holdIds.set(ear, pin);
    return pin;
  }

  /**
   * What is at the swap's own hold name now: its nonce (or a prefix a cut-short write left),
   * nothing, or something else. Read on an O_NOFOLLOW descriptor. Never throws.
   */
  private holdState(
    ear: string,
    record: SwapRecord,
  ): "ours" | "absent" | "not_ours" | "unknown" {
    if (record.hold === null || record.holdPath === null) return "absent";
    const mine = this.holdText(record.hold);
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(record.holdPath, READ_FLAGS);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return "absent";
      if (code === "ELOOP") return "not_ours";
      this.unexpected(ear, "hold_state", error);
      return "unknown";
    }
    try {
      const bytes = fs.readAll(fd);
      return bytes.length > 0 &&
        bytes.length <= mine.length &&
        sameBytes(bytes, mine.subarray(0, bytes.length))
        ? "ours"
        : "not_ours";
    } catch (error) {
      this.unexpected(ear, "hold_state", error);
      return "unknown";
    } finally {
      this.closeQuietly(ear, fd);
    }
  }

  private holdText(nonce: string): Buffer {
    return Buffer.from(`frond-ear account swap ${nonce}\n`);
  }

  /**
   * Sets this swap's own rez hold: the file `frond-ear-swap.<ear>` in the rez hold dir
   * (`${SEAT_REZ_DISABLED}.d`, made 0700 if absent), created exclusively without following a
   * symlink, 0600, holding its nonce; its nonce and path recorded first, the dir fsynced. It
   * never shares a path with a person's hold (the plain file), which it never reads, renames or
   * removes. Null when set; else why not. A failure after the file was made leaves its record:
   * the abandon that follows releases it, or keeps it on record for recover.
   */
  private takeHold(
    ear: string,
    record: SwapRecord,
    config: Ready,
  ): string | null {
    const { dir, file } = holdPaths(config, ear);
    const nonce = randomBytes(8).toString("hex");
    record.hold = nonce;
    record.holdPath = file;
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
    const ready = this.checkHoldDir(ear, dir, "take");
    if (ready !== null) {
      forget();
      return ready;
    }
    let fd: number;
    try {
      fd = fs.open(file, CREATE_FLAGS, 0o600);
    } catch (error) {
      forget();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ELOOP") {
        return "the swap's own rez hold file is already there (a leftover); a person removes it";
      }
      this.unexpected(ear, "hold", error);
      return `the swap's rez hold could not be set (${errorCode(error)})`;
    }
    try {
      fs.writeAll(fd, this.holdText(nonce));
      fs.fsync(fd);
      this.closeQuietly(ear, fd);
      this.fsyncDir(dir);
      return null;
    } catch (error) {
      this.unexpected(ear, "hold", error);
      this.closeQuietly(ear, fd);
      return `the swap's rez hold could not be written (${errorCode(error)})`;
    }
  }

  /**
   * Releases the swap's own rez hold file: its nonce checked on an O_NOFOLLOW descriptor (the
   * whole text, or a prefix of it that a write cut short), then that swap-owned name unlinked
   * and the dir fsynced. Linux has no unlink-by-descriptor, so a file put at that name between
   * the check and the unlink would be removed; only something writing the swap's own name, which
   * nothing else does, could do that. Never the plain hold file.
   *
   * Ownership stays recorded until the release, or the file's absence, is proven: "failed" (the
   * file still there, or unknown) leaves it for recover. "not_ours": a file at that name holds
   * something else; it is left in place.
   */
  private releaseHold(
    ear: string,
    record: SwapRecord,
  ): "released" | "absent" | "not_ours" | "failed" {
    if (record.hold === null) return "released";
    const path = record.holdPath;
    if (path === null) return "failed";
    const mine = this.holdText(record.hold);
    const { fs } = this.deps;
    let outcome: "released" | "absent" | "not_ours" | "failed" = "failed";
    try {
      let fd: number | undefined;
      try {
        fd = fs.open(path, READ_FLAGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") outcome = "absent";
        else if (code === "ELOOP") outcome = "not_ours";
        else throw error;
      }
      if (fd !== undefined) {
        let bytes: Buffer;
        try {
          bytes = fs.readAll(fd);
        } finally {
          this.closeQuietly(ear, fd);
        }
        const ours =
          bytes.length <= mine.length &&
          sameBytes(bytes, mine.subarray(0, bytes.length));
        if (!ours) {
          outcome = "not_ours";
        } else {
          fs.unlink(path);
          outcome = "released";
          try {
            this.fsyncDir(dirname(path));
          } catch (error) {
            // Unlinked; only its durability is in doubt (a crash could bring the hold back,
            // which keeps the seat down: the safe side).
            this.unexpected(ear, "release_hold", error);
          }
        }
      }
    } catch (error) {
      this.unexpected(ear, "release_hold", error);
      outcome = "failed";
    }
    if (outcome === "failed") {
      // What is there now, read again: absent is released; anything else stays on record.
      try {
        if (fs.lstat(path) === undefined) outcome = "absent";
      } catch (error) {
        this.unexpected(ear, "release_hold", error);
      }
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
      return await this.abandon(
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
    if (writer !== null) return await this.abandon(ear, record, writer);
    const lock = this.lockSeat(ear, dir, "write");
    if ("why" in lock) return await this.abandon(ear, record, lock.why);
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
        return await this.abandon(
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
          return await this.abandon(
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
        return await this.restore(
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
          // Only bytes that read back as the target are the swap's own write: a rollback's
          // proof of whose login is live rests on this generation (`targetProven`).
          if (same)
            record.writtenGeneration = this.deps.fs.fstat(fd).generation;
        } finally {
          this.closeQuietly(ear, fd);
        }
      } catch (error) {
        this.unexpected(ear, "read_back", error);
        same = false;
      }
      if (!same) {
        return await this.restore(
          ear,
          record,
          "the live file did not read back as the target",
        );
      }
      record.why = null;
      // From here the live login is the target's while .claude.json names the outgoing one:
      // not trusted to say which account is in use until it names the target (§8 q3).
      this.expectLabel(ear, record.toUuid);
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
   * Restores the outgoing login after a written swap failed, or for a `rollback_due` swap (§5's
   * triggers from the resume and verify step): under the swap's own rez hold, proven (or taken
   * once) before anything else (`holdForRestore`) and kept through a stop wait, the stop and the
   * restore; a resumed Claude Code still running is stopped at an idle seam first
   * (`stopResumed`). Nothing is written while any Claude Code runs for the seat; once per swap.
   * One poll per call: a wait returns `rollback_due`, and the caller polls again. Never throws.
   */
  public async rollback(
    ear: string,
    why: string,
  ): Promise<SwapPhase | "none" | "unreadable"> {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    const finishing = record?.phase === "rolling_back" && record.rolledBack;
    if (
      !record ||
      (record.phase !== "written" &&
        record.phase !== "rollback_due" &&
        !finishing)
    ) {
      return "none";
    }
    if (this.busy.has(ear)) return record.phase;
    this.busy.add(ear);
    try {
      // A restore parked between its credentials rename and its reverse relabel (a hold not the
      // swap's appeared): finished as a restart's recover would, by the same checks.
      if (finishing) return await this.recoverNow(ear, record, why);
      return (await this.rollbackNow(ear, record, why)).phase;
    } catch (error) {
      this.unexpected(ear, "rollback", error);
      return record.phase;
    } finally {
      this.busy.delete(ear);
    }
  }

  /**
   * One poll of a rollback. `waits`: why it did not restore yet (said once by `rollbackDue`);
   * `seam`: it waits for the resumed seat's idle seam, its own hold kept and delivery held.
   */
  private async rollbackNow(
    ear: string,
    record: SwapRecord,
    why: string,
  ): Promise<{
    phase: SwapPhase;
    waits?: string;
    seam?: boolean;
    parked?: boolean;
  }> {
    const config = this.configOf(ear);
    if (!config?.claudeConfigDir) {
      return {
        phase: this.halt(ear, record, `${why}; the seat's config is gone`),
      };
    }
    if (record.rolledBack) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; a rollback already ran for this swap`,
        ),
      };
    }
    const dir = config.claudeConfigDir;
    const resumed = record.phase === "rollback_due";
    const writerNow = () =>
      this.liveWriter(ear, record, dir) ??
      (resumed ? this.resumedWriter(ear, record, dir) : null);
    // Whether this call took the swap's own hold. Only a `written` swap's rollback lets go of a
    // hold it took when it can't run (its seat was stopped by the forward swap and nothing here
    // stops anything); a due rollback keeps it through its stop wait (open question 1, #185).
    let took = false;
    const letGoIfTook = () => {
      if (took && !resumed) this.letGo(ear, record);
    };
    let pinned: string | undefined;
    const parks = (other: string) => ({
      phase: this.parkOther(ear, record, other, pinned),
      waits: other,
      parked: true,
    });
    // 🌫 on #186: every wait records the live login from its first sight (`noteHold`), unless it
    // is one of the three kinds that are not about a hold: the seat's seam (`seam`), a process
    // on the seat's dir (`writer`), the config (`config`). Any other reason, today's hold
    // refusals (a hold not the swap's, rez held or unknown while the swap holds none, the swap's
    // own hold gone, not its own or unreadable at its name, its dir not the one pinned at arm, rez
    // not reading it held, a take that failed) or one added later, records by default, so
    // lifting whatever it was never writes over a login changed meanwhile (`parkMoved`).
    const waits = (
      waiting: string,
      kind: "hold" | "seam" | "writer" | "config" = "hold",
    ): { phase: SwapPhase; waits?: string; seam?: boolean } => {
      const seam = kind === "seam";
      // What it waits on, said as it is: a seam wait says it is one (its own reason is the pane's).
      const cause = seam
        ? `no idle seam to stop the seat at: ${waiting}`
        : waiting;
      // A rollback wait is bounded (from the hold taken for a stop wait, or from a profile read's
      // first unanswered try): past the bound, halted for a person with the hold kept and nothing
      // written, naming what it waited on.
      if (
        record.rollbackBy !== null &&
        this.deps.clock.now() >= record.rollbackBy
      ) {
        return {
          phase: this.halt(
            ear,
            record,
            `${why}; ${boundPassed(cause)}`,
            this.notStopped(record),
          ),
        };
      }
      if (record.waitingOn !== cause) {
        record.waitingOn = WAITING.test(cause) ? cause : "a wait not said";
        this.save(ear);
      }
      // Any wait while a hold not the swap's stands, whatever its own reason (a busy pane read
      // while a person takes the seat down: 🌫 on #186), is a park: that sighting records.
      if (record.hold !== null && this.ready(config)) {
        const other = this.otherHold(ear, config);
        if (other !== null) return parks(other);
      }
      if (kind === "hold") this.noteHold(ear, record, pinned);
      this.log("warn", "account_swap.rollback_waits", { ear, why: waiting });
      if (!seam) this.setTyping(ear, false);
      return { phase: record.phase, waits: waiting, seam };
    };
    // 🌿 on #186 R1: the recorded bound first, as #185 does for its own. Past it, nothing is read,
    // asked, signalled or written: halted for a person, whatever hold the swap has kept.
    if (
      record.rollbackBy !== null &&
      this.deps.clock.now() >= record.rollbackBy
    ) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${boundPassed(record.waitingOn ?? "what it waited on is not on record")}`,
          this.notStopped(record),
        ),
      };
    }
    if (!this.ready(config)) {
      return waits("the swap was turned off or its config changed", "config");
    }
    // 🌫 on #186 (S2): the live login this poll may write over, pinned before its first await
    // (a stop pins it again right before SIGTERM, `stopGeneration`). A hold seen later in the
    // poll records this pin, and the write runs only onto it: a login changed during any await
    // of the poll halts, whatever came and went meanwhile.
    pinned = record.stopGeneration ?? this.generation(ear, dir);
    // The swap's own rez hold first, before the seat is read or touched (🌿's race on #185:
    // without it, rez could relaunch the seat between polls).
    //
    // rez itself is asked at most every `swap.heldPollMs` (and at once in recover, whose memory
    // is empty, and again right before any write, below), not on each poll: a stop wait polls
    // every few seconds, and each ask spawns the seat's rez reader. That is safe because what
    // rez's answer rests on is read on every poll without it: the swap's own file still holding
    // its nonce at its canonical name, in the hold dir pinned at arm (`holdStill`), which rez's
    // predicate reads as held. What only an ask could show (a rez reader replaced by one that
    // ignores the hold dir) can't let a write through: every poll still reads the seat's custody
    // and writers (a relaunched Claude Code holds the ear, runs on the seat's dir), rez is asked
    // again at once before any write, and both are read again after that answer.
    const asked = this.rollbackAsked.get(ear);
    const fresh =
      asked !== undefined &&
      asked.id === record.id &&
      this.deps.clock.now() - asked.at < config.accountFlip.swap.heldPollMs;
    if (fresh && record.hold === null) {
      // Waiting for a hold not the swap's (or a reader that can't answer): asked again later.
      return waits(asked.why ?? "the swap's own rez hold is not taken yet");
    }
    if (fresh) {
      const lost = this.holdStill(ear, record, config);
      if (lost !== null) return waits(lost);
    } else {
      const custody = await this.holdForRestore(ear, record, config);
      this.rollbackAsked.set(ear, {
        id: record.id,
        at: this.deps.clock.now(),
        why: "why" in custody ? custody.why : null,
      });
      if ("why" in custody) {
        // A hold not the swap's seen before the swap's own could be taken (🌿 on #186 R2), or a
        // rez reader that can't answer (held, by #185's rule): the live login is recorded from
        // this first sight, so lifting it never undoes an account move made under it
        // (`parkMoved`, once the swap's own hold is taken).
        if (custody.parks === true) this.parkSeen(ear, record, pinned);
        return waits(custody.why);
      }
      took = custody.took;
    }
    // 🌿 on #186: with the swap's own hold in place rez reads the seat as held whatever else
    // holds it, so another hold is looked for directly. One means someone keeps the seat down
    // for their own work (a person's account move: plain hold, session killed, a fresh login
    // written): nothing is stopped or written, the swap's own hold is kept, and later polls look
    // again. Here, before the stop, again after the seam and right before every reverse write.
    const other = this.otherHold(ear, config);
    if (other !== null) {
      letGoIfTook();
      return parks(other);
    }
    // That hold lifted: only onto the live login it parked on. Anything else halts for a person,
    // the swap's own hold kept, nothing written (no credentials, relabel or .failed backup).
    const moved =
      this.parkMoved(ear, record, dir) ?? this.stopMoved(ear, record, dir);
    if (moved !== null) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${moved}`,
          this.notStopped(record),
        ),
      };
    }
    let writer = writerNow();
    if (writer !== null && record.idleGeneration !== null) {
      // A Claude Code runs for the seat: its own token refreshes change the login legitimately,
      // so the idle pin starts again once nothing runs (the stop's own pin covers SIGTERM on).
      record.idleGeneration = null;
      this.save(ear);
    }
    if (writer !== null && resumed) {
      // The stop wait: bounded from here, its bound kept across a restart.
      if (record.rollbackBy === null) {
        record.rollbackBy = this.deps.clock.now() + SWAP_LIMITS.rollbackSeamMs;
        this.save(ear);
        this.log("warn", "account_swap.rollback_stop_wait", {
          ear,
          id: record.id,
        });
      }
      // Only the resumed Claude Code, holding the ear for the pinned session with nothing else
      // on the seat's dir, is stopped; anything else is waited out, the hold kept.
      if (this.custody(ear, record, dir, record.resumedPid) !== null) {
        return waits(writer, "writer");
      }
      const stop = await this.stopResumed(ear, record, config, dir);
      if (stop !== "stopped" && "park" in stop) return parks(stop.park);
      if (stop !== "stopped" && "hold" in stop) return waits(stop.hold);
      if (stop !== "stopped") {
        return "halt" in stop
          ? {
              phase: this.halt(
                ear,
                record,
                `${why}; ${stop.halt}`,
                this.notStopped(record),
              ),
            }
          : waits(stop.wait, "seam");
      }
      pinned = record.stopGeneration ?? pinned;
      writer = writerNow();
    }
    if (writer !== null) {
      letGoIfTook();
      return waits(writer, "writer");
    }
    // Nothing runs for the seat: from the first poll that sees so, the live login is pinned
    // across polls (`idleGeneration`); changed since, it is someone else's write (an account
    // move between two polls, no hold ever seen): halted, nothing written.
    const idle = this.idleMoved(ear, record, dir, pinned);
    if (idle !== null) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${idle}`,
          this.notStopped(record),
        ),
      };
    }
    // #181, the residual #186 stated: a seat running at one poll, killed by a person who logs in
    // afresh before the next with no hold ever set, leaves no generation pin across that
    // interval. Whose login is live is proven here (`targetProven`), and acted on only in the
    // final synchronous block below, bound to the generation re-read there.
    const proven = await this.targetProven(ear, record, dir);
    if ("wait" in proven) {
      // No answer is not an answer (🌿 on #187, F4): nothing written, the swap's own hold kept,
      // asked again on the next poll. Bounded: from here if no bound runs yet, and past it,
      // halted for a person as any rollback wait is. A wait on a hold condition, so the live
      // login is recorded (`noteHold`): changed by the next poll, halted.
      if (record.rollbackBy === null) {
        record.rollbackBy = this.deps.clock.now() + SWAP_LIMITS.rollbackSeamMs;
        this.save(ear);
      }
      return waits(proven.wait);
    }
    // 🌿 on #187 (F1): rez asked after the profile read, always (the hold proven before it was
    // asked before that await), then the hold and the seat read again; only synchronous code
    // from that answer to the write.
    const held = await this.ask(ear, config);
    this.rollbackAsked.set(ear, {
      id: record.id,
      at: this.deps.clock.now(),
      why: null,
    });
    // After every await of this poll (the profile read, rez's answer): the swap's own hold and
    // the seat read again.
    const lateHold =
      (held === "held"
        ? null
        : "with the swap's hold set, the seat's rez does not read it as held") ??
      this.holdStill(ear, record, config);
    if (lateHold !== null) {
      letGoIfTook();
      return waits(lateHold);
    }
    const lateWriter = writerNow();
    if (lateWriter !== null) {
      letGoIfTook();
      return waits(lateWriter, "writer");
    }
    // After the seam and every await: no hold but the swap's own, read again before the lock
    // (and once more inside the restore, right before each write).
    const otherNow = this.otherHold(ear, config);
    if (otherNow !== null) {
      letGoIfTook();
      return parks(otherNow);
    }
    // 🪨 on #186: the guarantee is the generation, not a sample of holds. A hold that came and
    // went during an await (the stop's exit wait above all) leaves no hold to see, but the login
    // written under it is another generation: halted, nothing written. Nothing awaits from here
    // to the reverse rename.
    const now = this.generation(ear, dir);
    if (now !== pinned || now === "unreadable") {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${record.stopGeneration !== null ? STOP_MOVED : POLL_MOVED}`,
          this.notStopped(record),
        ),
      };
    }
    // #181: the live login proven to be the target's, or halted for a person (the swap's own
    // hold kept, nothing written: no credentials, no relabel, no .failed backup); proven, only
    // onto the very bytes the proof rests on.
    if ("why" in proven) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${proven.why}`,
          this.notStopped(record),
        ),
      };
    }
    if (proven.generation !== now) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; ${POLL_MOVED}`,
          this.notStopped(record),
        ),
      };
    }
    // The recorded bound again, after this poll's last await (🌫 on #186): crossed during it,
    // nothing is written.
    if (
      record.rollbackBy !== null &&
      this.deps.clock.now() >= record.rollbackBy
    ) {
      return {
        phase: this.halt(
          ear,
          record,
          `${why}; its recorded bound passed before the write`,
          this.notStopped(record),
        ),
      };
    }
    if (record.stopGeneration !== null) {
      record.stopGeneration = null;
      this.save(ear);
    }
    const lock = this.lockSeat(ear, dir, "rollback");
    if ("why" in lock) {
      letGoIfTook();
      return { phase: record.phase };
    }
    try {
      return { phase: await this.restore(ear, record, why, resumed) };
    } finally {
      this.unlock(ear, lock);
    }
  }

  /**
   * Null when nothing but the swap's own hold holds the seat; else why. rez's predicate
   * (frond-fleet 0.2.30 `seat_held`) as the swap can read it without asking: the plain hold file
   * existing (lstat only: it is never read, renamed or removed), or a non-dot entry in the hold
   * dir other than the swap's own name (any kind but a directory: wider than rez's regular
   * files, so it fails closed). A hold dir that can't be listed, or an entry that can't be
   * looked at, can't rule one out: counted as one. Synchronous; never throws.
   */
  private otherHold(ear: string, config: Ready): string | null {
    const { dir, file, plain } = holdPaths(config, ear);
    const own = file.slice(dir.length + 1);
    const why = "a hold not the swap's keeps the seat down";
    try {
      if (this.deps.fs.lstat(plain) !== undefined) {
        return `${why} (the plain hold file)`;
      }
      let names: string[];
      try {
        names = this.deps.fs.list(dir);
      } catch (error) {
        // No hold dir: nothing in it holds (the swap's own hold is proven separately).
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      for (const name of names) {
        if (name.startsWith(".") || name === own) continue;
        const stat = this.deps.fs.lstat(join(dir, name));
        if (stat !== undefined && !stat.isDirectory) {
          return `${why} (another entry in the rez hold dir)`;
        }
      }
      return null;
    } catch (error) {
      this.unexpected(ear, "other_hold", error);
      return `a hold not the swap's can't be ruled out (${errorCode(error)})`;
    }
  }

  /**
   * The park is over (no hold but the swap's own stands now): null when the live credentials
   * file is the generation recorded when it began (the record cleared: carry on), else why not.
   * A generation that changed, or can't be read, is never explained: a person or the running
   * seat touched it, and nothing is written over it.
   */
  /**
   * A stop in flight (`stopGeneration`, kept across a restart): null while the live credentials
   * file is still the generation pinned right before its SIGTERM, else why not. Not cleared
   * here: only right before the reverse write, once it is compared again there.
   */
  private stopMoved(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    const then = record.stopGeneration;
    if (then === null) return null;
    const now = this.generation(ear, dir);
    return !REAL_GENERATION.test(then) || now !== then ? STOP_MOVED : null;
  }

  /**
   * While no Claude Code runs for the seat (the caller saw none): null when the live login is
   * the generation pinned since the first such poll (pinned now, from this poll's own
   * pre-await pin, when there is none), else why not.
   */
  private idleMoved(
    ear: string,
    record: SwapRecord,
    dir: string,
    pinned: string | undefined,
  ): string | null {
    if (record.idleGeneration === null) {
      record.idleGeneration = pinned ?? this.generation(ear, dir);
      this.save(ear);
      return null;
    }
    const now = this.generation(ear, dir);
    return !REAL_GENERATION.test(record.idleGeneration) ||
      now !== record.idleGeneration
      ? IDLE_MOVED
      : null;
  }

  /**
   * A wait on a hold condition not provably the swap's own (🌫 on #186): the live login is
   * recorded from its first sight, so the same lift check (`parkMoved`) applies whatever the
   * condition was. No bound is stopped by it (only a hold not the swap's does, `parkSeen`).
   */
  private noteHold(ear: string, record: SwapRecord, since?: string): void {
    if (record.parkGeneration !== null) return;
    // `since`: the generation pinned before the caller's first await (🌫 on #186, S2), so a
    // login changed during that await is never what the lift compares against.
    const dir = this.configOf(ear)?.claudeConfigDir ?? null;
    record.parkGeneration =
      since ?? (dir === null ? "unreadable" : this.generation(ear, dir));
    this.save(ear);
  }

  private parkMoved(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    const then = record.parkGeneration;
    if (then === null) return null;
    const now = this.generation(ear, dir);
    if (!REAL_GENERATION.test(then) || now !== then) return PARK_MOVED;
    record.parkGeneration = null;
    this.save(ear);
    return null;
  }

  /**
   * A hold not the swap's is seen, whether the swap's own came first or not (🌿 on #186, R2): no
   * stop-wait bound runs while it stands, and the live login is recorded from the first sight
   * (kept across a restart), so lifting it never undoes an account move made under it.
   */
  private parkSeen(ear: string, record: SwapRecord, since?: string): void {
    if (record.rollbackBy !== null) {
      record.rollbackBy = null;
      this.save(ear);
    }
    // What the live login was when the park began: a person's account move writes a fresh
    // login under their hold, and lifting the hold must never undo it.
    this.noteHold(ear, record, since);
  }

  /**
   * A hold not the swap's stands (🌿 on #186): parked in the phase it is in, nothing written,
   * the swap's own hold kept, delivery let go, and no stop-wait bound running (a fresh one
   * starts if the stop wait resumes). Said once per park; logged on every poll.
   */
  private parkOther(
    ear: string,
    record: SwapRecord,
    other: string,
    since?: string,
  ): SwapPhase {
    this.parkSeen(ear, record, since);
    this.setTyping(ear, false);
    this.log("warn", "account_swap.rollback_waits", {
      ear,
      why: other,
      parked: true,
    });
    const key = `${ear}:${record.id}`;
    if (!this.parkSaid.has(key)) {
      this.parkSaid.add(key);
      this.say(
        ear,
        record.phase === "rolling_back"
          ? `account swap for ${ear} restored ${record.from}'s login, but ${other}, so its .claude.json is not relabelled while that hold stands. The swap's own rez hold is kept; it finishes once that hold is lifted`
          : `account swap for ${ear} must roll back to ${record.from}, but ${other}: nothing is stopped or written while that hold stands. The swap's own rez hold is kept; it rolls back once that hold is lifted, and ${record.to} is not swapped to again until a person clears it`,
      );
    }
    return record.phase;
  }

  /**
   * What a halt during a stop wait leaves, and only what is so: never "left stopped", which the
   * seat may not be (no seam came, or something else still runs on its dir).
   */
  private notStopped(record: SwapRecord): string {
    return `Nothing was written; whatever runs for the seat is left as it is, and ${record.hold !== null ? "the swap's own rez hold is kept, so rez does not relaunch the seat" : "the swap holds no rez hold of its own"}; left for a person`;
  }

  /**
   * The swap's own rez hold, proven again without asking rez: on record at its canonical name,
   * its nonce still there, the hold dir the one pinned at arm. Null when it holds, else why.
   * Synchronous: the caller acts on it before its next await.
   */
  private holdStill(
    ear: string,
    record: SwapRecord,
    config: Ready,
  ): string | null {
    if (
      record.hold === null ||
      record.holdPath !== holdPaths(config, ear).file
    ) {
      return "the swap's own rez hold is not on record at its name in the hold dir";
    }
    const now = this.holdState(ear, record);
    if (now !== "ours") {
      return now === "absent"
        ? "the swap's own rez hold is gone"
        : now === "not_ours"
          ? "the file at the swap's own rez hold name is not its own"
          : "the swap's own rez hold can't be read";
    }
    return this.checkHoldDir(ear, holdPaths(config, ear).dir, "stop");
  }

  /**
   * A due rollback's stop (§5): the resumed Claude Code, holding the ear for the pinned session
   * with nothing else on the seat's dir, stopped at an idle seam with the forward stop's own
   * steps and bounds (`commit`). Delivery is held from the first pane read; the pane resolved to
   * its %pane_id, its pid among the resumed shim's ancestors, read idle; then the same pane, the
   * same holder, idle again and the version pin read again, and, with no await between them and
   * SIGTERM, the swap's own hold and the seat's custody (its tree walked, the seat's dir
   * scanned). SIGTERM only, waited for within `stopMs`, the hold read again after every wait.
   * There is no Stop hook to wait for: delivery held, an idle seat never sends one. The caller
   * holds the swap's own rez hold throughout. `wait`: no seam this poll (polled again, within
   * the caller's bound). `halt`: a refusal no later poll changes. Never throws.
   */
  private async stopResumed(
    ear: string,
    record: SwapRecord,
    config: Ready,
    dir: string,
  ): Promise<
    | "stopped"
    | { wait: string }
    | { hold: string }
    | { halt: string }
    | { park: string }
  > {
    const claude = record.resumedPid;
    if (claude === null) return { wait: "no resumed Claude Code is on record" };
    // §8 q3's pin: the resumed Claude Code runs the version recorded when it came back, and it
    // is one the swap was proved on.
    const pinned = () => {
      const version = this.versionNow(ear, () => this.deps.versionOf(claude));
      return (
        version !== undefined &&
        version === record.resumedVersion &&
        config.accountFlip.swap.provedVersions.includes(version)
      );
    };
    if (!pinned()) {
      return {
        halt: "the resumed Claude Code is not a version the swap was proved on, so it is not stopped",
      };
    }
    // 🌿 on #186 R3: the forward stop's own refusals. With no Stop hook behind this seam, they
    // keep it out of an elective compaction's window: refused, it waits (bounded), never signals.
    const refused = () =>
      this.deps.electiveBusy(ear)
        ? "an elective compaction is in flight"
        : this.deps.holdActive(ear)
          ? "a hold_compaction stands"
          : null;
    const early = refused();
    if (early !== null) return { wait: early };
    const socket = config.tmuxSocket;
    const argv = (...rest: string[]) =>
      socket === null ? rest : ["-S", socket, ...rest];
    // The swap's own hold (a hold condition: `hold`), then the seat's custody (`wait`).
    const custodyNow = (): { hold: string } | { wait: string } | null => {
      const lost = this.holdStill(ear, record, config);
      if (lost !== null) return { hold: lost };
      const seat = this.custody(ear, record, dir, claude);
      return seat === null ? null : { wait: seat };
    };
    const runsPane = (panePid: number) => {
      const holder = this.deps.hostPids(ear, record.sessionId ?? "");
      return (
        holder !== undefined &&
        holder.includes(panePid) &&
        holder.includes(claude)
      );
    };
    // Delivery is held from the first pane read: no event starts a turn in a seat about to stop.
    this.setTyping(ear, true);
    const pane = await readPaneIdentity(
      this.deps.tmux,
      argv,
      config.tmuxTarget,
    );
    if (pane.kind === "unreadable") {
      return { wait: "tmux could not resolve the pane" };
    }
    let broken = custodyNow();
    if (broken !== null) return broken;
    if (!runsPane(pane.panePid)) {
      return { halt: "the configured pane does not run the resumed session" };
    }
    const idle = await this.idle(argv, pane.paneId);
    if (idle !== null) return { wait: idle };
    // The commit point: the same pane, the same process, still the holder's, still idle.
    const same = await readPaneIdentity(this.deps.tmux, argv, pane.paneId);
    if (
      same.kind !== "pane" ||
      same.paneId !== pane.paneId ||
      same.panePid !== pane.panePid
    ) {
      return { wait: "the pane changed before the stop" };
    }
    const still = await this.idle(argv, pane.paneId);
    if (still !== null) return { wait: still };
    // After the last await: nothing but synchronous reads until SIGTERM.
    if (!pinned()) {
      return {
        halt: "the resumed Claude Code is not a version the swap was proved on, so it is not stopped",
      };
    }
    broken = custodyNow();
    if (broken !== null) return broken;
    if (!runsPane(pane.panePid)) {
      return { halt: "the configured pane does not run the resumed session" };
    }
    // A hold not the swap's set meanwhile: someone else is taking the seat down; not signalled.
    const other = this.otherHold(ear, config);
    if (other !== null) return { park: other };
    const late = refused();
    if (late !== null) return { wait: late };
    // The recorded bound, right before the signal too (R1).
    if (
      record.rollbackBy !== null &&
      this.deps.clock.now() >= record.rollbackBy
    ) {
      return { wait: "the recorded bound passed before the signal" };
    }
    // 🪨 on #186: the live login pinned at this last check, with no await between it and the
    // signal, and kept across a restart. Whatever comes and goes during the exit wait, the
    // reverse write runs only onto this generation.
    record.stopGeneration = this.generation(ear, dir);
    if (!this.save(ear) && !this.save(ear)) {
      record.stopGeneration = null;
      return { wait: "the swap's state could not be written ahead" };
    }
    try {
      this.deps.procs.terminate(claude);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        this.unexpected(ear, "terminate", error);
        return { halt: `SIGTERM could not be sent (${errorCode(error)})` };
      }
    }
    this.log("warn", "account_swap.rollback_stopping", { ear, id: record.id });
    const deadline = this.deps.clock.now() + SWAP_LIMITS.stopMs;
    while (this.deps.procs.alive(claude) || this.deps.attached(ear)) {
      if (this.deps.clock.now() >= deadline) {
        return {
          halt: `the resumed Claude Code outlived SIGTERM by ${SWAP_LIMITS.stopMs / 1000} s`,
        };
      }
      await this.deps.sleep(SWAP_LIMITS.stopPollMs);
      const lost = this.holdStill(ear, record, config);
      if (lost !== null) return { halt: `${lost}, during the stop` };
      // Belt and braces (the generation pin is the guarantee): a hold not the swap's seen during
      // the exit wait parks at once.
      const other = this.otherHold(ear, config);
      if (other !== null) return { park: other };
    }
    return "stopped";
  }

  /**
   * The reverse write, under a lock the caller holds. Right before the credentials rename, and
   * again right before the reverse relabel, no hold but the swap's own may stand (🌿 on #186).
   * `parkable` (a due rollback's poll): one that does parks, nothing written: before the rename
   * back to `rollback_due` (the temp removed, the rollback not spent), before the relabel in
   * `rolling_back` (the credentials restored; later polls finish it). Otherwise (the forward
   * write's own failure) it halts, nothing written. Never throws.
   */
  private async restore(
    ear: string,
    record: SwapRecord,
    why: string,
    parkable = false,
  ): Promise<SwapPhase> {
    const config = this.configOf(ear);
    const otherNow = () =>
      this.ready(config)
        ? this.otherHold(ear, config)
        : "the swap's config changed, so a hold not the swap's can't be ruled out";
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
    // Until the reverse rename lands the live login is still the target's: the target stays
    // the expected label (a crash before it leaves it so; recover's own branch moves it).
    this.expectLabel(ear, record.toUuid);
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
      // Right before the rename: no hold but the swap's own (nothing awaits from here to it).
      const other = otherNow();
      if (other !== null) {
        if (parkable) throw new Parked(other);
        throw new Refusal(other);
      }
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
      // From the reverse rename on, the live login is the outgoing one's, whatever
      // .claude.json names: not trusted until it names that account.
      this.expectLabel(ear, record.fromUuid);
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
      if (error instanceof Parked) {
        // Nothing written to the seat: the rollback is not spent, and waits as it was.
        this.dropTemp(ear, dir, record);
        record.rolledBack = false;
        try {
          this.enter(ear, record, "rollback_due");
        } catch {
          return this.halt(
            ear,
            record,
            `${why}; ${error.message}, and the rollback's wait could not be written ahead`,
          );
        }
        return this.parkOther(ear, record, error.message);
      }
      if (!(error instanceof Refusal)) this.unexpected(ear, "restore", error);
      this.dropTemp(ear, dir, record);
      return this.halt(
        ear,
        record,
        `${why}; the rollback failed: ${reason(error, "an unexpected failure")}`,
      );
    }
    if (record.relabel !== null) {
      // Right before the reverse relabel, the same: parked in `rolling_back`, its own hold kept,
      // finished by a later poll (or a restart's recover) once that hold is lifted.
      const other = otherNow();
      if (other !== null) {
        if (parkable) return this.parkOther(ear, record, other);
        return this.halt(
          ear,
          record,
          `${why}; restored to ${record.from}, but the reverse relabel is not written: ${other}`,
        );
      }
      // The target's session may have relabelled `.claude.json` to the target: the stamp is
      // removed again, so the outgoing account's session relabels it back at its start, and
      // until it names that account it is not trusted to say which is in use.
      const again = this.relabelFile(ear, dir, record);
      if (typeof again !== "string") {
        this.log("warn", "account_swap.relabel_on_rollback", {
          ear,
          id: record.id,
          why: "refused" in again ? again.refused : again.failed,
        });
      }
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
    const rez = await this.rezNow(ear, record);
    this.log("warn", "account_swap.rolled_back", {
      ear,
      from: record.from,
      to: record.to,
      why,
      holdReleased: released !== "failed",
      rez,
    });
    this.parkSaid.delete(`${ear}:${record.id}`);
    this.say(
      ear,
      `account swap for ${ear} rolled back to ${record.from}: ${why}. ${record.to} is not swapped to again until a person clears it${released === "failed" ? ". Its own rez hold could not be released yet (a restart's recover retries it)" : ""}${this.rezLine(rez, true, record.from)}`,
    );
    return "rolled_back";
  }

  // ---- endings: never throw -------------------------------------------------------------------

  /**
   * What the room hears of the seat after a release: what its rez said, never an assumption.
   * "stays down" only while rez reads it as held, "resumes" only while it reads it as not held.
   */
  private rezLine(
    rez: "held" | "not-held" | "unknown",
    stopped: boolean,
    from: string,
  ): string {
    if (rez === "held") {
      return stopped
        ? ". The seat's rez reads it as held, so it stays down"
        : ". The seat's rez reads it as held";
    }
    if (rez === "not-held") {
      return stopped
        ? `. The seat's rez reads it as not held, so it resumes on ${from}`
        : ". The seat's rez reads it as not held";
    }
    return ". The seat's rez reader could not be asked whether it is held";
  }

  /**
   * Nothing written (or nothing left written): the swap's own rez hold released, then the
   * seat's rez asked what it reads now, and the room told that. Before the stop, the room hears
   * nothing unless the hold could not be released.
   */
  private async abandon(
    ear: string,
    record: SwapRecord,
    why: string,
  ): Promise<SwapPhase> {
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
    const rez =
      stopped || released === "failed"
        ? await this.rezNow(ear, record)
        : "unknown";
    this.log("warn", "account_swap.abandoned", {
      ear,
      from: record.from,
      to: record.to,
      why,
      holdReleased: released !== "failed",
      ...(stopped || released === "failed" ? { rez } : {}),
    });
    if (stopped || released === "failed") {
      this.say(
        ear,
        `account swap for ${ear} abandoned${stopped ? "" : " before the stop"}: ${why}. Nothing was written${released === "failed" ? "; its own rez hold could not be released yet (a restart's recover retries it)" : ""}${this.rezLine(rez, stopped, record.from)}`,
      );
    }
    return "abandoned";
  }

  /**
   * Left for a person. Said once, and only what is so: after the stop the seat is left stopped
   * with a hold in place; before it, nothing was stopped or written; `left`, when given, is what
   * is so instead (a rollback's stop wait, which may not have stopped the seat).
   */
  private halt(
    ear: string,
    record: SwapRecord,
    why: string,
    left?: string,
  ): SwapPhase {
    const stopped = record.phase !== "armed";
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
      left !== undefined
        ? `account swap for ${ear} halted: ${why}. ${left}`
        : stopped
          ? `account swap for ${ear} halted: ${why}. The seat is left stopped, its rez hold kept, for a person`
          : `account swap for ${ear} halted before the stop: ${why}. Nothing was stopped or written; left for a person`,
    );
    return "halted";
  }

  // ---- relabel, resume and verify (§4, §8 q3) ----------------------------------------------

  /**
   * After `written`: relabel `.claude.json` while the seat is still stopped, release the swap's
   * rez hold, wait (bounded) for the pinned session to come back, then verify the new account.
   * frond-ear never starts a session: the seat's own rez does. Carries on from whichever of
   * these phases is recorded (a restart's `recover` calls it too). Returns the phase it left.
   * Never throws.
   */
  public async resume(ear: string): Promise<SwapPhase | "none" | "unreadable"> {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    if (!record || !RESUMING.includes(record.phase)) return "none";
    if (this.busy.has(ear)) return record.phase;
    this.busy.add(ear);
    // Only SessionStarts heard after this swap was written count.
    if (record.phase === "written") this.heard.delete(ear);
    try {
      return await this.resumeNow(ear, record);
    } catch (error) {
      this.unexpected(ear, "resume", error);
      const why = reason(error, "an unexpected failure");
      if (record.phase === "written" || record.phase === "relabelling") {
        return this.halt(ear, record, why);
      }
      if (record.phase === "resuming" || record.phase === "verifying") {
        return this.abandonAfterWrite(ear, record, why);
      }
      return record.phase;
    } finally {
      this.busy.delete(ear);
      if (!RESUMING.includes(record.phase)) this.heard.delete(ear);
    }
  }

  /**
   * The seat's SessionStart hook (`release --hook`, with its Claude Code's pid), for the resume
   * wait: the pinned session's records its pid; any other session's is remembered, and the
   * wait abandons on it. Anything else is ignored. Never throws.
   */
  public sessionStart(ear: string, sessionId: string, claudePid: number): void {
    try {
      const state = this.load(ear);
      if ("unreadable" in state) return;
      const record = state.swap;
      if (!record || !RESUMING.includes(record.phase) || !record.sessionId) {
        return;
      }
      if (sessionId !== record.sessionId) {
        const other = SESSION.test(sessionId)
          ? sessionId.slice(0, 8)
          : "unnamed";
        this.heard.set(ear, {
          why: `a SessionStart came for another session (${other}), not the pinned one`,
        });
        return;
      }
      if (!Number.isSafeInteger(claudePid) || claudePid <= 1) return;
      if (record.resumedPid !== null && record.resumedPid !== claudePid) {
        // The pid on record is never replaced: a second start of the pinned session is a
        // second Claude Code on the seat, whichever of the two holds the ear.
        this.heard.set(ear, {
          why: "the pinned session started again from another Claude Code",
        });
        return;
      }
      record.resumedPid = claudePid;
      this.save(ear);
    } catch (error) {
      this.unexpected(ear, "session_start", error);
    }
  }

  /**
   * Whether the seat's `.claude.json` can be trusted to say which account is in use: false
   * while a swap left it short of naming the account it should (`verified_unlabelled`, an
   * abandon after the write, a rollback after a relabel), until it names that account; then the
   * mark is cleared. A state that can't be read: false. Never throws.
   */
  public liveTrusted(ear: string): boolean {
    try {
      const state = this.load(ear);
      if ("unreadable" in state) return false;
      if (state.expect === null) return true;
      const dir = this.configOf(ear)?.claudeConfigDir ?? null;
      if (dir === null) return false;
      const live = this.live(dir);
      if (!("uuid" in live) || live.uuid !== state.expect) return false;
      state.expect = null;
      this.save(ear);
      this.log("info", "account_swap.relabelled", { ear });
      return true;
    } catch (error) {
      this.unexpected(ear, "live_trusted", error);
      return false;
    }
  }

  private async resumeNow(ear: string, record: SwapRecord): Promise<SwapPhase> {
    const config = this.configOf(ear);
    const dir = config?.claudeConfigDir ?? null;
    if (config === undefined || dir === null) {
      return record.phase === "written" || record.phase === "relabelling"
        ? this.halt(ear, record, "the seat's config is gone")
        : this.abandonAfterWrite(ear, record, "the seat's config is gone");
    }
    if (record.phase === "written" || record.phase === "relabelling") {
      if (record.phase === "written") {
        try {
          this.enter(ear, record, "relabelling");
        } catch (error) {
          return this.halt(ear, record, reason(error, "an unexpected failure"));
        }
      } else {
        // A restart's leftover temp: removed only if it is the one this swap made.
        this.dropRelabelTemp(ear, dir, record);
      }
      if (record.relabel === null) {
        const outcome = this.relabelFile(ear, dir, record);
        if (typeof outcome !== "string" && "failed" in outcome) {
          return this.halt(ear, record, outcome.failed);
        }
        record.relabel = typeof outcome === "string" ? outcome : "refused";
        this.save(ear);
        this.log("info", "account_swap.relabel", {
          ear,
          id: record.id,
          relabel: record.relabel,
          ...(typeof outcome === "string" ? {} : { why: outcome.refused }),
        });
      }
      // The resume bound starts only once rez reads the seat as not held (below).
      record.resumeBy = null;
      try {
        this.enter(ear, record, "resuming");
      } catch (error) {
        return this.halt(ear, record, reason(error, "an unexpected failure"));
      }
    }
    if (record.phase === "resuming" || record.phase === "held_elsewhere") {
      if (record.hold !== null) {
        const released = this.releaseHold(ear, record);
        if (released === "not_ours") {
          return this.holdLost(ear, record, "the swap was written");
        }
        if (released === "failed") {
          return this.halt(
            ear,
            record,
            "the swap was written, but its own rez hold could not be released, so the seat can't resume",
          );
        }
        this.log("info", "account_swap.hold_released", { ear, id: record.id });
      }
      if (record.resumeBy === null) {
        // 🌿 on #185: rez reading the seat as held now means a hold not the swap's keeps it
        // down by someone's choice (an answer rez can't give counts as held, as seat_held
        // does). Parked: no bound runs, nothing is rolled back or barred, asked again every
        // `swap.heldPollMs` (not on every call) and at once in recover (memory is empty).
        if (record.phase === "held_elsewhere") {
          const heard = this.heard.get(ear);
          if (heard !== undefined) {
            return this.abandonAfterWrite(ear, record, heard.why);
          }
          const last = this.heldAsked.get(ear);
          if (
            last !== undefined &&
            this.deps.clock.now() - last < config.accountFlip.swap.heldPollMs
          ) {
            return "held_elsewhere";
          }
        }
        const rez = await this.rezNow(ear, record);
        const heard = this.heard.get(ear);
        if (heard !== undefined) {
          return this.abandonAfterWrite(ear, record, heard.why);
        }
        if (rez !== "not-held") return this.parkHeld(ear, record, rez);
        this.heldAsked.delete(ear);
        record.resumeBy =
          this.deps.clock.now() + config.accountFlip.swap.resumeMs;
        try {
          this.enter(ear, record, "resuming");
        } catch (error) {
          return this.abandonAfterWrite(
            ear,
            record,
            reason(error, "an unexpected failure"),
          );
        }
        this.setTyping(ear, true);
      }
      const back = await this.waitResumed(ear, record, dir, config);
      if (back !== "resumed") return back;
      record.verifyBy = this.deps.clock.now() + SWAP_LIMITS.verifyMs;
      try {
        this.enter(ear, record, "verifying");
      } catch (error) {
        return this.abandonAfterWrite(
          ear,
          record,
          reason(error, "an unexpected failure"),
        );
      }
    }
    if (record.phase === "verifying") {
      return await this.verify(ear, record, config);
    }
    return record.phase;
  }

  /** Removes this swap's relabel temp, found by its fixed name, only if it is the one it made. */
  private dropRelabelTemp(ear: string, dir: string, record: SwapRecord): void {
    if (record.relabelTemp === null) return;
    if (
      this.removeIfSame(ear, join(dir, RELABEL_TEMP_NAME), record.relabelTemp)
    ) {
      record.relabelTemp = null;
      this.save(ear);
    } else {
      this.log("warn", "account_swap.relabel_temp_left", {
        ear,
        id: record.id,
      });
    }
  }

  /**
   * Removes only `oauthAccount.profileFetchedAt` from the seat's `.claude.json` (§8 q3), while
   * no Claude Code runs for the seat. A string: what was done (`removed`) or why nothing needed
   * doing. `refused`: nothing was written (or what was, was removed). `failed`: the file was
   * replaced and did not check out, so its old bytes were put back (or could not be): halt.
   * No field of the file but the stamp's presence is ever logged, stored or said: every reason
   * is fixed words and an errno code.
   */
  private relabelFile(
    ear: string,
    dir: string,
    record: SwapRecord,
  ):
    | "removed"
    | "no_account"
    | "no_stamp"
    | { refused: string }
    | { failed: string } {
    const { fs } = this.deps;
    const path = join(dir, CLAUDE_JSON);
    const tempPath = join(dir, RELABEL_TEMP_NAME);
    let fd: number;
    try {
      fd = fs.open(path, READ_FLAGS);
    } catch (error) {
      return {
        refused:
          (error as NodeJS.ErrnoException).code === "ELOOP"
            ? "the seat's .claude.json is a symlink"
            : `the seat's .claude.json can't be opened (${errorCode(error)})`,
      };
    }
    let old: Buffer;
    let stat: SwapStat;
    try {
      stat = fs.fstat(fd);
      if (!stat.isFile) {
        return { refused: "the seat's .claude.json is not a regular file" };
      }
      if (stat.uid !== this.deps.procs.uid()) {
        return {
          refused: "the seat's .claude.json is not owned by the daemon's user",
        };
      }
      if (stat.nlink !== 1) {
        return {
          refused: "the seat's .claude.json has another name (a hard link)",
        };
      }
      old = fs.readAll(fd);
    } catch (error) {
      this.unexpected(ear, "relabel", error);
      return {
        refused: `the seat's .claude.json can't be read (${errorCode(error)})`,
      };
    } finally {
      this.closeQuietly(ear, fd);
    }
    const parsed = parseExact(old);
    if (typeof parsed === "string") {
      return {
        refused:
          parsed === "inexact"
            ? "the seat's .claude.json holds a number that would not be rewritten exactly"
            : "the seat's .claude.json is not a JSON object",
      };
    }
    const account = parsed.oauthAccount;
    if (!account || typeof account !== "object" || Array.isArray(account)) {
      return "no_account";
    }
    if (!Object.hasOwn(account, "profileFetchedAt")) return "no_stamp";
    const next = structuredClone(parsed);
    delete (next.oauthAccount as Record<string, unknown>).profileFetchedAt;
    const text = old.toString("utf8");
    const indent = /^\{\r?\n( +|\t)/u.exec(text)?.[1] ?? "";
    const bytes = Buffer.from(
      `${JSON.stringify(next, null, indent)}${text.endsWith("\n") ? "\n" : ""}`,
    );
    const mode = stat.mode & 0o777;
    const keep = (made: string) => {
      record.relabelTemp = made;
      return this.save(ear);
    };
    let identity: string;
    try {
      identity = this.createFile(ear, tempPath, bytes, keep, mode);
    } catch (error) {
      if (record.relabelTemp !== null) this.dropRelabelTemp(ear, dir, record);
      return { refused: reason(error, "the relabel could not be written") };
    }
    // Immediately before the rename: still no writer, and the file still the one read.
    let late: string | null;
    try {
      late =
        this.liveWriter(ear, record, dir) ??
        (record.resumedPid !== null
          ? this.resumedWriter(ear, record, dir)
          : this.othersOnSeat(ear, dir, this.ownPids(record))) ??
        (fs.lstat(path)?.generation === stat.generation
          ? null
          : "the seat's .claude.json changed while it was relabelled");
    } catch (error) {
      this.unexpected(ear, "relabel", error);
      late = `the seat's .claude.json can't be looked at (${errorCode(error)})`;
    }
    if (late !== null) {
      this.dropRelabelTemp(ear, dir, record);
      return { refused: late };
    }
    const renamed = this.renameChecked(ear, tempPath, path, identity);
    if (renamed !== null) {
      if (renamed.happened === "no") {
        this.dropRelabelTemp(ear, dir, record);
        return { refused: renamed.why };
      }
      return { failed: renamed.why };
    }
    record.relabelTemp = null;
    this.save(ear);
    let why: string | null = null;
    try {
      this.fsyncDir(dir);
      const back = this.readBack(path);
      let again: unknown;
      try {
        again = JSON.parse(back.toString("utf8"));
      } catch {
        again = undefined;
      }
      if (!isDeepStrictEqual(again, next)) {
        why =
          "the relabelled .claude.json did not read back as the old one without profileFetchedAt";
      }
    } catch (error) {
      this.unexpected(ear, "relabel", error);
      why = `the relabelled .claude.json could not be checked (${errorCode(error)})`;
    }
    if (why === null) return "removed";
    // Its old bytes back, the same way: temp, fsync, rename, dir fsync, read back.
    try {
      const made = this.createFile(ear, tempPath, old, keep, mode);
      const back = this.renameChecked(ear, tempPath, path, made);
      if (back !== null) throw new Refusal(back.why);
      record.relabelTemp = null;
      this.save(ear);
      this.fsyncDir(dir);
      if (!sameBytes(this.readBack(path), old)) {
        throw new Refusal("it did not read back as the old bytes");
      }
      return { failed: `${why}; its old bytes were put back` };
    } catch (error) {
      if (!(error instanceof Refusal)) this.unexpected(ear, "relabel", error);
      if (record.relabelTemp !== null) this.dropRelabelTemp(ear, dir, record);
      return {
        failed: `${why}; putting its old bytes back failed: ${reason(error, "an unexpected failure")}`,
      };
    }
  }

  /**
   * `from` renamed over `to`. Null when it happened; else whether it did (read from the files,
   * never inferred from a throw) and why it is in doubt.
   */
  private renameChecked(
    ear: string,
    from: string,
    to: string,
    identity: string,
  ): { happened: "no" | "unknown"; why: string } | null {
    try {
      this.deps.fs.rename(from, to);
      return null;
    } catch (error) {
      this.unexpected(ear, "rename", error);
      const code = errorCode(error);
      try {
        const temp = this.deps.fs.lstat(from);
        const now = this.deps.fs.lstat(to);
        if (temp?.identity === identity) {
          return { happened: "no", why: `a rename failed (${code})` };
        }
        if (temp === undefined && now?.identity === identity) return null;
      } catch (again) {
        this.unexpected(ear, "renamed", again);
      }
      return {
        happened: "unknown",
        why: `a rename failed (${code}) and the files can't tell whether it happened`,
      };
    }
  }

  /** A file read back on an O_NOFOLLOW descriptor. Throws. */
  private readBack(path: string): Buffer {
    const fd = this.deps.fs.open(path, READ_FLAGS);
    try {
      return this.deps.fs.readAll(fd);
    } finally {
      this.closeQuietly("", fd);
    }
  }

  /**
   * Waits, bounded by `resumeBy`, for the pinned session to come back: its SessionStart heard
   * with its Claude Code's pid, the shim holding the ear for it with that pid among its
   * ancestors, and no other process on the seat's dir. Another session (by SessionStart or by
   * the shim), or a second process, abandons. Nothing back by the bound is a §5 trigger.
   */
  private async waitResumed(
    ear: string,
    record: SwapRecord,
    dir: string,
    config: SwapEar,
  ): Promise<"resumed" | SwapPhase> {
    const by = record.resumeBy ?? this.deps.clock.now();
    const pinned = record.sessionId ?? "";
    for (;;) {
      const heard = this.heard.get(ear);
      if (heard !== undefined) {
        return this.abandonAfterWrite(ear, record, heard.why);
      }
      // The recorded bound first (🌫 on #185): past it, whatever comes back is late, and the
      // bound decides. Nothing is ever rolled back while a process holds the ear.
      if (this.deps.clock.now() >= by) {
        const late = this.lateResume(ear, record, pinned);
        if (late !== null) return this.abandonAfterWrite(ear, record, late);
        // Held by someone else now: parked, not a seat that failed to come back.
        const rez = await this.rezNow(ear, record);
        const after = this.heard.get(ear);
        if (after !== undefined) {
          return this.abandonAfterWrite(ear, record, after.why);
        }
        const lateAfter = this.lateResume(ear, record, pinned);
        if (lateAfter !== null) {
          return this.abandonAfterWrite(ear, record, lateAfter);
        }
        if (rez !== "not-held") return this.parkHeld(ear, record, rez);
        return await this.rollbackDue(
          ear,
          record,
          `the pinned session did not come back within ${Math.round(config.accountFlip.swap.resumeMs / 60_000)} min`,
        );
      }
      if (!this.deps.attached(ear)) {
        // Not back yet: rez asked on each poll. A hold set meanwhile by someone keeps the seat
        // down: parked at once, so its time never counts against the bound (🌿 on #185).
        const rez = await this.heldNow(ear);
        const after = this.heard.get(ear);
        if (after !== undefined) {
          return this.abandonAfterWrite(ear, record, after.why);
        }
        if (rez !== "not-held" && !this.deps.attached(ear)) {
          return this.parkHeld(ear, record, rez);
        }
      }
      if (this.deps.attached(ear)) {
        const pids = this.deps.hostPids(ear, pinned);
        if (pids === undefined) {
          return this.abandonAfterWrite(
            ear,
            record,
            "another session holds the ear, not the pinned one",
          );
        }
        const claude = record.resumedPid;
        if (claude !== null && pids.includes(claude)) {
          const second = this.secondClaude(ear, record, dir);
          if (second !== null) {
            return this.abandonAfterWrite(ear, record, second);
          }
          record.resumedHostPids = [...pids];
          record.resumedVersion =
            this.versionNow(ear, () => this.deps.versionOf(claude)) ?? null;
          this.save(ear);
          if (
            record.resumedVersion === null ||
            !config.accountFlip.swap.provedVersions.includes(
              record.resumedVersion,
            )
          ) {
            this.log("warn", "account_swap.version_unproved", {
              ear,
              id: record.id,
              version: record.resumedVersion,
            });
          }
          this.log("info", "account_swap.resumed", { ear, id: record.id });
          return "resumed";
        }
      }
      await this.deps.sleep(SWAP_LIMITS.resumePollMs);
    }
  }

  /** Past the resume bound: why a Claude Code that holds the ear now can't be the resume. */
  private lateResume(
    ear: string,
    record: SwapRecord,
    pinned: string,
  ): string | null {
    if (!this.deps.attached(ear)) return null;
    const pids = this.deps.hostPids(ear, pinned);
    if (pids === undefined) {
      return "another session holds the ear, not the pinned one";
    }
    return record.resumedPid !== null && pids.includes(record.resumedPid)
      ? "the pinned session came back only after the resume bound"
      : "the pinned session came back, but its SessionStart with its Claude Code's pid was not heard, so a second Claude Code on the seat's dir can't be ruled out";
  }

  /**
   * Null when the resumed Claude Code runs, holds the ear for the pinned session, and nothing
   * else of the daemon's user runs on the seat's dir; else why not.
   */
  private secondClaude(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    const claude = record.resumedPid;
    if (claude === null) return "no resumed Claude Code is on record";
    if (!this.deps.procs.alive(claude)) {
      return "the resumed Claude Code exited before the swap was verified";
    }
    const pids = this.deps.hostPids(ear, record.sessionId ?? "");
    if (pids === undefined) {
      return this.deps.attached(ear)
        ? "another session holds the ear, not the pinned one"
        : "the resumed session let go of the ear before the swap was verified";
    }
    if (!pids.includes(claude)) {
      return "the resumed Claude Code is not among the holder shim's ancestors";
    }
    const tree = this.walk(claude);
    if (tree === null) {
      return "the resumed Claude Code's process tree can't be read, so a second one on the seat's dir can't be ruled out";
    }
    const others = this.othersOnSeat(ear, dir, [
      ...pids,
      claude,
      ...tree,
      ...this.stoppedAbove(record),
    ]);
    return others === null
      ? null
      : `a second process on the seat's dir: ${others}`;
  }

  /**
   * The live access token, read through the checked descriptor, with the generation of the
   * bytes it came from (that descriptor's fstat); the bytes zeroed after.
   */
  private liveToken(
    ear: string,
    dir: string,
  ): { token: string; generation: string } | { why: string } {
    let bytes: Buffer;
    let generation: string;
    try {
      const read = this.readChecked(
        ear,
        join(dir, LIVE_NAME),
        "the seat's live credentials file",
      );
      bytes = read.bytes;
      generation = read.stat.generation;
    } catch (error) {
      return {
        why: reason(error, "the seat's live credentials file can't be read"),
      };
    }
    try {
      const token = (
        JSON.parse(bytes.toString("utf8")) as {
          claudeAiOauth?: { accessToken?: unknown };
        }
      ).claudeAiOauth?.accessToken;
      return typeof token === "string" && token !== ""
        ? { token, generation }
        : { why: "the seat's live credentials file has no OAuth access token" };
    } catch {
      return {
        why: "the seat's live credentials file is not readable credentials",
      };
    } finally {
      bytes.fill(0);
    }
  }

  /**
   * Before a rollback's reverse write (#181, the residual #186 stated): the live login proven to
   * be the swap's target, the account the rollback moves the seat off. Proven by either
   * - the very bytes the swap wrote: their generation is `writtenGeneration` (nobody wrote since,
   *   so no person's login is under them, whatever its profile says; a §5 trigger may be that
   *   very profile naming another account, or refusing the token), or
   * - a profile read naming the target's uuid, asked with the token of the bytes read through
   *   one checked descriptor, whose fstat gives their generation, with no await between that
   *   read and the request (#185's verify reads it the same way).
   * A person's fresh login to the target's own account proves too, on purpose: it is the
   * account the rollback is meant to move off, so restoring the outgoing login over it is the
   * rollback's own job (and the restore keeps it as the .failed backup, as it keeps any live
   * login it replaces).
   * A definite answer that is not the target is unproven, said in fixed words (`why`): another
   * account, a refused token (HTTP 401, which #185's verify counts as a refusal), an answer
   * naming no account, no token to read. No answer at all (an error, a timeout, another HTTP
   * status) is `wait` (🌿 on #187, F4): asked again on the caller's next poll. `generation`: of
   * the bytes the proof rests on; the caller compares it with the generation it re-reads after
   * its last await. Never throws.
   */
  private async targetProven(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): Promise<{ generation: string } | { why: string } | { wait: string }> {
    const live = this.liveToken(ear, dir);
    if ("why" in live) return { why: unproven("unread") };
    if (
      record.writtenGeneration !== null &&
      REAL_GENERATION.test(record.writtenGeneration) &&
      live.generation === record.writtenGeneration
    ) {
      return { generation: live.generation };
    }
    // Never throws: a fetch that throws, times out or answers otherwise is `unknown`.
    const asked = await readProfileMatches(
      live.token,
      record.toUuid,
      this.deps.fetch,
    );
    if (asked === "match") return { generation: live.generation };
    this.log("warn", "account_swap.rollback_unproven", {
      ear,
      id: record.id,
      asked,
    });
    return asked === "unknown"
      ? { wait: PROFILE_UNREAD }
      : { why: unproven(asked) };
  }

  /**
   * The resumed seat's custody, read now: no SessionStart since the write broke it (another
   * session, or the pinned one from another Claude Code), the Claude Code on record is `pid`
   * and still the pinned session's holder, and nothing else of the daemon's user runs on the
   * seat's dir. Null when it holds; else why not. Synchronous: the caller acts on it before
   * its next await.
   */
  private custody(
    ear: string,
    record: SwapRecord,
    dir: string,
    pid: number | null,
  ): string | null {
    const heard = this.heard.get(ear);
    if (heard !== undefined) return heard.why;
    if (pid === null || record.resumedPid !== pid) {
      return "the pinned session started again from another Claude Code";
    }
    return this.secondClaude(ear, record, dir);
  }

  /**
   * (a) the live login's profile names the target, (b) `.claude.json` names the target,
   * (c) a usage read with that login is a known level below the trigger; polled until
   * `verifyBy`.
   *
   * (a) and (c) are each bound to the generation (device, inode, size, mtime) of the live
   * bytes their token came from: when the live file's generation is another, both are dropped
   * and read again from the new bytes. An answer is acted on only if the bytes it was asked
   * with are still live when it comes back. After every await, custody is read again
   * (`custody`); every outcome is decided on a snapshot (custody, generation, `.claude.json`)
   * taken after the poll's last await, with no await between it and the phase it enters.
   */
  private async verify(
    ear: string,
    record: SwapRecord,
    config: SwapEar,
  ): Promise<SwapPhase> {
    const dir = config.claudeConfigDir as string;
    const by = record.verifyBy ?? this.deps.clock.now();
    const pid = record.resumedPid;
    // Each proof: the live generation it was read from and when its answer came back.
    let profile: { generation: string; at: number } | null = null;
    let usage: { generation: string; below: boolean; at: number } | null = null;
    let labelledInTime = false;
    // 401s in a row, counted on one live generation: a new generation starts the count again.
    let refusals = 0;
    let refusalsOn: string | null = null;
    for (;;) {
      let broken = this.custody(ear, record, dir, pid);
      if (broken !== null) return this.abandonAfterWrite(ear, record, broken);
      // The recorded bound first (🌫 on #185): past it, no new read is made, and only what was
      // proven before it counts.
      if (this.deps.clock.now() >= by) {
        return this.settleByBound(
          ear,
          record,
          dir,
          by,
          profile,
          usage,
          labelledInTime,
        );
      }
      const before = this.generation(ear, dir);
      if (profile?.generation !== before) profile = null;
      if (usage?.generation !== before) usage = null;
      if (profile === null || usage === null) {
        const live = this.liveToken(ear, dir);
        if ("why" in live) {
          this.log("warn", "account_swap.verify_unread", {
            ear,
            id: record.id,
            why: live.why,
          });
        } else {
          let asked:
            | "match"
            | "mismatch"
            | "refused"
            | "unnamed"
            | "unknown"
            | null = null;
          let reading: QuotaReading | null = null;
          if (profile === null) {
            asked = await readProfileMatches(
              live.token,
              record.toUuid,
              this.deps.fetch,
            );
            broken = this.custody(ear, record, dir, pid);
            if (broken !== null) {
              return this.abandonAfterWrite(ear, record, broken);
            }
          }
          if (usage === null && (profile !== null || asked === "match")) {
            reading = await readUsageWithToken(
              live.token,
              this.deps.clock.now(),
              this.deps.fetch,
            );
            broken = this.custody(ear, record, dir, pid);
            if (broken !== null) {
              return this.abandonAfterWrite(ear, record, broken);
            }
          }
          if (this.generation(ear, dir) !== live.generation) {
            // The bytes these answers were asked with are gone: nothing is concluded from
            // them, and the next poll reads the new bytes.
            this.log("info", "account_swap.verify_stale", {
              ear,
              id: record.id,
            });
          } else {
            if (asked === "match") {
              profile = {
                generation: live.generation,
                at: this.deps.clock.now(),
              };
            }
            // 🌫 on #185 (r2): every 401 counts, a success (a profile match, a known usage
            // level) resets, and an answer that is neither (a 500, a timeout) does neither.
            if (refusalsOn !== live.generation) {
              refusalsOn = live.generation;
              refusals = 0;
            }
            const refused =
              asked === "refused" || reading?.problem === LIVE_TOKEN_REFUSED;
            if (refused) refusals += 1;
            else if (
              asked === "match" ||
              (reading !== null && reading.level !== "unknown")
            ) {
              refusals = 0;
            }
            if (asked === "mismatch") {
              return await this.rollbackDue(
                ear,
                record,
                `the live login is not account ${record.to}'s: its profile names another account`,
              );
            }
            if (reading?.level === "exhausted") {
              return await this.rollbackDue(
                ear,
                record,
                `account ${record.to} reads exhausted after the swap`,
              );
            }
            if (refusals >= SWAP_LIMITS.refusals) {
              return await this.rollbackDue(
                ear,
                record,
                `the live login was refused (HTTP 401) ${refusals} reads in a row`,
              );
            }
            // Kept only as proof: a known level below the trigger (🌫 on #185, r3). An unknown
            // or failed reading, or a known one at the trigger (near under `on: near`), is
            // asked again on the next poll, within the same bound; exhausted rolled back above.
            if (
              reading !== null &&
              flipViable(config.accountFlip.on, reading.level)
            ) {
              usage = {
                generation: live.generation,
                below: true,
                at: this.deps.clock.now(),
              };
            }
          }
        }
      }
      // The decision, on a snapshot taken after this poll's last await.
      broken = this.custody(ear, record, dir, pid);
      if (broken !== null) return this.abandonAfterWrite(ear, record, broken);
      if (this.deps.clock.now() >= by) {
        // The reads ran past the bound: what they found is late.
        return this.settleByBound(
          ear,
          record,
          dir,
          by,
          profile,
          usage,
          labelledInTime,
        );
      }
      const now = this.generation(ear, dir);
      const proven = profile?.generation === now;
      const below = usage?.generation === now && usage.below;
      const named = this.live(dir);
      const labelled = "uuid" in named && named.uuid === record.toUuid;
      labelledInTime = labelled;
      if (
        "uuid" in named &&
        named.uuid !== record.toUuid &&
        named.uuid !== record.fromUuid
      ) {
        return await this.rollbackDue(
          ear,
          record,
          "the seat's .claude.json names neither account (a mislabelled stored login)",
        );
      }
      if (proven && labelled && below) return this.verified(ear, record);
      await this.deps.sleep(SWAP_LIMITS.verifyPollMs);
    }
  }

  /**
   * The verify bound passed: decided on what was proven before it, of bytes still live. A
   * label, a profile or a usage answer that came after it never makes the swap verified.
   */
  private settleByBound(
    ear: string,
    record: SwapRecord,
    dir: string,
    by: number,
    profile: { generation: string; at: number } | null,
    usage: { generation: string; below: boolean; at: number } | null,
    labelledInTime: boolean,
  ): SwapPhase {
    const now = this.generation(ear, dir);
    const proven =
      profile !== null && profile.generation === now && profile.at < by;
    const below =
      usage !== null &&
      usage.generation === now &&
      usage.at < by &&
      usage.below;
    if (proven && !labelledInTime) {
      return this.verifiedUnlabelled(ear, record, below);
    }
    return this.unconfirmed(
      ear,
      record,
      labelledInTime,
      proven
        ? "its usage was not read below the trigger"
        : "whose account the live login is could not be read",
    );
  }

  /**
   * Written, the swap's own hold released, but rez reads the seat as held (or can't say): a
   * hold not the swap's keeps it down. Said once; no resume bound runs while parked.
   */
  private parkHeld(
    ear: string,
    record: SwapRecord,
    rez: "held" | "unknown",
  ): SwapPhase {
    const first = record.phase !== "held_elsewhere";
    this.heldAsked.set(ear, this.deps.clock.now());
    record.resumeBy = null;
    record.rezAfter = rez;
    record.why =
      rez === "held"
        ? "a hold not the swap's keeps the seat down"
        : "the seat's rez reader can't say whether the seat is held";
    record.phase = "held_elsewhere";
    this.setTyping(ear, false);
    this.save(ear);
    if (first) {
      this.log("warn", "account_swap.held_elsewhere", {
        ear,
        id: record.id,
        rez,
      });
      this.say(
        ear,
        `account swap for ${ear} to ${record.to} is written, but the seat's rez reads it as held by a hold not the swap's${rez === "held" ? "" : " (or can't say)"}, so it stays down by someone's choice. Nothing is rolled back or barred; its resume starts when rez reads it as not held`,
      );
    }
    return "held_elsewhere";
  }

  /** `<old> resets <time>`, from the reading the swap was armed on. */
  private resetsLine(record: SwapRecord): string {
    return record.fromResetsAt === null
      ? `${record.from} reset time unknown`
      : `${record.from} resets ${new Date(record.fromResetsAt).toISOString().slice(0, 16)}Z`;
  }

  /** A settled phase after the resume: recorded, delivery let go, nothing more to write ahead. */
  private settleAs(
    ear: string,
    record: SwapRecord,
    phase: SwapPhase,
    expect: string | null,
  ): void {
    record.phase = phase;
    const state = this.states.get(ear);
    if (state) state.expect = expect;
    this.setTyping(ear, false);
    this.origins.delete(ear);
    this.save(ear);
  }

  private verified(ear: string, record: SwapRecord): SwapPhase {
    record.why = null;
    this.settleAs(ear, record, "verified", null);
    this.log("info", "account_swap.verified", {
      ear,
      from: record.from,
      to: record.to,
    });
    this.say(
      ear,
      `${ear} moved to account ${record.to}; ${this.resetsLine(record)}`,
    );
    return "verified";
  }

  private verifiedUnlabelled(
    ear: string,
    record: SwapRecord,
    below: boolean,
  ): SwapPhase {
    record.why =
      "the live login is proven, but .claude.json has not relabelled";
    this.settleAs(ear, record, "verified_unlabelled", record.toUuid);
    this.log("warn", "account_swap.verified_unlabelled", {
      ear,
      from: record.from,
      to: record.to,
      below,
    });
    this.say(
      ear,
      `${ear} moved to account ${record.to}: its live login is proven ${record.to}'s, but its .claude.json does not name it yet, so the account in use is not read from there until it does${below ? "" : "; its usage was not read below the trigger"}; ${this.resetsLine(record)}`,
    );
    return "verified_unlabelled";
  }

  private unconfirmed(
    ear: string,
    record: SwapRecord,
    labelled: boolean,
    why: string,
  ): SwapPhase {
    record.why = why;
    this.settleAs(ear, record, "unconfirmed", labelled ? null : record.toUuid);
    this.log("warn", "account_swap.unconfirmed", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    this.say(
      ear,
      `account swap for ${ear} to ${record.to} is unconfirmed: ${why} within ${SWAP_LIMITS.verifyMs / 60_000} min. Nothing is rolled back; left for a person`,
    );
    return "unconfirmed";
  }

  /**
   * After the write, something else came up on the seat: said once, the seat's `.claude.json`
   * no longer trusted until it names the target, and nothing written while a process runs.
   */
  private abandonAfterWrite(
    ear: string,
    record: SwapRecord,
    why: string,
  ): SwapPhase {
    if (record.hold !== null) {
      const released = this.releaseHold(ear, record);
      if (released === "not_ours") return this.holdLost(ear, record, why);
    }
    record.why = why;
    this.settleAs(ear, record, "abandoned", record.toUuid);
    this.log("warn", "account_swap.abandoned", {
      ear,
      from: record.from,
      to: record.to,
      why,
      after: "write",
    });
    this.say(
      ear,
      `account swap for ${ear} abandoned after the write: ${why}. The seat's live login is ${record.to}'s; nothing is rolled back while a Claude Code runs for the seat; left for a person`,
    );
    return "abandoned";
  }

  /**
   * A §5 trigger after the resume: written ahead, the target marked ineligible, and the
   * rollback's first poll run at once: the swap's own rez hold taken (or proven) first, a
   * resumed Claude Code still running stopped at an idle seam, then the restore. A wait is said
   * once: for the seat's seam (the hold kept, bounded by `rollbackSeamMs`), or for what keeps
   * it from starting (a hold not the swap's: nothing taken, read or stopped).
   */
  private async rollbackDue(
    ear: string,
    record: SwapRecord,
    why: string,
  ): Promise<SwapPhase> {
    record.why = why;
    try {
      this.enter(ear, record, "rollback_due");
    } catch {
      return this.abandonAfterWrite(
        ear,
        record,
        `${why}; its rollback could not be written ahead`,
      );
    }
    const state = this.states.get(ear);
    if (state && !state.ineligible.includes(record.to)) {
      state.ineligible.push(record.to);
      this.save(ear);
    }
    this.log("warn", "account_swap.rollback_due", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    const step = await this.rollbackNow(ear, record, why);
    // A park under a hold not the swap's said its own line.
    if (step.phase === "rollback_due" && step.parked !== true) {
      // Once the stop wait runs, the swap's own hold keeps the seat down and the wait is bounded.
      const bounded =
        record.rollbackBy === null
          ? `It rolls back once that clears`
          : `The swap's own rez hold keeps rez from relaunching the seat meanwhile; past ${SWAP_LIMITS.rollbackSeamMs / 60_000} min it halts for a person`;
      this.say(
        ear,
        step.seam === true
          ? `account swap for ${ear} must roll back to ${record.from}: ${why}. Nothing is written while a Claude Code runs for the seat: it is stopped at its next idle seam. ${bounded}. ${record.to} is not swapped to again until a person clears it`
          : `account swap for ${ear} must roll back to ${record.from}: ${why}. It waits, nothing written: ${step.waits ?? "the seat's lock is held"}. ${bounded}. ${record.to} is not swapped to again until a person clears it`,
      );
    }
    return step.phase;
  }

  /**
   * The swap's own rez hold for a restore, proven before any reverse write (🌫, 🌿 on #185):
   * one on record must still be its own at its own name (absent: forgotten and taken again;
   * anything else: refused, nothing written); none on record is taken only while rez reads
   * the seat as not held (a hold not the swap's means someone keeps it down: the rollback
   * waits). The hold dir must be the one pinned at arm, and rez must read the seat as held,
   * both read again after rez's answer. `took`: this call made it (released if the restore
   * then can't run). Never throws.
   */
  private async holdForRestore(
    ear: string,
    record: SwapRecord,
    config: Ready,
  ): Promise<{ took: boolean } | { why: string; parks?: boolean }> {
    let took = false;
    // The hold on record must be at the canonical name in the dir pinned at arm (🌿 on #185).
    if (
      record.holdPath !== null &&
      record.holdPath !== holdPaths(config, ear).file
    ) {
      return {
        why: "the swap's own rez hold on record is not at its name in the hold dir, so nothing is restored",
      };
    }
    const now = this.holdState(ear, record);
    if (now === "not_ours" || now === "unknown") {
      return {
        why:
          now === "not_ours"
            ? "the file at the swap's own rez hold name is not its own, so nothing is restored"
            : "the swap's own rez hold can't be read, so nothing is restored",
      };
    }
    if (now === "ours") {
      const dirNow = this.checkHoldDir(ear, holdPaths(config, ear).dir, "stop");
      if (dirNow !== null) return { why: dirNow };
    }
    if (now === "absent" && record.hold !== null) {
      record.hold = null;
      record.holdPath = null;
      this.save(ear);
    }
    if (record.hold === null) {
      const before = await this.ask(ear, config);
      if (before !== "not-held") {
        // Held while the swap holds none: a hold not the swap's (🌿 on #186 R2). An answer rez
        // can't give counts as held (#185's rule), so it too records the live login (`parks`).
        return before === "held"
          ? { why: "a hold not the swap's keeps the seat down", parks: true }
          : { why: `${READER_TOO_OLD} (${before.unsupported})`, parks: true };
      }
      // takeHold checks the hold dir against the arm pin ("take").
      const taken = this.takeHold(ear, record, config);
      if (taken !== null) {
        if (record.hold !== null) this.letGo(ear, record);
        return { why: taken };
      }
      took = true;
    }
    const held = await this.ask(ear, config);
    const gone = (why: string) => {
      if (took) this.letGo(ear, record);
      return { why };
    };
    if (held !== "held") {
      return gone(
        "with the swap's hold set, the seat's rez does not read it as held",
      );
    }
    // After that await: the hold dir is still the one pinned at arm, the file still its own.
    const still = this.checkHoldDir(ear, holdPaths(config, ear).dir, "stop");
    if (still !== null) return gone(still);
    if (this.holdState(ear, record) !== "ours") {
      return gone("the swap's own rez hold changed while rez was asked");
    }
    return { took };
  }

  /** Releases a hold taken for a rollback that waits; a failure stays on record for recover. */
  private letGo(ear: string, record: SwapRecord): void {
    const released = this.releaseHold(ear, record);
    if (released === "not_ours" || released === "failed") {
      this.log("warn", "account_swap.hold_left", {
        ear,
        id: record.id,
        released,
      });
    }
  }

  /**
   * After the resume, for a rollback: null when the resumed Claude Code is gone and no process
   * of the daemon's user but the seat's recorded own runs on the seat's dir; else why.
   */
  private resumedWriter(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    const claude = record.resumedPid;
    if (claude !== null && this.deps.procs.alive(claude)) {
      return "the resumed Claude Code's pid is alive";
    }
    // The resumed shim's chain above its Claude Code (its pane, tmux) writes nothing.
    const at = claude === null ? -1 : record.resumedHostPids.indexOf(claude);
    const above = at < 0 ? [] : record.resumedHostPids.slice(at + 1);
    return this.othersOnSeat(ear, dir, [
      ...this.stoppedAbove(record),
      ...above,
    ]);
  }

  /**
   * The stopped seat's shim chain above its Claude Code (the pane's shell, tmux): they may
   * outlive it with the seat's CLAUDE_CONFIG_DIR, and are not a Claude Code. The stopped one's
   * own tree is never excused after the resume: alive there now, it is a second process.
   */
  private stoppedAbove(record: SwapRecord): number[] {
    const at =
      record.claudePid === null
        ? -1
        : record.hostPids.indexOf(record.claudePid);
    return at < 0 ? [] : record.hostPids.slice(at + 1);
  }

  // ---- after a daemon restart --------------------------------------------------------------

  /**
   * Settles a swap a daemon restart left mid-way (its seam and epoch were memory only). Never
   * resumes a stop: everything before the rename is abandoned; a rename that happened is kept
   * (`written`) only when the live file is the target's stored bytes (compared as bytes: a
   * token that expired since doesn't change what was written), and `resume` is the caller's
   * next step from there. After the write the resume carries on from its recorded phase and
   * bounds (`relabelling`, `resuming`, `verifying`), and a due rollback is tried again. Returns
   * the phase it left. Never throws.
   */
  public async recover(
    ear: string,
  ): Promise<SwapPhase | "none" | "unreadable"> {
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
        if (released !== "failed") await this.rezNow(ear, record);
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
    // After the write: the resume carries on from its recorded phase, with its recorded bounds;
    // a due rollback is tried again.
    if (RESUMING.includes(record.phase)) return await this.resume(ear);
    if (record.phase === "rollback_due") {
      return await this.rollback(ear, record.why ?? "a rollback was due");
    }
    try {
      return await this.recoverNow(ear, record);
    } catch (error) {
      this.unexpected(ear, "recover", error);
      return record.phase;
    }
  }

  /** `polled`: a rollback poll finishing a parked `rolling_back` (its why), not a restart. */
  private async recoverNow(
    ear: string,
    record: SwapRecord,
    polled?: string,
  ): Promise<SwapPhase> {
    const why =
      polled ?? `the daemon restarted while the swap was ${record.phase}`;
    if (record.phase === "armed" || record.phase === "stopping") {
      return await this.abandon(ear, record, why);
    }
    const config = this.configOf(ear);
    const dir = config?.claudeConfigDir ?? null;
    if (dir === null || config === undefined) {
      return this.halt(ear, record, `${why}; the seat's config is gone`);
    }
    const lock = this.lockSeat(ear, dir, "recover");
    if ("why" in lock) return record.phase;
    try {
      if (record.phase === "stopped")
        return await this.abandon(ear, record, why);
      if (record.phase === "rolling_back" && record.parkGeneration !== null) {
        // A reverse relabel parked under a hold not the swap's: still standing, still parked;
        // lifted, only onto the live login it parked on (🌿 on #186).
        if (this.ready(config)) {
          const other = this.otherHold(ear, config);
          if (other !== null) return this.parkOther(ear, record, other);
        }
        const moved = this.parkMoved(ear, record, dir);
        if (moved !== null) {
          return this.halt(
            ear,
            record,
            `${why}; ${moved}`,
            "Nothing more was written: its .claude.json is not relabelled, and the swap's own rez hold is kept; left for a person",
          );
        }
      }
      const backups = config.accountFlip.swap.backupDir;
      if (record.backup === null || backups === null) {
        return this.halt(ear, record, `${why}; no backup on record`);
      }
      let live: Buffer;
      let old: Buffer;
      // 🌫 on #186 (S2): the generation of the very bytes read as the outgoing login, so a login
      // changed during an await before the reverse relabel is never relabelled for main.
      let liveGeneration: string;
      try {
        const read = this.readChecked(
          ear,
          join(dir, LIVE_NAME),
          "the seat's live credentials file",
        );
        live = read.bytes;
        liveGeneration = read.stat.generation;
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
          // The restore's own last step, if the crash came before it: the reverse relabel
          // (its leftover temp removed by identity first), the outgoing label expected.
          this.expectLabel(ear, record.fromUuid);
          if (record.relabel !== null) {
            // Never under a running Claude Code, and never without the swap's own hold proven
            // now, as before a reverse credentials write (🌫 on #185, r2): its nonce at its
            // canonical name, the dir pinned at arm before and after rez is asked, rez reading
            // it held. Anything else: halted with nothing written, the label untrusted.
            const writer = () =>
              this.liveWriter(ear, record, dir) ??
              (record.resumedPid !== null
                ? this.resumedWriter(ear, record, dir)
                : null);
            const running = writer();
            if (running !== null) {
              return this.halt(
                ear,
                record,
                `${why}; the reverse relabel can't run: ${running}`,
              );
            }
            if (!this.ready(config)) {
              return this.halt(
                ear,
                record,
                `${why}; the reverse relabel can't run: the swap was turned off or its config changed`,
              );
            }
            const custody = await this.holdForRestore(ear, record, config);
            if ("why" in custody) {
              return this.halt(
                ear,
                record,
                `${why}; the reverse relabel can't run: ${custody.why}`,
              );
            }
            // After rez's answer, before anything else: still the login read as the outgoing one.
            // Only synchronous code from here to the relabel.
            const nowGeneration = this.generation(ear, dir);
            if (
              nowGeneration !== liveGeneration ||
              nowGeneration === "unreadable"
            ) {
              return this.halt(
                ear,
                record,
                `${why}; the seat's live login changed (or can't be read) while rez was asked before the reverse relabel: a person or a process touched it, and which is not guessed, so nothing is relabelled`,
                "Nothing more was written: its .claude.json is not relabelled, and the swap's own rez hold is kept; left for a person",
              );
            }
            // With the swap's own hold proven, a hold not the swap's: parked, nothing written,
            // finished by a later poll once it is lifted (🌿 on #186); the login read above is
            // what the lift compares against.
            const other = this.otherHold(ear, config);
            if (other !== null) {
              return this.parkOther(ear, record, other, liveGeneration);
            }
            // After rez's answer: still nothing on the seat.
            const after = writer();
            if (after !== null) {
              return this.halt(
                ear,
                record,
                `${why}; the reverse relabel can't run: ${after}`,
              );
            }
            this.dropRelabelTemp(ear, dir, record);
            const again = this.relabelFile(ear, dir, record);
            if (typeof again !== "string" && "failed" in again) {
              return this.halt(ear, record, `${why}; ${again.failed}`);
            }
            if (typeof again !== "string") {
              this.log("warn", "account_swap.relabel_on_rollback", {
                ear,
                id: record.id,
                why: again.refused,
              });
            }
          }
          record.phase = "rolled_back";
          this.save(ear);
          const released = this.releaseHold(ear, record);
          if (released === "not_ours") {
            return this.holdLost(ear, record, why);
          }
          const rez =
            released === "failed" ? "unknown" : await this.rezNow(ear, record);
          // A park the room heard ends: it hears the rollback finish too.
          if (this.parkSaid.delete(`${ear}:${record.id}`)) {
            this.setTyping(ear, false);
            this.say(
              ear,
              `account swap for ${ear} rolled back to ${record.from}: ${why}. ${record.to} is not swapped to again until a person clears it${released === "failed" ? ". Its own rez hold could not be released yet (a restart's recover retries it)" : ""}${this.rezLine(rez, true, record.from)}`,
            );
          }
          return "rolled_back";
        }
        return await this.abandon(ear, record, why);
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
        // 🌿 on #187 (F2): the generation of the very bytes just compared (one read), never a
        // later lstat a login landing meanwhile would answer.
        record.writtenGeneration = liveGeneration;
        this.expectLabel(ear, record.toUuid);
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

  /** The uuid `.claude.json` must name before it is trusted again; saved with the next save. */
  private expectLabel(ear: string, uuid: string | null): void {
    const state = this.states.get(ear);
    if (state) state.expect = uuid;
  }

  /**
   * Whether a swap is under way for the ear (armed, or any phase before it settles), or one of
   * its steps runs now: the daemon arms no elective compaction meanwhile. A state that can't be
   * read counts as one under way (fail closed). Never throws.
   */
  public active(ear: string): boolean {
    try {
      if (this.busy.has(ear)) return true;
      const state = this.load(ear);
      if ("unreadable" in state) return true;
      const record = state.swap;
      return record !== null && !SETTLED.includes(record.phase);
    } catch (error) {
      this.unexpected(ear, "active", error);
      return true;
    }
  }

  /**
   * An armed swap whose arm window passed with no seam: abandoned, nothing touched (the daemon's
   * timer for it, as elective compaction's arm expiry). Anything else is left as it is. Returns
   * the phase it left. Never throws.
   */
  public async expire(ear: string): Promise<SwapPhase | "none" | "unreadable"> {
    const state = this.load(ear);
    if ("unreadable" in state) return "unreadable";
    const record = state.swap;
    if (!record) return "none";
    if (
      record.phase !== "armed" ||
      this.busy.has(ear) ||
      this.deps.clock.now() < record.armExpiresAt
    ) {
      return record.phase;
    }
    this.busy.add(ear);
    try {
      return await this.abandon(
        ear,
        record,
        "no idle seam within the arm window",
      );
    } catch (error) {
      this.unexpected(ear, "expire", error);
      return record.phase;
    } finally {
      this.busy.delete(ear);
    }
  }

  /** A person says the seat's `.claude.json` names the account in use again: trusted. */
  public clearUnlabelled(ear: string): boolean {
    const state = this.load(ear);
    if ("unreadable" in state || state.expect === null) return false;
    state.expect = null;
    return this.save(ear);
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
      claudeVersion: record?.claudeVersion ?? null,
      relabel: record?.relabel ?? null,
      unlabelled: state.expect !== null,
      ineligible: [...state.ineligible],
    };
  }
}
