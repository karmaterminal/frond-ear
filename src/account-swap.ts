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
 * daemon restart mid-swap is settled by `recover`, never forgotten.
 *
 * - **Preconditions** (§1) are checked when armed, again before the stop, and again
 *   immediately before the rename: the ear's source epoch, the seat's login (account uuid and
 *   the live file's generation, the one recorded after the stop at the rename), the target
 *   re-read uncached just before the stop, every stored file's shape at the byte read.
 * - **The seam** (§2) is the holder session's Stop, with the pid of its Claude Code among the
 *   holder shim's ancestors; then a settle wait, the pane resolved once to its %pane_id, its
 *   pid among the shim's ancestors, the pane read idle, and all of it re-read right before
 *   SIGTERM. Delivery is held from the first pane read. SIGTERM only, waited for, bounded.
 * - **The rez hold** (q2, 🌿 on #181): the seat-survival kit's SEAT_REZ_DISABLED file. One
 *   already there stops the swap before anything is touched; otherwise the swap sets its own
 *   before the stop and releases only its own.
 * - **No live writer** (§3, q6 as 🌿 answered it): no shim holds the ear, the stopped Claude
 *   Code is gone, and nothing at or below it in the shim's own ancestor chain still runs with
 *   the seat's CLAUDE_CONFIG_DIR. Only those pids' environments are read, and only that one
 *   variable is kept; never a scan of every process.
 * - **The write** (§3): one swap per seat dir across daemons by a kernel-released lock; the
 *   outgoing live file backed up from an O_NOFOLLOW fd; the target's bytes (from the checked fd)
 *   written to a 0600 temp beside the live file, fsynced, renamed over it, the directory
 *   fsynced, and read back with `timingSafeEqual`. Only the boolean is kept.
 * - **Rollback** (§5): the same procedure in reverse from the backup, once per swap.
 * - **Never** (§6): a token, a digest of one, a stored file's path or any `.claude.json` field
 *   but the uuid is logged, said, stored or shown. Labels, phases, pids and file generations
 *   (device, inode, size, mtime) only. Nothing here refreshes a token or starts a session.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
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
}

function toStat(stat: BigIntStats): SwapStat {
  return {
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
    isSymbolicLink: stat.isSymbolicLink(),
    uid: Number(stat.uid),
    mode: Number(stat.mode),
    nlink: Number(stat.nlink),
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
};

/** The processes the swap looks at: only pids it was handed, never a scan of every one. */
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
    let environ: Buffer;
    try {
      environ = readFileSync(`/proc/${pid}/environ`);
    } catch {
      return undefined;
    }
    // Only the one variable is kept; the buffer goes out of scope with the rest.
    const key = Buffer.from("CLAUDE_CONFIG_DIR=");
    for (let from = 0; from < environ.length; ) {
      let end = environ.indexOf(0, from);
      if (end < 0) end = environ.length;
      if (
        end - from >= key.length &&
        environ.subarray(from, from + key.length).equals(key)
      ) {
        return environ.subarray(from + key.length, end).toString("utf8");
      }
      from = end + 1;
    }
    return null;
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
 * another holds it.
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

/** One swap, as written ahead to runtime state. Labels, uuids, pids, generations: no path. */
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
  /** The holder shim's ancestor pids at the seam: the only pids ever looked at. */
  hostPids: number[];
  /** The live file's generation when armed, after the stop, and as written. */
  armedGeneration: string;
  stoppedGeneration: string | null;
  writtenGeneration: string | null;
  /** The temp's `dev:ino` once made: only that file is ever removed by that name. */
  temp: string | null;
  /** The outgoing login's backup: its name inside backupDir, never a path. */
  backup: string | null;
  /** The nonce in the rez hold this swap set; null when it holds none. */
  hold: string | null;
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

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const GENERATION = /^\d+:\d+:\d+:\d+$|^absent$|^unreadable$/u;
const IDENTITY = /^\d+:\d+$/u;
const HEX = /^[0-9a-f]{16,64}$/u;
const BACKUP =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}\.\d{8}T\d{6}Z\.[0-9a-f]{16}(?:\.failed)?\.credentials\.json$/u;

/** A stored state, read defensively: a malformed record is dropped whole. */
export function parseSwapState(raw: string | undefined): SwapState {
  const fresh: SwapState = { swap: null, ineligible: [] };
  if (raw === undefined) return fresh;
  let v: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return fresh;
    v = parsed as Record<string, unknown>;
  } catch {
    return fresh;
  }
  const ineligible = Array.isArray(v.ineligible)
    ? v.ineligible.filter(
        (x): x is string => typeof x === "string" && LABEL.test(x),
      )
    : [];
  const r = v.swap as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== "object") return { swap: null, ineligible };
  const str = (x: unknown, re: RegExp) =>
    typeof x === "string" && re.test(x) ? x : null;
  const pid = (x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x > 1 ? x : null;
  const time = (x: unknown) =>
    typeof x === "number" && Number.isFinite(x) ? x : null;
  const id = str(r.id, HEX);
  const phase =
    typeof r.phase === "string" && PHASES.includes(r.phase)
      ? (r.phase as SwapPhase)
      : null;
  const from = str(r.from, LABEL);
  const to = str(r.to, LABEL);
  const fromUuid = str(r.fromUuid, UUID);
  const toUuid = str(r.toUuid, UUID);
  const armedGeneration = str(r.armedGeneration, GENERATION);
  const armedAt = time(r.armedAt);
  const armExpiresAt = time(r.armExpiresAt);
  const updatedAt = time(r.updatedAt);
  if (
    id === null ||
    phase === null ||
    from === null ||
    to === null ||
    fromUuid === null ||
    toUuid === null ||
    armedGeneration === null ||
    armedAt === null ||
    armExpiresAt === null ||
    updatedAt === null
  ) {
    return { swap: null, ineligible };
  }
  return {
    ineligible,
    swap: {
      id,
      phase,
      from,
      to,
      fromUuid,
      toUuid,
      sessionId:
        typeof r.sessionId === "string" &&
        /^[A-Za-z0-9-]{1,64}$/u.test(r.sessionId)
          ? r.sessionId
          : null,
      claudePid: pid(r.claudePid),
      hostPids: Array.isArray(r.hostPids)
        ? r.hostPids.flatMap((x) => (pid(x) === null ? [] : [x as number]))
        : [],
      armedGeneration,
      stoppedGeneration: str(r.stoppedGeneration, GENERATION),
      writtenGeneration: str(r.writtenGeneration, GENERATION),
      temp: str(r.temp, IDENTITY),
      backup: str(r.backup, BACKUP),
      hold: str(r.hold, HEX),
      rolledBack: r.rolledBack === true,
      armedAt,
      armExpiresAt,
      updatedAt,
      why: typeof r.why === "string" ? r.why : null,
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
  /** Holds (or lets go) the ear's Discord batches. */
  typing(ear: string, on: boolean): void;
  /** One room line. Labels and fixed words only. */
  say(ear: string, text: string): void;
  load(ear: string): string | undefined;
  save(ear: string, value: string): void;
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

export class AccountSwap {
  private readonly deps: AccountSwapDeps;
  private readonly states = new Map<string, SwapState>();
  /** The epoch each armed swap was planned under: memory only (it holds config). */
  private readonly origins = new Map<string, string>();
  private readonly busy = new Set<string>();
  private readonly holding = new Set<string>();

  public constructor(deps: AccountSwapDeps) {
    this.deps = deps;
  }

  // ---- reading the world -----------------------------------------------------------------

  private state(ear: string): SwapState {
    let state = this.states.get(ear);
    if (!state) {
      let raw: string | undefined;
      try {
        raw = this.deps.load(ear);
      } catch {
        raw = undefined;
      }
      state = parseSwapState(raw);
      this.states.set(ear, state);
    }
    return state;
  }

  private save(ear: string): boolean {
    const record = this.state(ear).swap;
    if (record) record.updatedAt = this.deps.clock.now();
    try {
      this.deps.save(ear, JSON.stringify(this.state(ear)));
      return true;
    } catch {
      this.deps.log("warn", "account_swap.save_failed", { ear });
      return false;
    }
  }

  /** A phase, written ahead. Throws a refusal when it can't be: nothing acts on an unsaved step. */
  private enter(ear: string, record: SwapRecord, phase: SwapPhase): void {
    const prior = record.phase;
    record.phase = phase;
    if (!this.save(ear)) {
      // Not entered: the step it was written ahead for never runs.
      record.phase = prior;
      throw new Refusal("the swap's state could not be written ahead");
    }
    this.deps.log("info", "account_swap.phase", {
      ear,
      id: record.id,
      phase,
      from: record.from,
      to: record.to,
    });
  }

  /** Whether the config lets the swap act for this ear at all. */
  private ready(config: SwapEar | undefined): config is SwapEar & {
    claudeConfigDir: string;
    tmuxTarget: string;
  } {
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
  private generation(dir: string): string {
    try {
      const stat = this.deps.fs.lstat(join(dir, LIVE_NAME));
      return stat === undefined ? "absent" : stat.generation;
    } catch {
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
   * Every plan check again (§1), at a commit point. Null to go on, else why not. `generation`
   * is the live file's generation the step expects: the armed one before the stop, the one
   * recorded after the stop at the rename.
   */
  private recheck(
    ear: string,
    record: SwapRecord,
    generation: string,
  ): string | null {
    const config = this.deps.config(ear);
    if (!this.ready(config))
      return "the swap was turned off or its config changed";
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
    if (this.generation(config.claudeConfigDir) !== generation) {
      return "the seat's live credentials file changed since the plan";
    }
    if (this.state(ear).ineligible.includes(record.to)) {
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
    const config = this.deps.config(ear);
    if (!this.ready(config)) return "not armed: the swap is off for this ear";
    const state = this.state(ear);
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
    if (this.deps.electiveBusy(ear))
      return "not armed: an elective compaction is in flight";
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
    if (!to || to === from)
      return "not armed: the target is not another configured account";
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
      armedGeneration: this.generation(config.claudeConfigDir),
      stoppedGeneration: null,
      writtenGeneration: null,
      temp: null,
      backup: null,
      hold: null,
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
    this.deps.log("info", "account_swap.armed", {
      ear,
      from: from.label,
      to: to.label,
    });
    return `armed: ${ear} moves from ${from.label} to ${to.label} at its next seam`;
  }

  // ---- the seam and the stop (§2) ----------------------------------------------------------

  /**
   * The holder session's Stop hook, with the pid of its Claude Code. Runs the swap to its end
   * or back to armed, and returns the phase it left. Never throws.
   */
  public async seam(
    ear: string,
    sessionId: string,
    claudePid: number,
  ): Promise<SwapPhase | "none"> {
    const record = this.state(ear).swap;
    if (!record || record.phase !== "armed") return "none";
    if (this.busy.has(ear)) return record.phase;
    if (this.deps.clock.now() >= record.armExpiresAt) {
      return this.abandon(ear, record, "no idle seam within the arm window");
    }
    const pids = this.deps.hostPids(ear, sessionId);
    if (pids === undefined)
      return this.skip(
        ear,
        record,
        "the Stop is not from the session holding the ear",
      );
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
      // An unexpected throw before the stop left the seat untouched; after it, rollback decides.
      const why =
        error instanceof Refusal ? error.message : "an unexpected failure";
      if (record.phase === "armed") return this.abandon(ear, record, why);
      if (record.phase === "writing") return this.rollbackNow(ear, record, why);
      if (record.phase === "stopping" || record.phase === "stopped")
        return this.abandon(ear, record, why);
      return record.phase;
    } finally {
      this.busy.delete(ear);
    }
  }

  private skip(ear: string, record: SwapRecord, why: string): SwapPhase {
    this.setTyping(ear, false);
    record.why = why;
    this.save(ear);
    this.deps.log("info", "account_swap.skipped", { ear, why });
    return record.phase;
  }

  private setTyping(ear: string, on: boolean): void {
    if (on && !this.holding.has(ear)) {
      this.holding.add(ear);
      this.deps.typing(ear, true);
    } else if (!on && this.holding.has(ear)) {
      this.holding.delete(ear);
      this.deps.typing(ear, false);
    }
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
    const config = this.deps.config(ear) as SwapEar & {
      claudeConfigDir: string;
      tmuxTarget: string;
    };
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
    if (pane.kind === "unreadable")
      return this.skip(ear, record, "tmux could not resolve the pane");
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
    } catch {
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
    const hold = this.takeHold(config);
    if (typeof hold !== "string") return this.abandon(ear, record, hold.why);
    record.hold = hold;
    if (!this.save(ear)) {
      return this.abandon(
        ear,
        record,
        "the swap's state could not be written ahead",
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
    if (last !== null) {
      this.releaseHold(ear, record);
      return this.abandon(ear, record, last);
    }

    record.sessionId = sessionId;
    record.claudePid = claudePid;
    record.hostPids = [...holder];
    this.enter(ear, record, "stopping");
    try {
      this.deps.procs.terminate(claudePid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        return this.abandon(ear, record, "SIGTERM could not be sent");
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
    record.stoppedGeneration = this.generation(config.claudeConfigDir);
    this.enter(ear, record, "stopped");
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
    this.releaseHold(ear, record);
    return this.skip(ear, record, why);
  }

  // ---- the rez hold (q2) -------------------------------------------------------------------

  private holdText(nonce: string): Buffer {
    return Buffer.from(`frond-ear account swap ${nonce}\n`);
  }

  private takeHold(config: SwapEar): string | { why: string } {
    const path = config.accountFlip.swap.rezHoldFile as string;
    const { fs } = this.deps;
    const nonce = randomBytes(8).toString("hex");
    let fd: number;
    try {
      fd = fs.open(path, CREATE_FLAGS, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        why:
          code === "EEXIST" || code === "ELOOP"
            ? "the seat's rez hold is already set: held down on purpose; ask whoever set it"
            : "the seat's rez hold could not be set",
      };
    }
    try {
      fs.writeAll(fd, this.holdText(nonce));
      fs.fsync(fd);
    } catch {
      fs.close(fd);
      return { why: "the seat's rez hold could not be written" };
    }
    fs.close(fd);
    return nonce;
  }

  /** Removes the rez hold only when it is still this swap's own. */
  private releaseHold(ear: string, record: SwapRecord): void {
    if (record.hold === null) return;
    const config = this.deps.config(ear);
    const path = config?.accountFlip.swap.rezHoldFile ?? null;
    const { fs } = this.deps;
    let ours = false;
    if (path !== null) {
      try {
        const fd = fs.open(path, READ_FLAGS);
        try {
          ours = sameBytes(fs.readAll(fd), this.holdText(record.hold));
        } finally {
          fs.close(fd);
        }
        if (ours) fs.unlink(path);
      } catch {
        ours = false;
      }
    }
    if (!ours) {
      this.deps.log("warn", "account_swap.hold_not_ours", {
        ear,
        id: record.id,
      });
    }
    record.hold = null;
    this.save(ear);
  }

  // ---- no live writer, and the write (§3) --------------------------------------------------

  /**
   * Null when nothing can write the seat's credentials now, else why. q6: only the holder
   * shim's own pids are looked at, those at or below the stopped Claude Code (its ancestors
   * above it are the pane's shell and tmux, which may carry the variable and write nothing).
   */
  private liveWriter(
    ear: string,
    record: SwapRecord,
    dir: string,
  ): string | null {
    if (this.deps.attached(ear))
      return "a shim holds the ear: a Claude Code for the seat runs";
    const claude = record.claudePid;
    if (claude === null) return "no stopped Claude Code is on record";
    const at = record.hostPids.indexOf(claude);
    const scan = at < 0 ? [claude] : record.hostPids.slice(0, at + 1);
    let seat: string;
    try {
      seat = this.deps.fs.realpath(dir);
    } catch {
      seat = dir;
    }
    let alive = 0;
    let found: string | null = null;
    for (const pid of scan) {
      if (!this.deps.procs.alive(pid)) continue;
      alive += 1;
      if (pid === claude) {
        found ??= "the stopped Claude Code's pid is alive";
        continue;
      }
      const its = this.deps.procs.configDir(pid);
      if (its === undefined) {
        found ??= "a process of the seat's chain can't be read";
        continue;
      }
      let real: string | null = its;
      try {
        if (its !== null) real = this.deps.fs.realpath(its);
      } catch {
        // Compared as written.
      }
      if (real === seat || its === dir)
        found ??= "a process runs with the seat's CLAUDE_CONFIG_DIR";
    }
    this.deps.log("info", "account_swap.writer_scan", {
      ear,
      scanned: scan.length,
      alive,
    });
    return found;
  }

  /** A file the swap reads: no symlink, regular, the daemon's own, 0600-tight, one name. */
  private checked(fd: number, what: string): SwapStat {
    const stat = this.deps.fs.fstat(fd);
    if (!stat.isFile) throw new Refusal(`${what} is not a regular file`);
    if (stat.uid !== this.deps.procs.uid())
      throw new Refusal(`${what} is not owned by the daemon's user`);
    if ((stat.mode & 0o077) !== 0)
      throw new Refusal(`${what} is readable by group or others (not 0600)`);
    if (stat.nlink !== 1)
      throw new Refusal(`${what} has another name (a hard link)`);
    return stat;
  }

  /** Reads a file the swap checked on the same descriptor it reads from. */
  private readChecked(
    path: string,
    what: string,
  ): { bytes: Buffer; stat: SwapStat } {
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, READ_FLAGS);
    } catch (error) {
      throw new Refusal(
        (error as NodeJS.ErrnoException).code === "ELOOP"
          ? `${what} is a symlink`
          : `${what} can't be opened`,
      );
    }
    try {
      const stat = this.checked(fd, what);
      return { bytes: fs.readAll(fd), stat };
    } finally {
      fs.close(fd);
    }
  }

  /** The backup dir: a real directory, not a symlink, the daemon's own, 0700-tight. */
  private checkBackupDir(dir: string): void {
    let stat: SwapStat | undefined;
    try {
      stat = this.deps.fs.lstat(dir);
    } catch {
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

  private fsyncDir(dir: string): void {
    const { fs } = this.deps;
    const fd = fs.open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      fs.fsync(fd);
    } finally {
      fs.close(fd);
    }
  }

  /**
   * A new file, created exclusively, never through a symlink, 0600 and the daemon's own before
   * any byte goes in; written, fsynced. Its `dev:ino`.
   */
  private createFile(path: string, bytes: Uint8Array): string {
    const { fs } = this.deps;
    let fd: number;
    try {
      fd = fs.open(path, CREATE_FLAGS, 0o600);
    } catch (error) {
      throw new Refusal(
        (error as NodeJS.ErrnoException).code === "EEXIST"
          ? "a file the swap writes already exists (a leftover from an earlier swap)"
          : "a file the swap writes could not be created",
      );
    }
    let identity: string;
    try {
      const stat = fs.fstat(fd);
      if (
        !stat.isFile ||
        stat.uid !== this.deps.procs.uid() ||
        (stat.mode & 0o777) !== 0o600
      ) {
        throw new Refusal(
          "a file the swap created is not the daemon's own 0600 file",
        );
      }
      identity = stat.identity;
      fs.writeAll(fd, bytes);
      fs.fsync(fd);
    } finally {
      fs.close(fd);
    }
    return identity;
  }

  /** The outgoing live bytes into backupDir under a fresh name; the name. */
  private backup(
    dir: string,
    label: string,
    id: string,
    bytes: Uint8Array,
    failed: boolean,
  ): string {
    const name = `${label}.${stamp(this.deps.clock.now())}.${id}${failed ? ".failed" : ""}.credentials.json`;
    this.createFile(join(dir, name), bytes);
    this.fsyncDir(dir);
    const back = this.readChecked(join(dir, name), "the backup");
    if (!sameBytes(back.bytes, bytes))
      throw new Refusal("the backup did not read back the same");
    return name;
  }

  /** Removes this swap's temp, only if the file there is the one it made. */
  private dropTemp(ear: string, dir: string, record: SwapRecord): void {
    if (record.temp === null) return;
    const path = join(dir, SWAP_TEMP_NAME);
    try {
      const stat = this.deps.fs.lstat(path);
      if (stat !== undefined && stat.identity === record.temp)
        this.deps.fs.unlink(path);
    } catch {
      this.deps.log("warn", "account_swap.temp_left", { ear, id: record.id });
    }
    record.temp = null;
  }

  /** The target's bytes, from the one checked descriptor, never the live file under a new name. */
  private targetBytes(
    config: SwapEar,
    record: SwapRecord,
    liveIdentity: string | null,
  ): Buffer {
    const to = this.account(config, record.to, record.toUuid);
    if (!to) throw new Refusal("the target is no longer configured");
    const { bytes, stat } = this.readChecked(
      to.credentialsFile,
      "the target's stored file",
    );
    if (liveIdentity !== null && stat.identity === liveIdentity) {
      throw new Refusal(
        "the target's stored file is the seat's live credentials file",
      );
    }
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

  private async write(ear: string, record: SwapRecord): Promise<SwapPhase> {
    const config = this.deps.config(ear);
    if (!this.ready(config))
      return this.abandon(
        ear,
        record,
        "the swap was turned off or its config changed",
      );
    const dir = config.claudeConfigDir;
    const livePath = join(dir, LIVE_NAME);
    const writer = this.liveWriter(ear, record, dir);
    if (writer !== null) return this.abandon(ear, record, writer);
    const lock = this.deps.lock(dir);
    if (lock === "held")
      return this.abandon(
        ear,
        record,
        "another swap holds the seat dir's lock",
      );
    let renamed = false;
    let target: Buffer | undefined;
    try {
      try {
        this.checkBackupDir(config.accountFlip.swap.backupDir as string);
        const outgoing = this.readChecked(
          livePath,
          "the seat's live credentials file",
        );
        if (outgoing.stat.generation !== record.stoppedGeneration) {
          throw new Refusal(
            "the seat's live credentials file changed after the stop",
          );
        }
        record.backup = this.backup(
          config.accountFlip.swap.backupDir as string,
          record.from,
          record.id,
          outgoing.bytes,
          false,
        );
        if (!this.save(ear))
          throw new Refusal("the swap's state could not be written ahead");
        target = this.targetBytes(config, record, outgoing.stat.identity);
        const tempPath = join(dir, SWAP_TEMP_NAME);
        record.temp = this.createFile(tempPath, target);
        this.enter(ear, record, "writing");
        // Immediately before the rename: no writer, the live file as it was after the stop,
        // every plan check again.
        const late =
          this.liveWriter(ear, record, dir) ??
          this.recheck(ear, record, record.stoppedGeneration as string);
        if (late !== null) throw new Refusal(late);
        this.deps.fs.rename(tempPath, livePath);
        renamed = true;
        record.temp = null;
        this.fsyncDir(dir);
      } catch (error) {
        if (renamed) throw error;
        this.dropTemp(ear, dir, record);
        return this.abandon(
          ear,
          record,
          error instanceof Refusal
            ? error.message
            : "an unexpected failure before the rename",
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
          this.deps.fs.close(fd);
        }
      } catch {
        same = false;
      }
      if (!same)
        return this.restore(
          ear,
          record,
          "the live file did not read back as the target",
          lock,
        );
      this.enter(ear, record, "written");
      record.why = null;
      this.deps.log("info", "account_swap.written", {
        ear,
        from: record.from,
        to: record.to,
      });
      return "written";
    } catch {
      return this.restore(ear, record, "a step failed after the rename", lock);
    } finally {
      lock.release();
    }
  }

  // ---- rollback (§5) -----------------------------------------------------------------------

  /**
   * Restores the outgoing login after a written swap failed (§5's triggers that come later,
   * from the resume and verify step, call this too). Only while no Claude Code runs for the
   * seat; once per swap. Never throws.
   */
  public async rollback(ear: string, why: string): Promise<SwapPhase | "none"> {
    const record = this.state(ear).swap;
    if (!record || (record.phase !== "written" && record.phase !== "writing"))
      return "none";
    return this.rollbackNow(ear, record, why);
  }

  private rollbackNow(ear: string, record: SwapRecord, why: string): SwapPhase {
    const config = this.deps.config(ear);
    if (!config?.claudeConfigDir)
      return this.halt(ear, record, `${why}; the seat's config is gone`);
    if (record.rolledBack)
      return this.halt(
        ear,
        record,
        `${why}; a rollback already ran for this swap`,
      );
    const writer = this.liveWriter(ear, record, config.claudeConfigDir);
    if (writer !== null) {
      // Not consumed: a rollback while a Claude Code runs waits for a seam (§5).
      this.deps.log("warn", "account_swap.rollback_waits", {
        ear,
        why: writer,
      });
      return record.phase;
    }
    const lock = this.deps.lock(config.claudeConfigDir);
    if (lock === "held") return record.phase;
    try {
      return this.restore(ear, record, why, lock);
    } finally {
      lock.release();
    }
  }

  /** The reverse write, under a held lock. */
  private restore(
    ear: string,
    record: SwapRecord,
    why: string,
    _lock: SeatLock,
  ): SwapPhase {
    const config = this.deps.config(ear);
    const dir = config?.claudeConfigDir ?? null;
    const backups = config?.accountFlip.swap.backupDir ?? null;
    if (record.rolledBack)
      return this.halt(
        ear,
        record,
        `${why}; a rollback already ran for this swap`,
      );
    const state = this.state(ear);
    if (!state.ineligible.includes(record.to)) state.ineligible.push(record.to);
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
    try {
      this.checkBackupDir(backups);
      // The live bytes first, so nothing is lost.
      if (this.deps.fs.lstat(livePath) !== undefined) {
        const now = this.readChecked(
          livePath,
          "the seat's live credentials file",
        );
        this.backup(backups, record.to, record.id, now.bytes, true);
      }
      const old = this.readChecked(join(backups, record.backup), "the backup");
      record.temp = this.createFile(join(dir, SWAP_TEMP_NAME), old.bytes);
      this.save(ear);
      this.deps.fs.rename(join(dir, SWAP_TEMP_NAME), livePath);
      record.temp = null;
      this.fsyncDir(dir);
      const fd = this.deps.fs.open(livePath, READ_FLAGS);
      let same: boolean;
      try {
        same = sameBytes(this.deps.fs.readAll(fd), old.bytes);
      } finally {
        this.deps.fs.close(fd);
      }
      if (!same)
        throw new Refusal("the restored file did not read back as the backup");
    } catch (error) {
      this.dropTemp(ear, dir, record);
      const failure =
        error instanceof Refusal ? error.message : "an unexpected failure";
      return this.halt(ear, record, `${why}; the rollback failed: ${failure}`);
    }
    record.phase = "rolled_back";
    this.releaseHold(ear, record);
    this.setTyping(ear, false);
    this.save(ear);
    this.deps.log("warn", "account_swap.rolled_back", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    this.deps.say(
      ear,
      `account swap for ${ear} rolled back to ${record.from}: ${why}. ${record.to} is not swapped to again until a person clears it`,
    );
    return "rolled_back";
  }

  // ---- endings -----------------------------------------------------------------------------

  /**
   * Nothing written (or nothing left written): the rez hold released, so the seat's own resume
   * brings it back on the old account. Said in the room only once the stop was under way:
   * before it, the dry run's line is the only output.
   */
  private abandon(ear: string, record: SwapRecord, why: string): SwapPhase {
    const stopped = record.phase !== "armed";
    const config = this.deps.config(ear);
    if (config?.claudeConfigDir)
      this.dropTemp(ear, config.claudeConfigDir, record);
    this.releaseHold(ear, record);
    this.setTyping(ear, false);
    record.phase = "abandoned";
    record.why = why;
    this.origins.delete(ear);
    this.save(ear);
    this.deps.log("warn", "account_swap.abandoned", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    if (stopped) {
      this.deps.say(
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
    this.deps.log("warn", "account_swap.halted", {
      ear,
      from: record.from,
      to: record.to,
      why,
    });
    this.deps.say(
      ear,
      `account swap for ${ear} halted: ${why}. The seat is left stopped, its rez hold kept, for a person`,
    );
    return "halted";
  }

  // ---- after a daemon restart --------------------------------------------------------------

  /**
   * Settles a swap a daemon restart left mid-way (its seam and epoch were memory only). Never
   * resumes a stop: everything before the rename is abandoned; a rename that happened is kept
   * (`written`) only when the live file is the target's bytes. Returns the phase it left.
   */
  public recover(ear: string): SwapPhase | "none" {
    const record = this.state(ear).swap;
    if (
      !record ||
      SETTLED.includes(record.phase) ||
      record.phase === "written"
    ) {
      return record?.phase ?? "none";
    }
    const why = `the daemon restarted while the swap was ${record.phase}`;
    if (record.phase === "armed" || record.phase === "stopping") {
      return this.abandon(ear, record, why);
    }
    const config = this.deps.config(ear);
    const dir = config?.claudeConfigDir ?? null;
    if (dir === null || config === undefined)
      return this.halt(ear, record, `${why}; the seat's config is gone`);
    const lock = this.deps.lock(dir);
    if (lock === "held") return record.phase;
    try {
      if (record.phase === "stopped") return this.abandon(ear, record, why);
      const livePath = join(dir, LIVE_NAME);
      const backups = config.accountFlip.swap.backupDir;
      if (record.backup === null || backups === null)
        return this.halt(ear, record, `${why}; no backup on record`);
      let live: Buffer;
      let old: Buffer;
      try {
        live = this.readChecked(
          livePath,
          "the seat's live credentials file",
        ).bytes;
        old = this.readChecked(
          join(backups, record.backup),
          "the backup",
        ).bytes;
      } catch (error) {
        return this.halt(
          ear,
          record,
          `${why}; ${error instanceof Refusal ? error.message : "an unexpected failure"}`,
        );
      }
      if (sameBytes(live, old)) {
        // The outgoing login is what is live: the rename never happened, or the rollback did.
        if (record.phase === "rolling_back") {
          record.phase = "rolled_back";
          this.releaseHold(ear, record);
          this.save(ear);
          return "rolled_back";
        }
        return this.abandon(ear, record, why);
      }
      if (record.phase === "rolling_back")
        return this.halt(ear, record, `${why}; the rollback did not finish`);
      // writing: the rename happened if the live file is now the target's bytes.
      let target: Buffer | null = null;
      try {
        target = this.targetBytes(config, record, null);
      } catch {
        target = null;
      }
      if (target !== null && sameBytes(live, target)) {
        record.temp = null;
        record.writtenGeneration = this.generation(dir);
        this.enter(ear, record, "written");
        return "written";
      }
      return this.halt(
        ear,
        record,
        `${why}; the live file is neither the outgoing login nor the target`,
      );
    } finally {
      lock.release();
    }
  }

  /** A person clears a target a rollback marked. */
  public clearIneligible(ear: string, label: string): boolean {
    const state = this.state(ear);
    const before = state.ineligible.length;
    state.ineligible = state.ineligible.filter((one) => one !== label);
    if (state.ineligible.length === before) return false;
    this.save(ear);
    return true;
  }

  /** ear_status's view: labels, phase, times, why. No generation, pid set or file name. */
  public view(ear: string): object {
    const state = this.state(ear);
    const record = state.swap;
    return {
      enabled: this.ready(this.deps.config(ear)),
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
