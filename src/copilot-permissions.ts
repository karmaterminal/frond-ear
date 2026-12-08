/**
 * Copilot CLI's launch consent for the frond-ear extension (#198). Since 1.0.122 Copilot
 * asks before it launches an extension, and an unattended lane has nobody to answer. Its
 * "always allow in this repo" option writes one entry into
 * `$COPILOT_HOME/permissions-config.json`, and with it the extension launches with no
 * prompt there (read back live on #198 and #202):
 *
 *   { "locations": { "<key>": { "tool_approvals": [
 *     { "kind": "extension-permission-access", "extensionName": "user:frond-ear" } ] } } }
 *
 * The key is not the dir Copilot starts in. Live on 1.0.122 (#202), Copilot keys a dir inside
 * a git repository by the repository's main root (the dir holding its `.git`), real path,
 * for a subdir and for a linked worktree alike, and keys a dir outside any repository by the
 * dir itself. A key for a subdir is never read: the launch still prompts. `laneKey` computes
 * that key, so `--allow-in` writes it and doctor checks it.
 *
 * Copilot's writer takes `flock(LOCK_EX)` on `permissions-config.json.transaction.lock`,
 * re-reads the file, writes `permissions-config.json.tmp.<uuid>` and renames it over. The
 * lock file stays after every run, so its existence means nothing. Node can't take a flock,
 * so `allowExtensionIn` waits while Linux's /proc/locks shows the lock held, and renames only
 * if the file still has the bytes it merged into; else it merges again.
 *
 * Per-tool approvals have no such entry (#198, #202: each tool's first call still asks), so
 * nothing here pre-approves a tool.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const EXTENSION_NAME = "user:frond-ear";
export const LAUNCH_KIND = "extension-permission-access";
export const LOCK_REFUSAL =
  "a Copilot session is writing it; try again in a moment";

/** Where Copilot CLI keeps its state: $COPILOT_HOME, else ~/.copilot. */
export function copilotHome(env: NodeJS.ProcessEnv): string {
  return env.COPILOT_HOME || join(userHome(env), ".copilot");
}

function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

export function permissionsFile(home: string): string {
  return join(home, "permissions-config.json");
}

/** Where frond-ear records the lane keys it allowed, per ear, for doctor (#198, #202). */
export function laneRecordFile(home: string): string {
  return join(home, "frond-ear", "allow-in.json");
}

export interface LaneKey {
  /** The dir as given. */
  dir: string;
  /** Its real path: what the ledger records, so doctor keys it again as Copilot would. */
  real: string;
  /** The location key Copilot reads for a session started in `dir`. */
  key: string;
  /** Set when `key` isn't `dir`'s own real path: why. */
  why?: string;
}

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
  ]) {
    delete clean[name];
  }
  return clean;
}

/** Whether `dir` or an ancestor holds a `.git` entry (only for when git itself can't run). */
function underGitEntry(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The location key Copilot reads for a session started in `dir` (#202, live on 1.0.122): the
 * real path of the repository's main root when `dir` is inside a git work tree (the parent of
 * its common `.git` dir, so a linked worktree maps to the main checkout), else `dir`'s own
 * real path. Refuses `/` and $HOME: a key there allows the launch in every session that maps
 * to it, far past one lane. Refuses a layout whose key it can't tell (a submodule, a separate
 * git dir, a dir inside `.git`, git refusing the repository).
 */
/** The first entry of `git worktree list --porcelain` run in `cwd`: git's own main worktree,
 * and whether git marks it `bare`. Refuses when git can't answer. */
function mainWorktree(cwd: string): {
  path: string | undefined;
  bare: boolean;
} {
  const list = spawnSync("git", ["worktree", "list", "--porcelain"], {
    cwd,
    env: gitEnv(process.env),
    encoding: "utf8",
  });
  if (list.error || list.status !== 0) {
    throw new Error(
      `git worktree list failed in ${cwd} (${list.error ? ((list.error as { code?: string }).code ?? list.error.name) : `exit ${list.status}`}); nothing written`,
    );
  }
  const first = list.stdout.split("\n\n")[0]?.split("\n") ?? [];
  const path = first
    .find((line) => line.startsWith("worktree "))
    ?.slice("worktree ".length);
  return { path, bare: first.includes("bare") };
}

/** True when `commonDir`'s own config says `core.bare`; unreadable or unset counts as not bare
 * only when git answers cleanly, otherwise the caller's refusal paths apply. */
function isBareRepository(commonDir: string): boolean {
  const bare = spawnSync(
    "git",
    ["config", "--file", join(commonDir, "config"), "--bool", "core.bare"],
    { env: gitEnv(process.env), encoding: "utf8" },
  );
  if (bare.error) {
    throw new Error(
      `git can't run to read ${commonDir}'s core.bare (${(bare.error as { code?: string }).code ?? bare.error.name}); nothing written`,
    );
  }
  // exit 1 = key unset (git's default for a non-bare repo created by init); other non-zero = unreadable
  if (bare.status === 1 && bare.stdout.trim() === "") return false;
  if (bare.status !== 0) {
    throw new Error(
      `can't read core.bare from ${join(commonDir, "config")} (exit ${bare.status}); nothing written`,
    );
  }
  return bare.stdout.trim() === "true";
}

export function laneKey(
  dir: string,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): LaneKey {
  let real: string;
  try {
    real = realpathSync(resolve(cwd, dir));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new Error(
      `--allow-in ${dir}: ${typeof code === "string" ? code : "cannot be resolved"}`,
    );
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`--allow-in ${dir}: not a directory (${real})`);
  }
  const git = spawnSync(
    "git",
    [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
      // last: prints a line only inside a submodule
      "--show-superproject-working-tree",
    ],
    // git is looked up on this process's PATH: doctor's env is the daemon's, not a shell's.
    { cwd: real, env: gitEnv(process.env), encoding: "utf8" },
  );
  let key = real;
  let why: string | undefined;
  if (git.error) {
    if (underGitEntry(real)) {
      throw new Error(
        `--allow-in ${dir}: inside a git repository, and git can't run here (${(git.error as { code?: string }).code ?? git.error.name}) to find the root Copilot keys it by; nothing written`,
      );
    }
  } else if (git.status === 0) {
    const [inside, toplevel, gitDir, common, superproject] = git.stdout
      .trim()
      .split("\n");
    if (inside !== "true" || !toplevel || !gitDir || !common) {
      throw new Error(
        `--allow-in ${dir}: not in a git work tree's checkout (inside a .git dir or a bare repository); nothing written`,
      );
    }
    if (superproject) {
      throw new Error(
        `--allow-in ${dir}: inside a submodule, whose key Copilot was never seen to use; start Copilot there once and choose "always allow in this repo"; nothing written`,
      );
    }
    const commonDir = realpathSync(resolve(real, common));
    if (realpathSync(gitDir) === commonDir) {
      // The main worktree: Copilot keys it by its own checkout's root, wherever its git dir
      // lives (live on 1.0.122, #202: a --separate-git-dir checkout keyed by the checkout,
      // never the git dir's parent).
      key = realpathSync(toplevel);
    } else {
      // A linked worktree. Copilot keyed it by the checkout git itself lists as the main
      // worktree (live on 1.0.122, #202: a plain repo's checkout, and a --separate-git-dir
      // repo whose git dir is meta/.git keyed by meta). So the key comes from git's facts, not
      // the path's shape: the first entry of `git worktree list --porcelain`, which must not be
      // bare, in a repository whose core.bare is not true, and only in the one shape seen live:
      // that entry is the parent of a common dir named .git. Anything else is refused.
      const main = mainWorktree(real);
      const bare = main.bare || isBareRepository(commonDir);
      if (bare || !main.path) {
        throw new Error(
          `--allow-in ${dir}: a linked worktree of a bare repository (${commonDir}), with no main checkout, whose key Copilot was never seen to use; start Copilot there once and choose "always allow in this repo"; nothing written`,
        );
      }
      const mainPath = realpathSync(main.path);
      if (basename(commonDir) !== ".git" || dirname(commonDir) !== mainPath) {
        throw new Error(
          `--allow-in ${dir}: a linked worktree whose main worktree (${mainPath}) isn't the parent of its git dir (${commonDir}), a layout Copilot was never seen to key; start Copilot there once and choose "always allow in this repo"; nothing written`,
        );
      }
      key = mainPath;
    }
    if (key !== real) {
      why =
        "Copilot keys a dir inside a git repository by the repository's root";
    }
  } else if (!/not a git repository/u.test(git.stderr)) {
    throw new Error(
      `--allow-in ${dir}: git refused it (${git.stderr.trim().split("\n")[0] ?? `exit ${git.status}`}), so the root Copilot keys it by is unknown; nothing written`,
    );
  }
  const home = realHome(env);
  if (key === "/" || key === home) {
    throw new Error(
      `--allow-in ${dir}: Copilot would key it by ${key}${key === "/" ? "" : " ($HOME)"}${why ? ` (${why})` : ""}, which would allow the launch far past one lane; refused`,
    );
  }
  return { dir, real, key, ...(why ? { why } : {}) };
}

function realHome(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return realpathSync(userHome(env));
  } catch {
    return undefined;
  }
}

/**
 * Legacy permission files a write here would orphan (#202). Copilot's start-up migration
 * moves `$XDG_CONFIG_HOME/.copilot/permissions-config[.json]` into `~/.copilot`, but skips it
 * when `~/.copilot` already has either name; so creating `permissions-config.json` first
 * drops those approvals. An extensionless `permissions-config` in the home itself is a
 * migrated legacy file. Either: refuse, and say which.
 */
export function legacyPermissionFiles(
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const found: string[] = [];
  const present = (path: string): boolean => {
    try {
      return !lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (present(join(home, "permissions-config"))) {
    found.push(join(home, "permissions-config"));
  }
  let isDefaultHome = false;
  try {
    isDefaultHome =
      realpathSync(home) === realpathSync(join(userHome(env), ".copilot"));
  } catch {
    // no home yet: compare the paths as given
    isDefaultHome = resolve(home) === resolve(userHome(env), ".copilot");
  }
  if (isDefaultHome) {
    const xdgDirs = new Set(
      [env.XDG_CONFIG_HOME, join(userHome(env), ".config")]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => resolve(dir, ".copilot")),
    );
    for (const dir of xdgDirs) {
      if (resolve(dir) === resolve(home)) continue;
      for (const name of ["permissions-config.json", "permissions-config"]) {
        if (present(join(dir, name))) found.push(join(dir, name));
      }
    }
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLaunchEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.kind === LAUNCH_KIND &&
    value.extensionName === EXTENSION_NAME
  );
}

/** The file's bytes, or undefined when it doesn't exist. */
function readBytes(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The content, or an empty one when there is none. Anything that isn't the shape Copilot
 * wrote refuses: a merge into a file it can't read whole would drop someone's entries.
 */
function parsePermissions(
  file: string,
  bytes: string | undefined,
): Record<string, unknown> {
  if (bytes === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch (error) {
    throw new Error(
      `${file} is not JSON this command can merge into (${error instanceof Error ? error.name : "unreadable"}); nothing written`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`${file} is not a JSON object; nothing written`);
  }
  if (parsed.locations !== undefined && !isRecord(parsed.locations)) {
    throw new Error(`${file}: locations is not an object; nothing written`);
  }
  return parsed;
}

function readPermissions(file: string): Record<string, unknown> {
  return parsePermissions(file, readBytes(file));
}

function allowedIn(content: Record<string, unknown>, key: string): boolean {
  const locations = isRecord(content.locations) ? content.locations : {};
  const location = Object.hasOwn(locations, key) ? locations[key] : undefined;
  return (
    isRecord(location) &&
    Array.isArray(location.tool_approvals) &&
    location.tool_approvals.some(isLaunchEntry)
  );
}

/**
 * The pids /proc/locks shows holding or waiting on a flock of `lock` (Linux), matched by
 * inode: /proc/locks names the superblock's device, which a btrfs subvolume's st_dev isn't.
 * undefined where /proc/locks can't be read (not Linux).
 */
export function lockHolders(lock: string): number[] | undefined {
  let ino: bigint;
  try {
    ino = statSync(lock, { bigint: true }).ino;
  } catch {
    return [];
  }
  let table: string;
  try {
    table = readFileSync("/proc/locks", "utf8");
  } catch {
    return undefined;
  }
  const holders: number[] = [];
  for (const line of table.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    if (!fields.includes("FLOCK")) continue;
    const at = fields.findIndex((field) =>
      /^[0-9a-f]+:[0-9a-f]+:\d+$/iu.test(field),
    );
    if (at < 1) continue;
    const inode = fields[at]!.split(":")[2]!;
    const pid = Number(fields[at - 1]);
    if (BigInt(inode) === ino && pid !== process.pid) holders.push(pid);
  }
  return holders;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface AllowResult {
  file: string;
  added: string[];
  already: string[];
  /** Each key's location as read back from the file after the write. */
  readBack: Record<string, unknown>;
}

export interface AllowOptions {
  /** Waits for Copilot's lock to come free, in ms (default 3000). */
  lockWaitMs?: number;
  /** Waits for another frond-ear writer to finish, in ms (default 15000). */
  writerWaitMs?: number;
  /** Check that the merge would go through (file shape, keys), writing nothing. */
  dryRun?: boolean;
  /** Merge attempts when the file changes under the merge (default 5). */
  attempts?: number;
  /** Test seam: runs after the temp file is written, before the compare and rename. */
  beforeCommit?: (attempt: number) => void;
}

/**
 * Merge the launch entry for each of `keys` (from `laneKey`) into Copilot's
 * permissions-config.json without losing anyone's write: hold frond-ear's own writer lock
 * from the read to the rename (other frond-ear writers wait), wait while Copilot holds its
 * transaction lock (Linux), merge, write a temp file at 0600, then rename it over only if the
 * file still has the bytes the merge read, else merge again from what it has now. Reads the
 * file back: a key the readback doesn't show allowed is an error. `dryRun` checks only.
 */
export function allowExtensionIn(
  home: string,
  keys: string[],
  options: AllowOptions = {},
): AllowResult {
  if (options.dryRun) {
    return mergeLaunchEntries(home, keys, options);
  }
  const release = acquireWriterLock(home, options.writerWaitMs ?? 15000);
  try {
    return mergeLaunchEntries(home, keys, options);
  } finally {
    release();
  }
}

/** frond-ear's own writer lock beside Copilot's file: one frond-ear writer at a time (#202). */
export function writerLockFile(home: string): string {
  return `${permissionsFile(home)}.frond-ear.lock`;
}

function lockPid(lock: string): number | undefined {
  try {
    const pid = Number(readFileSync(lock, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ESRCH";
  }
}

/**
 * Take frond-ear's writer lock (an O_EXCL file holding this pid), held from the read to the
 * rename, so two frond-ear writers never merge from the same bytes (🕯's repro on #202: two
 * concurrent installs both exited 0 and one grant was gone). A live holder is waited for. A
 * lock whose pid is gone, or an empty one older than 10 s, refuses: it is never taken over,
 * so no run ever removes a lock but its own. Returns the release.
 */
function acquireWriterLock(home: string, waitMs: number): () => void {
  const lock = writerLockFile(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (let waited = 0; ; waited += 50) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        if (lockPid(lock) === process.pid) {
          try {
            unlinkSync(lock);
          } catch {
            // already gone
          }
        }
      };
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    }
    const holder = lockPid(lock);
    // A lock whose pid is gone (or an empty one older than 10 s) is never taken over: two
    // runs reclaiming one stale lock could each remove the other's fresh one (🕯 on #202).
    // Only its owner ever removes a lock, so two holders can't exist; recovery is by hand.
    let stale = holder !== undefined && !alive(holder);
    if (holder === undefined) {
      try {
        stale = Date.now() - statSync(lock).mtimeMs > 10_000;
      } catch {
        continue; // released meanwhile: try again
      }
    }
    if (stale) {
      throw new Error(
        `${lock} was left by a frond-ear run that is gone (${holder === undefined ? "no pid in it" : `pid ${holder}`}): if no copilot-extension --allow-in is running, remove that file and run this again; nothing written`,
      );
    }
    if (waited >= waitMs) {
      throw new Error(
        `${lock} is held by another frond-ear (pid ${holder ?? "unknown"}); try again when it is done; nothing written`,
      );
    }
    sleepMs(50);
  }
}

function mergeLaunchEntries(
  home: string,
  keys: string[],
  options: AllowOptions,
): AllowResult {
  const file = permissionsFile(home);
  const lock = `${file}.transaction.lock`;
  const lockWaitMs = options.lockWaitMs ?? 3000;
  const attempts = options.attempts ?? 5;
  const waitForLock = (): void => {
    for (let waited = 0; ; waited += 100) {
      const holders = lockHolders(lock);
      if (!holders || holders.length === 0) return;
      if (waited >= lockWaitMs) {
        throw new Error(
          `${lock} is held (pid ${holders.join(", ")}): ${LOCK_REFUSAL}; nothing written`,
        );
      }
      sleepMs(100);
    }
  };
  const unique = [...new Set(keys)];
  let added: string[] = [];
  let already: string[] = [];
  let committed = false;
  for (let attempt = 1; attempt <= attempts && !committed; attempt++) {
    waitForLock();
    const before = readBytes(file);
    const content = parsePermissions(file, before);
    const locations: Record<string, unknown> = isRecord(content.locations)
      ? { ...content.locations }
      : {};
    added = [];
    already = [];
    for (const key of unique) {
      const location = locations[key];
      if (location !== undefined && !isRecord(location)) {
        throw new Error(
          `${file}: the location for ${key} is not an object; nothing written`,
        );
      }
      const approvals = location?.tool_approvals;
      if (approvals !== undefined && !Array.isArray(approvals)) {
        throw new Error(
          `${file}: tool_approvals for ${key} is not a list; nothing written`,
        );
      }
      if (approvals?.some(isLaunchEntry)) {
        already.push(key);
        continue;
      }
      locations[key] = {
        ...location,
        tool_approvals: [
          ...(approvals ?? []),
          { kind: LAUNCH_KIND, extensionName: EXTENSION_NAME },
        ],
      };
      added.push(key);
    }
    if (added.length === 0) {
      committed = true;
      break;
    }
    if (options.dryRun) {
      return { file, added, already, readBack: {} };
    }
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const temp = `${file}.frond-ear.${process.pid}.tmp`;
    writeFileSync(
      temp,
      `${JSON.stringify({ ...content, locations }, null, 2)}\n`,
      { mode: 0o600 },
    );
    try {
      chmodSync(temp, 0o600);
      options.beforeCommit?.(attempt);
      waitForLock();
      if (readBytes(file) !== before) {
        // Copilot (or anyone) wrote it since the merge read it: merge again from that.
        unlinkSync(temp);
        continue;
      }
      renameSync(temp, file);
      committed = true;
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // already gone
      }
      throw error;
    }
  }
  if (!committed) {
    throw new Error(
      `${file} changed under each of ${attempts} merges: ${LOCK_REFUSAL}; nothing written`,
    );
  }
  const after = readPermissions(file);
  const readBack: Record<string, unknown> = {};
  for (const key of [...added, ...already]) {
    if (!allowedIn(after, key)) {
      throw new Error(
        `${file} read back without the launch entry for ${key}; a Copilot session may have rewritten it: run this again`,
      );
    }
    readBack[key] = (after.locations as Record<string, unknown>)[key];
  }
  return { file, added, already, readBack };
}

/**
 * Which recorded lane dirs Copilot would still ask in, and why (#198, #202). Each recorded
 * lane (the dir `--allow-in` was given, never the key it mapped to then) is keyed again as
 * Copilot keys it now: a subdir that became its own repository maps to itself, not the old
 * root (🕯 on #202). So this never reports a dir allowed when Copilot would prompt there.
 * Read-only.
 */
export function laneDirsWithoutLaunch(
  home: string,
  lanes: readonly (string | LaneEntry)[],
  env: NodeJS.ProcessEnv = process.env,
): {
  missing: { dir: string; key?: string; reason?: string }[];
  unreadable?: string;
} {
  const entries = lanes.map((lane) =>
    typeof lane === "string" ? { lane } : lane,
  );
  const dirs = entries.map((entry) => entry.lane);
  let content: Record<string, unknown>;
  try {
    content = readPermissions(permissionsFile(home));
  } catch (error) {
    return {
      missing: dirs.map((dir) => ({ dir })),
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
  const missing: { dir: string; key?: string; reason?: string }[] = [];
  for (const { lane: dir, legacy } of entries) {
    if (legacy) {
      // Heads before 2341730 recorded the derived key, not the lane asked for: keying it
      // again can't see the lane's layout change, so it is never called in place (🕯 on #202).
      missing.push({ dir, reason: LEGACY_REASON });
      continue;
    }
    let key: string;
    try {
      key = laneKey(dir, "/", env).key;
    } catch (error) {
      missing.push({
        dir,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!allowedIn(content, key)) missing.push({ dir, key });
  }
  return { missing };
}

/** One lane in the ledger: the dir `--allow-in` was given (real path), and the key it mapped to then. */
export interface LaneEntry {
  lane: string;
  /** The key at install time, for display only: doctor keys `lane` again. */
  key?: string;
  /**
   * A plain string written by a head before 2341730: the derived key, not the lane asked
   * for. Never reported in place; dropped only when a lane given later maps to this same key,
   * one marker at a time.
   */
  legacy?: true;
}

export const LEGACY_REASON =
  "recorded by an older frond-ear as a key, not a lane: re-run --allow-in <lane> to re-register, then --retire-legacy <this key> to drop the marker";

/** The ledger exists but isn't one this code wrote: never read as empty, never overwritten. */
export class LaneRecordError extends Error {}

/**
 * The lane ledger's ears, {} when the file doesn't exist. Anything else that isn't the shape
 * written here throws a LaneRecordError (🕯 on #202): read as empty, doctor would drop every
 * ear's check and the next install would overwrite the record. An entry that is a plain
 * string (heads up to 3f166aa recorded the derived key) is read as a lane: keyed again from
 * itself, which is the conservative reading.
 */
function readLaneRecord(home: string): Record<string, LaneEntry[]> {
  // Ear names key these maps: a null prototype, so an ear named toString, constructor or
  // __proto__ is only ever its own entry (🕯 on #202).
  const file = laneRecordFile(home);
  let bytes: string;
  try {
    bytes = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return {};
    throw new LaneRecordError(
      `${file} can't be read (${(error as { code?: string }).code ?? "unreadable"})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    throw new LaneRecordError(`${file} is not JSON`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.ears)) {
    throw new LaneRecordError(`${file} has no "ears" object`);
  }
  const ears = Object.create(null) as Record<string, LaneEntry[]>;
  for (const [ear, entries] of Object.entries(parsed.ears)) {
    if (!Array.isArray(entries)) {
      throw new LaneRecordError(`${file}: ears.${ear} is not a list`);
    }
    ears[ear] = entries.map((entry) => {
      if (typeof entry === "string") return { lane: entry, legacy: true };
      if (
        isRecord(entry) &&
        typeof entry.lane === "string" &&
        (entry.key === undefined || typeof entry.key === "string")
      ) {
        return {
          lane: entry.lane,
          ...(typeof entry.key === "string" ? { key: entry.key } : {}),
        };
      }
      throw new LaneRecordError(
        `${file}: ears.${ear} has an entry that is neither a path nor {lane, key}`,
      );
    });
  }
  return ears;
}

/** Throws a LaneRecordError when the ledger is malformed; for install to refuse before writing. */
export function checkLaneRecord(home: string): void {
  readLaneRecord(home);
}

/**
 * Record `lanes` (each the requested dir's real path and the key it maps to now) for `ear` in
 * this Copilot home, next to the permissions they need, whatever `--dir` the extension went
 * to: doctor reads them from the same home. Keeps earlier lanes (a lane given again keeps
 * one entry, with its newest key); refuses a malformed ledger, leaving it as it is; atomic,
 * 0600, under the writer lock.
 */
export function recordLanes(
  home: string,
  ear: string,
  lanes: LaneEntry[],
): void {
  const release = acquireWriterLock(home, 15000);
  try {
    const ears = readLaneRecord(home);
    // A legacy (key-only) entry of this ear is migrated one at a time: only when a lane given
    // now maps to that same key is the marker dropped. Every other legacy marker stays and
    // keeps failing closed in doctor until its own lane is re-registered (🕯 on #202 at
    // e603c6f). Other ears' entries, legacy ones included, are written back as they were read.
    const migrated = new Set(
      lanes.map((entry) => entry.key).filter((key) => key !== undefined),
    );
    const byLane = new Map<string, LaneEntry>();
    const earlier = Object.hasOwn(ears, ear) ? ears[ear]! : [];
    for (const entry of [
      ...earlier.filter((entry) => !entry.legacy || !migrated.has(entry.lane)),
      ...lanes,
    ]) {
      byLane.set(`${entry.legacy ? "legacy:" : "lane:"}${entry.lane}`, entry);
    }
    const out = Object.create(null) as Record<string, unknown[]>;
    for (const [name, entries] of Object.entries(ears)) {
      out[name] = entries.map(serializeLane);
    }
    out[ear] = [...byLane.values()].map(serializeLane);
    const file = laneRecordFile(home);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ ears: out }, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } finally {
    release();
  }
}

/**
 * Drop `keys` from `ear`'s legacy (key-string) markers, exactly as recorded, and nothing else:
 * no grant is written or removed, and every other entry (this ear's lanes and other legacy
 * markers, other ears' entries) is written back as read. The way to retire a marker whose
 * lane now maps to a different key, without granting the old key (🕯 on #202 at bff1cfd).
 * Refuses (throws, writing nothing) a key that isn't one of this ear's legacy markers, and a
 * malformed ledger. Atomic, 0600, under the writer lock.
 */
export function retireLegacyMarkers(
  home: string,
  ear: string,
  keys: string[],
): string[] {
  const release = acquireWriterLock(home, 15000);
  try {
    const ears = readLaneRecord(home);
    const entries = Object.hasOwn(ears, ear) ? ears[ear]! : [];
    const markers = new Set(
      entries.filter((entry) => entry.legacy).map((entry) => entry.lane),
    );
    const unknown = keys.filter((key) => !markers.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--retire-legacy: ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not a legacy marker of ear "${ear}" in ${laneRecordFile(home)} (markers: ${[...markers].join(", ") || "none"}); nothing written`,
      );
    }
    const drop = new Set(keys);
    const out = Object.create(null) as Record<string, unknown[]>;
    for (const [name, list] of Object.entries(ears)) {
      out[name] = list
        .filter(
          (entry) => !(name === ear && entry.legacy && drop.has(entry.lane)),
        )
        .map(serializeLane);
    }
    const file = laneRecordFile(home);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ ears: out }, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    return [...drop];
  } finally {
    release();
  }
}

function serializeLane(entry: LaneEntry): unknown {
  return entry.legacy
    ? entry.lane
    : { lane: entry.lane, ...(entry.key ? { key: entry.key } : {}) };
}

/**
 * The lanes recorded for `ear` in this Copilot home, legacy entries marked, or undefined when
 * none. Throws a LaneRecordError when the ledger is malformed.
 */
export function recordedLanes(
  home: string,
  ear: string,
): LaneEntry[] | undefined {
  const ears = readLaneRecord(home);
  const entries = Object.hasOwn(ears, ear) ? ears[ear] : undefined;
  return entries && entries.length > 0 ? entries : undefined;
}

/**
 * The lane dirs recorded for `ear` in this Copilot home, or undefined when none. Throws a
 * LaneRecordError when the ledger is malformed.
 */
export function recordedLaneDirs(
  home: string,
  ear: string,
): string[] | undefined {
  return recordedLanes(home, ear)?.map((entry) => entry.lane);
}
