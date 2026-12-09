// Account flip, the swap (#181, second slice): at a seam, stop the seat, back up its live login,
// write the target's bytes beside it, rename, read back; roll back from the backup when that
// fails. Every file here is a planted dummy in a temp dir, every process a fake pid in a fake
// table, every pane a fake tmux, every usage read a fake reading. Nothing reaches a real seat,
// a real credentials file, a real process or a real pane.
import assert from "node:assert/strict";
import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import type { AccountConfig } from "../src/account-flip.ts";
import {
  AccountSwap,
  claudeVersionOf,
  lockSeatSwap,
  RELABEL_TEMP_NAME,
  rezIsHeld,
  scanSameUser,
  parseSwapState,
  SWAP_LIMITS,
  SWAP_TEMP_NAME,
  systemSwapFs,
  type AccountSwapDeps,
  type RezAnswer,
  type SwapEar,
  type SwapFs,
  type SwapProcs,
} from "../src/account-swap.ts";
import { seatCredentialPaths } from "../src/config.ts";
import type { TmuxRunner } from "../src/elective.ts";
import type { QuotaReading } from "../src/quota.ts";
import { CHANNEL, FakeClock, testConfig } from "./helpers.ts";

// Config parsing resolves ~/.claude (the default config dir): a fake home, never the real one.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "account-swap-home-"));
mkdirSync(join(FAKE_HOME, ".claude"));
process.env.HOME = FAKE_HOME;
after(() => rmSync(FAKE_HOME, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-05T03:00:00Z");
const EAR = "scribe";
const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const OTHER_SESSION = "bbbbbbbb-1111-2222-3333-444444444444";

// The holder shim's ancestors, nearest first: a shell between the shim and Claude Code, Claude
// Code itself, the pane's shell (which exported CLAUDE_CONFIG_DIR), tmux.
const SH = 5002;
const CLAUDE = 5001;
const PANE_PID = 4242;
const TMUX = 4000;
const CHAIN = [SH, CLAUDE, PANE_PID, TMUX];
/** The shim itself: Claude Code's grandchild, with the seat's environment. */
const SHIM = 5003;
/** A `claude -p` lane Claude Code started under setsid: its child, in its own session. */
const LANE = 5010;

/** Dummy values only: every one of them is grepped for in every capture. */
const DUMMY = {
  /** The seat's live login: the main account, with a refresh token rotated since it was stored. */
  live: "dummy-swap-live-access",
  liveRefresh: "dummy-swap-live-rotated-refresh",
  main: "dummy-swap-main-access",
  mainRefresh: "dummy-swap-main-refresh",
  spare: "dummy-swap-spare-access",
  spareRefresh: "dummy-swap-spare-refresh",
  writeBack: "dummy-swap-writeback-access",
  email: "dummy-private-email-placeholder",
};
const ALL_DUMMIES = Object.values(DUMMY);

const UUIDS = {
  main: "00000000-0000-4000-8000-000000000001",
  spare: "00000000-0000-4000-8000-000000000002",
};

/** The Claude Code version the fake seat runs, and the one the config lists as proved. */
const PROVED = "2.1.316";

const IDLE_BOX = [
  "⏺ Done. The PR is open.",
  "",
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────────────────────╯",
  "  ? for shortcuts",
].join("\n");

const BUSY = [
  "✻ Pondering… (12s · ↑ 1.2k tokens · esc to interrupt)",
  "",
  "╭──────────────╮",
  "│ >            │",
  "╰──────────────╯",
].join("\n");

function creds(access: string, refresh: string, expiresAt = NOW + 3_600_000) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: access,
      refreshToken: refresh,
      expiresAt,
      scopes: ["user:inference"],
    },
  });
}

function plant(path: string, text: string, mode = 0o600): void {
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

interface Seat {
  root: string;
  /** The seat's rez hold dir (`${SEAT_REZ_DISABLED}.d`) and the plain hold file a person uses. */
  holdDir: string;
  plainHold: string;
  /** The home whose `.claude` is the default config dir. */
  home: string;
  dir: string;
  store: string;
  backups: string;
  hold: string;
  live: string;
  liveBytes: string;
  cleanup(): void;
}

/** A throwaway seat: config dir, stored accounts, backup dir, rez hold path. */
function seat(): Seat {
  // By real path: the hold dir's path must have no symlink in it, a temp dir's included.
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "account-swap-secret-dir-")),
  );
  const dir = join(root, "seat");
  const store = join(root, "stored");
  const backups = join(root, "backups");
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  for (const d of [dir, store, backups]) {
    mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const live = join(dir, ".credentials.json");
  const liveBytes = creds(DUMMY.live, DUMMY.liveRefresh);
  plant(live, liveBytes);
  plant(join(dir, ".claude.json"), claudeJson(UUIDS.main));
  plant(join(store, "main.json"), creds(DUMMY.main, DUMMY.mainRefresh));
  plant(join(store, "spare.json"), creds(DUMMY.spare, DUMMY.spareRefresh));
  return {
    root,
    dir,
    store,
    backups,
    holdDir: join(root, "rez.disabled.d"),
    plainHold: join(root, "rez.disabled"),
    home,
    hold: join(root, "rez.disabled.d", "frond-ear-swap.scribe"),
    live,
    liveBytes,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function claudeJson(uuid: string): string {
  return JSON.stringify({
    oauthAccount: { accountUuid: uuid, emailAddress: DUMMY.email },
    other: "the rest of the file",
  });
}

function accounts(s: Seat): AccountConfig[] {
  return [
    {
      label: "main",
      credentialsFile: join(s.store, "main.json"),
      accountUuid: UUIDS.main,
    },
    {
      label: "spare",
      credentialsFile: join(s.store, "spare.json"),
      accountUuid: UUIDS.spare,
    },
  ];
}

function earConfig(s: Seat): SwapEar {
  return {
    target: "claude-channel",
    accounts: accounts(s),
    accountFlip: {
      enabled: true,
      dryRun: false,
      on: "exhausted",
      swap: {
        enabled: true,
        backupDir: s.backups,
        rezHoldDir: s.holdDir,
        rezScript: "/fake/seat-rez.sh",
        provedVersions: [PROVED],
        resumeMs: 15 * 60_000,
        heldPollMs: 60_000,
      },
    },
    claudeConfigDir: s.dir,
    tmuxTarget: "seat-scribe",
    tmuxSocket: null,
  };
}

// ---- the fakes -------------------------------------------------------------------------------

interface FsEvent {
  op: "open" | "write" | "fsync" | "rename" | "unlink" | "mkdir";
  path: string;
  to?: string;
  /** For a write: the file's mode on its descriptor when the first byte went in. */
  mode?: number;
  flags?: number;
}

interface Hooks {
  /** Fails one call with EIO when it returns true (op, path, O_CREAT for an open). */
  fault?: (op: string, path: string, creating: boolean) => boolean;
  /** After every call that succeeded. */
  afterOp?: (op: string, path: string) => void;
  /** Replaces what realpath answers for a path (a symlink appearing after an lstat). */
  realpathOf?: (path: string) => string | undefined;
  /** Before a write's bytes go in: may throw (a failed write) or crash the daemon. */
  beforeWrite?: (path: string) => void;
  afterWrite?: (path: string) => void;
  beforeFsync?: (path: string) => void;
  beforeUnlink?: (path: string) => void;
  beforeRename?: (from: string, to: string) => void;
  afterRename?: (from: string, to: string) => void;
  /** Reports another owner for a path's descriptor. */
  uid?: (path: string) => number | undefined;
}

/** The real calls in a temp dir, each recorded, with hooks to fault them and a crash switch. */
function recordingFs(r: {
  dead: boolean;
  hooks: Hooks;
  events: FsEvent[];
}): SwapFs {
  const paths = new Map<number, string>();
  const alive = (op = "", path = "", creating = false) => {
    if (r.dead) {
      throw Object.assign(new Error("this daemon is gone"), { code: "EDEAD" });
    }
    if (r.hooks.fault?.(op, path, creating)) {
      throw Object.assign(new Error("injected"), { code: "EIO" });
    }
  };
  const done = (op: string, path: string) => r.hooks.afterOp?.(op, path);
  return {
    open(path, flags, mode) {
      alive("open", path, (flags & fsConstants.O_CREAT) !== 0);
      const fd = systemSwapFs.open(path, flags, mode);
      paths.set(fd, path);
      r.events.push({ op: "open", path, flags });
      done("open", path);
      return fd;
    },
    fstat(fd) {
      alive();
      const stat = systemSwapFs.fstat(fd);
      const uid = r.hooks.uid?.(paths.get(fd) ?? "");
      return uid === undefined ? stat : { ...stat, uid };
    },
    lstat(path) {
      alive();
      const stat = systemSwapFs.lstat(path);
      const uid = stat === undefined ? undefined : r.hooks.uid?.(path);
      return stat === undefined || uid === undefined ? stat : { ...stat, uid };
    },
    readAll(fd) {
      alive("read", paths.get(fd) ?? "");
      const bytes = systemSwapFs.readAll(fd);
      done("read", paths.get(fd) ?? "");
      return bytes;
    },
    writeAll(fd, bytes) {
      const path = paths.get(fd) ?? "";
      r.hooks.beforeWrite?.(path);
      alive("write", path);
      r.events.push({
        op: "write",
        path,
        mode: systemSwapFs.fstat(fd).mode & 0o777,
      });
      systemSwapFs.writeAll(fd, bytes);
      done("write", path);
      r.hooks.afterWrite?.(path);
    },
    fsync(fd) {
      r.hooks.beforeFsync?.(paths.get(fd) ?? "");
      alive("fsync", paths.get(fd) ?? "");
      r.events.push({ op: "fsync", path: paths.get(fd) ?? "" });
      systemSwapFs.fsync(fd);
      done("fsync", paths.get(fd) ?? "");
    },
    close(fd) {
      // Always: a test never leaks a descriptor, crashed or not.
      const path = paths.get(fd) ?? "";
      paths.delete(fd);
      systemSwapFs.close(fd);
      done("close", path);
    },
    rename(from, to) {
      alive();
      r.hooks.beforeRename?.(from, to);
      alive("rename", from);
      systemSwapFs.rename(from, to);
      r.events.push({ op: "rename", path: from, to });
      done("rename", from);
      r.hooks.afterRename?.(from, to);
    },
    unlink(path) {
      r.hooks.beforeUnlink?.(path);
      alive("unlink", path);
      r.events.push({ op: "unlink", path });
      systemSwapFs.unlink(path);
      done("unlink", path);
    },
    mkdir(path, mode) {
      alive("mkdir", path);
      systemSwapFs.mkdir(path, mode);
      r.events.push({ op: "mkdir", path });
      done("mkdir", path);
    },
    realpath(path) {
      alive();
      return r.hooks.realpathOf?.(path) ?? systemSwapFs.realpath(path);
    },
    list(dir) {
      alive();
      return systemSwapFs.list(dir);
    },
  };
}

/** A process table: pid → its CLAUDE_CONFIG_DIR (null unset, undefined unreadable). */
class FakeProcs implements SwapProcs {
  public readonly table = new Map<number, string | null | undefined>();
  public readonly terms: number[] = [];
  public readonly asked: number[] = [];
  public readonly stubborn = new Set<number>();
  public uidValue = process.getuid?.() ?? 0;
  public onTerm: ((pid: number) => void) | undefined;
  /** pid → its children; a pid listed in `unreadable` reads as undefined. */
  public readonly kids = new Map<number, number[]>();
  public readonly unreadable = new Set<number>();
  public readonly walked: number[] = [];
  /** Every process of the daemon's user is in `table` (the fake has one user); off: unlistable. */
  public listable = true;
  public sameUser():
    | Array<{ pid: number; configDir: string | null | undefined }>
    | undefined {
    if (!this.listable) return undefined;
    return [...this.table.entries()].map(([pid, configDir]) => ({
      pid,
      configDir,
    }));
  }
  public children(pid: number): number[] | undefined {
    this.walked.push(pid);
    if (this.unreadable.has(pid) || !this.table.has(pid)) return undefined;
    return this.kids.get(pid) ?? [];
  }
  public alive(pid: number): boolean {
    return this.table.has(pid);
  }
  public terminate(pid: number): void {
    this.terms.push(pid);
    this.onTerm?.(pid);
  }
  public configDir(pid: number): string | null | undefined {
    this.asked.push(pid);
    return this.table.get(pid);
  }
  public uid(): number {
    return this.uidValue;
  }
}

/**
 * rez's hold predicate (frond-fleet 0.2.30 `seat_held`): the plain file exists, or its `.d`
 * holds a regular non-dot file; a `.d` that can't be read, or isn't a directory, holds.
 */
function rezHeld(plain: string): boolean {
  if (existsSync(plain)) return true;
  const dir = `${plain}.d`;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (!stat.isDirectory()) return true;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return true;
  }
  return names.some(
    (name) => !name.startsWith(".") && lstatSync(join(dir, name)).isFile(),
  );
}

/** What the injected rez reader (the swap's own seam) says about the seat now. */
const rezSays = (h: Rig) => h.deps.isHeld("/fake/seat-rez.sh", h.s.plainHold);

type Rig = ReturnType<typeof rig>;

function rig(s: Seat) {
  const clock = new FakeClock(NOW);
  const world = {
    attached: true,
    origin: "epoch-0",
    reading: { level: "ok" } as QuotaReading,
    capture: IDLE_BOX,
    captures: [] as string[],
    paneId: "%7",
    panePid: PANE_PID,
    elective: false,
    hold: false,
    onSleep: undefined as (() => void) | undefined,
    /** Replaces the fake rez reader's answer (an older rez, or one that ignores .d). */
    rezAnswer: undefined as ((plain: string) => RezAnswer) | undefined,
    rezPolls: 0,
    tmuxCalls: [] as string[][],
    /** Before every tmux call. */
    onTmux: undefined as ((argv: string[]) => void) | undefined,
    /** The session holding the ear, and its shim's ancestors. */
    holder: SESSION,
    chain: CHAIN as number[],
    /** What the fake Claude Code reports as its version, by pid (and for the seat). */
    version: PROVED as string | undefined,
    /** The fake profile endpoint: whose account each token is (by token). */
    profiles: new Map<string, string>([
      [DUMMY.spare, UUIDS.spare],
      [DUMMY.main, UUIDS.main],
      [DUMMY.live, UUIDS.main],
    ]),
    /** The fake endpoints' answers, overridable per test. */
    profileStatus: 200,
    usage: {
      five_hour: { utilization: 10 },
      seven_day: { utilization: 20 },
    } as unknown,
    usageStatus: 200,
    /** Every request: its url and whether its Authorization was a bearer token. */
    requests: [] as Array<{ url: string; bearer: boolean }>,
  };
  const r = { dead: false, hooks: {} as Hooks, events: [] as FsEvent[] };
  const procs = new FakeProcs();
  procs.table.set(SH, s.dir);
  procs.table.set(CLAUDE, s.dir);
  procs.table.set(PANE_PID, s.dir);
  procs.table.set(TMUX, null);
  procs.table.set(SHIM, s.dir);
  procs.kids.set(CLAUDE, [SH]);
  procs.kids.set(SH, [SHIM]);
  procs.onTerm = (pid) => {
    if (r.dead) return;
    if (pid === CLAUDE && !procs.stubborn.has(pid)) {
      procs.table.delete(CLAUDE);
      procs.table.delete(SH);
      procs.table.delete(SHIM);
      world.attached = false;
    }
  };
  const store = new Map<string, string>();
  /** Every state ever saved, in order: a value written and later overwritten still counts. */
  const saves: string[] = [];
  const logs: string[] = [];
  const said: string[] = [];
  const typing: boolean[] = [];
  let config: SwapEar | undefined = earConfig(s);
  const tmux: TmuxRunner = async (argv) => {
    world.onTmux?.(argv);
    world.tmuxCalls.push(argv);
    if (argv.includes("display-message")) {
      return { code: 0, stdout: `${world.paneId} ${world.panePid}\n` };
    }
    if (argv.includes("capture-pane")) {
      return { code: 0, stdout: world.captures.shift() ?? world.capture };
    }
    return { code: 1, stdout: "" };
  };
  const deps: AccountSwapDeps = {
    clock,
    sleep: async (ms) => {
      world.onSleep?.();
      clock.advance(ms);
    },
    config: () => config,
    fs: recordingFs(r),
    procs,
    lock: (dir) => lockSeatSwap(dir),
    tmux,
    origin: () => world.origin,
    readTarget: async () => world.reading,
    hostPids: (_ear, session) =>
      world.attached && session === world.holder ? [...world.chain] : undefined,
    attached: () => world.attached,
    electiveBusy: () => world.elective,
    holdActive: () => world.hold,
    typing: (_ear, on) => {
      if (!r.dead) typing.push(on);
    },
    say: (_ear, text) => {
      if (!r.dead) said.push(text);
    },
    load: (ear) => store.get(ear),
    save: (ear, value) => {
      if (!r.dead) {
        store.set(ear, value);
        saves.push(value);
      }
    },
    log: (level, event, fields) => {
      logs.push(JSON.stringify({ level, event, fields }));
    },
    // The fake rez poll: frond-fleet 0.2.30's predicate, on the seat's temp dirs.
    isHeld: async (_script, plain) => {
      world.rezPolls += 1;
      return world.rezAnswer?.(plain) ?? (rezHeld(plain) ? "held" : "not-held");
    },
    home: () => s.home,
    fetch: async (url, init) => {
      const auth = new Headers(init.headers).get("Authorization") ?? "";
      const bearer = auth.startsWith("Bearer ");
      world.requests.push({ url, bearer });
      const token = auth.slice("Bearer ".length);
      if (url.endsWith("/api/oauth/profile")) {
        if (world.profileStatus !== 200) {
          return new Response("{}", { status: world.profileStatus });
        }
        return Response.json({
          account: {
            uuid:
              world.profiles.get(token) ??
              "ffffffff-0000-4000-8000-00000000000f",
            email_address: DUMMY.email,
            full_name: DUMMY.email,
          },
          organization: { name: DUMMY.email },
        });
      }
      if (url.endsWith("/api/oauth/usage")) {
        if (world.usageStatus !== 200) {
          return new Response("{}", { status: world.usageStatus });
        }
        return Response.json(world.usage);
      }
      throw new Error("no such fake endpoint");
    },
    seatVersion: () => world.version,
    versionOf: () => world.version,
  };
  return {
    s,
    clock,
    world,
    r,
    procs,
    store,
    saves,
    logs,
    said,
    typing,
    deps,
    swap: new AccountSwap(deps),
    /** Another daemon on the same state and files (a restart). */
    restart: () => {
      r.dead = false;
      return new AccountSwap(deps);
    },
    setConfig: (next: SwapEar | undefined) => {
      config = next;
    },
  };
}

const state = (h: Rig) => parseSwapState(h.store.get(EAR));
const phase = (h: Rig) => state(h).swap?.phase ?? null;
const liveText = (s: Seat) => readFileSync(s.live, "utf8");
const backups = (s: Seat) => readdirSync(s.backups).sort();
const tempThere = (s: Seat) => existsSync(join(s.dir, SWAP_TEMP_NAME));

function arm(h: Rig): Promise<string> {
  return h.swap.arm(EAR, { target: "spare", origin: h.world.origin });
}

/** Nothing written, nothing stopped: the seat exactly as planted, no hold, no temp. */
function untouched(h: Rig): void {
  assert.equal(liveText(h.s), h.s.liveBytes, "the live file is unchanged");
  assert.deepEqual(h.procs.terms, [], "nothing was signalled");
  assert.equal(existsSync(h.s.hold), false, "no rez hold is left");
  assert.equal(tempThere(h.s), false, "no temp is left");
  assert.deepEqual(backups(h.s), [], "nothing was backed up");
}

/** Stopped, then nothing written: the live file unchanged, the hold released, said once. */
function stoppedNothingWritten(h: Rig, why: RegExp): void {
  assert.equal(phase(h), "abandoned");
  assert.match(state(h).swap?.why ?? "", why);
  assert.equal(liveText(h.s), h.s.liveBytes, "the live file is unchanged");
  assert.deepEqual(h.procs.terms, [CLAUDE]);
  assert.equal(existsSync(h.s.hold), false, "the swap's own hold is released");
  assert.equal(tempThere(h.s), false, "the temp is removed");
  assert.equal(h.said.length, 1);
  assert.match(
    h.said[0] ?? "",
    /^account swap for scribe abandoned: .*resumes on main$/u,
  );
  assert.deepEqual(h.typing, [true, false], "delivery held, then let go");
}

/** No dummy credential, stored path, email or `.claude.json` field anywhere it could show. */
function leaksNothing(h: Rig): void {
  const captures = [
    ...h.logs,
    ...h.said,
    // The rez hold's path is the one path the state keeps (to release that very file).
    ...[...h.store.values()].map((value) =>
      value.split(JSON.stringify(h.s.hold).slice(1, -1)).join("<hold>"),
    ),
    JSON.stringify(h.swap.view(EAR)),
  ].join("\n");
  for (const dummy of ALL_DUMMIES) {
    assert.ok(!captures.includes(dummy), `${dummy} leaked`);
  }
  assert.ok(!captures.includes("secret-dir"), "a path leaked");
  assert.ok(!captures.includes("main.json"), "a stored file's name leaked");
  assert.ok(!captures.includes("the rest of the file"));
}

function withSeat(name: string, body: (h: Rig) => Promise<void> | void) {
  test(name, async () => {
    const s = seat();
    try {
      await body(rig(s));
    } finally {
      s.cleanup();
    }
  });
}

// ---- the happy path, and the write's shape (7.2) -----------------------------------------------

withSeat(
  "happy path: armed, the seam, the stop, the write; the live file is the target's bytes",
  async (h) => {
    assert.match(await arm(h), /^armed: scribe moves from main to spare/u);
    assert.equal(phase(h), "armed");
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    assert.equal(phase(h), "written");
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
    assert.deepEqual(
      h.procs.terms,
      [CLAUDE],
      "SIGTERM to the verified pid only",
    );
    // The outgoing live bytes (the freshest login of main) are what the backup holds.
    const [backup, ...more] = backups(h.s);
    assert.deepEqual(more, []);
    assert.match(
      backup ?? "",
      /^main\.\d{8}T\d{6}Z\.[0-9a-f]{16}\.credentials\.json$/u,
    );
    assert.equal(
      readFileSync(join(h.s.backups, backup ?? ""), "utf8"),
      h.s.liveBytes,
    );
    assert.equal(state(h).swap?.backup, backup);
    // The rez hold stays set until the resume step (§4) runs; delivery stays held.
    assert.match(
      readFileSync(h.s.hold, "utf8"),
      /^frond-ear account swap [0-9a-f]{16}\n$/u,
    );
    assert.deepEqual(h.typing, [true]);
    assert.equal(tempThere(h.s), false);
    assert.deepEqual(h.said, [], "nothing said before it is verified");
    // q6: only the shim's own pids were looked at, and only those at or below Claude Code.
    assert.ok(h.procs.asked.every((pid) => [...CHAIN, SHIM].includes(pid)));
    // The descendant walk starts at Claude Code and goes only down its tree.
    assert.deepEqual(h.procs.walked, [CLAUDE, SH, SHIM]);
    assert.ok(
      !h.procs.asked.includes(PANE_PID) && !h.procs.asked.includes(TMUX),
    );
    leaksNothing(h);
  },
);

withSeat(
  "7.2: the temp is beside the live file, 0600 before any byte, fsynced; the rename, then the dir fsync",
  async (h) => {
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    const ev = h.r.events;
    const firstWrite = ev.findIndex((e) => e.op === "write" && e.path === temp);
    const fsyncTemp = ev.findIndex((e) => e.op === "fsync" && e.path === temp);
    const rename = ev.findIndex(
      (e) => e.op === "rename" && e.path === temp && e.to === h.s.live,
    );
    const dirFsync = ev.findIndex(
      (e, i) => i > rename && e.op === "fsync" && e.path === h.s.dir,
    );
    assert.ok(
      firstWrite >= 0 &&
        fsyncTemp > firstWrite &&
        rename > fsyncTemp &&
        dirFsync > rename,
      JSON.stringify(ev),
    );
    assert.equal(ev[firstWrite]?.mode, 0o600, "0600 before the first byte");
    const opened = ev.find((e) => e.op === "open" && e.path === temp);
    assert.ok(opened?.flags !== undefined);
    // Every created file was 0600 when its first byte went in; every write is in the seat dir,
    // the backup dir, or the rez hold.
    for (const write of ev.filter((e) => e.op === "write")) {
      assert.equal(write.mode, 0o600, write.path);
      assert.ok(
        write.path.startsWith(`${h.s.dir}/`) ||
          write.path.startsWith(`${h.s.backups}/`) ||
          write.path === h.s.hold,
        write.path,
      );
    }
    // The backup dir is fsynced after its file.
    assert.ok(ev.some((e) => e.op === "fsync" && e.path === h.s.backups));
  },
);

// ---- arming ----------------------------------------------------------------------------------

withSeat(
  "arm: refused when the swap is off, stale, unestablished, the same account, busy, or one is in flight",
  async (h) => {
    const s = h.s;
    h.setConfig({
      ...earConfig(s),
      accountFlip: { ...earConfig(s).accountFlip, dryRun: true },
    });
    assert.match(await arm(h), /not armed: the swap is off/u);
    h.setConfig({ ...earConfig(s), target: "copilot-extension" });
    assert.match(await arm(h), /not armed: the swap is off/u);
    h.setConfig({ ...earConfig(s), tmuxTarget: null });
    assert.match(await arm(h), /not armed: the swap is off/u);
    h.setConfig(earConfig(s));
    assert.match(
      await h.swap.arm(EAR, { target: "spare", origin: "epoch-old" }),
      /stale/u,
    );
    assert.match(
      await h.swap.arm(EAR, { target: "main", origin: "epoch-0" }),
      /not another configured account/u,
    );
    h.world.elective = true;
    assert.match(await arm(h), /elective compaction/u);
    h.world.elective = false;
    h.world.hold = true;
    assert.match(await arm(h), /hold_compaction/u);
    h.world.hold = false;
    plant(
      join(s.dir, ".claude.json"),
      claudeJson("00000000-0000-4000-8000-000000000099"),
    );
    assert.match(await arm(h), /account in use is not established/u);
    plant(join(s.dir, ".claude.json"), claudeJson(UUIDS.main));
    assert.match(await arm(h), /^armed/u);
    assert.match(await arm(h), /already armed .*one at a time/u);
    untouched(h);
  },
);

withSeat(
  "seam: a Stop from another session, or a pid outside the shim's chain, leaves it armed and reads no pane",
  async (h) => {
    await arm(h);
    assert.equal(await h.swap.seam(EAR, OTHER_SESSION, CLAUDE), "armed");
    assert.equal(await h.swap.seam(EAR, SESSION, 9999), "armed");
    assert.equal(await h.swap.seam(EAR, SESSION, Number.NaN), "armed");
    assert.deepEqual(h.world.tmuxCalls, []);
    assert.equal(phase(h), "armed");
    untouched(h);
  },
);

withSeat(
  "seam: no seam within the arm window abandons it, said nowhere, nothing touched",
  async (h) => {
    await arm(h);
    h.clock.advance(SWAP_LIMITS.armMs);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.deepEqual(h.said, []);
    untouched(h);
    // A new decision can arm again.
    assert.match(await arm(h), /^armed/u);
  },
);

// ---- §1: every precondition again before the stop ----------------------------------------------

const preStop: Array<[string, (h: Rig) => void, RegExp]> = [
  [
    "the ear's epoch moved",
    (h) => (h.world.origin = "epoch-1"),
    /config changed since the plan/u,
  ],
  [
    "the seat logged in elsewhere",
    (h) => plant(join(h.s.dir, ".claude.json"), claudeJson(UUIDS.spare)),
    /login changed/u,
  ],
  [
    "the live file was rewritten",
    (h) => plant(h.s.live, creds(DUMMY.live, "dummy-swap-live-rotated-again")),
    /live credentials file changed/u,
  ],
  [
    "an elective compaction armed",
    (h) => (h.world.elective = true),
    /elective compaction/u,
  ],
  [
    "a hold_compaction was set",
    (h) => (h.world.hold = true),
    /hold_compaction/u,
  ],
  [
    "the target left the config",
    (h) =>
      h.setConfig({
        ...earConfig(h.s),
        accounts: [
          accounts(h.s)[0] as AccountConfig,
          {
            ...(accounts(h.s)[1] as AccountConfig),
            accountUuid: "00000000-0000-4000-8000-000000000003",
          },
        ],
      }),
    /accounts changed/u,
  ],
  ["the swap was turned off", (h) => h.setConfig(undefined), /turned off/u],
];
for (const [name, change, why] of preStop) {
  withSeat(
    `pre-stop: ${name} during the settle wait: abandoned, nothing touched, nothing said`,
    async (h) => {
      await arm(h);
      h.world.onSleep = () => change(h);
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      assert.match(state(h).swap?.why ?? "", why);
      assert.deepEqual(h.said, []);
      if (name !== "the live file was rewritten") untouched(h);
      else assert.deepEqual(h.procs.terms, []);
      assert.equal(existsSync(h.s.hold), false);
    },
  );
}

const targetReads: Array<
  [string, QuotaReading["level"], "exhausted" | "near"]
> = [
  ["exhausted", "exhausted", "exhausted"],
  ["unknown", "unknown", "exhausted"],
  ["near under on: near", "near", "near"],
];
for (const [name, level, on] of targetReads) {
  withSeat(
    `pre-stop: the target's uncached re-read is ${name}: abandoned before the stop`,
    async (h) => {
      const config = earConfig(h.s);
      h.setConfig({ ...config, accountFlip: { ...config.accountFlip, on } });
      await arm(h);
      h.world.reading = { level };
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      assert.match(
        state(h).swap?.why ?? "",
        new RegExp(`spare reads ${level} just before the stop`, "u"),
      );
      untouched(h);
    },
  );
}

withSeat(
  "arm: a person's plain hold (rez reads held) refuses to arm; the plain file is never touched",
  async (h) => {
    plant(h.s.plainHold, "held by a person\n");
    assert.match(
      await arm(h),
      /^not armed: the seat's rez reads it as held: held down on purpose$/u,
    );
    assert.equal(readFileSync(h.s.plainHold, "utf8"), "held by a person\n");
    assert.ok(!h.r.events.some((e) => e.path === h.s.plainHold));
  },
);

withSeat(
  "pre-stop: a hold set after arming (rez reads held) abandons before the stop; nothing of it touched",
  async (h) => {
    await arm(h);
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      mkdirSync(h.s.holdDir, { mode: 0o700 });
      plant(join(h.s.holdDir, "another-tool"), "held\n");
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /held down on purpose/u);
    assert.equal(
      readFileSync(join(h.s.holdDir, "another-tool"), "utf8"),
      "held\n",
    );
    assert.equal(existsSync(h.s.hold), false);
    assert.deepEqual(h.procs.terms, []);
  },
);

withSeat(
  "arm: an older rez that can't answer --is-held (it would ignore the hold dir) refuses",
  async (h) => {
    h.world.rezAnswer = () => ({ unsupported: "exit 64" });
    assert.match(
      await arm(h),
      /^not armed: the seat's rez reader doesn't support the hold dir \(needs frond-fleet >= 0\.2\.30\) \(exit 64\)$/u,
    );
    assert.equal(state(h).swap, null);
  },
);

withSeat(
  "take: a reader that doesn't see the swap's hold once it is set: released and abandoned, never stopped",
  async (h) => {
    h.world.rezAnswer = () => "not-held";
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /does not read it as held/u);
    assert.deepEqual(h.procs.terms, []);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "pre-stop: a pane that doesn't read idle skips; a turn that opens between the idle read and the signal goes back to armed",
  async (h) => {
    await arm(h);
    h.world.captures = [BUSY];
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "armed");
    assert.equal(existsSync(h.s.hold), false, "no hold taken");
    // Idle at the first read, busy at the re-read right before the signal.
    h.world.captures = [IDLE_BOX, BUSY];
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "armed");
    assert.deepEqual(h.procs.terms, [], "never signalled");
    assert.equal(existsSync(h.s.hold), false, "its own hold released");
    assert.deepEqual(h.typing, [true, false, true, false]);
    // The pane respawned between the two reads: back to armed too.
    h.world.captures = [IDLE_BOX];
    let reads = 0;
    h.world.onSleep = undefined;
    const tmux = h.deps.tmux;
    h.deps.tmux = async (argv) => {
      if (argv.includes("display-message") && ++reads === 2) {
        return { code: 0, stdout: `%7 ${PANE_PID + 1}\n` };
      }
      return tmux(argv);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "armed");
    assert.deepEqual(h.procs.terms, []);
    h.deps.tmux = tmux;
    // Then a quiet seam: it goes on to the end.
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
  },
);

withSeat(
  "pre-stop: a pane that runs another process than the holder's is a wrong config: abandoned",
  async (h) => {
    await arm(h);
    h.world.panePid = 7777;
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /pane does not run the session holding the ear/u,
    );
    untouched(h);
  },
);

withSeat(
  "stop: the stopping phase can't be written ahead: never signalled, nothing said, the hold released",
  async (h) => {
    await arm(h);
    h.deps.save = (ear, value) => {
      if (parseSwapState(value).swap?.phase === "stopping") {
        throw new Error("no space left");
      }
      h.store.set(ear, value);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /could not be written ahead/u);
    assert.deepEqual(h.said, [], "nothing was stopped, so nothing is said");
    untouched(h);
  },
);

// ---- §2: the stop --------------------------------------------------------------------------

withSeat(
  "stop: a process that outlives SIGTERM: abandoned at the bound, said once, nothing written, no SIGKILL",
  async (h) => {
    await arm(h);
    h.procs.stubborn.add(CLAUDE);
    const start = h.clock.now();
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.ok(h.clock.now() - start >= SWAP_LIMITS.stopMs);
    stoppedNothingWritten(h, /outlived SIGTERM/u);
    assert.deepEqual(backups(h.s), []);
  },
);

// ---- §1/§3: every check again immediately before the rename ------------------------------------

const preRename: Array<[string, (h: Rig) => void, RegExp]> = [
  [
    "the ear's epoch moved",
    (h) => (h.world.origin = "epoch-1"),
    /config changed since the plan/u,
  ],
  [
    "the seat logged in elsewhere",
    (h) => plant(join(h.s.dir, ".claude.json"), claudeJson(UUIDS.spare)),
    /login changed/u,
  ],
  [
    "a new Claude Code attached (rez or a person)",
    (h) => (h.world.attached = true),
    /a shim holds the ear/u,
  ],
  [
    "the stopped pid came back with the seat's dir",
    (h) => h.procs.table.set(CLAUDE, h.s.dir),
    /stopped Claude Code's pid is alive/u,
  ],
  [
    "a process below Claude Code runs with the seat's dir",
    (h) => h.procs.table.set(SH, h.s.dir),
    /seat's CLAUDE_CONFIG_DIR/u,
  ],
  [
    "a process below Claude Code can't be read",
    (h) => h.procs.table.set(SH, undefined),
    /can't be read/u,
  ],
];
for (const [name, change, why] of preRename) {
  withSeat(
    `pre-rename: ${name}: nothing written, the temp removed, the seat resumes on the old account`,
    async (h) => {
      await arm(h);
      const temp = join(h.s.dir, SWAP_TEMP_NAME);
      h.r.hooks.afterWrite = (path) => {
        if (path === temp) change(h);
      };
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      stoppedNothingWritten(h, why);
      // The backup was taken (nothing lost), the live file never renamed over.
      assert.equal(backups(h.s).length, 1);
      assert.ok(
        !h.r.events.some((e) => e.op === "rename" && e.to === h.s.live),
      );
      leaksNothing(h);
    },
  );
}

withSeat(
  "pre-rename: the live file rewritten after the stop (a write-back before the rename): nothing written",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    h.r.hooks.afterWrite = (path) => {
      if (path === temp)
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /live credentials file changed/u);
    assert.equal(
      liveText(h.s),
      creds(DUMMY.writeBack, DUMMY.liveRefresh),
      "left as the writer left it",
    );
    assert.equal(tempThere(h.s), false);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "q6: a reused pid with another dir is no writer, and the pane's shell above Claude Code is never read",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    h.r.hooks.afterWrite = (path) => {
      if (path === temp) h.procs.table.set(SH, "/some/other/config");
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    assert.ok(!h.procs.asked.includes(PANE_PID));
  },
);

withSeat(
  "write: another daemon holding the seat dir's lock: nothing written",
  async (h) => {
    await arm(h);
    const other = lockSeatSwap(h.s.dir);
    assert.notEqual(other, "held");
    try {
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      stoppedNothingWritten(h, /another swap holds the seat dir's lock/u);
    } finally {
      if (other !== "held") other.release();
    }
    // Kernel-style lock: free once released, held while held.
    const a = lockSeatSwap(h.s.dir);
    assert.notEqual(a, "held");
    assert.equal(lockSeatSwap(h.s.dir), "held");
    if (a !== "held") a.release();
  },
);

// ---- §1: the stored file's shape, at the byte read ------------------------------------------------

const shapes: Array<[string, (h: Rig) => void, RegExp]> = [
  [
    "0644",
    (h) => chmodSync(join(h.s.store, "spare.json"), 0o644),
    /readable by group or others/u,
  ],
  [
    "a symlink",
    (h) => {
      const real = join(h.s.root, "elsewhere.json");
      plant(real, creds(DUMMY.spare, DUMMY.spareRefresh));
      rmSync(join(h.s.store, "spare.json"));
      symlinkSync(real, join(h.s.store, "spare.json"));
    },
    /is a symlink/u,
  ],
  [
    "the live file through a symlinked directory (an alias O_NOFOLLOW can't see)",
    (h) => {
      const alias = join(h.s.root, "alias-dir");
      symlinkSync(h.s.dir, alias);
      const [main, spare] = accounts(h.s) as [AccountConfig, AccountConfig];
      h.setConfig({
        ...earConfig(h.s),
        accounts: [
          main,
          { ...spare, credentialsFile: join(alias, ".credentials.json") },
        ],
      });
    },
    /^the target's stored file is the seat's live credentials file$/u,
  ],
  [
    "a hard link of another file",
    (h) =>
      linkSync(
        join(h.s.store, "spare.json"),
        join(h.s.root, "second-name.json"),
      ),
    /^the target's stored file has another name \(a hard link\)$/u,
  ],
  [
    "another user's",
    (h) =>
      (h.r.hooks.uid = (path) =>
        path.endsWith("spare.json") ? 12345 : undefined),
    /not owned by the daemon's user/u,
  ],
  [
    "expired",
    (h) =>
      plant(
        join(h.s.store, "spare.json"),
        creds(DUMMY.spare, DUMMY.spareRefresh, NOW - 1),
      ),
    /expired; frond-ear never refreshes/u,
  ],
  [
    "without a token",
    (h) =>
      plant(
        join(h.s.store, "spare.json"),
        JSON.stringify({ claudeAiOauth: {} }),
      ),
    /no OAuth access token/u,
  ],
];
for (const [name, change, why] of shapes) {
  withSeat(
    `write: the target's stored file is ${name}: refused at the byte read, nothing written`,
    async (h) => {
      await arm(h);
      change(h);
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      assert.match(state(h).swap?.why ?? "", why);
      assert.equal(existsSync(h.s.hold), false);
      assert.equal(tempThere(h.s), false);
      assert.ok(
        !h.r.events.some((e) => e.op === "rename" && e.to === h.s.live),
      );
      leaksNothing(h);
    },
  );
}

const liveShapes: Array<[string, (h: Rig) => void, RegExp]> = [
  [
    "the live file is 0644",
    (h) => chmodSync(h.s.live, 0o644),
    /live credentials file is readable by group or others/u,
  ],
  [
    "the live file is another user's",
    (h) => (h.r.hooks.uid = (path) => (path === h.s.live ? 12345 : undefined)),
    /live credentials file is not owned/u,
  ],
  [
    "the live file has a second name (a hard link of it elsewhere)",
    (h) => linkSync(h.s.live, join(h.s.root, "live-second-name.json")),
    /^the seat's live credentials file has another name \(a hard link\)$/u,
  ],
  [
    "the backup dir is 0755",
    (h) => chmodSync(h.s.backups, 0o755),
    /backup dir is not the daemon's own 0700/u,
  ],
  [
    "the backup dir is a symlink",
    (h) => {
      rmSync(h.s.backups, { recursive: true });
      mkdirSync(join(h.s.root, "real-backups"), { mode: 0o700 });
      symlinkSync(join(h.s.root, "real-backups"), h.s.backups);
    },
    /backup dir is missing or not a plain directory/u,
  ],
];
for (const [name, change, why] of liveShapes) {
  withSeat(`write: ${name}: refused, nothing written`, async (h) => {
    await arm(h);
    // After the stop: these are checked at the write, not in the plan.
    h.procs.onTerm = ((original) => (pid: number) => {
      original?.(pid);
      change(h);
    })(h.procs.onTerm);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", why);
    assert.ok(!h.r.events.some((e) => e.op === "rename" && e.to === h.s.live));
    assert.equal(existsSync(h.s.hold), false);
  });
}

withSeat(
  "write: the live file rewritten between the stop and the backup: refused by its generation",
  async (h) => {
    await arm(h);
    const lock = h.deps.lock;
    h.deps.lock = (dir) => {
      plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
      return lock(dir);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.equal(
      state(h).swap?.why,
      "the seat's live credentials file changed after the stop",
    );
    assert.ok(!h.r.events.some((e) => e.op === "rename" && e.to === h.s.live));
  },
);

withSeat(
  "write: the live file a symlink after the stop: refused by O_NOFOLLOW",
  async (h) => {
    await arm(h);
    h.procs.onTerm = ((original) => (pid: number) => {
      original?.(pid);
      const real = join(h.s.root, "live-elsewhere.json");
      plant(real, h.s.liveBytes);
      rmSync(h.s.live);
      symlinkSync(real, h.s.live);
    })(h.procs.onTerm);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.equal(
      state(h).swap?.why,
      "the seat's live credentials file is a symlink",
    );
    assert.ok(!h.r.events.some((e) => e.op === "rename" && e.to === h.s.live));
  },
);

// ---- §5: rollback -----------------------------------------------------------------------------

withSeat(
  "rollback: a write-back after the rename (read-back false) restores the outgoing login; the target is ineligible",
  async (h) => {
    await arm(h);
    let once = false;
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live && !once) {
        once = true;
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "rolled_back");
    assert.equal(
      liveText(h.s),
      h.s.liveBytes,
      "the outgoing login is live again",
    );
    const names = backups(h.s);
    assert.equal(names.length, 2);
    const failed = names.find((name) => name.includes(".failed."));
    assert.match(failed ?? "", /^spare\..*\.failed\.credentials\.json$/u);
    assert.equal(
      readFileSync(join(h.s.backups, failed ?? ""), "utf8"),
      creds(DUMMY.writeBack, DUMMY.liveRefresh),
      "the bytes it replaced are kept, never lost",
    );
    assert.equal(
      existsSync(h.s.hold),
      false,
      "hold released: the seat resumes on main",
    );
    assert.deepEqual(state(h).ineligible, ["spare"]);
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /rolled back to main: the live file did not read back as the target\. spare is not swapped to again/u,
    );
    assert.deepEqual(h.typing, [true, false]);
    // Never twice, and the target stays out until a person clears it.
    assert.equal(await h.swap.rollback(EAR, "again"), "none");
    assert.match(await arm(h), /spare is marked ineligible/u);
    assert.equal(h.swap.clearIneligible(EAR, "spare"), true);
    assert.match(await arm(h), /^armed/u);
    leaksNothing(h);
  },
);

withSeat(
  "rollback: a later trigger (§4's, e.g. a mislabelled target after resume) on a written swap",
  async (h) => {
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    // A Claude Code runs for the seat: the rollback waits (not consumed).
    h.world.attached = true;
    assert.equal(
      await h.swap.rollback(
        EAR,
        "the seat's .claude.json names neither account",
      ),
      "written",
    );
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
    h.world.attached = false;
    assert.equal(
      await h.swap.rollback(
        EAR,
        "the seat's .claude.json names neither account",
      ),
      "rolled_back",
    );
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
    assert.equal(await h.swap.rollback(EAR, "twice"), "none");
    leaksNothing(h);
  },
);

withSeat(
  "rollback failing: the backup unusable: halted, left stopped with the rez hold kept, said once",
  async (h) => {
    await arm(h);
    let once = false;
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live && !once) {
        once = true;
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
        for (const name of backups(h.s))
          chmodSync(join(h.s.backups, name), 0o644);
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "halted");
    assert.match(
      state(h).swap?.why ?? "",
      /the rollback failed: the backup is readable by group or others/u,
    );
    assert.ok(
      existsSync(h.s.hold),
      "the hold is kept: the seat stays down for a person",
    );
    assert.equal(tempThere(h.s), false);
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /halted: .*left stopped, its rez hold kept, for a person/u,
    );
    assert.deepEqual(state(h).ineligible, ["spare"]);
    assert.equal(await h.swap.rollback(EAR, "again"), "none", "never twice");
    leaksNothing(h);
  },
);

// ---- a daemon restart in each phase ------------------------------------------------------------

withSeat(
  "restart while armed: abandoned, nothing touched, nothing said",
  async (h) => {
    await arm(h);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "abandoned");
    assert.deepEqual(h.said, []);
    untouched(h);
  },
);

withSeat(
  "restart after the hold was taken, before the stop: abandoned, the swap's own hold released",
  async (h) => {
    await arm(h);
    let reads = 0;
    const tmux = h.deps.tmux;
    h.deps.tmux = async (argv) => {
      if (argv.includes("display-message") && ++reads === 2) h.r.dead = true;
      return tmux(argv);
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.ok(existsSync(h.s.hold), "the dead daemon left its hold");
    assert.equal(phase(h), "armed");
    h.deps.tmux = tmux;
    assert.equal(await h.restart().recover(EAR), "abandoned");
    untouched(h);
  },
);

withSeat(
  "restart while stopping: abandoned, nothing written, the hold released",
  async (h) => {
    await arm(h);
    h.procs.onTerm = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "stopping");
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
    assert.match(
      h.said.at(-1) ?? "",
      /abandoned: the daemon restarted while the swap was stopping/u,
    );
  },
);

withSeat(
  "restart while stopped: abandoned under the lock, nothing written",
  async (h) => {
    await arm(h);
    const lock = h.deps.lock;
    h.deps.lock = (dir) => {
      h.r.dead = true;
      return lock(dir);
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "stopped");
    h.deps.lock = lock;
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "restart while writing, before the rename: the live file is the backup, so abandoned and the temp removed",
  async (h) => {
    await arm(h);
    h.r.hooks.beforeRename = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "writing");
    assert.ok(tempThere(h.s), "the dead daemon left its temp");
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(tempThere(h.s), false);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "restart while writing, after the rename: the live file is the target's bytes, so written",
  async (h) => {
    await arm(h);
    h.r.hooks.afterRename = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "writing");
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "written");
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
    assert.ok(existsSync(h.s.hold), "kept for the resume step");
  },
);

withSeat(
  "restart while rolling back: before its rename, halted (never twice); after it, rolled back",
  async (h) => {
    await arm(h);
    let renames = 0;
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live && ++renames === 1)
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
    };
    h.r.hooks.beforeRename = () => {
      if (renames === 1) h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "rolling_back");
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "halted");
    assert.ok(existsSync(h.s.hold));
  },
);

withSeat(
  "restart while rolling back, after its rename: rolled back, the hold released",
  async (h) => {
    await arm(h);
    let renames = 0;
    h.r.hooks.afterRename = (_from, to) => {
      renames += to === h.s.live ? 1 : 0;
      if (renames === 1)
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
      if (renames === 2) h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "rolling_back");
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
  },
);

// ---- the state is labels only ------------------------------------------------------------------

test("state: nothing stored is a fresh state; anything malformed is refused, never repaired", () => {
  assert.deepEqual(parseSwapState(undefined), {
    swap: null,
    ineligible: [],
    expect: null,
  });
  // A state from before the resume slice (no `expect`) reads as trusted.
  assert.deepEqual(
    parseSwapState(JSON.stringify({ swap: null, ineligible: [] })),
    { swap: null, ineligible: [], expect: null },
  );
  assert.throws(
    () =>
      parseSwapState(
        JSON.stringify({ swap: null, ineligible: [], expect: "a@b" }),
      ),
    /expected account/u,
  );
  assert.throws(() => parseSwapState("{"), /not JSON/u);
  assert.throws(() => parseSwapState("[]"), /not an object/u);
  assert.throws(
    () =>
      parseSwapState(
        JSON.stringify({ swap: null, ineligible: ["ok", "/a/path"] }),
      ),
    /ineligible/u,
  );
  assert.throws(
    () =>
      parseSwapState(
        JSON.stringify({ swap: { phase: "armed" }, ineligible: [] }),
      ),
    /malformed swap record \(record\)|malformed swap record/u,
  );
});

// ---- config ------------------------------------------------------------------------------------

test("config: the swap is off by default, refused when on without each piece (each named), parses with all of them, and never names a path", () => {
  const seatRoot = mkdtempSync(join(tmpdir(), "account-swap-secret-dir-seat-"));
  after(() => rmSync(seatRoot, { recursive: true, force: true }));
  const dir = join(seatRoot, "config");
  mkdirSync(dir);
  const base = {
    target: "claude-channel",
    dms: true,
    attachCanary: false,
    channels: { [CHANNEL]: { mode: "mentions" } },
    quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: dir },
    accounts: [
      {
        label: "main",
        credentialsFile: "/stored/secret-dir/main.json",
        accountUuid: UUIDS.main,
      },
      {
        label: "spare",
        credentialsFile: "/stored/secret-dir/spare.json",
        accountUuid: UUIDS.spare,
      },
    ],
    compaction: { enabled: false, tmuxTarget: "seat-scribe" },
  };
  const swapOn = {
    enabled: true,
    backupDir: "/stored/secret-dir-backups",
    rezHoldDir: "/state/secret-dir/rez.disabled.d",
    rezScript: "/opt/secret-dir/seat-rez.sh",
  };
  const messages: string[] = [];
  const refuses = (extra: Record<string, unknown>, pattern: RegExp) => {
    assert.throws(
      () => {
        try {
          testConfig({ ears: { scribe: { ...base, ...extra } } });
        } catch (error) {
          messages.push((error as Error).message);
          throw error;
        }
      },
      pattern,
      JSON.stringify(extra),
    );
  };
  const flip = (
    swap: Record<string, unknown>,
    more: Record<string, unknown> = {},
  ) => ({
    accountFlip: { enabled: true, dryRun: false, swap, ...more },
  });
  refuses(
    { accountFlip: { swap: { enabled: "yes" } } },
    /swap\.enabled must be true or false/u,
  );
  refuses(
    { accountFlip: { swap: { token: "x" } } },
    /swap\.token: unknown key/u,
  );
  refuses(
    { accountFlip: { swap: { backupDir: "relative" } } },
    /swap\.backupDir must be an absolute directory path/u,
  );
  refuses(
    { accountFlip: { swap: { rezHoldDir: "/a/../b.d" } } },
    /swap\.rezHoldDir must be a canonical absolute path/u,
  );
  refuses(
    { accountFlip: { swap: { rezHoldDir: "/state/rez.disabled" } } },
    /swap\.rezHoldDir must be the seat's SEAT_REZ_DISABLED path with \.d appended/u,
  );
  refuses(
    { accountFlip: { swap: { rezScript: "seat-rez.sh" } } },
    /swap\.rezScript must be an absolute file path/u,
  );
  refuses(
    { accountFlip: { enabled: true, dryRun: false } },
    /dryRun must be true unless accountFlip\.swap is enabled/u,
  );
  refuses(
    flip(swapOn, { enabled: false }),
    /swap needs ears\.scribe\.accountFlip\.enabled/u,
  );
  refuses(
    flip(swapOn, { dryRun: true }),
    /swap needs ears\.scribe\.accountFlip\.dryRun false/u,
  );
  refuses(
    { ...flip(swapOn), compaction: { enabled: false } },
    /swap needs ears\.scribe\.compaction\.tmuxTarget/u,
  );
  refuses(
    flip({ ...swapOn, backupDir: undefined }),
    /swap\.backupDir is required/u,
  );
  refuses(
    flip({ ...swapOn, rezHoldDir: undefined }),
    /swap\.rezHoldDir is required: .*frond-fleet >= 0\.2\.30/u,
  );
  refuses(
    flip({ ...swapOn, rezScript: undefined }),
    /swap\.rezScript is required: .*--is-held/u,
  );
  refuses(
    flip({ ...swapOn, backupDir: `${dir}/backups` }),
    /backupDir must be outside the seat's config dir/u,
  );
  refuses(
    flip({ ...swapOn, backupDir: "/stored/secret-dir" }),
    /backupDir must not hold a stored account's file/u,
  );
  // Everything right: the daemon drives it now (SWAP_WIRED), so it parses, on for this ear.
  const on = testConfig({ ears: { scribe: { ...base, ...flip(swapOn) } } });
  assert.equal(on.ears.scribe?.accountFlip.swap.enabled, true);
  assert.equal(on.ears.scribe?.accountFlip.dryRun, false);
  for (const message of messages) {
    assert.ok(!message.includes("secret-dir"), message);
  }
  // Off, with its paths named: parses, and its names are protected from replies.
  const config = testConfig({
    ears: {
      scribe: {
        ...base,
        accountFlip: { enabled: true, swap: { ...swapOn, enabled: false } },
      },
    },
  });
  const ear = config.ears.scribe;
  assert.deepEqual(ear?.accountFlip.swap, {
    ...swapOn,
    enabled: false,
    provedVersions: [],
    resumeMs: 900_000,
    heldPollMs: 60_000,
  });
  assert.equal(ear?.accountFlip.dryRun, true);
  const guarded = seatCredentialPaths(config);
  assert.ok(guarded.includes(swapOn.backupDir));
  assert.ok(guarded.includes(join(dir, SWAP_TEMP_NAME)));
});

// ---- review fixes: Claude Code's own descendants are writers too ----------------------------

withSeat(
  "no live writer: a setsid lane under Claude Code outlives its SIGTERM on the seat's dir: nothing written",
  async (h) => {
    h.procs.table.set(LANE, h.s.dir);
    h.procs.kids.set(CLAUDE, [SH, LANE]);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    stoppedNothingWritten(
      h,
      /^a process of Claude Code's tree runs with the seat's CLAUDE_CONFIG_DIR$/u,
    );
    assert.ok(h.procs.asked.includes(LANE));
    assert.deepEqual(state(h).swap?.tree, [SH, LANE, SHIM]);
  },
);

withSeat(
  "no live writer: a lane whose environment can't be read after the stop: refused",
  async (h) => {
    h.procs.table.set(LANE, undefined);
    h.procs.kids.set(SH, [SHIM, LANE]);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    stoppedNothingWritten(
      h,
      /^a process of Claude Code's tree can't be read$/u,
    );
  },
);

withSeat(
  "no live writer: a lane on another config dir (or its pid reused) is no writer",
  async (h) => {
    h.procs.table.set(LANE, "/another/config");
    h.procs.kids.set(CLAUDE, [SH, LANE]);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
  },
);

withSeat(
  "no live writer: Claude Code's tree can't be walked before the stop: never signalled",
  async (h) => {
    h.procs.unreadable.add(CLAUDE);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /process tree can't be read/u);
    assert.deepEqual(h.said, []);
    untouched(h);
  },
);

// ---- review fixes: a state that can't be read is never acted on or overwritten ---------------

const unreadableStates: Array<[string, (h: Rig) => void | Promise<void>]> = [
  [
    "its load throws",
    (h) => {
      h.deps.load = () => {
        throw Object.assign(new Error("store gone"), { code: "EIO" });
      };
    },
  ],
  ["it is not JSON", (h) => h.store.set(EAR, "{")],
  [
    "a field fails its check",
    async (h) => {
      await arm(h);
      const value = JSON.parse(h.store.get(EAR) ?? "{}") as {
        swap: Record<string, unknown>;
      };
      value.swap.temp = "../elsewhere";
      h.store.set(EAR, JSON.stringify(value));
    },
  ],
];
for (const [name, setup] of unreadableStates) {
  withSeat(
    `state: when ${name}, arm, seam, recover and rollback refuse and nothing overwrites it`,
    async (h) => {
      await setup(h);
      const before = h.store.get(EAR);
      const swap = h.restart();
      assert.match(
        await swap.arm(EAR, { target: "spare", origin: "epoch-0" }),
        /^not armed: the swap's stored state .*; nothing acts until a person repairs it$/u,
      );
      assert.equal(await swap.seam(EAR, SESSION, CLAUDE), "unreadable");
      assert.equal(await swap.recover(EAR), "unreadable");
      assert.equal(await swap.rollback(EAR, "a later trigger"), "unreadable");
      assert.equal(swap.clearIneligible(EAR, "spare"), false);
      assert.match(JSON.stringify(swap.view(EAR)), /"unreadable":"/u);
      assert.equal(h.store.get(EAR), before, "never overwritten");
      assert.deepEqual(h.procs.terms, []);
      assert.ok(
        h.logs.some((line) => line.includes("account_swap.state_unreadable")),
      );
    },
  );
}

// ---- review fixes: a notification or a save is never mistaken for a rename -------------------

withSeat(
  "notify: say throwing in the abandon path after the stop: abandoned, never rolled back",
  async (h) => {
    h.deps.say = () => {
      throw new Error("the room is down");
    };
    await arm(h);
    chmodSync(join(h.s.store, "spare.json"), 0o644);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.deepEqual(state(h).ineligible, [], "the target is not blamed");
    assert.ok(!backups(h.s).some((name) => name.includes(".failed.")));
    assert.equal(existsSync(h.s.hold), false);
    assert.ok(h.logs.some((line) => line.includes('"where":"say"')));
  },
);

withSeat(
  "notify: log and typing throwing everywhere: the swap still runs to written",
  async (h) => {
    h.deps.log = () => {
      throw new Error("log sink gone");
    };
    h.deps.typing = () => {
      throw new Error("typing gone");
    };
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
  },
);

withSeat(
  "notify: say throwing after a good rollback: rolled back, not halted",
  async (h) => {
    h.deps.say = () => {
      throw new Error("the room is down");
    };
    await arm(h);
    let once = false;
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live && !once) {
        once = true;
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "save: written can't be saved: halted honestly, the good swap not rolled back; recover finds it written",
  async (h) => {
    await arm(h);
    const save = h.deps.save;
    h.deps.save = (ear, value) => {
      if (parseSwapState(value).swap?.phase === "written") {
        throw new Error("no space left");
      }
      save(ear, value);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "halted");
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
    assert.deepEqual(state(h).ineligible, []);
    assert.ok(!backups(h.s).some((name) => name.includes(".failed.")));
    h.deps.save = save;
    // The state on disk says writing (or halted); a restart's recover reads the files.
    const after = h.restart();
    const phaseNow = phase(h);
    assert.ok(
      phaseNow === "writing" || phaseNow === "halted",
      String(phaseNow),
    );
    if (phaseNow === "writing")
      assert.equal(await after.recover(EAR), "written");
  },
);

// ---- review fixes: leftover temps are removed by their identity --------------------------------

withSeat(
  "temp: its write fails: the temp removed by identity, the errno logged, and the next swap is not blocked",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    let once = false;
    h.r.hooks.beforeWrite = (path) => {
      if (path === temp && !once) {
        once = true;
        throw Object.assign(new Error("disk"), { code: "EIO" });
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.equal(tempThere(h.s), false);
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.ok(h.logs.some((line) => line.includes('"code":"EIO"')));
    // The seat came back on main; the next swap goes through.
    h.procs.table.set(CLAUDE, h.s.dir);
    h.procs.table.set(SH, h.s.dir);
    h.procs.table.set(SHIM, h.s.dir);
    h.world.attached = true;
    assert.match(await arm(h), /^armed/u);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
  },
);

withSeat(
  "temp: the created temp fails its own check: removed by identity",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    h.r.hooks.uid = (path) => (path === temp ? 12345 : undefined);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.equal(tempThere(h.s), false);
  },
);

withSeat(
  "restart between the temp's creation and its bytes: recover removes it by its recorded identity",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    h.r.hooks.beforeWrite = (path) => {
      if (path === temp) h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.ok(tempThere(h.s), "the dead daemon left an empty temp");
    assert.match(state(h).swap?.temp ?? "", /^\d+:\d+$/u);
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(tempThere(h.s), false);
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "temp: a leftover temp that isn't this swap's is never removed",
  async (h) => {
    plant(join(h.s.dir, SWAP_TEMP_NAME), "someone else's");
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /already exists/u);
    assert.equal(
      readFileSync(join(h.s.dir, SWAP_TEMP_NAME), "utf8"),
      "someone else's",
    );
  },
);

// ---- review fixes: the rez hold never leaks ----------------------------------------------------

withSeat(
  "hold: its write fails: the half-written hold removed, nothing stopped",
  async (h) => {
    await arm(h);
    h.r.hooks.beforeWrite = (path) => {
      if (path === h.s.hold) {
        throw Object.assign(new Error("disk"), { code: "EIO" });
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    untouched(h);
  },
);

withSeat(
  "hold: made 0700 if absent, the file 0600, its dir fsynced after it is made and after it is removed",
  async (h) => {
    await arm(h);
    h.world.captures = [IDLE_BOX, BUSY];
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "armed");
    const ev = h.r.events;
    assert.ok(ev.some((e) => e.op === "mkdir" && e.path === h.s.holdDir));
    assert.equal(lstatSync(h.s.holdDir).mode & 0o777, 0o700);
    const made = ev.findIndex((e) => e.op === "write" && e.path === h.s.hold);
    const gone = ev.findIndex((e) => e.op === "unlink" && e.path === h.s.hold);
    assert.equal(ev[made]?.mode, 0o600);
    assert.ok(made >= 0 && gone > made);
    assert.ok(
      ev.some(
        (e, i) =>
          i > made && i < gone && e.op === "fsync" && e.path === h.s.holdDir,
      ),
    );
    assert.ok(
      ev.some((e, i) => i > gone && e.op === "fsync" && e.path === h.s.holdDir),
    );
    assert.ok(
      !ev.some((e) => e.op === "rename" && e.path === h.s.hold),
      "no capture",
    );
  },
);

withSeat(
  "restart between taking the hold and recording it: the intent was recorded first, so recover releases it",
  async (h) => {
    await arm(h);
    h.r.hooks.afterWrite = (path) => {
      if (path === h.s.hold) h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.ok(existsSync(h.s.hold));
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(existsSync(h.s.hold), false);
    untouched(h);
  },
);

withSeat(
  "hold: the config's hold dir changes between taking and releasing: the file taken is the one released",
  async (h) => {
    await arm(h);
    const other = join(h.s.root, "another.d");
    mkdirSync(other, { mode: 0o700 });
    plant(join(other, "frond-ear-swap.scribe"), "not this swap's\n");
    let reads = 0;
    const tmux = h.deps.tmux;
    h.deps.tmux = async (argv) => {
      if (argv.includes("display-message") && ++reads === 2) {
        const config = earConfig(h.s);
        h.setConfig({
          ...config,
          accountFlip: {
            ...config.accountFlip,
            swap: { ...config.accountFlip.swap, rezHoldDir: other },
          },
        });
        return { code: 0, stdout: `%7 ${PANE_PID + 1}\n` };
      }
      return tmux(argv);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "armed");
    assert.equal(existsSync(h.s.hold), false, "the hold taken is released");
    assert.equal(
      readFileSync(join(other, "frond-ear-swap.scribe"), "utf8"),
      "not this swap's\n",
    );
  },
);

// ---- review fixes: recover and rollback never throw, and read bytes without the expiry ------------

withSeat(
  "restart after the rename, once the target's access token has expired: still recognised as written",
  async (h) => {
    await arm(h);
    h.r.hooks.afterRename = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "writing");
    h.r.hooks = {};
    h.clock.advance(2 * 3_600_000);
    assert.equal(await h.restart().recover(EAR), "written");
  },
);

withSeat(
  "lock: a throwing lock never escapes write, recover or rollback, and its code is logged",
  async (h) => {
    await arm(h);
    const lock = h.deps.lock;
    h.deps.lock = () => {
      throw Object.assign(new Error("lock"), { code: "EACCES" });
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /lock could not be taken \(EACCES\)/u,
    );
    assert.ok(h.logs.some((line) => line.includes('"code":"EACCES"')));
    // A written swap: rollback and recover with a throwing lock return, never throw.
    h.deps.lock = lock;
    h.procs.table.set(CLAUDE, h.s.dir);
    h.procs.table.set(SH, h.s.dir);
    h.procs.table.set(SHIM, h.s.dir);
    h.world.attached = true;
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    h.deps.lock = () => {
      throw Object.assign(new Error("lock"), { code: "EACCES" });
    };
    assert.equal(await h.swap.rollback(EAR, "a later trigger"), "written");
    const value = JSON.parse(h.store.get(EAR) ?? "{}") as {
      swap: { phase: string };
    };
    value.swap.phase = "writing";
    h.store.set(EAR, JSON.stringify(value));
    assert.equal(await h.restart().recover(EAR), "writing");
  },
);

withSeat(
  "lock: recover and rollback skipping on a held lock say so in the log",
  async (h) => {
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
    const other = lockSeatSwap(h.s.dir);
    assert.notEqual(other, "held");
    try {
      assert.equal(await h.swap.rollback(EAR, "a later trigger"), "written");
      const value = JSON.parse(h.store.get(EAR) ?? "{}") as {
        swap: { phase: string };
      };
      value.swap.phase = "writing";
      h.store.set(EAR, JSON.stringify(value));
      assert.equal(await h.restart().recover(EAR), "writing");
    } finally {
      if (other !== "held") other.release();
    }
    const held = h.logs.filter((line) =>
      line.includes("account_swap.lock_held"),
    );
    assert.equal(held.length, 2);
  },
);

// ---- review fixes: q5, and a live file that isn't there -----------------------------------------

/** The seat on spare now, main's stored file an hour old, a backup of main from just now. */
/** A backup of main, dated `at` (its mtime set explicitly, never the wall clock). */
function mainBackup(h: Rig, name: string, at: number): void {
  const path = join(h.s.backups, name);
  plant(path, creds(DUMMY.live, DUMMY.liveRefresh));
  utimesSync(path, new Date(at), new Date(at));
}

function flipBack(h: Rig): void {
  plant(h.s.live, creds(DUMMY.spare, DUMMY.spareRefresh));
  plant(join(h.s.dir, ".claude.json"), claudeJson(UUIDS.spare));
  const old = new Date(NOW - 3_600_000);
  utimesSync(join(h.s.store, "main.json"), old, old);
}

withSeat(
  "q5: a flip back to an account with a backup newer than its stored file is refused at arm",
  async (h) => {
    flipBack(h);
    mainBackup(
      h,
      "main.20261205T025900Z.0123456789abcdef.credentials.json",
      NOW,
    );
    assert.match(
      await h.swap.arm(EAR, { target: "main", origin: "epoch-0" }),
      /^not armed: account main has a backup newer than its stored file; which copy a flip back uses is open \(#181 q5\)/u,
    );
  },
);

withSeat(
  "q5: the same, when the backup appears after arming: refused at the byte read, nothing written",
  async (h) => {
    flipBack(h);
    assert.match(
      await h.swap.arm(EAR, { target: "main", origin: "epoch-0" }),
      /^armed/u,
    );
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      mainBackup(
        h,
        "main.20261205T025900Z.0123456789abcdef.credentials.json",
        NOW,
      );
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /#181 q5/u);
    assert.equal(liveText(h.s), creds(DUMMY.spare, DUMMY.spareRefresh));
  },
);

withSeat(
  "q5 control: a backup of another account, or an older one, doesn't block the flip back",
  async (h) => {
    flipBack(h);
    const older = join(
      h.s.backups,
      "main.20261205T010000Z.0123456789abcdef.credentials.json",
    );
    plant(older, creds(DUMMY.live, DUMMY.liveRefresh));
    const ancient = new Date(NOW - 7_200_000);
    utimesSync(older, ancient, ancient);
    plant(
      join(
        h.s.backups,
        "main.2.20261205T025900Z.0123456789abcdef.credentials.json",
      ),
      creds(DUMMY.live, DUMMY.liveRefresh),
    );
    assert.match(
      await h.swap.arm(EAR, { target: "main", origin: "epoch-0" }),
      /^armed/u,
    );
  },
);

withSeat(
  "arm: refused while the live credentials file is absent",
  async (h) => {
    rmSync(h.s.live);
    assert.match(
      await arm(h),
      /^not armed: the seat's live credentials file is absent or unreadable/u,
    );
  },
);

// ---- fe#184: the rez hold is the swap's own file in the hold dir --------------------------

const PERSON = "a person's hold\n";

withSeat(
  "hold witness: a rez poll between every step of take, check and release reads held from the hold's creation to its unlink, and a person's plain hold is never touched",
  async (h) => {
    await arm(h);
    const polls: Array<{ op: string; path: string; held: boolean }> = [];
    h.r.hooks.afterOp = (op, path) => {
      polls.push({ op, path, held: rezHeld(h.s.plainHold) });
    };
    // A person holds the seat too, once the swap's hold is set: theirs must outlive the swap's.
    h.r.hooks.afterWrite = (path) => {
      if (path === h.s.hold) plant(h.s.plainHold, PERSON);
    };
    chmodSync(join(h.s.store, "spare.json"), 0o644);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    const created = polls.findIndex(
      (p) => p.op === "open" && p.path === h.s.hold,
    );
    const removed = polls.findIndex(
      (p) => p.op === "unlink" && p.path === h.s.hold,
    );
    assert.ok(created >= 0 && removed > created, JSON.stringify(polls));
    assert.ok(
      polls.slice(created, removed).every((p) => p.held),
      "held throughout",
    );
    assert.ok(
      polls.slice(removed).every((p) => p.held),
      "the person's hold still holds",
    );
    assert.equal(readFileSync(h.s.plainHold, "utf8"), PERSON);
    assert.ok(
      !h.r.events.some((e) => e.path === h.s.plainHold),
      "never opened, renamed or removed",
    );
    assert.equal(await rezSays(h), "held");
    assert.equal(state(h).swap?.rezAfter, "held");
    assert.match(
      h.said.at(-1) ?? "",
      /rez reads it as held, so it stays down$/u,
    );
  },
);

withSeat(
  "hold witness: without a person's hold, the poll reads held from creation to unlink and not held after; the room hears that",
  async (h) => {
    await arm(h);
    const polls: Array<{ op: string; path: string; held: boolean }> = [];
    h.r.hooks.afterOp = (op, path) => {
      polls.push({ op, path, held: rezHeld(h.s.plainHold) });
    };
    chmodSync(join(h.s.store, "spare.json"), 0o644);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    const created = polls.findIndex(
      (p) => p.op === "open" && p.path === h.s.hold,
    );
    const removed = polls.findIndex(
      (p) => p.op === "unlink" && p.path === h.s.hold,
    );
    assert.ok(
      polls.slice(0, created).every((p) => !p.held),
      "not held before it",
    );
    assert.ok(polls.slice(created, removed).every((p) => p.held));
    assert.ok(polls.slice(removed).every((p) => !p.held));
    assert.equal(await rezSays(h), "not-held");
    assert.equal(state(h).swap?.rezAfter, "not-held");
    assert.match(
      h.said.at(-1) ?? "",
      /rez reads it as not held, so it resumes on main$/u,
    );
  },
);

/**
 * One EIO at one step of take, nonce-check or release (an op on a path, the nth such call),
 * during a swap that takes the hold, stops the seat and then abandons (a target refused at the
 * byte read).
 */
const holdFaults: Array<
  [
    string,
    (h: Rig) => [string, string, boolean | null, number],
    "take" | "release",
  ]
> = [
  ["making the hold dir", (h) => ["mkdir", h.s.holdDir, null, 1], "take"],
  ["creating the hold file", (h) => ["open", h.s.hold, true, 1], "take"],
  ["writing the nonce", (h) => ["write", h.s.hold, null, 1], "take"],
  ["fsyncing the hold file", (h) => ["fsync", h.s.hold, null, 1], "take"],
  [
    "fsyncing the dir after the create",
    (h) => ["fsync", h.s.holdDir, null, 1],
    "take",
  ],
  [
    "opening the hold to check its nonce",
    (h) => ["open", h.s.hold, false, 1],
    "release",
  ],
  ["reading the nonce", (h) => ["read", h.s.hold, null, 1], "release"],
  ["unlinking the hold", (h) => ["unlink", h.s.hold, null, 1], "release"],
  [
    "fsyncing the dir after the unlink",
    (h) => ["fsync", h.s.holdDir, null, 2],
    "release",
  ],
];
for (const [name, spec, stage] of holdFaults) {
  withSeat(
    `hold fault: an EIO ${name} leaves the hold effective, and record and room line say what rez reads`,
    async (h) => {
      const [op, path, creating, nth] = spec(h);
      let seen = 0;
      h.r.hooks.fault = (o, p, c) =>
        o === op &&
        p === path &&
        (creating === null || c === creating) &&
        ++seen === nth;
      chmodSync(join(h.s.store, "spare.json"), 0o644);
      await arm(h);
      const phase = await h.swap.seam(EAR, SESSION, CLAUDE);
      assert.ok(seen >= nth, `the fault was reached (${seen})`);
      const says = await rezSays(h);
      const present = existsSync(h.s.hold);
      // Through the reader: the swap's file still there is exactly what keeps rez reading held.
      assert.equal(
        says === "held",
        present,
        `rez says ${says}, file present ${present}`,
      );
      if (stage === "take") {
        assert.deepEqual(
          h.procs.terms,
          [],
          "a failed take never stops the seat",
        );
      }
      if (!present && h.procs.terms.length > 0) {
        assert.equal(
          name,
          "fsyncing the dir after the unlink",
          "only a completed unlink frees a stopped seat",
        );
      }
      const record = state(h).swap;
      assert.equal(
        record?.hold !== null,
        present,
        "ownership on record while the file is there",
      );
      assert.ok(phase === "abandoned" || phase === "armed", phase);
      for (const line of h.said) {
        if (says === "held") assert.doesNotMatch(line, /resumes/u, line);
        else assert.doesNotMatch(line, /stays down/u, line);
      }
      if (present) {
        // And the next restart's recover releases it.
        h.r.hooks = {};
        await h.restart().recover(EAR);
        assert.equal(existsSync(h.s.hold), false);
        assert.equal(await rezSays(h), "not-held");
        assert.equal(state(h).swap?.rezAfter, "not-held");
      }
    },
  );
}

withSeat(
  "hold: a transient release failure keeps ownership recorded, says so, and a restart's recover releases it",
  async (h) => {
    await arm(h);
    let once = false;
    h.r.hooks.beforeUnlink = (path) => {
      if (path === h.s.hold && !once) {
        once = true;
        throw Object.assign(new Error("busy"), { code: "EIO" });
      }
    };
    chmodSync(join(h.s.store, "spare.json"), 0o644);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.ok(existsSync(h.s.hold), "still held");
    assert.match(
      state(h).swap?.hold ?? "",
      /^[0-9a-f]{16}$/u,
      "ownership kept",
    );
    assert.equal(state(h).swap?.holdPath, h.s.hold);
    assert.match(
      h.said.at(-1) ?? "",
      /own rez hold could not be released yet/u,
    );
    assert.match(h.said.at(-1) ?? "", /reads it as held, so it stays down$/u);
    assert.doesNotMatch(h.said.at(-1) ?? "", /resumes on/u);
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "abandoned");
    assert.equal(existsSync(h.s.hold), false, "released on retry");
    assert.equal(state(h).swap?.hold, null);
  },
);

withSeat(
  "hold: a halted swap's hold is never released by recover",
  async (h) => {
    await arm(h);
    let once = false;
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live && !once) {
        once = true;
        plant(h.s.live, creds(DUMMY.writeBack, DUMMY.liveRefresh));
        for (const name of backups(h.s))
          chmodSync(join(h.s.backups, name), 0o644);
      }
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "halted");
    h.r.hooks = {};
    assert.equal(await h.restart().recover(EAR), "halted");
    assert.ok(existsSync(h.s.hold));
  },
);

// ---- fe#184: every process of the daemon's user on the seat's dir (🌿's q6 answer) ---------

const OTHER_LANE = 7001;

withSeat(
  "seat scan: a lane in another tmux on the seat's dir refuses before the stop: never signalled",
  async (h) => {
    h.procs.table.set(OTHER_LANE, h.s.dir);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /^another process runs with the seat's CLAUDE_CONFIG_DIR/u,
    );
    assert.deepEqual(h.said, []);
    untouched(h);
  },
);

withSeat(
  "seat scan: a lane that starts on the seat's dir after the stop refuses before the rename",
  async (h) => {
    await arm(h);
    const temp = join(h.s.dir, SWAP_TEMP_NAME);
    h.r.hooks.afterWrite = (path) => {
      if (path === temp) h.procs.table.set(OTHER_LANE, h.s.dir);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    stoppedNothingWritten(
      h,
      /^another process runs with the seat's CLAUDE_CONFIG_DIR/u,
    );
  },
);

withSeat(
  "seat scan: the seat's dir reached through a symlink is the seat's dir",
  async (h) => {
    const alias = join(h.s.root, "seat-alias");
    symlinkSync(h.s.dir, alias);
    h.procs.table.set(OTHER_LANE, alias);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /^another process runs with the seat's CLAUDE_CONFIG_DIR/u,
    );
  },
);

withSeat("seat scan: a process on another config dir passes", async (h) => {
  h.procs.table.set(OTHER_LANE, "/another/config");
  await arm(h);
  assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
});

withSeat(
  "seat scan: a same-user process whose environment can't be read refuses: can't tell",
  async (h) => {
    h.procs.table.set(OTHER_LANE, undefined);
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /can't tell/u);
    untouched(h);
  },
);

withSeat(
  "seat scan: processes that can't be listed refuse: can't tell",
  async (h) => {
    h.procs.listable = false;
    await arm(h);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /can't tell/u);
    untouched(h);
  },
);

test("seat scan on a fake /proc: same uid read for that one key only; another uid skipped; unreadable is undefined", () => {
  const root = mkdtempSync(join(tmpdir(), "account-swap-proc-"));
  try {
    const me = 4321;
    const proc = (pid: string, uid: number | null, environ: string | null) => {
      mkdirSync(join(root, pid));
      if (uid !== null) {
        writeFileSync(
          join(root, pid, "status"),
          `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`,
        );
      }
      if (environ === null) mkdirSync(join(root, pid, "environ"));
      else writeFileSync(join(root, pid, "environ"), environ);
    };
    proc(
      "100",
      me,
      "SECRET_THING=dummy-swap-never-kept\0CLAUDE_CONFIG_DIR=/seat/dir\0OTHER=1\0",
    );
    proc("200", 1000, "CLAUDE_CONFIG_DIR=/seat/dir\0");
    proc("300", me, null);
    proc("400", me, "PATH=/bin\0");
    proc("500", null, "CLAUDE_CONFIG_DIR=/seat/dir\0");
    proc("600", me, "CLAUDE_CONFIG_DIR=/seat/dir\0");
    mkdirSync(join(root, "net"));
    const found = scanSameUser(root, me, 600);
    assert.deepEqual(
      found?.sort((a, b) => a.pid - b.pid),
      [
        { pid: 100, configDir: "/seat/dir" },
        { pid: 300, configDir: undefined },
        { pid: 400, configDir: null },
      ],
    );
    assert.ok(!JSON.stringify(found).includes("dummy-swap"));
    assert.equal(scanSameUser(join(root, "missing"), me, 1), undefined);
    // Only a process that exited is skipped: any other read error is "can't tell".
    const failing =
      (fail: Record<string, string>) =>
      (path: string): Buffer => {
        for (const [needle, code] of Object.entries(fail)) {
          if (path.endsWith(needle)) {
            throw Object.assign(new Error("injected"), { code });
          }
        }
        return readFileSync(path);
      };
    const read = (fail: Record<string, string>) =>
      scanSameUser(root, me, 600, failing(fail))?.sort((a, b) => a.pid - b.pid);
    assert.deepEqual(
      read({ "/200/status": "EACCES" })?.find((p) => p.pid === 200),
      {
        pid: 200,
        configDir: undefined,
      },
    );
    assert.deepEqual(
      read({ "/200/status": "EIO" })?.find((p) => p.pid === 200),
      {
        pid: 200,
        configDir: undefined,
      },
    );
    assert.deepEqual(
      read({ "/100/environ": "EACCES" })?.find((p) => p.pid === 100),
      {
        pid: 100,
        configDir: undefined,
      },
    );
    assert.deepEqual(
      read({ "/100/environ": "EIO" })?.find((p) => p.pid === 100),
      {
        pid: 100,
        configDir: undefined,
      },
    );
    assert.equal(
      read({ "/100/environ": "ENOENT" })?.find((p) => p.pid === 100),
      undefined,
    );
    assert.equal(
      read({ "/100/status": "ESRCH" })?.find((p) => p.pid === 100),
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("config: the swap is refused for a seat on the default ~/.claude, by real path (a symlink alias too), and when either can't be resolved", () => {
  const aliasRoot = mkdtempSync(join(tmpdir(), "account-swap-alias-"));
  after(() => rmSync(aliasRoot, { recursive: true, force: true }));
  const alias = join(aliasRoot, "looks-like-a-seat");
  symlinkSync(join(homedir(), ".claude"), alias);
  const ear = (dir: string) => ({
    target: "claude-channel",
    dms: true,
    attachCanary: false,
    channels: { [CHANNEL]: { mode: "mentions" } },
    quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: dir },
    accounts: [
      {
        label: "main",
        credentialsFile: "/stored/a/main.json",
        accountUuid: UUIDS.main,
      },
      {
        label: "spare",
        credentialsFile: "/stored/a/spare.json",
        accountUuid: UUIDS.spare,
      },
    ],
    compaction: { enabled: false, tmuxTarget: "seat-scribe" },
    accountFlip: {
      enabled: true,
      dryRun: false,
      swap: {
        enabled: true,
        backupDir: "/stored/b",
        rezHoldDir: "/state/rez.disabled.d",
        rezScript: "/opt/seat-rez.sh",
      },
    },
  });
  for (const dir of [join(homedir(), ".claude"), alias]) {
    assert.throws(
      () => testConfig({ ears: { scribe: ear(dir) } }),
      /swap needs a seat on its own CLAUDE_CONFIG_DIR, not the default/u,
      dir,
    );
  }
  assert.throws(
    () => testConfig({ ears: { scribe: ear(join(aliasRoot, "missing")) } }),
    /needs the seat's config dir and ~\/\.claude both to resolve/u,
  );
});

withSeat(
  "arm: the engine refuses a seat on the default ~/.claude by real path, a symlink alias, or one that can't be resolved",
  async (h) => {
    const alias = join(h.s.root, "seat-alias-of-home-claude");
    symlinkSync(join(h.s.home, ".claude"), alias);
    for (const dir of [
      join(h.s.home, ".claude"),
      alias,
      join(h.s.root, "missing"),
    ]) {
      h.setConfig({ ...earConfig(h.s), claudeConfigDir: dir });
      assert.match(await arm(h), /^not armed: the swap is off/u, dir);
    }
    h.setConfig(earConfig(h.s));
    assert.match(await arm(h), /^armed/u);
  },
);

// ---- the rez reader seam: rezIsHeld ----------------------------------------------------------

test("rezIsHeld: argv only, a bounded call; held / not-held answers; an older rez or any other answer is unsupported", async () => {
  const root = mkdtempSync(join(tmpdir(), "account-swap-rez-"));
  try {
    const script = (name: string, body: string) => {
      const path = join(root, name);
      writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
      chmodSync(path, 0o755);
      return path;
    };
    const plain = join(root, "rez.disabled");
    const echoEnv = script(
      "env.sh",
      '[ "$1" = --is-held ] || exit 2; [ -z "${SECRET_CANARY:-}" ] || exit 9; [ -e "$SEAT_REZ_DISABLED" ] && echo held || echo not-held',
    );
    process.env.SECRET_CANARY = "dummy-swap-never-passed";
    try {
      assert.equal(await rezIsHeld(echoEnv, plain), "not-held");
      writeFileSync(plain, "");
      assert.equal(await rezIsHeld(echoEnv, plain), "held");
    } finally {
      delete process.env.SECRET_CANARY;
    }
    assert.deepEqual(
      await rezIsHeld(
        script("legacy.sh", 'echo "rez: unknown argument $1" >&2; exit 64'),
        plain,
      ),
      { unsupported: "exit 64" },
    );
    assert.deepEqual(await rezIsHeld(script("odd.sh", "echo maybe"), plain), {
      unsupported: "no held or not-held answer",
    });
    const slow = await rezIsHeld(
      script("slow.sh", "sleep 5; echo held"),
      plain,
      200,
    );
    assert.ok(typeof slow === "object", JSON.stringify(slow));
    assert.ok(
      typeof (await rezIsHeld(join(root, "missing.sh"), plain)) === "object",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const REAL_REZ = process.env.FROND_EAR_TEST_SEAT_REZ;
test(
  "rezIsHeld against the real seat-rez.sh --is-held (frond-fleet >= 0.2.30), when FROND_EAR_TEST_SEAT_REZ points at it",
  {
    skip: REAL_REZ
      ? false
      : "set FROND_EAR_TEST_SEAT_REZ to a seat-rez.sh to run",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "account-swap-real-rez-"));
    try {
      const plain = join(root, "rez.disabled");
      const dir = `${plain}.d`;
      const ask = () => rezIsHeld(REAL_REZ as string, plain);
      assert.equal(await ask(), "not-held");
      writeFileSync(plain, "");
      assert.equal(await ask(), "held");
      rmSync(plain);
      mkdirSync(dir);
      assert.equal(await ask(), "not-held", "an empty .d");
      writeFileSync(join(dir, ".keep"), "");
      assert.equal(await ask(), "not-held", "a dotfile only");
      writeFileSync(
        join(dir, "frond-ear-swap.scribe"),
        "frond-ear account swap 0123456789abcdef\n",
      );
      assert.equal(await ask(), "held", "the swap's own file");
      chmodSync(dir, 0o000);
      try {
        assert.equal(await ask(), "held", "an unreadable .d");
      } finally {
        chmodSync(dir, 0o700);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

withSeat(
  "hold: a file at the swap's own hold name that isn't its own is left in place; the halt before the stop never says 'left stopped'",
  async (h) => {
    await arm(h);
    h.world.captures = [IDLE_BOX, BUSY];
    h.r.hooks.afterWrite = (path) => {
      if (path === h.s.hold) plant(h.s.hold, "someone else's\n");
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "halted");
    assert.equal(readFileSync(h.s.hold, "utf8"), "someone else's\n");
    assert.deepEqual(h.procs.terms, []);
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe halted before the stop: .*not its own, so it was left in place\. Nothing was stopped or written; left for a person$/u,
    );
    assert.doesNotMatch(h.said[0] ?? "", /left stopped/u);
  },
);

// ---- the default dir: a missing ~/.claude can't be the seat's; any other error refuses ----------

withSeat(
  "arm: a home with no .claude (ENOENT) can't be the seat's default dir: armed; EACCES on it refuses",
  async (h) => {
    const bare = join(h.s.root, "bare-home");
    mkdirSync(bare);
    h.deps.home = () => bare;
    assert.match(await arm(h), /^armed/u);
    const locked = join(h.s.root, "locked-home");
    mkdirSync(join(locked, ".claude"), { recursive: true });
    h.deps.home = () => locked;
    const fresh = h.restart();
    chmodSync(locked, 0o000);
    try {
      h.setConfig({ ...earConfig(h.s) });
      assert.match(
        await fresh.arm(EAR, { target: "spare", origin: "epoch-0" }),
        /^not armed: the swap is off/u,
      );
      assert.equal(
        JSON.stringify(fresh.view(EAR)).includes('"enabled":false'),
        true,
        "EACCES on ~/.claude reads as not ready",
      );
    } finally {
      chmodSync(locked, 0o700);
    }
  },
);

test("config: a home with no .claude passes the default-dir check; EACCES on it refuses", () => {
  const root = mkdtempSync(join(tmpdir(), "account-swap-homes-"));
  const saved = process.env.HOME;
  try {
    const seatDir = join(root, "seat");
    mkdirSync(seatDir);
    const ear = {
      target: "claude-channel",
      dms: true,
      attachCanary: false,
      channels: { [CHANNEL]: { mode: "mentions" } },
      quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: seatDir },
      accounts: [
        {
          label: "main",
          credentialsFile: "/stored/a/main.json",
          accountUuid: UUIDS.main,
        },
        {
          label: "spare",
          credentialsFile: "/stored/a/spare.json",
          accountUuid: UUIDS.spare,
        },
      ],
      compaction: { enabled: false, tmuxTarget: "seat-scribe" },
      accountFlip: {
        enabled: true,
        dryRun: false,
        swap: {
          enabled: true,
          backupDir: "/stored/b",
          rezHoldDir: "/state/rez.disabled.d",
          rezScript: "/opt/seat-rez.sh",
        },
      },
    };
    const bare = join(root, "bare-home");
    mkdirSync(bare);
    process.env.HOME = bare;
    // Past the default-dir check, and nothing after it refuses: the swap parses, on.
    assert.equal(
      testConfig({ ears: { scribe: ear } }).ears.scribe?.accountFlip.swap
        .enabled,
      true,
    );
    const locked = join(root, "locked-home");
    mkdirSync(join(locked, ".claude"), { recursive: true });
    process.env.HOME = locked;
    chmodSync(locked, 0o000);
    try {
      assert.throws(
        () => testConfig({ ears: { scribe: ear } }),
        /needs the seat's config dir and ~\/\.claude both to resolve/u,
      );
    } finally {
      chmodSync(locked, 0o700);
    }
  } finally {
    process.env.HOME = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- fe#184 round 4: nobody else may remove the swap's hold ------------------------------------

/** A hold dir made before arming, at `mode`. */
function holdDirAt(h: Rig, mode: number): void {
  mkdirSync(h.s.holdDir, { mode: 0o700 });
  chmodSync(h.s.holdDir, mode);
}

const holdDirRefusals: Array<[string, (h: Rig) => void, RegExp]> = [
  [
    "a pre-existing 0777 hold dir",
    (h) => holdDirAt(h, 0o777),
    /rez hold dir must be a 0700 directory/u,
  ],
  [
    "a 0750 hold dir",
    (h) => holdDirAt(h, 0o750),
    /rez hold dir must be a 0700 directory/u,
  ],
  [
    "a symlinked hold dir",
    (h) => {
      const real = join(h.s.root, "real-hold-dir");
      mkdirSync(real, { mode: 0o700 });
      symlinkSync(real, h.s.holdDir);
    },
    /rez hold dir's path has a symlink at .*rez\.disabled\.d/u,
  ],
  [
    "a hold dir another user owns",
    (h) => {
      holdDirAt(h, 0o700);
      h.r.hooks.uid = (path) => (path === h.s.holdDir ? 12345 : undefined);
    },
    /rez hold dir must be a 0700 directory/u,
  ],
  [
    "a group-writable parent",
    (h) => chmodSync(h.s.root, 0o770),
    /ancestor .* lets another user rename it away/u,
  ],
  [
    "a sticky parent the daemon's user owns, writable by others",
    (h) => chmodSync(h.s.root, 0o1777),
    /ancestor .* lets another user rename it away/u,
  ],
  [
    "a parent another user owns",
    (h) => {
      const parent = realpathSync(h.s.root);
      h.r.hooks.uid = (path) => (path === parent ? 12345 : undefined);
    },
    /ancestor .* lets another user rename it away/u,
  ],
];
for (const [name, setup, why] of holdDirRefusals) {
  withSeat(
    `hold dir: ${name} refuses at arm, and nothing is stopped`,
    async (h) => {
      try {
        setup(h);
        assert.match(
          await arm(h),
          new RegExp(`^not armed: .*${why.source}`, "u"),
        );
        assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "none");
        assert.deepEqual(h.procs.terms, []);
      } finally {
        chmodSync(h.s.root, 0o700);
      }
    },
  );
}

withSeat(
  "hold dir: a 0777 hold dir made after arming refuses at the take: never reaches SIGTERM",
  async (h) => {
    await arm(h);
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      holdDirAt(h, 0o777);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /rez hold dir must be a 0700 directory/u,
    );
    assert.deepEqual(h.procs.terms, []);
    assert.equal(existsSync(h.s.hold), false, "nothing written into it");
  },
);

withSeat(
  "hold dir: loosened to 0777 between the take and SIGTERM: refused before the stop, its own hold released",
  async (h) => {
    await arm(h);
    h.r.hooks.afterWrite = (path) => {
      if (path === h.s.hold) chmodSync(h.s.holdDir, 0o777);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /rez hold dir must be a 0700 directory/u,
    );
    assert.deepEqual(h.procs.terms, [], "never signalled");
    assert.equal(existsSync(h.s.hold), false, "its own hold released");
    assert.equal(state(h).swap?.hold, null);
  },
);

withSeat("hold dir: a pre-existing 0700 hold dir passes", async (h) => {
  holdDirAt(h, 0o700);
  assert.match(await arm(h), /^armed/u);
  assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
});

withSeat(
  "hold dir: a sticky parent root owns, writable by others (like /tmp), passes",
  async (h) => {
    const parent = realpathSync(h.s.root);
    chmodSync(h.s.root, 0o1777);
    h.r.hooks.uid = (path) => (path === parent ? 0 : undefined);
    try {
      assert.match(await arm(h), /^armed/u);
    } finally {
      chmodSync(h.s.root, 0o700);
    }
  },
);

withSeat("hold dir: the swap makes it 0700 and checks it after", async (h) => {
  await arm(h);
  h.world.captures = [IDLE_BOX, BUSY];
  await h.swap.seam(EAR, SESSION, CLAUDE);
  assert.equal(lstatSync(h.s.holdDir).mode & 0o777, 0o700);
});

withSeat(
  "hold dir: gone (renamed away) between the take and SIGTERM: refused before the stop",
  async (h) => {
    await arm(h);
    let reads = 0;
    const tmux = h.deps.tmux;
    h.deps.tmux = async (argv) => {
      // The commit-point pane read comes after the take and its rez check.
      if (argv.includes("display-message") && ++reads === 2) {
        renameSync(h.s.holdDir, join(h.s.root, "moved-away"));
      }
      return tmux(argv);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /rez hold dir is gone/u);
    assert.deepEqual(h.procs.terms, []);
  },
);

// ---- fe#184 round 5: every ancestor of the hold dir, not just its parent ------------------------

/** The hold dir under `root/<levels...>`, each level made 0700, the config pointed at it. */
function deepHold(h: Rig, levels: string[]): string[] {
  let dir = h.s.root;
  const made: string[] = [];
  for (const level of levels) {
    dir = join(dir, level);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    made.push(dir);
  }
  const config = earConfig(h.s);
  h.setConfig({
    ...config,
    accountFlip: {
      ...config.accountFlip,
      swap: {
        ...config.accountFlip.swap,
        rezHoldDir: join(dir, "rez.disabled.d"),
      },
    },
  });
  return made;
}

const ancestorWhy = (path: string) =>
  new RegExp(
    `ancestor ${realpathSync(path).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} lets another user rename it away`,
    "u",
  );

withSeat(
  "ancestors: a 0700 parent under a non-sticky 0777 grandparent refuses at arm, naming the grandparent",
  async (h) => {
    const [gp] = deepHold(h, ["gp", "parent"]);
    chmodSync(gp as string, 0o777);
    try {
      assert.match(await arm(h), ancestorWhy(gp as string));
      assert.deepEqual(h.procs.terms, []);
    } finally {
      chmodSync(gp as string, 0o700);
    }
  },
);

withSeat(
  "ancestors: the grandparent loosened after arm refuses at the take, before any stop",
  async (h) => {
    const [gp] = deepHold(h, ["gp", "parent"]);
    assert.match(await arm(h), /^armed/u);
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      chmodSync(gp as string, 0o777);
    };
    try {
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      assert.match(state(h).swap?.why ?? "", ancestorWhy(gp as string));
      assert.deepEqual(h.procs.terms, []);
    } finally {
      chmodSync(gp as string, 0o700);
    }
  },
);

withSeat(
  "ancestors: the grandparent loosened between the take and SIGTERM refuses before the stop",
  async (h) => {
    const [gp, parent] = deepHold(h, ["gp", "parent"]);
    assert.match(await arm(h), /^armed/u);
    let reads = 0;
    const tmux = h.deps.tmux;
    h.deps.tmux = async (argv) => {
      if (argv.includes("display-message") && ++reads === 2)
        chmodSync(gp as string, 0o777);
      return tmux(argv);
    };
    try {
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
      assert.match(state(h).swap?.why ?? "", ancestorWhy(gp as string));
      assert.deepEqual(h.procs.terms, []);
      assert.equal(
        existsSync(
          join(parent as string, "rez.disabled.d", "frond-ear-swap.scribe"),
        ),
        false,
      );
    } finally {
      chmodSync(gp as string, 0o700);
    }
  },
);

withSeat(
  "ancestors: a great-grandparent at 0777 refuses: the walk goes all the way up",
  async (h) => {
    const [ggp] = deepHold(h, ["ggp", "gp", "parent"]);
    chmodSync(ggp as string, 0o777);
    try {
      assert.match(await arm(h), ancestorWhy(ggp as string));
    } finally {
      chmodSync(ggp as string, 0o700);
    }
  },
);

withSeat("ancestors: one another user owns refuses", async (h) => {
  const [gp] = deepHold(h, ["gp", "parent"]);
  const real = realpathSync(gp as string);
  h.r.hooks.uid = (path) => (path === real ? 12345 : undefined);
  assert.match(await arm(h), ancestorWhy(gp as string));
});

withSeat(
  "ancestors: a sticky one root owns, writable by others (like /tmp), passes",
  async (h) => {
    const [gp] = deepHold(h, ["gp", "parent"]);
    const real = realpathSync(gp as string);
    chmodSync(gp as string, 0o1777);
    h.r.hooks.uid = (path) => (path === real ? 0 : undefined);
    try {
      assert.match(await arm(h), /^armed/u);
    } finally {
      chmodSync(gp as string, 0o700);
    }
  },
);

withSeat(
  "ancestors: a component replaced after arm (renamed away, a new dir at its name) refuses before any stop",
  async (h) => {
    const [, parent] = deepHold(h, ["gp", "parent"]);
    assert.match(await arm(h), /^armed/u);
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      renameSync(parent as string, `${parent as string}-old`);
      mkdirSync(parent as string, { mode: 0o700 });
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /path changed since arm/u);
    assert.deepEqual(h.procs.terms, []);
  },
);

withSeat(
  "aliases: a symlink put in place of a component after arm refuses before any stop, naming it",
  async (h) => {
    const [, parent] = deepHold(h, ["gp", "parent"]);
    assert.match(await arm(h), /^armed/u);
    h.world.onSleep = () => {
      h.world.onSleep = undefined;
      renameSync(parent as string, `${parent as string}-real`);
      symlinkSync(`${parent as string}-real`, parent as string);
    };
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      new RegExp(
        `path has a symlink at ${(parent as string).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:`,
        "u",
      ),
    );
    assert.deepEqual(h.procs.terms, []);
  },
);

withSeat(
  "aliases: Silas's fixture (a protected dir reached through a symlink in a non-sticky 0777 dir) refuses at arm, never stops",
  async (h) => {
    const physical = join(h.s.root, "physical");
    mkdirSync(physical, { mode: 0o700 });
    const shared = join(h.s.root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    symlinkSync(physical, join(shared, "link"));
    const config = earConfig(h.s);
    h.setConfig({
      ...config,
      accountFlip: {
        ...config.accountFlip,
        swap: {
          ...config.accountFlip.swap,
          rezHoldDir: join(shared, "link", "rez.disabled.d"),
        },
      },
    });
    try {
      assert.match(await arm(h), ancestorWhy(shared));
      assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "none");
      assert.deepEqual(h.procs.terms, []);
    } finally {
      chmodSync(shared, 0o700);
    }
  },
);

withSeat(
  "aliases: a symlink in an otherwise safe path refuses at arm, naming it",
  async (h) => {
    const physical = join(h.s.root, "physical");
    mkdirSync(physical, { mode: 0o700 });
    const link = join(h.s.root, "link");
    symlinkSync(physical, link);
    const config = earConfig(h.s);
    h.setConfig({
      ...config,
      accountFlip: {
        ...config.accountFlip,
        swap: {
          ...config.accountFlip.swap,
          rezHoldDir: join(link, "rez.disabled.d"),
        },
      },
    });
    assert.match(
      await arm(h),
      new RegExp(
        `path has a symlink at ${link.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:`,
        "u",
      ),
    );
  },
);

withSeat("aliases: the direct protected path passes", async (h) => {
  deepHold(h, ["physical"]);
  assert.match(await arm(h), /^armed/u);
  assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
});

test("config: a non-canonical rezHoldDir spelling refuses", () => {
  for (const spelling of [
    "/state/../rez.disabled.d",
    "/state//rez.disabled.d",
    "/state/./rez.disabled.d",
    "/state/rez.disabled.d/.",
    "/state/rez.disabled.d/",
  ]) {
    assert.throws(
      () =>
        testConfig({
          ears: {
            scribe: {
              target: "claude-channel",
              channels: { [CHANNEL]: { mode: "mentions" } },
              accountFlip: { swap: { rezHoldDir: spelling } },
            },
          },
        }),
      /rezHoldDir must be a canonical absolute path/u,
      spelling,
    );
  }
});

withSeat(
  "aliases: a path that resolves elsewhere after the lstat walk (a symlink raced in) refuses by the realpath cross-check",
  async (h) => {
    mkdirSync(h.s.holdDir, { mode: 0o700 });
    h.r.hooks.realpathOf = (path) =>
      path === h.s.holdDir ? join(h.s.root, "somewhere-else") : undefined;
    assert.match(
      await arm(h),
      /^not armed: the rez hold dir's path is not its own real path/u,
    );
  },
);

// ---- §4 resume and verify, with §8 q3's relabel ------------------------------------------------
//
// After `written`: the relabel of `.claude.json` (still stopped), the rez hold released, the
// pinned session waited for, and the new account proven by its profile, its label and its usage.
// rez is a fake that brings back a fake Claude Code once the hold file is gone; the profile and
// usage endpoints are a fake fetch keyed by the dummy tokens.

/** The resumed seat's processes: a new Claude Code, its shell, its shim, a new pane. */
const NEW_CLAUDE = 6001;
const NEW_SH = 6002;
const NEW_SHIM = 6003;
const NEW_PANE = 6242;
const NEW_CHAIN = [NEW_SH, NEW_CLAUDE, NEW_PANE, TMUX];
/** A second Claude Code on the seat's dir (a lane, a person's). */
const STRAY = 7001;
const STAMP = NOW - 60_000;

/** A `.claude.json` as Claude Code writes it: two-space indent, a trailing newline. */
function stampedJson(
  uuid: string,
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify(
    {
      numStartups: 12,
      oauthAccount: {
        accountUuid: uuid,
        emailAddress: DUMMY.email,
        displayName: DUMMY.email,
        profileFetchedAt: STAMP,
        ...extra,
      },
      other: "the rest of the file",
      projects: { "/a": { allowedTools: [] } },
    },
    null,
    2,
  )}\n`;
}

const claudeJsonPath = (s: Seat) => join(s.dir, ".claude.json");
const readJson = (s: Seat) =>
  JSON.parse(readFileSync(claudeJsonPath(s), "utf8")) as {
    oauthAccount: Record<string, unknown>;
  } & Record<string, unknown>;
const relabelTemp = (s: Seat) => join(s.dir, RELABEL_TEMP_NAME);

interface Comeback {
  /** The SessionStart's session (default: the pinned one); null: none is heard. */
  session?: string | null;
  /** Whether the fake Claude Code relabels `.claude.json` at start (when its stamp is gone). */
  relabel?: boolean;
  /** Never comes back. */
  never?: boolean;
  /** The swap instance its SessionStart goes to (after a restart, the new one). */
  swap?: () => AccountSwap;
  /** Runs when it has come back. */
  then?: () => void;
  /** What `.claude.json` looked like the moment rez started it (the relabel's result). */
  seen?: { json?: string; mode?: number };
  /** Its pane reads busy (mid-turn): a due rollback finds no seam to stop it at yet. */
  busy?: boolean;
}

/**
 * rez, faked: on a poll after the swap's hold is gone, a new Claude Code starts on the seat's
 * dir, its shim attaches for the pinned session, its SessionStart is heard and, if `relabel`,
 * it relabels `.claude.json` from the profile as Claude Code 2.1.316 does when the stamp is gone.
 */
function comeback(h: Rig, opts: Comeback = {}): void {
  let started = false;
  h.world.onSleep = () => {
    if (started || opts.never || rezHeld(h.s.plainHold)) return;
    started = true;
    if (opts.seen) {
      opts.seen.json = readFileSync(claudeJsonPath(h.s), "utf8");
      opts.seen.mode = lstatSync(claudeJsonPath(h.s)).mode & 0o777;
    }
    for (const pid of [NEW_CLAUDE, NEW_SH, NEW_SHIM, NEW_PANE]) {
      h.procs.table.set(pid, h.s.dir);
    }
    h.procs.kids.set(NEW_CLAUDE, [NEW_SH]);
    h.procs.kids.set(NEW_SH, [NEW_SHIM]);
    h.world.chain = [...NEW_CHAIN];
    h.world.holder = opts.session ?? SESSION;
    h.world.attached = true;
    // The configured pane runs the resumed seat now; SIGTERM stops its Claude Code.
    h.world.paneId = "%8";
    h.world.panePid = NEW_PANE;
    if (opts.busy) h.world.capture = BUSY;
    const prior = h.procs.onTerm;
    h.procs.onTerm = (pid) => {
      prior?.(pid);
      if (pid === NEW_CLAUDE && !h.procs.stubborn.has(pid)) resumedExits(h);
    };
    if (opts.session !== null) {
      (opts.swap?.() ?? h.swap).sessionStart(
        EAR,
        opts.session ?? SESSION,
        NEW_CLAUDE,
      );
    }
    if (opts.relabel !== false) {
      const json = readJson(h.s);
      if (!Object.hasOwn(json.oauthAccount, "profileFetchedAt")) {
        json.oauthAccount.accountUuid = UUIDS.spare;
        json.oauthAccount.profileFetchedAt = NOW;
        plant(claudeJsonPath(h.s), `${JSON.stringify(json, null, 2)}\n`);
      }
    }
    opts.then?.();
  };
}

/** The resumed Claude Code exits (a person stops it): its tree and shim go, the ear is let go. */
function resumedExits(h: Rig): void {
  for (const pid of [NEW_CLAUDE, NEW_SH, NEW_SHIM]) h.procs.table.delete(pid);
  h.world.attached = false;
}

/** Armed (with the dry run's reset time), the seam, written: the seat stopped, its hold set. */
async function written(h: Rig, json = stampedJson(UUIDS.main)): Promise<void> {
  plant(claudeJsonPath(h.s), json);
  assert.match(
    await h.swap.arm(EAR, {
      target: "spare",
      origin: h.world.origin,
      resetsAt: Date.parse("2026-12-05T08:00:00Z"),
    }),
    /^armed: /u,
  );
  assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "written");
  assert.ok(existsSync(h.s.hold));
}

const target = () => creds(DUMMY.spare, DUMMY.spareRefresh);

/** Everything the swap could show, grepped for every dummy credential and the dummy email. */
function capturesOf(h: Rig): string {
  return [
    ...h.logs,
    ...h.said,
    ...h.saves,
    ...h.store.values(),
    JSON.stringify(h.swap.view(EAR)),
  ].join("\n");
}

withSeat(
  "resume: relabel, release, the pinned session back, (a)+(b)+(c): verified, one room line",
  async (h) => {
    await written(h);
    const seen: { json?: string } = {};
    comeback(h, { seen });
    assert.equal(await h.swap.resume(EAR), "verified");
    // The relabel: the old object minus the stamp, every other value kept, mode kept.
    const before = JSON.parse(stampedJson(UUIDS.main)) as {
      oauthAccount: Record<string, unknown>;
    };
    delete before.oauthAccount.profileFetchedAt;
    assert.deepEqual(JSON.parse(seen.json ?? ""), before);
    assert.equal(
      seen.json,
      `${JSON.stringify(before, null, 2)}\n`,
      "indent and trailing newline kept",
    );
    assert.equal(lstatSync(claudeJsonPath(h.s)).mode & 0o777, 0o600);
    assert.equal(existsSync(relabelTemp(h.s)), false);
    // Resumed on the target, the hold released, delivery let go, one line said.
    assert.equal(liveText(h.s), target());
    assert.equal(existsSync(h.s.hold), false);
    assert.deepEqual(h.typing, [true, false]);
    assert.deepEqual(h.said, [
      "scribe moved to account spare; main resets 2026-12-05T08:00Z",
    ]);
    const record = state(h).swap;
    assert.equal(record?.relabel, "removed");
    assert.equal(record?.resumedPid, NEW_CLAUDE);
    assert.equal(record?.claudeVersion, PROVED);
    assert.equal(record?.resumedVersion, PROVED);
    assert.equal(state(h).expect, null);
    assert.equal(h.swap.liveTrusted(EAR), true);
    // The token went only to the profile and usage endpoints, as a bearer.
    assert.deepEqual([...new Set(h.world.requests.map((r) => r.url))].sort(), [
      "https://api.anthropic.com/api/oauth/profile",
      "https://api.anthropic.com/api/oauth/usage",
    ]);
    assert.ok(h.world.requests.every((r) => r.bearer));
    // The relabel's temp was beside the file, created exclusively, its identity kept first.
    const opened = h.r.events.find(
      (e) => e.op === "open" && e.path === relabelTemp(h.s),
    );
    assert.ok(
      opened?.flags !== undefined &&
        (opened.flags & fsConstants.O_EXCL) !== 0 &&
        (opened.flags & fsConstants.O_NOFOLLOW) !== 0,
    );
    const ev = h.r.events;
    const write = ev.findIndex(
      (e) => e.op === "write" && e.path === relabelTemp(h.s),
    );
    const sync = ev.findIndex(
      (e) => e.op === "fsync" && e.path === relabelTemp(h.s),
    );
    const rename = ev.findIndex(
      (e) =>
        e.op === "rename" &&
        e.path === relabelTemp(h.s) &&
        e.to === claudeJsonPath(h.s),
    );
    const dirSync = ev.findIndex(
      (e, i) => i > rename && e.op === "fsync" && e.path === h.s.dir,
    );
    assert.ok(write >= 0 && sync > write && rename > sync && dirSync > rename);
    // Rez was asked after the release (what the room would hear is recorded).
    assert.equal(record?.rezAfter, "not-held");
    leaksNothing(h);
  },
);

withSeat(
  "leaks: no dummy token, refresh token or email in any log, post, state or ear_status, on every ending",
  async (h) => {
    const endings: Array<[string, (x: Rig) => void]> = [
      ["verified", (x) => comeback(x)],
      ["verified_unlabelled", (x) => comeback(x, { relabel: false })],
      [
        "rollback_due",
        (x) => {
          x.world.profiles.set(DUMMY.spare, UUIDS.main);
          comeback(x, { busy: true });
        },
      ],
      [
        // Stopped at an idle seam, then restored.
        "rolled_back",
        (x) => {
          x.world.profiles.set(DUMMY.spare, UUIDS.main);
          comeback(x);
        },
      ],
      ["abandoned", (x) => comeback(x, { session: OTHER_SESSION })],
      ["rolled_back", (x) => comeback(x, { never: true })],
      [
        "unconfirmed",
        (x) => {
          x.world.usageStatus = 500;
          comeback(x);
        },
      ],
    ];
    assert.ok(h.s.dir);
    for (const [ending, setup] of endings) {
      const s = seat();
      try {
        const x = rig(s);
        await written(x);
        setup(x);
        assert.equal(await x.swap.resume(EAR), ending);
        const captured = capturesOf(x);
        for (const dummy of [...ALL_DUMMIES, "test-only-a"]) {
          assert.ok(!captured.includes(dummy), `${ending}: ${dummy} leaked`);
        }
        assert.ok(!captured.includes("displayName"), ending);
        assert.ok(!captured.includes("the rest of the file"), ending);
        leaksNothing(x);
      } finally {
        s.cleanup();
      }
    }
  },
);

withSeat(
  "leaks: a credentials file with a test-only token is never in any capture",
  async (h) => {
    // The brief's dummy shape, as the stored target.
    plant(
      join(h.s.store, "spare.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "test-only-a",
          refreshToken: "test-only-a-refresh",
          expiresAt: NOW + 3_600_000,
        },
      }),
    );
    h.world.profiles.set("test-only-a", UUIDS.spare);
    await written(h);
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "verified");
    const captured = capturesOf(h);
    assert.ok(!captured.includes("test-only-a"));
    assert.ok(!captured.includes(DUMMY.email));
  },
);

withSeat(
  "relabel: no oauthAccount, or no stamp: skipped and recorded, the file untouched",
  async (h) => {
    const none = `${JSON.stringify({ other: "the rest of the file" }, null, 2)}\n`;
    await written(h);
    // Armed on a labelled file; by the resume it names no account at all.
    plant(claudeJsonPath(h.s), none);
    comeback(h, { relabel: false });
    // .claude.json names no account at all: never relabelled, not mislabelled either.
    assert.equal(await h.swap.resume(EAR), "verified_unlabelled");
    assert.equal(state(h).swap?.relabel, "no_account");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), none);
    assert.ok(!h.r.events.some((e) => e.path === relabelTemp(h.s)));
    const s2 = seat();
    try {
      const x = rig(s2);
      const plain = claudeJson(UUIDS.main);
      await written(x, plain);
      comeback(x, { relabel: false });
      assert.equal(await x.swap.resume(EAR), "verified_unlabelled");
      assert.equal(state(x).swap?.relabel, "no_stamp");
      assert.equal(readFileSync(claudeJsonPath(s2), "utf8"), plain);
    } finally {
      s2.cleanup();
    }
  },
);

for (const [name, setup, why] of [
  [
    "a symlink",
    (h: Rig) => {
      const real = join(h.s.root, "elsewhere.json");
      plant(real, stampedJson(UUIDS.main));
      rmSync(claudeJsonPath(h.s));
      symlinkSync(real, claudeJsonPath(h.s));
    },
    /symlink/u,
  ],
  [
    "another user's",
    (h: Rig) => {
      const other = h.r.hooks.uid;
      h.r.hooks.uid = (path) =>
        path === claudeJsonPath(h.s) ? 4242 : other?.(path);
    },
    /not owned by the daemon's user/u,
  ],
  [
    "hard-linked",
    (h: Rig) => linkSync(claudeJsonPath(h.s), join(h.s.root, "second-name")),
    /another name/u,
  ],
  [
    "holding a number JSON can't rewrite exactly",
    (h: Rig) =>
      plant(
        claudeJsonPath(h.s),
        stampedJson(UUIDS.main).replace(
          '"numStartups": 12',
          '"numStartups": 12345678901234567890',
        ),
      ),
    /would not be rewritten exactly/u,
  ],
  [
    "not JSON",
    (h: Rig) => plant(claudeJsonPath(h.s), "{ not json"),
    /not a JSON object/u,
  ],
] as Array<[string, (h: Rig) => void, RegExp]>) {
  withSeat(
    `relabel: a .claude.json that is ${name}: refused, nothing written, the seat still resumes`,
    async (h) => {
      await written(h);
      setup(h);
      const before = readFileSync(claudeJsonPath(h.s));
      comeback(h, { relabel: false });
      const ended = await h.swap.resume(EAR);
      assert.equal(state(h).swap?.relabel, "refused");
      assert.ok(
        h.logs.some(
          (line) => line.includes("account_swap.relabel") && why.test(line),
        ),
        JSON.stringify(h.logs.filter((l) => l.includes("relabel"))),
      );
      assert.ok(readFileSync(claudeJsonPath(h.s)).equals(before));
      assert.ok(
        !h.r.events.some(
          (e) => e.op === "rename" && e.to === claudeJsonPath(h.s),
        ),
      );
      assert.equal(existsSync(relabelTemp(h.s)), false);
      // Resumed: the login is still proven by its profile, only not by its label.
      assert.notEqual(ended, "halted");
      assert.equal(existsSync(h.s.hold), false);
    },
  );
}

withSeat("relabel: the file keeps its mode (0644 stays 0644)", async (h) => {
  await written(h);
  chmodSync(claudeJsonPath(h.s), 0o644);
  const seen: { json?: string; mode?: number } = {};
  comeback(h, { seen });
  assert.equal(await h.swap.resume(EAR), "verified");
  assert.equal(seen.mode, 0o644, "relabelled, still 0644");
  const tempWrite = h.r.events.find(
    (e) => e.op === "write" && e.path === relabelTemp(h.s),
  );
  assert.equal(tempWrite?.mode, 0o644, "the temp had the mode before any byte");
});

withSeat(
  "relabel: the re-parse differs from the old object minus the stamp: old bytes back, halted",
  async (h) => {
    await written(h);
    const original = readFileSync(claudeJsonPath(h.s));
    let once = true;
    h.r.hooks.afterRename = (_from, to) => {
      // Something rewrote the file between the rename and the read-back.
      if (to === claudeJsonPath(h.s) && once) {
        once = false;
        plant(to, stampedJson(UUIDS.main, { displayName: "changed" }));
      }
    };
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "halted");
    assert.ok(readFileSync(claudeJsonPath(h.s)).equals(original));
    assert.match(
      state(h).swap?.why ?? "",
      /did not read back as the old one without profileFetchedAt; its old bytes were put back/u,
    );
    // Still stopped: the hold kept, nothing resumed, nothing verified.
    assert.ok(existsSync(h.s.hold));
    assert.equal(h.procs.table.has(NEW_CLAUDE), false);
    assert.deepEqual(h.world.requests, []);
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe halted: .*left stopped/u,
    );
    assert.equal(existsSync(relabelTemp(h.s)), false);
    leaksNothing(h);
  },
);

withSeat(
  "relabel: a Claude Code appearing on the seat's dir before its rename: nothing relabelled",
  async (h) => {
    await written(h);
    const original = readFileSync(claudeJsonPath(h.s));
    h.r.hooks.afterWrite = (path) => {
      if (path === relabelTemp(h.s)) h.procs.table.set(STRAY, h.s.dir);
    };
    // It never attaches; the resume's bound passes; it still runs: no rollback is written.
    comeback(h, { never: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.ok(readFileSync(claudeJsonPath(h.s)).equals(original));
    assert.equal(state(h).swap?.relabel, "refused");
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(liveText(h.s), target(), "no rollback while it runs");
    assert.ok(
      existsSync(h.s.hold),
      "the retaken hold kept through the (bounded) stop wait",
    );
    assert.deepEqual(h.procs.terms, [CLAUDE], "a stray is never signalled");
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe must roll back to main: the pinned session did not come back within 15 min\. It waits, nothing written: another process runs with the seat's CLAUDE_CONFIG_DIR.*The swap's own rez hold keeps rez from relaunching the seat meanwhile; past 30 min it halts for a person\./u,
    );
    assert.deepEqual(state(h).ineligible, ["spare"]);
  },
);

withSeat(
  "resume: a SessionStart for another session: abandoned after the write, said once, nothing rolled back",
  async (h) => {
    await written(h);
    comeback(h, { session: OTHER_SESSION, relabel: false });
    assert.equal(await h.swap.resume(EAR), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /^a SessionStart came for another session \(bbbbbbbb\), not the pinned one$/u,
    );
    assert.equal(liveText(h.s), target());
    assert.deepEqual(
      backups(h.s).filter((n) => n.includes(".failed.")),
      [],
    );
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe abandoned after the write: .*live login is spare's; nothing is rolled back while a Claude Code runs/u,
    );
    // Its label is not trusted until it names spare; no new swap arms meanwhile.
    assert.equal(state(h).expect, UUIDS.spare);
    assert.equal(h.swap.liveTrusted(EAR), false);
    assert.match(await arm(h), /has not relabelled since the last swap/u);
  },
);

withSeat("resume: another session holds the ear: abandoned", async (h) => {
  await written(h);
  comeback(h, {
    session: null,
    then: () => {
      h.world.holder = OTHER_SESSION;
    },
  });
  assert.equal(await h.swap.resume(EAR), "abandoned");
  assert.match(state(h).swap?.why ?? "", /another session holds the ear/u);
  assert.equal(liveText(h.s), target());
});

withSeat(
  "resume: a second Claude Code on the seat's dir beside the resumed one: abandoned, nothing written",
  async (h) => {
    await written(h);
    comeback(h, { then: () => h.procs.table.set(STRAY, h.s.dir) });
    assert.equal(await h.swap.resume(EAR), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /^a second process on the seat's dir: another process runs with the seat's CLAUDE_CONFIG_DIR/u,
    );
    assert.equal(liveText(h.s), target());
    assert.deepEqual(h.world.requests, [], "nothing verified with it there");
    assert.equal(h.said.length, 1);
  },
);

withSeat(
  "resume: the pinned session's own SessionStart, with an invalid pid, is not the resume",
  async (h) => {
    await written(h);
    h.swap.sessionStart(EAR, SESSION, 1);
    h.swap.sessionStart(EAR, SESSION, Number.NaN);
    assert.equal(state(h).swap?.resumedPid, null);
  },
);

withSeat(
  "resume: nothing comes back within the bound and nothing runs: the hold retaken, rolled back",
  async (h) => {
    await written(h);
    const holdSeen: boolean[] = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) holdSeen.push(existsSync(h.s.hold));
    };
    comeback(h, { never: true });
    assert.equal(await h.swap.resume(EAR), "rolled_back");
    assert.deepEqual(holdSeen, [true], "the restore ran under the swap's hold");
    assert.equal(liveText(h.s), h.s.liveBytes, "the outgoing login is back");
    assert.equal(existsSync(h.s.hold), false);
    assert.deepEqual(state(h).ineligible, ["spare"]);
    // The stamp is removed again, so the outgoing account's session relabels; until then,
    // .claude.json is not trusted (it still names main here: trusted at once).
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
    assert.equal(h.swap.liveTrusted(EAR), true);
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe rolled back to main: the pinned session did not come back within 15 min/u,
    );
    leaksNothing(h);
  },
);

withSeat(
  "rollback after the resume waits while the resumed Claude Code runs, then runs once it stops",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.match(
      state(h).swap?.why ?? "",
      /^the live login is not account spare's: its profile names another account$/u,
    );
    assert.equal(liveText(h.s), target(), "nothing written while it runs");
    assert.ok(existsSync(h.s.hold), "the swap's own hold kept while it waits");
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe must roll back to main: .*Nothing is written while a Claude Code runs for the seat: it is stopped at its next idle seam\./u,
    );
    // Still running: a retry waits again, says nothing more.
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(h.said.length, 1);
    // It stops (and .claude.json had relabelled to spare): rolled back, labelled for main.
    resumedExits(h);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
    // The spare session's fresh stamp is removed again (its pane's shell, still on the seat's
    // dir, is not a Claude Code), so main's session relabels at its start.
    assert.equal(readJson(h.s).oauthAccount.accountUuid, UUIDS.spare);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
    assert.ok(!h.logs.some((line) => line.includes("relabel_on_rollback")));
    assert.equal(state(h).expect, UUIDS.main);
    assert.equal(
      h.swap.liveTrusted(EAR),
      false,
      ".claude.json still names spare",
    );
    plant(claudeJsonPath(h.s), stampedJson(UUIDS.main));
    assert.equal(h.swap.liveTrusted(EAR), true);
    assert.equal(state(h).expect, null);
    assert.equal(h.said.length, 2);
    assert.equal(h.swap.clearUnlabelled(EAR), false, "nothing to clear");
  },
);

withSeat(
  "verify (b): never relabelled by the bound: verified_unlabelled, said once, no rollback, the label untrusted",
  async (h) => {
    await written(h);
    comeback(h, { relabel: false });
    assert.equal(await h.swap.resume(EAR), "verified_unlabelled");
    assert.equal(liveText(h.s), target());
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^scribe moved to account spare: its live login is proven spare's, but its \.claude\.json does not name it yet/u,
    );
    assert.equal(state(h).expect, UUIDS.spare);
    assert.equal(h.swap.liveTrusted(EAR), false);
    assert.equal(
      (h.swap.view(EAR) as { unlabelled: boolean }).unlabelled,
      true,
    );
    assert.match(await arm(h), /has not relabelled/u);
    // Claude Code relabels later: trusted again, the mark cleared.
    plant(claudeJsonPath(h.s), stampedJson(UUIDS.spare));
    assert.equal(h.swap.liveTrusted(EAR), true);
    assert.equal(state(h).expect, null);
  },
);

withSeat(
  "verify (b): .claude.json names neither account (a mislabelled stored login): rollback",
  async (h) => {
    await written(h);
    comeback(h, {
      busy: true,
      relabel: false,
      then: () =>
        plant(
          claudeJsonPath(h.s),
          stampedJson("00000000-0000-4000-8000-000000000009"),
        ),
    });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.match(state(h).swap?.why ?? "", /names neither account/u);
  },
);

withSeat(
  "verify (c): the target reads exhausted after the swap: rollback",
  async (h) => {
    await written(h);
    h.world.usage = {
      five_hour: { utilization: 100 },
      seven_day: { utilization: 20 },
    };
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.match(
      state(h).swap?.why ?? "",
      /^account spare reads exhausted after the swap$/u,
    );
  },
);

withSeat(
  "verify: HTTP 401 three reads in a row is a trigger; one is not",
  async (h) => {
    await written(h);
    h.world.profileStatus = 401;
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.match(
      state(h).swap?.why ?? "",
      /refused \(HTTP 401\) 3 reads in a row/u,
    );
    const s2 = seat();
    try {
      const x = rig(s2);
      await written(x);
      x.world.profileStatus = 401;
      let polls = 0;
      comeback(x, {
        then: () => {
          const prior = x.world.onSleep;
          x.world.onSleep = () => {
            prior?.();
            if (++polls === 1) x.world.profileStatus = 200;
          };
        },
      });
      assert.equal(await x.swap.resume(EAR), "verified");
    } finally {
      s2.cleanup();
    }
  },
);

withSeat(
  "verify (c): usage never read below the trigger: unconfirmed, nothing rolled back",
  async (h) => {
    await written(h);
    h.world.usageStatus = 500;
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "unconfirmed");
    assert.equal(liveText(h.s), target());
    assert.equal(state(h).expect, null, "labelled: trusted");
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /is unconfirmed: its usage was not read below the trigger/u,
    );
  },
);

withSeat(
  "verify: the resumed Claude Code exits before it is proven: abandoned, nothing written",
  async (h) => {
    await written(h);
    h.world.profileStatus = 500;
    let polls = 0;
    comeback(h, {
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          if (++polls === 2) resumedExits(h);
        };
      },
    });
    assert.equal(await h.swap.resume(EAR), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /exited before the swap was verified|let go of the ear/u,
    );
    assert.equal(liveText(h.s), target());
  },
);

// ---- the version pin -----------------------------------------------------------------------

withSeat(
  "version: no proved version listed (the default), or the seat's not listed: not armed, nothing touched",
  async (h) => {
    const off = earConfig(h.s);
    off.accountFlip.swap.provedVersions = [];
    h.setConfig(off);
    assert.match(
      await arm(h),
      /^not armed: no Claude Code version is listed as proved/u,
    );
    h.setConfig(earConfig(h.s));
    h.world.version = "2.1.317";
    assert.match(
      await arm(h),
      /^not armed: the seat's Claude Code version \(2\.1\.317\) is not one the swap was proved on$/u,
    );
    h.world.version = undefined;
    assert.match(await arm(h), /version \(unreadable\)/u);
    assert.equal(phase(h), null);
    untouched(h);
  },
);

withSeat(
  "version: the Claude Code at the seam runs another version than at arm: abandoned before the stop",
  async (h) => {
    await arm(h);
    h.world.version = "2.1.400";
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /not the version the swap was armed on/u,
    );
    untouched(h);
  },
);

withSeat(
  "version: the list changed after arm (the version dropped): abandoned at the recheck",
  async (h) => {
    await arm(h);
    const next = earConfig(h.s);
    next.accountFlip.swap.provedVersions = ["9.9.9"];
    h.setConfig(next);
    assert.equal(await h.swap.seam(EAR, SESSION, CLAUDE), "abandoned");
    assert.match(state(h).swap?.why ?? "", /no longer listed as proved/u);
    untouched(h);
  },
);

test("config: provedVersions, resumeMs and heldPollMs are checked", () => {
  const root = mkdtempSync(join(tmpdir(), "account-swap-cfg-"));
  try {
    const ear = (swap: Record<string, unknown>) => ({
      target: "claude-channel",
      dms: true,
      attachCanary: false,
      channels: { [CHANNEL]: { mode: "mentions" } },
      quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: root },
      accountFlip: { swap },
    });
    assert.throws(
      () =>
        testConfig({ ears: { scribe: ear({ provedVersions: ["latest"] }) } }),
      /provedVersions must be a list of Claude Code versions/u,
    );
    assert.throws(
      () =>
        testConfig({ ears: { scribe: ear({ provedVersions: "2.1.316" }) } }),
      /provedVersions must be a list/u,
    );
    assert.throws(
      () => testConfig({ ears: { scribe: ear({ resumeMs: 5 }) } }),
      /resumeMs must be whole milliseconds/u,
    );
    assert.throws(
      () => testConfig({ ears: { scribe: ear({ heldPollMs: 1_000 }) } }),
      /heldPollMs must be whole milliseconds/u,
    );
    assert.equal(
      testConfig({ ears: { scribe: ear({}) } }).ears.scribe?.accountFlip.swap
        .heldPollMs,
      60_000,
      "a minute by default",
    );
    const ok = testConfig({
      ears: {
        scribe: ear({
          provedVersions: ["2.1.316", "2.1.316"],
          resumeMs: 600_000,
          heldPollMs: 120_000,
        }),
      },
    }).ears.scribe?.accountFlip.swap;
    assert.deepEqual(ok?.provedVersions, ["2.1.316"]);
    assert.equal(ok?.resumeMs, 600_000);
    assert.equal(ok?.heldPollMs, 120_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claudeVersionOf: a pid that can't be read is undefined, never a throw", () => {
  assert.equal(claudeVersionOf(2 ** 30), undefined);
});

// ---- a daemon restart in each new phase ------------------------------------------------------

withSeat(
  "restart while relabelling (its temp written): the leftover removed by identity, the relabel redone",
  async (h) => {
    await written(h);
    h.r.hooks.afterWrite = (path) => {
      if (path === relabelTemp(h.s)) h.r.dead = true;
    };
    await h.swap.resume(EAR);
    assert.equal(phase(h), "relabelling");
    assert.ok(state(h).swap?.relabelTemp, "its identity was recorded first");
    assert.ok(existsSync(relabelTemp(h.s)));
    h.r.hooks = {};
    const after = h.restart();
    comeback(h, { swap: () => after });
    assert.equal(await after.recover(EAR), "verified");
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(state(h).swap?.relabel, "removed");
  },
);

withSeat(
  "restart while resuming (the hold released): the wait carries on to its recorded bound",
  async (h) => {
    await written(h);
    let polls = 0;
    let diedAt = 0;
    h.world.onSleep = () => {
      if (++polls === 1) {
        h.r.dead = true;
        diedAt = h.clock.now();
      }
    };
    await h.swap.resume(EAR);
    assert.equal(phase(h), "resuming");
    const by = state(h).swap?.resumeBy;
    assert.equal(typeof by, "number");
    h.r.dead = false;
    // The dead daemon's own loop ran on in memory; the world's time is when it died.
    h.clock.value = diedAt;
    const after = h.restart();
    comeback(h, { swap: () => after });
    assert.equal(await after.recover(EAR), "verified");
    assert.equal(state(h).swap?.resumeBy, by);
  },
);

withSeat(
  "restart while resuming: the pinned session back but its SessionStart unheard: abandoned, never rolled back",
  async (h) => {
    await written(h);
    let polls = 0;
    let diedAt = 0;
    h.world.onSleep = () => {
      if (++polls === 1) {
        h.r.dead = true;
        diedAt = h.clock.now();
      }
    };
    await h.swap.resume(EAR);
    assert.equal(phase(h), "resuming");
    h.r.dead = false;
    h.clock.value = diedAt;
    const after = h.restart();
    // Came back while the daemon was down: attached, but no SessionStart reached it.
    comeback(h, { session: null });
    assert.equal(await after.recover(EAR), "abandoned");
    assert.match(
      state(h).swap?.why ?? "",
      /SessionStart with its Claude Code's pid was not heard/u,
    );
    assert.equal(liveText(h.s), target());
  },
);

withSeat(
  "restart while verifying: verified again from the files",
  async (h) => {
    await written(h);
    const fetch = h.deps.fetch;
    let diedAt = 0;
    h.deps.fetch = async (url, init) => {
      if (!h.r.dead) diedAt = h.clock.now();
      h.r.dead = true;
      return await fetch(url, init);
    };
    comeback(h);
    await h.swap.resume(EAR);
    assert.equal(phase(h), "verifying");
    h.r.dead = false;
    h.deps.fetch = fetch;
    // Restarted within the bound (the dead daemon's own loop ran its clock on in memory).
    h.clock.value = diedAt;
    assert.equal(await h.restart().recover(EAR), "verified");
    assert.equal(state(h).swap?.resumedPid, NEW_CLAUDE);
  },
);

withSeat(
  "restart while a rollback is due: tried again; it runs once no Claude Code does",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(await h.restart().recover(EAR), "rollback_due");
    resumedExits(h);
    assert.equal(await h.restart().recover(EAR), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "resume: only after written; one at a time; an unreadable state refuses",
  async (h) => {
    assert.equal(await h.swap.resume(EAR), "none");
    await arm(h);
    assert.equal(await h.swap.resume(EAR), "none", "armed is not written");
    h.store.set(EAR, "{");
    const x = h.restart();
    assert.equal(await x.resume(EAR), "unreadable");
    assert.equal(x.liveTrusted(EAR), false);
  },
);

// ---- fix round 1: a proof is bound to the bytes it was read from, and custody is re-read after
// every await -----------------------------------------------------------------------------------

/** A token of the outgoing account, as if something wrote it into the seat's live file. */
const STRANGER = creds(DUMMY.writeBack, DUMMY.liveRefresh);

/** The seat's live file rewritten in place (a new generation: size and mtime move). */
function rewriteLive(h: Rig, text: string): void {
  plant(h.s.live, text);
}

/** Runs `inject` once, while the first fetch to `which` is pending, before it answers. */
function duringFetch(
  h: Rig,
  which: "profile" | "usage",
  inject: () => void,
): { fired: () => boolean } {
  const fetch = h.deps.fetch;
  let fired = false;
  h.deps.fetch = async (url, init) => {
    const answer = fetch(url, init);
    if (!fired && url.endsWith(`/api/oauth/${which}`)) {
      fired = true;
      // Another event lands while the request is out: after it was sent, before its answer.
      await Promise.resolve();
      inject();
    }
    return await answer;
  };
  return { fired: () => fired };
}

withSeat(
  "fix 1: the live token changes after a profile match and the new one is another account's: never verified",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.writeBack, UUIDS.main);
    let verifyPolls = 0;
    comeback(h, {
      busy: true,
      relabel: false,
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          // The first verify poll matched spare's token; now main's is live, and the label
          // reads spare: a cached proof would call this verified.
          if (++verifyPolls === 2) {
            rewriteLive(h, STRANGER);
            plant(claudeJsonPath(h.s), stampedJson(UUIDS.spare));
          }
        };
      },
    });
    const ended = await h.swap.resume(EAR);
    assert.notEqual(ended, "verified");
    assert.equal(ended, "rollback_due");
    assert.match(state(h).swap?.why ?? "", /profile names another account/u);
    assert.ok(!h.said.some((line) => /moved to account spare;/u.test(line)));
  },
);

withSeat(
  "fix 1: a refresh to another token of the same account re-reads both proofs and then verifies",
  async (h) => {
    await written(h);
    const refreshed = "dummy-swap-spare-refreshed-access";
    h.world.profiles.set(refreshed, UUIDS.spare);
    let verifyPolls = 0;
    comeback(h, {
      relabel: false,
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          if (++verifyPolls === 2) {
            rewriteLive(h, creds(refreshed, DUMMY.spareRefresh));
            plant(claudeJsonPath(h.s), stampedJson(UUIDS.spare));
          }
        };
      },
    });
    assert.equal(await h.swap.resume(EAR), "verified");
    const profiles = h.world.requests.filter((r) => r.url.endsWith("/profile"));
    const usages = h.world.requests.filter((r) => r.url.endsWith("/usage"));
    assert.equal(profiles.length, 2, "(a) re-read from the new bytes");
    assert.equal(usages.length, 2, "(c) re-read from the new bytes");
    assert.ok(!capturesOf(h).includes(refreshed));
  },
);

for (const [name, which, inject, why] of [
  [
    "another session's SessionStart, during the profile request",
    "profile",
    (h: Rig) => h.swap.sessionStart(EAR, OTHER_SESSION, 8001),
    /^a SessionStart came for another session \(bbbbbbbb\), not the pinned one$/u,
  ],
  [
    "the pinned session started again from another Claude Code, during the profile request",
    "profile",
    (h: Rig) => h.swap.sessionStart(EAR, SESSION, 8002),
    /pinned session started again from another Claude Code/u,
  ],
  [
    "a new writer on the seat's dir, during the usage request",
    "usage",
    (h: Rig) => h.procs.table.set(STRAY, h.s.dir),
    /^a second process on the seat's dir: /u,
  ],
  [
    "the holder shim gone, during the usage request",
    "usage",
    (h: Rig) => {
      h.world.attached = false;
    },
    /let go of the ear/u,
  ],
] as Array<[string, "profile" | "usage", (h: Rig) => void, RegExp]>) {
  withSeat(`fix 2: ${name}: abandoned, never verified`, async (h) => {
    await written(h);
    const trap = duringFetch(h, which, () => inject(h));
    comeback(h);
    const ended = await h.swap.resume(EAR);
    assert.ok(trap.fired(), "the event landed while the request was out");
    assert.equal(ended, "abandoned");
    assert.match(state(h).swap?.why ?? "", why);
    assert.equal(liveText(h.s), target(), "nothing written");
    assert.equal(h.said.length, 1);
    assert.match(h.said[0] ?? "", /abandoned after the write/u);
  });
}

withSeat(
  "fix 2: the live file replaced by another account's during the usage request: the stale proofs dropped, rollback",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.writeBack, UUIDS.main);
    const trap = duringFetch(h, "usage", () => rewriteLive(h, STRANGER));
    comeback(h, { busy: true });
    const ended = await h.swap.resume(EAR);
    assert.ok(trap.fired());
    assert.equal(ended, "rollback_due");
    assert.match(state(h).swap?.why ?? "", /profile names another account/u);
  },
);

withSeat(
  "fix 2: an answer to a request whose bytes changed under it is not acted on (a mismatch read from old bytes)",
  async (h) => {
    await written(h);
    // The swap's own target bytes answer mismatch while out; by the answer, spare's refreshed
    // token is live. The mismatch was about bytes no longer there: no rollback for it.
    const refreshed = "dummy-swap-spare-refreshed-access";
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    h.world.profiles.set(refreshed, UUIDS.spare);
    const trap = duringFetch(h, "profile", () =>
      rewriteLive(h, creds(refreshed, DUMMY.spareRefresh)),
    );
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.ok(trap.fired());
  },
);

withSeat(
  "fix 3: the rez hold dir replaced while rez is asked about the retaken hold: no restore, it waits",
  async (h) => {
    await written(h);
    let trapped = false;
    h.world.onSleep = () => {
      // Once the resume released the hold and the seat stayed down, the next rez answer is
      // the retake's: during it, the hold dir is swapped for another one.
      if (trapped || existsSync(h.s.hold) || h.world.rezAnswer) return;
      h.world.rezAnswer = (plain) => {
        if (!trapped && existsSync(h.s.hold)) {
          trapped = true;
          renameSync(h.s.holdDir, `${h.s.holdDir}.moved`);
          mkdirSync(h.s.holdDir, { mode: 0o700 });
          return "held";
        }
        return rezHeld(plain) ? "held" : "not-held";
      };
    };
    const ended = await h.swap.resume(EAR);
    assert.ok(trapped, "the retake's rez answer was the trap");
    assert.equal(ended, "rollback_due");
    assert.equal(
      liveText(h.s),
      target(),
      "nothing restored under a hold rez can't see",
    );
    assert.ok(
      h.logs.some(
        (line) =>
          line.includes("account_swap.rollback_waits") &&
          line.includes("changed since arm"),
      ),
    );
  },
);

// ---- fix round 1, 🌿 on #185: a hold not the swap's parks the resume; the rollback hold ------

/** A foreign `.d` entry: another tool's hold in the seat's rez hold dir. */
const foreignHold = (s: Seat) => join(s.holdDir, "another-tool");

for (const [name, hold, unhold] of [
  [
    "a person's plain hold file",
    (s: Seat) => plant(s.plainHold, "held by a person\n"),
    (s: Seat) => rmSync(s.plainHold),
  ],
  [
    "another tool's entry in the hold dir",
    (s: Seat) => plant(foreignHold(s), "held by another tool\n"),
    (s: Seat) => rmSync(foreignHold(s)),
  ],
] as Array<[string, (s: Seat) => void, (s: Seat) => void]>) {
  withSeat(
    `rez hold: ${name} keeps the seat down after the release: parked, never rolled back or barred`,
    async (h) => {
      await written(h);
      hold(h.s);
      comeback(h);
      // 🌿's rig on #185: before the fix this rolled back and barred spare.
      assert.equal(await h.swap.resume(EAR), "held_elsewhere");
      assert.equal(state(h).swap?.rezAfter, "held");
      assert.equal(state(h).swap?.resumeBy, null, "no resume clock while held");
      assert.deepEqual(state(h).ineligible, [], "the target is not barred");
      assert.equal(liveText(h.s), target(), "nothing restored");
      assert.equal(existsSync(h.s.hold), false, "the swap's own hold is gone");
      assert.equal(h.said.length, 1);
      assert.match(
        h.said[0] ?? "",
        /^account swap for scribe to spare is written, but the seat's rez reads it as held by a hold not the swap's/u,
      );
      // Hours held: polls and a restart re-ask, say nothing more, count nothing.
      h.clock.advance(3 * 60 * 60_000);
      assert.equal(await h.swap.resume(EAR), "held_elsewhere");
      assert.equal(await h.restart().recover(EAR), "held_elsewhere");
      assert.equal(h.said.length, 1);
      assert.deepEqual(state(h).ineligible, []);
      // Lifted: seen at the next parked ask (a minute on), then the resume bound starts and the
      // seat comes back.
      unhold(h.s);
      assert.equal(await h.swap.resume(EAR), "held_elsewhere");
      h.clock.advance(60_000);
      assert.equal(await h.swap.resume(EAR), "verified");
      assert.equal(liveText(h.s), target());
      assert.equal(h.said.length, 2);
      assert.match(h.said[1] ?? "", /^scribe moved to account spare;/u);
    },
  );
}

withSeat(
  "rez hold: an answer rez can't give counts as held (fail-closed): parked",
  async (h) => {
    await written(h);
    let released = false;
    h.world.rezAnswer = (plain) =>
      released || !existsSync(h.s.hold)
        ? ((released = true), { unsupported: "exit 2" })
        : rezHeld(plain)
          ? "held"
          : "not-held";
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    assert.equal(state(h).swap?.rezAfter, "unknown");
    assert.deepEqual(state(h).ineligible, []);
    assert.equal(liveText(h.s), target());
  },
);

withSeat(
  "rez hold: a hold set by someone while the resume waits parks it at the bound, never a rollback",
  async (h) => {
    await written(h);
    let polls = 0;
    comeback(h, { never: true });
    const prior = h.world.onSleep;
    h.world.onSleep = () => {
      prior?.();
      if (++polls === 3) plant(h.s.plainHold, "held by a person\n");
    };
    assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    assert.deepEqual(state(h).ineligible, []);
    assert.equal(liveText(h.s), target());
    assert.equal(state(h).swap?.resumeBy, null);
  },
);

withSeat(
  "rollback: a hold not the swap's at restore time: nothing restored, it waits",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    resumedExits(h);
    plant(h.s.plainHold, "held by a person\n");
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(liveText(h.s), target(), "never written under someone's hold");
    assert.ok(existsSync(h.s.hold), "the swap's own hold kept");
    rmSync(h.s.plainHold);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "rollback: while the seat runs, the hold is made once and kept, rez not asked again within the minute; held through the restore",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    const made = () =>
      h.r.events.filter(
        (e) =>
          e.op === "open" &&
          e.path === h.s.hold &&
          e.flags !== undefined &&
          (e.flags & fsConstants.O_CREAT) !== 0,
      ).length;
    const before = { made: made(), asks: h.world.rezPolls };
    for (let i = 0; i < 5; i += 1) {
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    }
    assert.equal(made(), before.made, "no hold file made per poll");
    assert.equal(
      h.world.rezPolls,
      before.asks,
      "no rez reader spawned per poll within the minute",
    );
    resumedExits(h);
    const holdAtRename: boolean[] = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) holdAtRename.push(existsSync(h.s.hold));
    };
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(holdAtRename, [true]);
    assert.equal(
      h.world.rezPolls,
      before.asks + 2,
      "asked at once before the write, and after the release",
    );
    assert.equal(
      h.r.events.filter(
        (e) =>
          e.op === "open" &&
          e.path === h.s.hold &&
          e.flags !== undefined &&
          (e.flags & fsConstants.O_CREAT) !== 0,
      ).length,
      2,
      "made twice in all: once for the stop, once for the restore",
    );
  },
);

withSeat(
  "rollback: a hold dir replaced since arm refuses the retake (the arm pin, not a fresh one)",
  async (h) => {
    await written(h);
    comeback(h, {
      never: true,
      then: () => undefined,
    });
    // After the swap released its own hold and before the retake, the dir is swapped.
    let swapped = false;
    const prior = h.world.onSleep;
    h.world.onSleep = () => {
      prior?.();
      if (!swapped && !existsSync(h.s.hold)) {
        swapped = true;
        renameSync(h.s.holdDir, `${h.s.holdDir}.moved`);
        mkdirSync(h.s.holdDir, { mode: 0o700 });
      }
    };
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(liveText(h.s), target(), "nothing restored");
    assert.ok(
      h.logs.some(
        (line) =>
          line.includes("account_swap.rollback_waits") &&
          line.includes("changed since arm"),
      ),
    );
  },
);

withSeat(
  "rollback: after a restart the retake still checks the arm pin (kept in state)",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    resumedExits(h);
    renameSync(h.s.holdDir, `${h.s.holdDir}.moved`);
    mkdirSync(h.s.holdDir, { mode: 0o700 });
    assert.equal(await h.restart().recover(EAR), "rollback_due");
    assert.equal(liveText(h.s), target());
  },
);

// ---- fix round 1, 🌫 on #185 (c)-(f), and his (a) repro as given -------------------------------

withSeat(
  "🌫 (a): profile matched, usage 500, another account's token written between polls, then usage ok: never verified",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.writeBack, UUIDS.main);
    h.world.usageStatus = 500;
    let verifyPolls = 0;
    comeback(h, {
      busy: true,
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          if (++verifyPolls === 2) {
            rewriteLive(h, STRANGER);
            h.world.usageStatus = 200;
          }
        };
      },
    });
    const ended = await h.swap.resume(EAR);
    assert.notEqual(ended, "verified");
    assert.equal(ended, "rollback_due");
    assert.equal(
      h.world.requests.filter((r) => r.url.endsWith("/profile")).length,
      2,
      "the new token's identity was read, not assumed",
    );
  },
);

/** rollback_due with spare relabelled into .claude.json, then the resumed seat stops. */
async function dueThenStopped(h: Rig): Promise<void> {
  await written(h);
  h.world.profiles.set(DUMMY.spare, UUIDS.main);
  comeback(h, { busy: true });
  assert.equal(await h.swap.resume(EAR), "rollback_due");
  assert.equal(readJson(h.s).oauthAccount.accountUuid, UUIDS.spare);
  resumedExits(h);
}

withSeat(
  "🌫 (c): a crash right after the reverse credentials rename: recover finishes the reverse relabel and keeps the label untrusted",
  async (h) => {
    await dueThenStopped(h);
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live) h.r.dead = true;
    };
    await h.swap.rollback(EAR, "retry");
    assert.equal(phase(h), "rolling_back");
    h.r.hooks = {};
    h.r.dead = false;
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
      "the target's fresh stamp is gone, so main's session relabels",
    );
    assert.equal(state(h).expect, UUIDS.main);
    assert.equal(
      after.liveTrusted(EAR),
      false,
      ".claude.json still names spare",
    );
    assert.equal(existsSync(relabelTemp(h.s)), false);
  },
);

withSeat(
  "🌫 (c): a crash after the reverse relabel's temp is written: recover removes it by identity and relabels",
  async (h) => {
    await dueThenStopped(h);
    h.r.hooks.afterWrite = (path) => {
      if (path === relabelTemp(h.s)) h.r.dead = true;
    };
    await h.swap.rollback(EAR, "retry");
    assert.equal(phase(h), "rolling_back");
    assert.ok(existsSync(relabelTemp(h.s)));
    h.r.hooks = {};
    h.r.dead = false;
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
    assert.equal(after.liveTrusted(EAR), false);
  },
);

withSeat(
  "🌫 (d): a hold on record whose file is gone: taken again before the restore, never restored without it",
  async (h) => {
    await dueThenStopped(h);
    // The swap's own hold, kept through the stop wait, is still on record; its file is cleared.
    rmSync(h.s.hold);
    assert.ok(state(h).swap?.hold);
    const holdAtRename: boolean[] = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) holdAtRename.push(existsSync(h.s.hold));
    };
    assert.equal(await h.restart().recover(EAR), "rolled_back");
    assert.deepEqual(holdAtRename, [true]);
    assert.equal(existsSync(h.s.hold), false, "released after");
  },
);

withSeat(
  "🌫 (d): a hold on record whose file holds something else: refused before any credentials change",
  async (h) => {
    await dueThenStopped(h);
    assert.ok(state(h).swap?.hold);
    plant(h.s.hold, "someone else's\n");
    assert.equal(await h.restart().recover(EAR), "rollback_due");
    assert.equal(liveText(h.s), target(), "nothing restored");
    assert.equal(readFileSync(h.s.hold, "utf8"), "someone else's\n");
  },
);

withSeat(
  "🌫 (e): a rollback due with the label never relabelled: .claude.json is not trusted while it waits",
  async (h) => {
    await written(h);
    h.world.usage = {
      five_hour: { utilization: 100 },
      seven_day: { utilization: 20 },
    };
    comeback(h, { busy: true, relabel: false });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(readJson(h.s).oauthAccount.accountUuid, UUIDS.main);
    assert.equal(liveText(h.s), target());
    assert.equal(h.swap.liveTrusted(EAR), false);
    assert.equal(state(h).expect, UUIDS.spare);
  },
);

withSeat(
  "🌫 (f) A: past the persisted resume bound, a pinned SessionStart and attach that arrive late never verify",
  async (h) => {
    await written(h);
    let polls = 0;
    let diedAt = 0;
    h.world.onSleep = () => {
      if (++polls === 1) {
        h.r.dead = true;
        diedAt = h.clock.now();
      }
    };
    await h.swap.resume(EAR);
    assert.equal(phase(h), "resuming");
    const by = state(h).swap?.resumeBy as number;
    h.r.dead = false;
    h.clock.value = Math.max(diedAt, by + 60_000);
    const after = h.restart();
    comeback(h, { swap: () => after });
    h.world.onSleep?.();
    assert.equal(h.world.attached, true);
    const ended = await after.recover(EAR);
    assert.notEqual(ended, "verified");
    assert.equal(ended, "abandoned");
    assert.match(state(h).swap?.why ?? "", /only after the resume bound/u);
    assert.deepEqual(h.world.requests, [], "no verify read after the bound");
  },
);

withSeat(
  "🌫 (f) B: past the persisted verify bound with no proof, recover makes no new read and never verifies",
  async (h) => {
    await written(h);
    const fetch = h.deps.fetch;
    h.deps.fetch = async (url, init) => {
      h.r.dead = true;
      return await fetch(url, init);
    };
    comeback(h);
    await h.swap.resume(EAR);
    assert.equal(phase(h), "verifying");
    h.r.dead = false;
    h.deps.fetch = fetch;
    const by = state(h).swap?.verifyBy as number;
    h.clock.value = Math.max(h.clock.now(), by + 60_000);
    const asked = h.world.requests.length;
    const ended = await h.restart().recover(EAR);
    assert.notEqual(ended, "verified");
    assert.equal(ended, "unconfirmed");
    assert.equal(h.world.requests.length, asked, "no read after the bound");
  },
);

// ---- fix round 1, continued: the bound never counts held time; the pin's path; the label ------

withSeat(
  "rez hold: a hold set mid-wait parks at the next poll, not at the bound; lifted later, a fresh bound runs and the seat verifies",
  async (h) => {
    await written(h);
    comeback(h);
    const rezStarts = h.world.onSleep;
    let polls = 0;
    h.world.onSleep = () => {
      polls += 1;
      if (polls === 2) plant(h.s.plainHold, "held by a person\n");
      if (polls >= 2) rezStarts?.();
    };
    const start = h.clock.now();
    assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    assert.ok(
      h.clock.now() - start < 60_000,
      "parked at the next poll, not after waiting out the bound",
    );
    assert.equal(state(h).swap?.resumeBy, null);
    // Held well past where the first bound would have ended: none of it counts.
    h.clock.advance(16 * 60_000);
    rmSync(h.s.plainHold);
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.deepEqual(state(h).ineligible, []);
    assert.equal(liveText(h.s), target());
  },
);

withSeat(
  "rollback: the hold dir spelled differently in config since arm refuses the take (the canonical path pinned at arm)",
  async (h) => {
    await dueThenStopped(h);
    const moved = earConfig(h.s);
    moved.accountFlip.swap.rezHoldDir = join(h.s.root, "elsewhere.d");
    h.setConfig(moved);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(liveText(h.s), target(), "nothing restored");
    assert.equal(
      existsSync(join(h.s.root, "elsewhere.d", "frond-ear-swap.scribe")),
      false,
      "no hold taken where rez wasn't pinned",
    );
    // The swap's own hold, kept since the stop wait began, is not at the new spelling's name.
    assert.ok(
      h.logs.some(
        (line) =>
          line.includes("account_swap.rollback_waits") &&
          line.includes("not on record at its name in the hold dir"),
      ),
    );
  },
);

withSeat(
  "🌫 (e): a crash just before the reverse credentials rename: the target's login is still live, so the outgoing label is not trusted",
  async (h) => {
    await written(h);
    h.world.usage = {
      five_hour: { utilization: 100 },
      seven_day: { utilization: 20 },
    };
    comeback(h, { busy: true, relabel: false });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    resumedExits(h);
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) h.r.dead = true;
    };
    await h.swap.rollback(EAR, "retry");
    assert.equal(phase(h), "rolling_back");
    h.r.hooks = {};
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    assert.equal(liveText(h.s), target(), "the reverse rename never ran");
    assert.equal(readJson(h.s).oauthAccount.accountUuid, UUIDS.main);
    assert.equal(
      after.liveTrusted(EAR),
      false,
      ".claude.json names main while spare's login is live",
    );
  },
);

withSeat(
  "🌫 (c): a crash right after the reverse rename, and a Claude Code running at recover: the reverse relabel is not written under it; halted, untrusted",
  async (h) => {
    await dueThenStopped(h);
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live) h.r.dead = true;
    };
    await h.swap.rollback(EAR, "retry");
    assert.equal(phase(h), "rolling_back");
    h.r.hooks = {};
    const before = readFileSync(claudeJsonPath(h.s), "utf8");
    h.world.attached = true;
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), before);
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(after.liveTrusted(EAR), false);
    assert.equal(existsSync(h.s.hold), true, "the hold kept, for a person");
  },
);

// ---- fix round 2, 🌫 6202999113 and 🌿 6202949050 ----------------------------------------------

const usageCalls = (h: Rig) =>
  h.world.requests.filter((r) => r.url.endsWith("/usage")).length;

withSeat(
  "r2 (A): a usage 500 is not kept as an answer: the next poll asks again and verifies",
  async (h) => {
    await written(h);
    h.world.usageStatus = 500;
    comeback(h, {
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          h.world.usageStatus = 200;
        };
      },
    });
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.equal(usageCalls(h), 2, "the healthy second answer was asked for");
  },
);

withSeat(
  "r2 (A): every usage read refused (401): three in a row is the rollback trigger, nothing restored under the live seat",
  async (h) => {
    await written(h);
    h.world.usageStatus = 401;
    comeback(h, { busy: true });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(usageCalls(h), 3);
    assert.match(state(h).swap?.why ?? "", /refused \(HTTP 401\) 3 reads/u);
    assert.equal(liveText(h.s), target(), "the resumed seat still runs");
  },
);

withSeat(
  "r2 (A): the refusal count starts again on a new live generation (a refresh of the same account)",
  async (h) => {
    await written(h);
    h.world.usageStatus = 401;
    const refreshed = "dummy-swap-spare-refreshed-access";
    h.world.profiles.set(refreshed, UUIDS.spare);
    let verifyPolls = 0;
    comeback(h, {
      busy: true,
      then: () => {
        const prior = h.world.onSleep;
        h.world.onSleep = () => {
          prior?.();
          // Two refusals on spare's first token, then a refresh: a new generation.
          if (++verifyPolls === 2) {
            rewriteLive(h, creds(refreshed, DUMMY.spareRefresh));
          }
        };
      },
    });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(usageCalls(h), 5, "two on the old bytes, three on the new");
    assert.equal(
      h.world.requests.filter((r) => r.url.endsWith("/profile")).length,
      2,
      "the identity re-proved on the new bytes",
    );
  },
);

withSeat(
  "r2 (A): a 500 between refusals neither counts nor resets them",
  async (h) => {
    await written(h);
    const answers = [401, 401, 500, 401];
    h.world.usageStatus = answers[0] as number;
    comeback(h, {
      busy: true,
      then: () => {
        const prior = h.world.onSleep;
        let at = 0;
        h.world.onSleep = () => {
          prior?.();
          at += 1;
          h.world.usageStatus =
            answers[Math.min(at, answers.length - 1)] ?? 401;
        };
      },
    });
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(usageCalls(h), 4);
  },
);

/** rolling_back persisted: the crash came right after the reverse credentials rename. */
async function crashAfterReverseRename(h: Rig): Promise<void> {
  await dueThenStopped(h);
  h.r.hooks.afterRename = (_from, to) => {
    if (to === h.s.live) h.r.dead = true;
  };
  await h.swap.rollback(EAR, "retry");
  assert.equal(phase(h), "rolling_back");
  h.r.hooks = {};
}

withSeat(
  "r2 (B): recover's reverse relabel under a foreign hold: halted with nothing written, the foreign hold intact, untrusted",
  async (h) => {
    await crashAfterReverseRename(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    plant(h.s.hold, "foreign owner\n");
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    assert.equal(
      readFileSync(claudeJsonPath(h.s), "utf8"),
      json,
      "no relabel written",
    );
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(readFileSync(h.s.hold, "utf8"), "foreign owner\n");
    assert.equal(after.liveTrusted(EAR), false);
  },
);

withSeat(
  "r2 (B): recover's reverse relabel with a hold not the swap's in the plain file: halted, nothing written",
  async (h) => {
    await crashAfterReverseRename(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    // The swap's own file is gone; a person holds the seat.
    rmSync(h.s.hold);
    plant(h.s.plainHold, "held by a person\n");
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    assert.equal(existsSync(h.s.plainHold), true);
    assert.equal(after.liveTrusted(EAR), false);
  },
);

withSeat(
  "r2 (B): recover's reverse relabel runs only with the swap's own hold proven at the write",
  async (h) => {
    await crashAfterReverseRename(h);
    const asked = h.world.rezPolls;
    const atRelabel: Array<{ held: boolean; askedBefore: boolean }> = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === claudeJsonPath(h.s)) {
        atRelabel.push({
          held: rezHeld(h.s.plainHold) && existsSync(h.s.hold),
          askedBefore: h.world.rezPolls > asked,
        });
      }
    };
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.deepEqual(atRelabel, [{ held: true, askedBefore: true }]);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
  },
);

withSeat(
  "r2 (C): parked, rez is asked about once a minute, not on every poll",
  async (h) => {
    await written(h);
    plant(h.s.plainHold, "held by a person\n");
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    const parkedAt = h.world.rezPolls;
    for (let i = 0; i < 11; i += 1) {
      h.clock.advance(5_000);
      assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    }
    assert.equal(
      h.world.rezPolls,
      parkedAt,
      "nothing spawned within the minute",
    );
    h.clock.advance(5_000);
    assert.equal(await h.swap.resume(EAR), "held_elsewhere");
    assert.equal(h.world.rezPolls, parkedAt + 1, "asked once at the minute");
    // A restart's recover asks at once.
    assert.equal(await h.restart().recover(EAR), "held_elsewhere");
    assert.equal(h.world.rezPolls, parkedAt + 2);
  },
);

// ---- fix round 3, 🌫 6203057940: only below-trigger usage is kept as proof ----------------------

/** The seat's config with `accountFlip.on` set. */
function onLevel(h: Rig, on: "near" | "exhausted"): void {
  const config = earConfig(h.s);
  config.accountFlip.on = on;
  h.setConfig(config);
}

const NEAR_USAGE = {
  five_hour: { utilization: 95 },
  seven_day: { utilization: 95 },
};
const HEALTHY_USAGE = {
  five_hour: { utilization: 10 },
  seven_day: { utilization: 20 },
};

/** Usage answers `first`, then `rest` from the first verify sleep on. */
function usageThen(h: Rig, first: unknown, rest: unknown, busy = false): void {
  h.world.usage = first;
  comeback(h, {
    busy,
    then: () => {
      const prior = h.world.onSleep;
      h.world.onSleep = () => {
        prior?.();
        h.world.usage = rest;
      };
    },
  });
}

withSeat(
  "r3: on near, a first usage reading of near is not kept: the next, healthy one is asked for and verifies",
  async (h) => {
    onLevel(h, "near");
    await written(h);
    usageThen(h, NEAR_USAGE, HEALTHY_USAGE);
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.equal(usageCalls(h), 2);
  },
);

withSeat(
  "r3: on near, a reading that stays near is asked again each poll and never verifies",
  async (h) => {
    onLevel(h, "near");
    await written(h);
    usageThen(h, NEAR_USAGE, NEAR_USAGE);
    assert.equal(await h.swap.resume(EAR), "unconfirmed");
    assert.ok(usageCalls(h) > 2, "asked again within the bound");
    assert.ok(!h.said.some((line) => /moved to account spare;/u.test(line)));
  },
);

withSeat(
  "r3 control: on exhausted, a near reading is below the trigger: kept, verified on one request",
  async (h) => {
    onLevel(h, "exhausted");
    await written(h);
    usageThen(h, NEAR_USAGE, HEALTHY_USAGE);
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.equal(usageCalls(h), 1);
  },
);

withSeat(
  "r3 control: on near, a healthy first reading verifies on one request",
  async (h) => {
    onLevel(h, "near");
    await written(h);
    usageThen(h, HEALTHY_USAGE, HEALTHY_USAGE);
    assert.equal(await h.swap.resume(EAR), "verified");
    assert.equal(usageCalls(h), 1);
  },
);

withSeat(
  "r3 control: on near, an exhausted reading is still the rollback trigger at once",
  async (h) => {
    onLevel(h, "near");
    await written(h);
    usageThen(
      h,
      { five_hour: { utilization: 100 }, seven_day: { utilization: 20 } },
      HEALTHY_USAGE,
      true,
    );
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(usageCalls(h), 1);
    assert.match(state(h).swap?.why ?? "", /reads exhausted after the swap/u);
  },
);

// ---- stop at the seam, for a rollback (#181, open question 1 on #185) ---------------------------
//
// A due rollback whose resumed Claude Code still runs: the swap's own rez hold is taken (or
// proven) first and kept through the wait, the stop and the restore, so rez can't relaunch the
// seat between polls; the resumed Claude Code is stopped at an idle seam by the forward stop's
// own steps; no seam within the bound halts for a person, the hold kept, nothing written.

/** A Claude Code rez's timer would start on the seat's dir (the pinned session, relaunched). */
const RELAUNCHED = 6501;

/**
 * One tick of rez's timer, faked: when rez reads the seat as not held and no Claude Code runs
 * for it, rez relaunches it. True when it did.
 */
function rezTick(h: Rig): boolean {
  if (rezHeld(h.s.plainHold) || h.world.attached) return false;
  if (h.procs.alive(NEW_CLAUDE) || h.procs.alive(RELAUNCHED)) return false;
  h.procs.table.set(RELAUNCHED, h.s.dir);
  h.world.chain = [NEW_SH, RELAUNCHED, NEW_PANE, TMUX];
  h.world.holder = SESSION;
  h.world.attached = true;
  return true;
}

/**
 * Written, the pinned session back (relabelled to spare), then its profile names another
 * account: a §5 trigger while the resumed Claude Code runs, its pane reading `capture`.
 */
async function dueWhileRunning(
  h: Rig,
  capture: string = BUSY,
): Promise<string> {
  await written(h);
  h.world.profiles.set(DUMMY.spare, UUIDS.main);
  comeback(h, { then: () => (h.world.capture = capture) });
  return await h.swap.resume(EAR);
}

const creates = (h: Rig) =>
  h.r.events.filter(
    (e) =>
      e.op === "open" &&
      e.path === h.s.hold &&
      e.flags !== undefined &&
      (e.flags & fsConstants.O_CREAT) !== 0,
  ).length;

withSeat(
  "seam stop (a): the swap's own hold is taken before the stop wait, so rez can't relaunch the seat between polls",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    assert.ok(
      existsSync(h.s.hold),
      "the swap's own hold is taken at once and kept while it waits",
    );
    assert.deepEqual(h.procs.terms, [CLAUDE], "a busy seat is not signalled");
    // Between two polls the person stops the resumed Claude Code, and rez's timer runs.
    resumedExits(h);
    assert.equal(rezTick(h), false, "rez reads the seat as held: no relaunch");
    const holdAtRename: boolean[] = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) holdAtRename.push(existsSync(h.s.hold));
    };
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(h.procs.alive(RELAUNCHED), false);
    assert.deepEqual(holdAtRename, [true], "held through the restore");
    assert.equal(liveText(h.s), h.s.liveBytes, "the outgoing login is back");
    assert.equal(existsSync(h.s.hold), false, "released after the restore");
    assert.equal(
      creates(h),
      2,
      "made once for the stop, once for the rollback",
    );
    assert.equal(rezTick(h), true, "rez relaunches it only after the release");
  },
);

withSeat(
  "seam stop (b): a due rollback with the resumed Claude Code running stops it at an idle seam, then restores",
  async (h) => {
    const atTmux: Array<{ held: boolean; delivery: boolean | undefined }> = [];
    const atTerm: Array<{ held: boolean; reads: number }> = [];
    const asksAtTerm: number[] = [];
    let due = false;
    h.world.onTmux = (argv) => {
      if (due) {
        atTmux.push({
          held: existsSync(h.s.hold) && rezHeld(h.s.plainHold),
          delivery: h.typing.at(-1),
        });
      }
      void argv;
    };
    const prior = h.procs.onTerm;
    h.procs.onTerm = (pid) => {
      if (pid === NEW_CLAUDE) {
        atTerm.push({ held: existsSync(h.s.hold), reads: atTmux.length });
        asksAtTerm.push(h.world.rezPolls);
      }
      prior?.(pid);
    };
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, { then: () => (due = true) });
    const asksAtRename: number[] = [];
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) asksAtRename.push(h.world.rezPolls);
    };
    assert.equal(await h.swap.resume(EAR), "rolled_back");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    assert.equal(atTerm.length, 1);
    assert.equal(atTerm[0]?.held, true, "SIGTERM under the swap's own hold");
    // The pane resolved, read idle, then resolved and read idle again (the commit point).
    assert.equal(atTerm[0]?.reads, 4);
    assert.ok(atTmux.every((one) => one.held && one.delivery === true));
    assert.ok(
      h.world.tmuxCalls.some(
        (argv) => argv.includes("capture-pane") && argv.includes("%8"),
      ),
      "the resumed seat's own pane was read",
    );
    assert.ok(
      (asksAtRename[0] ?? 0) > (asksAtTerm[0] ?? 0),
      "rez asked again after the stop, before the write",
    );
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(existsSync(h.s.hold), false);
    assert.deepEqual(state(h).ineligible, ["spare"]);
    assert.equal(state(h).expect, UUIDS.main);
    assert.equal(h.typing.at(-1), false, "delivery let go after");
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe rolled back to main: the live login is not account spare's/u,
    );
    leaksNothing(h);
  },
);

withSeat(
  "seam stop (c): no idle seam within the bound: halted for a person, the hold kept, nothing written",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    const started = h.clock.now();
    let ended = "rollback_due";
    while (ended === "rollback_due" && h.clock.now() - started < 31 * 60_000) {
      h.clock.advance(5_000);
      ended = await h.swap.rollback(EAR, "retry");
    }
    assert.equal(ended, "halted");
    assert.ok(
      h.clock.now() - started >= 30 * 60_000 - 5_000,
      "halted at the bound, not before",
    );
    assert.deepEqual(h.procs.terms, [CLAUDE], "never signalled");
    assert.equal(liveText(h.s), target(), "nothing restored");
    assert.deepEqual(
      backups(h.s).filter((n) => n.includes(".failed.")),
      [],
    );
    assert.match(
      readFileSync(h.s.hold, "utf8"),
      /^frond-ear account swap [0-9a-f]{16}\n$/u,
      "the hold kept",
    );
    assert.equal(rezTick(h), false);
    assert.equal(h.said.length, 2);
    assert.match(
      h.said[1] ?? "",
      /^account swap for scribe halted: retry; the rollback's recorded bound passed while it waited \(no idle seam to stop the seat at: the pane is busy \(a turn or hook is running\)\)\. Nothing was written; whatever runs for the seat is left as it is, and the swap's own rez hold is kept, so rez does not relaunch the seat; left for a person$/u,
    );
    leaksNothing(h);
    // A restart never releases a halted swap's hold.
    assert.equal(await h.restart().recover(EAR), "halted");
    assert.ok(existsSync(h.s.hold));
  },
);

withSeat(
  "seam stop (d): a hold not the swap's makes it wait, said once: nothing taken, read or stopped; lifted, it stops and restores",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, {
      then: () => plant(h.s.plainHold, "held by a person\n"),
    });
    const reads = () =>
      h.world.tmuxCalls.filter((argv) => argv.includes("%8")).length;
    assert.equal(await h.swap.resume(EAR), "rollback_due");
    assert.equal(existsSync(h.s.hold), false, "the swap took no hold");
    assert.equal(reads(), 0, "the pane was not read");
    assert.deepEqual(h.procs.terms, [CLAUDE], "not stopped");
    assert.equal(liveText(h.s), target());
    assert.equal(h.said.length, 1);
    assert.match(
      h.said[0] ?? "",
      /^account swap for scribe must roll back to main: .*It waits, nothing written: a hold not the swap's keeps the seat down/u,
    );
    // Lifted: rez is asked again only at the minute, then the hold is taken and the seat stopped.
    rmSync(h.s.plainHold);
    const asks = h.world.rezPolls;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(h.world.rezPolls, asks, "not asked within the minute");
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(h.said.length, 2, "the wait was said once");
  },
);

withSeat(
  "seam stop (e): a restart re-proves the swap's own hold before anything: retaken before the pane is read",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    assert.ok(existsSync(h.s.hold));
    // The daemon restarts; meanwhile the swap's own hold file is cleared.
    rmSync(h.s.hold);
    const after = h.restart();
    h.world.capture = IDLE_BOX;
    const asks = h.world.rezPolls;
    const atFirstRead: Array<{ held: boolean; asked: number }> = [];
    h.world.onTmux = () => {
      if (atFirstRead.length === 0) {
        atFirstRead.push({
          held: existsSync(h.s.hold),
          asked: h.world.rezPolls - asks,
        });
      }
    };
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.deepEqual(atFirstRead, [{ held: true, asked: 2 }]);
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "seam stop (e): a restart finding the swap's hold name holding something else: no pane read, no stop, nothing written",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    assert.ok(existsSync(h.s.hold));
    plant(h.s.hold, "someone else's\n");
    const after = h.restart();
    h.world.capture = IDLE_BOX;
    const calls = h.world.tmuxCalls.length;
    assert.equal(await after.recover(EAR), "rollback_due");
    assert.equal(h.world.tmuxCalls.length, calls, "the pane was not read");
    assert.deepEqual(h.procs.terms, [CLAUDE]);
    assert.equal(liveText(h.s), target());
    assert.equal(readFileSync(h.s.hold, "utf8"), "someone else's\n");
  },
);

withSeat(
  "seam stop (f): during the stop wait rez is asked once a minute, not on every 5 s poll; the hold is still checked on every poll",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    const asks = h.world.rezPolls;
    const made = creates(h);
    for (let i = 0; i < 120; i += 1) {
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    }
    assert.equal(
      h.world.rezPolls - asks,
      10,
      "ten minutes of polls: rez asked once a minute",
    );
    assert.equal(creates(h), made, "the hold file is made once, not per poll");
    // A poll inside the minute (no rez answer due) still reads the hold itself: replaced, the
    // seat is not stopped even at an idle seam.
    plant(h.s.hold, "someone else's\n");
    h.world.capture = IDLE_BOX;
    const before = h.world.rezPolls;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(h.world.rezPolls, before, "rez not asked inside the minute");
    assert.deepEqual(h.procs.terms, [CLAUDE], "not stopped");
    assert.equal(liveText(h.s), target());
  },
);

withSeat(
  "seam stop: the resumed Claude Code runs a version the swap was not proved on: halted at once, the hold kept, never signalled",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    comeback(h, {
      then: () => {
        // Recorded at its SessionStart as proved; the pid now runs another version.
        h.world.version = "2.1.999";
      },
    });
    assert.equal(await h.swap.resume(EAR), "halted");
    assert.match(
      state(h).swap?.why ?? "",
      /not a version the swap was proved on, so it is not stopped$/u,
    );
    assert.deepEqual(h.procs.terms, [CLAUDE]);
    assert.ok(existsSync(h.s.hold), "the hold kept");
    assert.equal(liveText(h.s), target(), "nothing written");
  },
);

withSeat(
  "seam stop: the resumed Claude Code outlives SIGTERM: halted after stopMs, the hold kept, nothing written",
  async (h) => {
    await written(h);
    h.world.profiles.set(DUMMY.spare, UUIDS.main);
    h.procs.stubborn.add(NEW_CLAUDE);
    comeback(h);
    assert.equal(await h.swap.resume(EAR), "halted");
    assert.match(
      state(h).swap?.why ?? "",
      /the resumed Claude Code outlived SIGTERM by 30 s$/u,
    );
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE], "SIGTERM only, once");
    assert.ok(existsSync(h.s.hold), "the hold kept");
    assert.equal(liveText(h.s), target(), "nothing written");
    assert.match(
      h.said.at(-1) ?? "",
      /^account swap for scribe halted: .*Nothing was written; whatever runs for the seat is left as it is, and the swap's own rez hold is kept/u,
    );
  },
);

// ---- 🌿 on #186: a hold not the swap's means nothing is written, whenever it appears -----------
//
// With the swap's own hold set, rez reads the seat as held whatever else holds it, so only a
// direct look sees a person's hold. A person's account move: `touch $SEAT_REZ_DISABLED`, the
// session killed, a fresh `auth login` written. A due rollback must never write the old account
// back over that, nor relabel under it: parked, the swap's own hold kept, said once.

/** A person's fresh login, written by `auth login` during their account move. */
const PERSON_LOGIN = creds(
  "dummy-person-fresh-access",
  "dummy-person-fresh-refresh",
);

/** The swap's own hold, still its own (its nonce, at its name). */
const ownHoldKept = (h: Rig) =>
  assert.match(
    readFileSync(h.s.hold, "utf8"),
    /^frond-ear account swap [0-9a-f]{16}\n$/u,
    "the swap's own hold kept",
  );

const failedBackups = (h: Rig) =>
  backups(h.s).filter((n) => n.includes(".failed."));

withSeat(
  "#186 (1): a plain hold set after the swap took its own, then the seat stops: no credentials write, no relabel, rollback_due, the swap's hold kept",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    ownHoldKept(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    // A person starts an account move: the plain hold, while the seat sits at an idle seam.
    plant(h.s.plainHold, "account move in progress\n");
    h.world.capture = IDLE_BOX;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.deepEqual(h.procs.terms, [CLAUDE], "the swap does not stop it");
    // The person kills the session and logs in afresh; the seam has arrived (the seat stopped).
    resumedExits(h);
    plant(h.s.live, PERSON_LOGIN);
    for (let i = 0; i < 20; i += 1) {
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    }
    assert.equal(liveText(h.s), PERSON_LOGIN, "the person's login untouched");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), [], "nothing restored at all");
    assert.equal(tempThere(h.s), false);
    assert.equal(phase(h), "rollback_due");
    assert.equal(state(h).swap?.rolledBack, false);
    ownHoldKept(h);
    assert.equal(
      readFileSync(h.s.plainHold, "utf8"),
      "account move in progress\n",
    );
    const parks = h.said.filter((line) =>
      /but a hold not the swap's keeps the seat down \(the plain hold file\): nothing is stopped or written/u.test(
        line,
      ),
    );
    assert.equal(parks.length, 1, "said once");
    // Past the stop wait's bound: still parked, never halted (no bound runs while parked).
    h.clock.advance(SWAP_LIMITS.rollbackSeamMs);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    leaksNothing(h);
  },
);

withSeat(
  "#186 (2): a plain hold set between rez's answer and the write: the check right before the write parks it, nothing written",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    resumedExits(h);
    let planted = false;
    h.world.rezAnswer = (plain) => {
      // rez reads the swap's own hold as held; the person's hold lands right after it answers.
      const answer = rezHeld(plain) ? "held" : "not-held";
      if (!planted && existsSync(h.s.hold)) {
        planted = true;
        plant(h.s.plainHold, "held by a person\n");
      }
      return answer;
    };
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.ok(planted, "planted during rez's pre-write answer");
    assert.equal(liveText(h.s), target(), "no credentials write");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
    // (3) Lifted: the next poll restores.
    h.world.rezAnswer = undefined;
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
      "relabelled once lifted",
    );
    assert.equal(existsSync(h.s.hold), false, "released after the restore");
  },
);

withSeat(
  "#186 (2): a hold set inside the restore, right before the credentials rename: the temp removed, rollback_due, nothing on the seat written; lifted, restored",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    resumedExits(h);
    h.r.hooks.afterWrite = (path) => {
      if (
        path === join(h.s.dir, SWAP_TEMP_NAME) &&
        !existsSync(foreignHold(h.s))
      ) {
        plant(foreignHold(h.s), "held by another tool\n");
      }
    };
    const renames: string[] = [];
    h.r.hooks.afterRename = (_from, to) => renames.push(to);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.deepEqual(renames, [], "no rename at all");
    assert.equal(liveText(h.s), target());
    assert.equal(tempThere(h.s), false, "the temp removed by identity");
    assert.equal(state(h).swap?.rolledBack, false, "the rollback not spent");
    ownHoldKept(h);
    h.r.hooks = {};
    rmSync(foreignHold(h.s));
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "#186 (2): a plain hold set after the credentials rename, right before the reverse relabel: no relabel, parked in rolling_back; (3) lifted, the next poll relabels and finishes",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    resumedExits(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live) plant(h.s.plainHold, "held by a person\n");
    };
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolling_back");
    h.r.hooks = {};
    assert.equal(liveText(h.s), h.s.liveBytes, "the credentials were restored");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    ownHoldKept(h);
    assert.match(
      h.said.at(-1) ?? "",
      /^account swap for scribe restored main's login, but a hold not the swap's keeps the seat down \(the plain hold file\), so its \.claude\.json is not relabelled/u,
    );
    const said = h.said.length;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolling_back");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    assert.equal(h.said.length, said, "said once");
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
      "relabelled once lifted",
    );
    assert.equal(existsSync(h.s.hold), false);
    assert.match(
      h.said.at(-1) ?? "",
      /^account swap for scribe rolled back to main: retry\./u,
    );
  },
);

withSeat(
  "#186: a restart's recover of the reverse relabel, the swap's own hold proven, a plain hold standing: parked, nothing relabelled",
  async (h) => {
    await crashAfterReverseRename(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    ownHoldKept(h);
    plant(h.s.plainHold, "held by a person\n");
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolling_back");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    ownHoldKept(h);
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await after.rollback(EAR, "retry"), "rolled_back");
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
  },
);

// ---- #186, decided: lifting a person's hold never undoes their account move --------------------
//
// The park records the live credentials file's generation; once the hold is lifted, a different
// (or unreadable) generation halts for a person, the swap's own hold kept, nothing written.

const MOVED =
  /the seat's live login changed \(or can't be read\) while a hold not the swap's stood: a person or the running seat touched it/u;

withSeat(
  "#186 (a): 🌿's account move in full (plain hold after ours, kill, fresh login, hold lifted): halted, nothing written, the fresh login live",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    plant(h.s.plainHold, "account move in progress\n");
    resumedExits(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.match(
      state(h).swap?.parkGeneration ?? "",
      /^\d+:\d+:\d+:\d+$/u,
      "the park's generation recorded",
    );
    plant(h.s.live, PERSON_LOGIN);
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", MOVED);
    assert.equal(liveText(h.s), PERSON_LOGIN, "the fresh login's bytes live");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), [], "no .failed backup");
    assert.equal(tempThere(h.s), false);
    ownHoldKept(h);
    assert.equal(
      h.said.filter((line) => MOVED.test(line)).length,
      1,
      "said once",
    );
    // Later polls and a restart never write either.
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "none");
    assert.equal(await h.restart().recover(EAR), "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    ownHoldKept(h);
    leaksNothing(h);
  },
);

withSeat(
  "#186 (b): a plain hold planted and lifted with the live file untouched: the next poll restores",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    plant(h.s.plainHold, "held by a person\n");
    resumedExits(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(liveText(h.s), target());
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(state(h).swap?.parkGeneration, null, "the park cleared");
    assert.equal(existsSync(h.s.hold), false);
  },
);

withSeat(
  "#186 (c): the rolling_back park, the live file rewritten (same bytes, new generation) before the lift: halted, never relabelled",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    resumedExits(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    h.r.hooks.afterRename = (_from, to) => {
      if (to === h.s.live) plant(h.s.plainHold, "held by a person\n");
    };
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolling_back");
    h.r.hooks = {};
    // Rewritten under the person's hold: byte for byte the same, but not the file it parked on.
    const bytes = liveText(h.s);
    plant(h.s.live, bytes);
    utimesSync(h.s.live, new Date(NOW + 3_600_000), new Date(NOW + 3_600_000));
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", MOVED);
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(liveText(h.s), bytes);
    ownHoldKept(h);
    assert.match(
      h.said.at(-1) ?? "",
      /\.claude\.json is not relabelled, and the swap's own rez hold is kept/u,
    );
  },
);

withSeat(
  "#186 (d): a restart while parked keeps the recorded generation and halts on a changed one",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    plant(h.s.plainHold, "account move in progress\n");
    resumedExits(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    const recorded = state(h).swap?.parkGeneration ?? null;
    assert.match(recorded ?? "", /^\d+:\d+:\d+:\d+$/u);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rollback_due", "still parked");
    assert.equal(
      state(h).swap?.parkGeneration,
      recorded,
      "kept across the restart",
    );
    plant(h.s.live, PERSON_LOGIN);
    rmSync(h.s.plainHold);
    h.clock.advance(5_000);
    assert.equal(await after.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", MOVED);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

// ---- #186 review round 2 (🌿, at f71c4cf): R1 the bound first, R2 a hold that came first, R3 ---------

/** A due rollback in its stop wait (busy pane, the swap's own hold kept), then the pane idle. */
async function inStopWait(h: Rig): Promise<number> {
  assert.equal(await dueWhileRunning(h), "rollback_due");
  const by = state(h).swap?.rollbackBy ?? null;
  assert.equal(typeof by, "number", "the stop wait's bound recorded");
  h.world.capture = IDLE_BOX;
  return by as number;
}

withSeat(
  "review186 R1b: the first poll past the bound halts before any pane read, signal or write",
  async (h) => {
    const by = await inStopWait(h);
    h.clock.value = by + 5_000;
    const reads = h.world.tmuxCalls.length;
    const asks = h.world.rezPolls;
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.deepEqual(h.procs.terms, [CLAUDE], "never signalled past the bound");
    assert.equal(h.world.tmuxCalls.length, reads, "the pane not read");
    assert.equal(h.world.rezPolls, asks, "rez not asked");
    assert.equal(liveText(h.s), target(), "nothing written");
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "review186 R1: a restart past the bound halts in recover before any pane read, signal or write",
  async (h) => {
    const by = await inStopWait(h);
    h.clock.value = by + 60_000;
    const after = h.restart();
    const reads = h.world.tmuxCalls.length;
    assert.equal(await after.recover(EAR), "halted");
    assert.deepEqual(h.procs.terms, [CLAUDE], "never signalled past the bound");
    assert.equal(h.world.tmuxCalls.length, reads, "the pane not read");
    assert.equal(liveText(h.s), target(), "nothing written");
    ownHoldKept(h);
  },
);

/** 🌿's R2 shape: a person's plain hold already stands when the rollback comes due. */
async function dueUnderPersonsHold(h: Rig): Promise<void> {
  await written(h);
  h.world.profiles.set(DUMMY.spare, UUIDS.main);
  comeback(h, {
    busy: true,
    then: () => plant(h.s.plainHold, "account move in progress\n"),
  });
  assert.equal(await h.swap.resume(EAR), "rollback_due");
  assert.equal(existsSync(h.s.hold), false, "the swap could take no hold");
}

withSeat(
  "review186 R2: a person's hold standing before the rollback came due, a fresh login under it, lifted: halted, the fresh login live",
  async (h) => {
    await dueUnderPersonsHold(h);
    assert.match(
      state(h).swap?.parkGeneration ?? "",
      /^\d+:\d+:\d+:\d+$/u,
      "the live login recorded from the first sight of that hold",
    );
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    // The account move: the session killed, a fresh login written, the hold lifted.
    resumedExits(h);
    plant(h.s.live, PERSON_LOGIN);
    rmSync(h.s.plainHold);
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", MOVED);
    assert.equal(liveText(h.s), PERSON_LOGIN, "the fresh login live");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), [], "no .failed backup");
    ownHoldKept(h);
  },
);

withSeat(
  "review186 R2 control: that hold lifted with the live file untouched: it proceeds and restores",
  async (h) => {
    await dueUnderPersonsHold(h);
    resumedExits(h);
    rmSync(h.s.plainHold);
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

for (const [name, set] of [
  [
    "R3a: an elective compaction in flight",
    (h: Rig) => (h.world.elective = true),
  ],
  ["R3b: a hold_compaction standing", (h: Rig) => (h.world.hold = true)],
] as Array<[string, (h: Rig) => void]>) {
  withSeat(
    `review186 ${name} blocks SIGTERM at an idle seam; it waits, and past the bound it halts, never signalled`,
    async (h) => {
      const by = await inStopWait(h);
      set(h);
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
      assert.deepEqual(h.procs.terms, [CLAUDE], "not signalled while refused");
      assert.equal(liveText(h.s), target());
      h.clock.value = by;
      assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
      assert.deepEqual(h.procs.terms, [CLAUDE]);
      assert.equal(liveText(h.s), target());
      ownHoldKept(h);
    },
  );
}

withSeat(
  "review186 R3 control: the refusal gone within the bound, the next poll stops at the seam and restores",
  async (h) => {
    await inStopWait(h);
    h.world.elective = true;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    h.world.elective = false;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
  },
);

// ---- #186 round 2: an answer rez can't give counts as held (#185), for the park's login too ----

/** A due rollback while the seat's rez reader can't answer at all (the swap holds no hold). */
async function dueWhileRezBlind(h: Rig): Promise<void> {
  await written(h);
  h.world.profiles.set(DUMMY.spare, UUIDS.main);
  comeback(h, {
    busy: true,
    then: () => (h.world.rezAnswer = () => ({ unsupported: "exit 2" })),
  });
  assert.equal(await h.swap.resume(EAR), "rollback_due");
  assert.equal(existsSync(h.s.hold), false, "the swap could take no hold");
}

withSeat(
  "review186 R2 unknown: the rez reader can't answer, a fresh login is written meanwhile, the reader comes back not-held: halted, nothing written, the fresh login live",
  async (h) => {
    await dueWhileRezBlind(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    resumedExits(h);
    plant(h.s.live, PERSON_LOGIN);
    h.world.rezAnswer = undefined;
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", MOVED);
    assert.equal(liveText(h.s), PERSON_LOGIN, "the fresh login live");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), [], "no .failed backup");
    ownHoldKept(h);
  },
);

withSeat(
  "review186 R2 unknown control: the rez reader can't answer, then comes back, the file untouched: it proceeds and restores",
  async (h) => {
    await dueWhileRezBlind(h);
    resumedExits(h);
    h.world.rezAnswer = undefined;
    h.clock.advance(60_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

// ---- #186 round 3: 🪨, a hold that comes and goes during the stop's exit wait --------------------
//
// His repro as he wrote it on the review (offline, the file's own rig): enter the busy-pane stop
// wait; make the pane idle and keep the resumed pid alive through SIGTERM; on the stop poll's
// sleep, create the plain hold, terminate the resumed session, write a fresh `auth login`
// credential, then lift the plain hold. No hold is left to see: the stop's pinned generation is.

/** On the first exit-wait sleep after the resumed Claude Code's SIGTERM, run `during`. */
function duringExitWait(h: Rig, during: () => void): void {
  h.procs.stubborn.add(NEW_CLAUDE);
  let done = false;
  h.world.onSleep = () => {
    if (done || !h.procs.terms.includes(NEW_CLAUDE)) return;
    done = true;
    during();
  };
}

const STOP_MOVED_RE =
  /the seat's live login changed \(or can't be read\) during the rollback's stop: a person or the stopping seat touched it/u;

withSeat(
  "review186 independent: a plain hold made and lifted during the stop's exit wait, a fresh login written under it: halted, the fresh login live",
  async (h) => {
    await inStopWait(h);
    duringExitWait(h, () => {
      plant(h.s.plainHold, "account move in progress\n");
      resumedExits(h);
      plant(h.s.live, PERSON_LOGIN);
      rmSync(h.s.plainHold);
    });
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", STOP_MOVED_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN, "the fresh login live");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), [], "no .failed backup");
    ownHoldKept(h);
    assert.equal(
      h.said.filter((line) => STOP_MOVED_RE.test(line)).length,
      1,
      "said once",
    );
  },
);

withSeat(
  "#186 r3: only a fresh login written during the exit wait, no hold ever seen: halted, nothing written",
  async (h) => {
    await inStopWait(h);
    duringExitWait(h, () => {
      resumedExits(h);
      plant(h.s.live, PERSON_LOGIN);
    });
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", STOP_MOVED_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "#186 r3 control: the live file untouched during the exit wait: it restores",
  async (h) => {
    await inStopWait(h);
    duringExitWait(h, () => resumedExits(h));
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(state(h).swap?.stopGeneration, null, "the stop's pin cleared");
  },
);

withSeat(
  "#186 r3: a plain hold seen during the exit wait parks at once (belt and braces), nothing written",
  async (h) => {
    await inStopWait(h);
    duringExitWait(h, () => plant(h.s.plainHold, "account move in progress\n"));
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(liveText(h.s), target());
    assert.match(state(h).swap?.parkGeneration ?? "", /^\d+:\d+:\d+:\d+$/u);
    ownHoldKept(h);
  },
);

withSeat(
  "#186 r3: a restart between SIGTERM and the post-stop check keeps the stop's generation and halts on a changed login",
  async (h) => {
    await inStopWait(h);
    duringExitWait(h, () => {
      h.r.dead = true;
    });
    h.clock.advance(5_000);
    await h.swap.rollback(EAR, "retry");
    // The daemon died in the exit wait: what was stored is what was written ahead.
    assert.equal(phase(h), "rollback_due");
    assert.match(
      state(h).swap?.stopGeneration ?? "",
      /^\d+:\d+:\d+:\d+$/u,
      "the stop's generation written ahead of SIGTERM",
    );
    resumedExits(h);
    plant(h.s.live, PERSON_LOGIN);
    const after = h.restart();
    h.clock.advance(5_000);
    assert.equal(await after.recover(EAR), "halted");
    assert.match(state(h).swap?.why ?? "", STOP_MOVED_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

// ---- #186 round 3: 🌫, a foreign nonce at the swap's own hold name -------------------------------

/** Another writer's nonce at the swap's own canonical hold name. */
const FOREIGN_NONCE = "frond-ear account swap 0000000000000000\n";

/** In the stop wait, the swap's own hold file overwritten by a foreign nonce; one poll waits on it. */
async function foreignAtOwnName(
  h: Rig,
  restart: boolean,
): Promise<AccountSwap> {
  assert.equal(await dueWhileRunning(h), "rollback_due");
  plant(h.s.hold, FOREIGN_NONCE);
  const swap = restart ? h.restart() : h.swap;
  if (restart) {
    assert.equal(await swap.recover(EAR), "rollback_due");
  } else {
    h.clock.advance(5_000);
    assert.equal(await swap.rollback(EAR, "retry"), "rollback_due");
  }
  assert.match(
    state(h).swap?.parkGeneration ?? "",
    /^\d+:\d+:\d+:\d+$/u,
    "the live login recorded from the first sight",
  );
  return swap;
}

for (const restart of [false, true]) {
  const path = restart ? "the restart/recover path" : "the ordinary poll";
  withSeat(
    `🌫 #186 r3 (${path}): a foreign nonce at the swap's own name, the seat exits, a fresh login under it, the file removed: halted, the fresh login live`,
    async (h) => {
      const swap = await foreignAtOwnName(h, restart);
      resumedExits(h);
      plant(h.s.live, PERSON_LOGIN);
      rmSync(h.s.hold);
      h.clock.advance(60_000);
      assert.equal(await swap.rollback(EAR, "retry"), "halted");
      assert.match(state(h).swap?.why ?? "", MOVED);
      assert.equal(liveText(h.s), PERSON_LOGIN);
      assert.deepEqual(failedBackups(h), []);
    },
  );
  withSeat(
    `🌫 #186 r3 control (${path}): the same with the live file untouched: it proceeds and restores`,
    async (h) => {
      const swap = await foreignAtOwnName(h, restart);
      resumedExits(h);
      rmSync(h.s.hold);
      h.clock.advance(60_000);
      assert.equal(await swap.rollback(EAR, "retry"), "rolled_back");
      assert.equal(liveText(h.s), h.s.liveBytes);
    },
  );
}

// ---- #186 round 3: every wait on a hold condition records the live login -------------------------
//
// One row per hold refusal the rollback can wait on today. A reason added later records too: a
// wait records unless it names one of three non-hold kinds (seam, writer, config), checked below.

const HOLD_WAITS: Array<[string, (h: Rig) => Promise<string>]> = [
  [
    "a person's plain hold, the swap holding none (rez held)",
    async (h) => {
      await dueUnderPersonsHold(h);
      return "rollback_due";
    },
  ],
  [
    "another tool's entry in the hold dir, the swap holding none",
    async (h) => {
      await written(h);
      h.world.profiles.set(DUMMY.spare, UUIDS.main);
      comeback(h, {
        busy: true,
        then: () => plant(foreignHold(h.s), "held by another tool\n"),
      });
      return await h.swap.resume(EAR);
    },
  ],
  [
    "the rez reader can't answer, the swap holding none",
    async (h) => {
      await dueWhileRezBlind(h);
      return "rollback_due";
    },
  ],
  [
    "a foreign nonce at the swap's own name (inside the minute)",
    async (h) => {
      await dueWhileRunning(h);
      plant(h.s.hold, FOREIGN_NONCE);
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "a foreign nonce at the swap's own name (a due poll)",
    async (h) => {
      await dueWhileRunning(h);
      plant(h.s.hold, FOREIGN_NONCE);
      h.clock.advance(60_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "the swap's own hold can't be read",
    async (h) => {
      await dueWhileRunning(h);
      h.r.hooks.fault = (op, path) => op === "open" && path === h.s.hold;
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "the swap's own hold is gone (inside the minute)",
    async (h) => {
      await dueWhileRunning(h);
      rmSync(h.s.hold);
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "the hold dir is not the one pinned at arm (its file copied over)",
    async (h) => {
      await dueWhileRunning(h);
      const text = readFileSync(h.s.hold, "utf8");
      renameSync(h.s.holdDir, `${h.s.holdDir}.moved`);
      mkdirSync(h.s.holdDir, { mode: 0o700 });
      plant(h.s.hold, text);
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "the config's hold dir spelled otherwise than at arm",
    async (h) => {
      await dueWhileRunning(h);
      const moved = earConfig(h.s);
      moved.accountFlip.swap.rezHoldDir = join(h.s.root, "elsewhere.d");
      h.setConfig(moved);
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "rez does not read the swap's own hold as held, before the write",
    async (h) => {
      await dueWhileRunning(h);
      resumedExits(h);
      h.world.rezAnswer = () => "not-held";
      h.clock.advance(5_000);
      return await h.swap.rollback(EAR, "retry");
    },
  ],
  [
    "the take fails (a leftover at the swap's own name)",
    async (h) => {
      await written(h);
      h.world.profiles.set(DUMMY.spare, UUIDS.main);
      comeback(h, {
        busy: true,
        then: () => {
          plant(h.s.hold, "a leftover\n");
          h.world.rezAnswer = () => "not-held";
        },
      });
      return await h.swap.resume(EAR);
    },
  ],
  [
    "rez does not read the hold just taken as held",
    async (h) => {
      await written(h);
      h.world.profiles.set(DUMMY.spare, UUIDS.main);
      comeback(h, {
        busy: true,
        then: () => (h.world.rezAnswer = () => "not-held"),
      });
      return await h.swap.resume(EAR);
    },
  ],
];

withSeat(
  "#186 r3: every wait on a hold condition not provably the swap's own records the live login at its first sight",
  async () => {
    const reasons = new Set<string>();
    for (const [name, reach] of HOLD_WAITS) {
      const s = seat();
      try {
        const x = rig(s);
        const ended = await reach(x);
        assert.equal(ended, "rollback_due", `${name}: it waits`);
        assert.match(
          state(x).swap?.parkGeneration ?? "",
          /^\d+:\d+:\d+:\d+$/u,
          `${name}: the live login recorded`,
        );
        assert.equal(liveText(s), target(), `${name}: nothing written`);
        assert.ok(
          !x.procs.terms.includes(NEW_CLAUDE),
          `${name}: not signalled`,
        );
        const waited = x.logs
          .map(
            (line) =>
              JSON.parse(line) as { event: string; fields: { why?: string } },
          )
          .filter((line) => line.event === "account_swap.rollback_waits")
          .at(-1)?.fields.why;
        assert.ok(waited, `${name}: a wait was logged`);
        reasons.add(waited.replace(/\(.*\)/u, "(…)"));
      } finally {
        s.cleanup();
      }
    }
    // The rows reach distinct refusals, not one reason many times.
    assert.ok(reasons.size >= 9, [...reasons].join("\n"));
  },
);

withSeat(
  "#186 r3: a wait that is not about a hold (a busy seam, a process on the seat's dir) records nothing",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    for (let i = 0; i < 3; i += 1) {
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    }
    assert.equal(state(h).swap?.parkGeneration, null);
  },
);

test("#186 r3: only the three non-hold kinds of rollback wait are exempt from recording the live login", () => {
  const source = readFileSync(
    new URL("../src/account-swap.ts", import.meta.url),
    "utf8",
  );
  const kinds = [
    ...source.matchAll(/\bwaits\([^;]*?,\s*"([a-z]+)",?\s*\)/gu),
  ].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(kinds)].sort(),
    ["config", "seam", "writer"],
    "a new exemption is a review decision: add it here on purpose",
  );
  assert.equal(
    kinds.length,
    5,
    "each exempt call site is one this test knows of; a new one is added here on purpose",
  );
});

// ---- #186 round 4: 🌫's review at 7fbce5b (S1, S2), his repros ---------------------------------
//
// His parent tests below are verbatim from his review's evidence (#186 review 6205533830; only their import
// paths pointed back at this tree). His child tests asserted what he OBSERVED at 7fbce5b (the
// unsafe outcome); their setup is kept step for step and only those OBS assertions are turned
// into the safety expectation.

for (const recovered of [false, true])
  for (const changed of [false, true])
    withSeat(
      "parent186 foreign canonical hold recovered=" +
        recovered +
        " changed=" +
        changed,
      async (h) => {
        await inStopWait(h);
        plant(h.s.hold, "another-holder-at-reserved-name");
        h.clock.advance(60000);
        const runner = recovered ? h.restart() : h.swap;
        assert.equal(
          recovered
            ? await runner.recover(EAR)
            : await runner.rollback(EAR, "foreign own-path hold"),
          "rollback_due",
        );
        console.log(
          "PARENT_FOREIGN_SEEN",
          JSON.stringify({
            changed,
            parkGeneration: state(h).swap?.parkGeneration,
            why: state(h).swap?.why,
          }),
        );
        resumedExits(h);
        if (changed) plant(h.s.live, PERSON_LOGIN);
        rmSync(h.s.hold);
        h.clock.advance(60000);
        const result = await runner.rollback(EAR, "foreign holder finished");
        console.log(
          "PARENT_FOREIGN_LIFT",
          JSON.stringify({
            changed,
            result,
            restored: liveText(h.s) === h.s.liveBytes,
            freshPreserved: liveText(h.s) === PERSON_LOGIN,
          }),
        );
        assert.equal(result, changed ? "halted" : "rolled_back");
        if (changed)
          assert.equal(
            liveText(h.s),
            PERSON_LOGIN,
            "fresh account move must not be overwritten",
          );
      },
    );

for (const seam of [1, 2, 3, 4])
  for (const kind of [
    "holder",
    "extraWriter",
    "ownHold",
    "foreignHold",
    "elective",
    "compaction",
    "deadline",
    "none",
  ]) {
    withSeat("parent186 await " + seam + " " + kind, async (h) => {
      const by = await inStopWait(h);
      let calls = 0;
      h.world.onTmux = () => {
        if (++calls !== seam) return;
        if (kind === "holder") h.world.holder = OTHER_SESSION;
        if (kind === "extraWriter") h.procs.table.set(9999, h.s.dir);
        if (kind === "ownHold") plant(h.s.hold, "not-our-nonce");
        if (kind === "foreignHold") plant(h.s.plainHold, "person");
        if (kind === "elective") h.world.elective = true;
        if (kind === "compaction") h.world.hold = true;
        if (kind === "deadline") h.clock.value = by;
      };
      const result = await h.swap.rollback(EAR, "parent await injection");
      assert.ok(calls >= seam, "injection reached");
      if (kind === "none") {
        assert.equal(result, "rolled_back");
        assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
        assert.equal(liveText(h.s), h.s.liveBytes);
      } else {
        assert.deepEqual(h.procs.terms, [CLAUDE], "no late SIGTERM");
        assert.equal(liveText(h.s), target(), "no reverse write");
        assert.deepEqual(failedBackups(h), []);
        if (kind === "foreignHold") assert.ok(state(h).swap?.parkGeneration);
      }
    });
  }

for (const cross of [false, true]) {
  withSeat(
    "parent186 deadline after final rez await cross=" + cross,
    async (h) => {
      const by = await inStopWait(h);
      h.clock.value = by - 1000;
      const previous = h.deps.isHeld;
      let crossed = false;
      h.deps.isHeld = async (...args) => {
        const answer = await previous(...args);
        if (!h.procs.alive(NEW_CLAUDE)) {
          crossed = true;
          if (cross) h.clock.value = by + 1;
        }
        return answer;
      };
      const result = await h.swap.rollback(EAR, "parent final rez deadline");
      assert.ok(crossed, "post-stop rez read reached");
      console.log(
        "PARENT_FINAL_AWAIT",
        JSON.stringify({
          cross,
          result,
          now: h.clock.now(),
          by,
          terms: h.procs.terms,
          restored: liveText(h.s) === h.s.liveBytes,
        }),
      );
      assert.equal(result, cross ? "halted" : "rolled_back");
      if (cross) {
        assert.equal(
          liveText(h.s),
          target(),
          "no credentials restored past rollbackBy",
        );
        ownHoldKept(h);
      }
    },
  );
}

// His child (independent) controls: setup verbatim; the OBS assertions now the safety ones.

for (const replacement of ["foreign", "unknown"] as const) {
  withSeat(
    "independent own-name " +
      replacement +
      " hold: a changed login is never overwritten after the original hold is restored",
    async (h) => {
      await inStopWait(h);
      const originalHold = readFileSync(h.s.hold, "utf8");
      const json = readFileSync(claudeJsonPath(h.s), "utf8");
      if (replacement === "foreign") plant(h.s.hold, "foreign owner\n");
      else h.r.hooks.fault = (op, path) => op === "read" && path === h.s.hold;
      h.clock.advance(5000);
      assert.equal(
        await h.swap.rollback(EAR, "hold unreadable or foreign"),
        "rollback_due",
      );
      assert.notEqual(
        state(h).swap?.parkGeneration ?? null,
        null,
        "a generation is kept for this uncertain hold",
      );
      resumedExits(h);
      plant(h.s.live, PERSON_LOGIN);
      h.r.hooks = {};
      plant(h.s.hold, originalHold);
      h.clock.advance(5000);
      const result = await h.swap.rollback(EAR, "hold valid again");
      assert.equal(result, "halted");
      assert.equal(liveText(h.s), PERSON_LOGIN, "the fresh login survives");
      assert.deepEqual(h.procs.terms, [CLAUDE], "no additional signal");
      assert.equal(
        readFileSync(claudeJsonPath(h.s), "utf8"),
        json,
        "not reverse relabelled",
      );
    },
  );
}

withSeat(
  "independent custody reattachment during initial pane await: no SIGTERM",
  async (h) => {
    await inStopWait(h);
    let calls = 0;
    h.world.onTmux = () => {
      if (++calls === 1) h.world.holder = OTHER_SESSION;
    };
    assert.equal(await h.swap.rollback(EAR, "custody changed"), "rollback_due");
    assert.deepEqual(h.procs.terms, [CLAUDE]);
    assert.equal(liveText(h.s), target());
    ownHoldKept(h);
  },
);

withSeat("independent idle positive control stops and restores", async (h) => {
  await inStopWait(h);
  assert.equal(await h.swap.rollback(EAR, "normal rollback"), "rolled_back");
  assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
  assert.equal(liveText(h.s), h.s.liveBytes);
});

/** 🌫 S2: the reverse relabel parked after the credentials rename, then that hold lifted. */
async function relabelParkedThenLifted(h: Rig): Promise<void> {
  await dueWhileRunning(h);
  resumedExits(h);
  h.r.hooks.afterRename = (_from, to) => {
    if (to === h.s.live) plant(h.s.plainHold, "account move\n");
  };
  assert.equal(await h.swap.rollback(EAR, "start restore"), "rolling_back");
  h.r.hooks = {};
  rmSync(h.s.plainHold);
}

withSeat(
  "independent generation changes across recovery rez await: rechecked, halted, nothing relabelled",
  async (h) => {
    await relabelParkedThenLifted(h);
    const after = h.restart();
    let asks = 0;
    const third = stampedJson("ffffffff-0000-4000-8000-00000000000f");
    h.deps.isHeld = async () => {
      asks += 1;
      // The caller read live==backup and cleared parkGeneration before this await.
      // A person's hold/login operation completes before the reader returns held for our hold.
      if (asks !== 1) return "held";
      plant(h.s.plainHold, "account move\n");
      plant(h.s.live, PERSON_LOGIN);
      plant(claudeJsonPath(h.s), third);
      rmSync(h.s.plainHold);
      return "held";
    };
    const result = await after.recover(EAR);
    assert.equal(result, "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN, "new login remains live");
    assert.equal(
      readFileSync(claudeJsonPath(h.s), "utf8"),
      third,
      "the new account's .claude.json is not relabelled",
    );
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      true,
    );
    assert.equal(after.liveTrusted(EAR), false, "not claimed as main's");
    ownHoldKept(h);
    assert.match(
      h.said.at(-1) ?? "",
      /changed \(or can't be read\) while rez was asked before the reverse relabel.*\.claude\.json is not relabelled, and the swap's own rez hold is kept/u,
    );
  },
);

withSeat(
  "#186 r4 control: recover's reverse relabel with the login untouched across rez's answer relabels and finishes",
  async (h) => {
    await relabelParkedThenLifted(h);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
  },
);

withSeat(
  "#186 r4: the parked rolling_back finish in rollback(), a login changed during rez's answer: halted, nothing relabelled",
  async (h) => {
    await relabelParkedThenLifted(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    const previous = h.deps.isHeld;
    let asks = 0;
    h.deps.isHeld = async (...args) => {
      if (++asks === 1) {
        plant(h.s.plainHold, "account move\n");
        plant(h.s.live, PERSON_LOGIN);
        rmSync(h.s.plainHold);
      }
      return await previous(...args);
    };
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    ownHoldKept(h);
  },
);

for (const step of [1, 2, 3, 4]) {
  withSeat(
    "independent custody lost at tmux await " + step + " never signals",
    async (h) => {
      await inStopWait(h);
      let calls = 0;
      h.world.onTmux = () => {
        if (++calls === step) h.world.holder = OTHER_SESSION;
      };
      assert.equal(
        await h.swap.rollback(EAR, "custody lost mid-read"),
        "rollback_due",
      );
      assert.deepEqual(h.procs.terms, [CLAUDE]);
      assert.equal(liveText(h.s), target());
      ownHoldKept(h);
    },
  );
  withSeat(
    "independent plain hold at tmux await " + step + " parks without signal",
    async (h) => {
      await inStopWait(h);
      let calls = 0;
      h.world.onTmux = () => {
        if (++calls === step) plant(h.s.plainHold, "person hold\n");
      };
      assert.equal(await h.swap.rollback(EAR, "hold mid-read"), "rollback_due");
      assert.deepEqual(h.procs.terms, [CLAUDE]);
      assert.equal(liveText(h.s), target());
      assert.notEqual(state(h).swap?.parkGeneration, null);
      ownHoldKept(h);
    },
  );
}

withSeat(
  "independent login change across ordinary rollback rez await: halted, the new login kept",
  async (h) => {
    await inStopWait(h);
    resumedExits(h);
    h.clock.advance(60000); // Force rez's hold recheck, not cached.
    let asks = 0;
    h.deps.isHeld = async () => {
      if (++asks === 1) {
        plant(h.s.plainHold, "account move\n");
        plant(h.s.live, PERSON_LOGIN);
        rmSync(h.s.plainHold);
      }
      return "held";
    };
    const result = await h.swap.rollback(EAR, "login changed during rez ask");
    assert.equal(result, "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(h.procs.terms, [CLAUDE]);
  },
);

withSeat(
  "independent unsupported rez with own hold keeps the generation: a changed login halts after recovery",
  async (h) => {
    await inStopWait(h);
    h.clock.advance(60000);
    h.world.rezAnswer = () => ({ unsupported: "exit 2" });
    assert.equal(await h.swap.rollback(EAR, "rez unreadable"), "rollback_due");
    assert.notEqual(state(h).swap?.parkGeneration ?? null, null);
    resumedExits(h);
    plant(h.s.live, PERSON_LOGIN);
    h.world.rezAnswer = undefined;
    const after = h.restart();
    const result = await after.recover(EAR);
    assert.equal(result, "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
  },
);

withSeat(
  "independent plain hold arrives while pane goes busy: it parks (recorded), never signalled or written",
  async (h) => {
    const by = await inStopWait(h);
    let calls = 0;
    h.world.onTmux = () => {
      if (++calls === 2) {
        plant(h.s.plainHold, "person taking seat down\n");
        h.world.capture = BUSY;
      }
    };
    assert.equal(
      await h.swap.rollback(EAR, "hold during busy pane read"),
      "rollback_due",
    );
    assert.notEqual(state(h).swap?.parkGeneration ?? null, null);
    assert.equal(state(h).swap?.rollbackBy, null, "no bound runs while parked");
    h.world.onTmux = undefined;
    h.clock.value = by;
    const result = await h.swap.rollback(EAR, "next poll at bound");
    assert.equal(result, "rollback_due", "still parked");
    assert.deepEqual(h.procs.terms, [CLAUDE]);
    assert.equal(liveText(h.s), target());
  },
);

withSeat(
  "independent login changes after known park cleared during post-stop rez await: halted, the new login kept",
  async (h) => {
    await inStopWait(h);
    plant(h.s.plainHold, "person hold\n");
    assert.equal(await h.swap.rollback(EAR, "park first"), "rollback_due");
    assert.notEqual(state(h).swap?.parkGeneration, null);
    rmSync(h.s.plainHold);
    let asks = 0;
    h.deps.isHeld = async () => {
      if (++asks === 1) {
        // stopResumed has returned stopped; parkMoved already cleared the old generation.
        plant(h.s.plainHold, "second account move\n");
        plant(h.s.live, PERSON_LOGIN);
        rmSync(h.s.plainHold);
      }
      return "held";
    };
    const result = await h.swap.rollback(EAR, "lifted park");
    assert.equal(result, "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
  },
);

// ---- #186 round 4: every await before a reverse write or relabel is closed by a generation -------

test("#186 r4: each reverse write or relabel call site re-reads the live generation after its method's last await", () => {
  const source = readFileSync(
    new URL("../src/account-swap.ts", import.meta.url),
    "utf8",
  );
  const methodStart = (at: number): { name: string; start: number } => {
    const head = /^ {2}(?:private |public )?(?:async )?([a-zA-Z]+)\(/gmu;
    let found = { name: "?", start: 0 };
    for (const m of source.slice(0, at).matchAll(head)) {
      found = { name: m[1] as string, start: m.index ?? 0 };
    }
    return found;
  };
  const sites: string[] = [];
  for (const m of source.matchAll(/this\.(restore|relabelFile)\(/gu)) {
    const at = m.index ?? 0;
    const { name, start } = methodStart(at);
    sites.push(`${name}→${m[1]}`);
    // The forward swap's own paths (its relabel, its failed write's restore) run with the seat
    // stopped by the forward stop; the rollback's reverse writes are the ones checked here.
    if (name === "resumeNow" || name === "write") continue;
    // Up to the start of the call's own line (its own `await` is not an await before it).
    const within = source
      .slice(start, source.lastIndexOf("\n", at))
      .replace(/\/\/.*$/gmu, "");
    const lastAwait = within.lastIndexOf("await ");
    if (lastAwait === -1) continue; // nothing awaited before it in its method: the caller's pin
    assert.match(
      within.slice(lastAwait),
      /this\.generation\(ear, dir\)/u,
      `${name}→${m[1]}: no generation re-read between its last await and the write`,
    );
  }
  assert.deepEqual(
    sites.sort(),
    [
      "recoverNow→relabelFile",
      "restore→relabelFile",
      "resumeNow→relabelFile",
      "rollbackNow→restore",
      "write→restore",
      "write→restore",
    ],
    "a new reverse write site is a review decision: add it here on purpose",
  );
  // restore awaits nothing before its writes: its one rollback caller re-reads right before it.
  const restore = source.indexOf("private async restore(");
  const firstWrite = source.indexOf(
    "this.deps.fs.rename(tempPath, livePath)",
    restore,
  );
  assert.ok(restore > 0 && firstWrite > restore);
  assert.equal(
    source.slice(restore, firstWrite).includes("await "),
    false,
    "restore awaits nothing before its reverse rename",
  );
});

// ---- #186 round 4: an account move entirely between two polls, the seat already stopped ----------
//
// Only a running Claude Code refreshes its own token. While none runs for the seat, the live
// login is pinned across polls (`idleGeneration`): changed between two of them, with no hold
// ever seen, it is someone else's write, and nothing is written over it.

const IDLE_MOVED_RE =
  /the seat's live login changed \(or can't be read\) between two polls while no Claude Code ran for it/u;

/**
 * A due rollback whose seat has stopped (a person stopped it), one poll that waits with nothing
 * running and no hold anywhere: another swap holds the seat dir's lock. That poll's lock is
 * released after; returned so the test can run the next poll.
 */
async function stoppedPollWaits(h: Rig): Promise<void> {
  assert.equal(await dueWhileRunning(h), "rollback_due");
  resumedExits(h);
  const other = lockSeatSwap(h.s.dir);
  assert.notEqual(other, "held");
  try {
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
  } finally {
    if (other !== "held") other.release();
  }
  assert.match(
    state(h).swap?.idleGeneration ?? "",
    /^\d+:\d+:\d+:\d+$/u,
    "the idle pin recorded",
  );
  assert.equal(liveText(h.s), target());
}

withSeat(
  "#186 r4 idle: an account move entirely between two polls, the seat stopped, no hold ever seen: halted, the fresh login live",
  async (h) => {
    await stoppedPollWaits(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    plant(h.s.live, PERSON_LOGIN);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.match(state(h).swap?.why ?? "", IDLE_MOVED_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
    assert.equal(
      h.said.filter((line) => IDLE_MOVED_RE.test(line)).length,
      1,
      "said once",
    );
  },
);

withSeat(
  "#186 r4 idle: a restart between those polls keeps idleGeneration and halts on the changed login",
  async (h) => {
    await stoppedPollWaits(h);
    const recorded = state(h).swap?.idleGeneration;
    plant(h.s.live, PERSON_LOGIN);
    const after = h.restart();
    assert.equal(state(h).swap?.idleGeneration, recorded, "kept in the state");
    assert.equal(await after.recover(EAR), "halted");
    assert.match(state(h).swap?.why ?? "", IDLE_MOVED_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(failedBackups(h), []);
  },
);

withSeat(
  "#186 r4 idle control: nothing changes between the polls: it restores",
  async (h) => {
    await stoppedPollWaits(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "#186 r4 idle control: the seat runs between polls and refreshes its token, then our SIGTERM stops it: no false halt, it restores",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(state(h).swap?.idleGeneration, null, "a writer runs: no pin");
    // The running seat refreshes its own token (same account, new bytes and generation). #181:
    // a new access token whose profile names the target, so the reverse write's proof holds
    // (dueWhileRunning's trigger made the stored target token name another account; a refresh
    // of that is unproven and halts: "#181 proof: the rollback's own trigger …" below).
    h.world.profiles.set("dummy-swap-spare-refreshed-access", UUIDS.spare);
    plant(
      h.s.live,
      creds(
        "dummy-swap-spare-refreshed-access",
        DUMMY.spareRefresh,
        NOW + 7_200_000,
      ),
    );
    h.world.capture = IDLE_BOX;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "#186 r4 idle control: the stop's pin and the idle pin compose: stopped, a poll waits on the lock, the file unchanged: it restores, no double halt",
  async (h) => {
    await inStopWait(h);
    const other = lockSeatSwap(h.s.dir);
    assert.notEqual(other, "held");
    try {
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    } finally {
      if (other !== "held") other.release();
    }
    assert.deepEqual(
      h.procs.terms,
      [CLAUDE, NEW_CLAUDE],
      "stopped by our SIGTERM",
    );
    // The stop's pin, compared before the lock, is handed to the idle pin and cleared.
    assert.equal(state(h).swap?.stopGeneration, null);
    assert.match(state(h).swap?.idleGeneration ?? "", /^\d+:\d+:\d+:\d+$/u);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.ok(!h.said.some((line) => /halted/u.test(line)));
  },
);

// ---- #181: whose login is live, proven before a rollback's reverse write (the residual #186 stated)
//
// A seat still running at one poll, killed by a person who completes a fresh login before the
// next, no hold ever set: no generation pin crosses that interval (a running seat's own token
// refreshes would make one halt every long stop wait). Before the reverse write the live login
// is proven to be the swap's target: the very bytes the swap wrote, or a profile read naming the
// target, made with the token of bytes whose generation is compared again right before the write.

const UNPROVEN_RE =
  /the seat's live login is not proven to be the account the swap moved it to/u;

/** The target account's refreshed login: the seat's own refresh, or a person's same-account login. */
const SPARE_REFRESHED = "dummy-swap-spare-refreshed-access";
const spareRefreshed = (access = SPARE_REFRESHED) =>
  creds(access, "dummy-swap-spare-refreshed-refresh", NOW + 7_200_000);
/** The uuid the fake profile endpoint names for a token it doesn't know: another account. */
const OTHER_UUID = "ffffffff-0000-4000-8000-00000000000f";

const profileReads = (h: Rig) =>
  h.world.requests.filter((r) => r.url.endsWith("/api/oauth/profile")).length;

/**
 * A due rollback whose resumed seat is still running at poll N (a busy pane: waits for a seam,
 * the swap's own hold kept); then, before poll N+1, a person kills it and writes `login`, with no
 * hold of their own ever set.
 */
async function killedThenLoggedIn(h: Rig, login: string): Promise<string> {
  assert.equal(await dueWhileRunning(h), "rollback_due");
  assert.deepEqual(h.procs.terms, [CLAUDE], "running at poll N: not signalled");
  assert.equal(
    state(h).swap?.idleGeneration,
    null,
    "a writer ran: no idle pin",
  );
  ownHoldKept(h);
  const json = readFileSync(claudeJsonPath(h.s), "utf8");
  resumedExits(h);
  plant(h.s.live, login);
  assert.equal(existsSync(h.s.plainHold), false, "no hold but the swap's own");
  h.clock.advance(5_000);
  return json;
}

/** Halted on an unproven login: it live, nothing written, the swap's hold kept, said once. */
function haltedUnproven(
  h: Rig,
  login: string,
  json: string,
  words: RegExp,
): void {
  assert.equal(phase(h), "halted");
  const why = state(h).swap?.why ?? "";
  assert.match(why, UNPROVEN_RE);
  assert.match(why, words);
  assert.equal(liveText(h.s), login, "the fresh login live");
  assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
  assert.deepEqual(failedBackups(h), [], "no .failed backup");
  assert.equal(tempThere(h.s), false);
  assert.equal(state(h).swap?.rolledBack, false, "the rollback not spent");
  ownHoldKept(h);
  const said = h.said.filter((line) => UNPROVEN_RE.test(line));
  assert.equal(said.length, 1, "said once");
  assert.match(
    said[0] ?? "",
    /^account swap for scribe halted: (?:retry|the live login is not account spare's: its profile names another account); the seat's live login is not proven to be the account the swap moved it to \((?:its profile names another account|its profile read was refused \(HTTP 401\)|its profile names no account|no token could be read from its live credentials file)\): a person may have logged in, and which account is live is not guessed, so nothing is written over it\. Nothing was written; whatever runs for the seat is left as it is, and the swap's own rez hold is kept, so rez does not relaunch the seat; left for a person$/u,
    "fixed words only",
  );
  // Never an account's name, email, uuid or token: in what is said, logged or stored.
  const captures = [...h.logs, ...h.said, ...h.store.values()].join("\n");
  for (const secret of [
    DUMMY.email,
    OTHER_UUID,
    "dummy-person-fresh",
    SPARE_REFRESHED,
  ]) {
    assert.ok(!captures.includes(secret), `${secret} leaked`);
  }
}

withSeat(
  "#181 proof (1): running at poll N, killed and another account's fresh login before N+1, no hold: halted, the fresh login live",
  async (h) => {
    const json = await killedThenLoggedIn(h, PERSON_LOGIN);
    const reads = profileReads(h);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.equal(profileReads(h), reads + 1, "asked once whose login it is");
    haltedUnproven(h, PERSON_LOGIN, json, /its profile names another account/u);
    // Settled: a later poll writes nothing and says nothing more.
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "none");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.equal(h.said.filter((line) => UNPROVEN_RE.test(line)).length, 1);
  },
);

withSeat(
  "#181 proof (1b): the same with a daemon restart between the polls: recover halts, the fresh login live",
  async (h) => {
    const json = await killedThenLoggedIn(h, PERSON_LOGIN);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    haltedUnproven(h, PERSON_LOGIN, json, /its profile names another account/u);
  },
);

withSeat(
  "#181 proof (2): the same, the profile read refused (HTTP 401): halted, the fresh login live",
  async (h) => {
    const json = await killedThenLoggedIn(h, PERSON_LOGIN);
    h.world.profileStatus = 401;
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    haltedUnproven(h, PERSON_LOGIN, json, /its profile read was refused/u);
  },
);

/** The fake profile endpoint answering `answer` (a failed read) until `answered()` says stop. */
function profileFails(
  h: Rig,
  answer: () => Response | Promise<Response>,
): { stop: () => void } {
  const fetch = h.deps.fetch;
  let failing = true;
  h.deps.fetch = async (url, init) =>
    failing && url.endsWith("/api/oauth/profile")
      ? await answer()
      : await fetch(url, init);
  return {
    stop: () => {
      failing = false;
    },
  };
}

const TRANSIENT: Array<[string, () => Response | Promise<Response>]> = [
  [
    "throws",
    () => {
      throw new Error("socket hang up");
    },
  ],
  [
    "times out",
    () =>
      Promise.reject(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      ),
  ],
  ["answers HTTP 500", () => new Response("{}", { status: 500 })],
];

/** Waiting on a profile read with no answer: nothing written, the swap's own hold kept. */
function waitsUnread(
  h: Rig,
  login: string,
  json: string,
  waiting = "rollback_due",
): void {
  assert.equal(phase(h), waiting);
  assert.equal(liveText(h.s), login, "the login live");
  assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
  assert.deepEqual(failedBackups(h), [], "no .failed backup");
  assert.equal(tempThere(h.s), false);
  assert.equal(state(h).swap?.rolledBack, false);
  ownHoldKept(h);
  assert.ok(!h.said.some((line) => /halted/u.test(line)));
}

/** A halt past the bound of a profile-read wait names the profile read, never a seam. */
function pastBoundNamesTheRead(h: Rig): void {
  const why = state(h).swap?.why ?? "";
  assert.match(
    why,
    /the rollback's recorded bound passed while it waited \(whose login is live could not be read from its profile \(an error, a timeout or no answer\); asked again on the next poll\)/u,
  );
  assert.doesNotMatch(why, /seam/u, "not a seam wait");
  const said = h.said.filter((line) => /halted/u.test(line));
  assert.equal(said.length, 1, "said once");
  assert.match(said[0] ?? "", /could not be read from its profile/u);
  assert.doesNotMatch(said[0] ?? "", /seam/u);
}

for (const [name, answer] of TRANSIENT) {
  withSeat(
    `#181 proof (3): the same, the profile read ${name}: it waits, nothing written; the next poll's read matches: it restores (🌿 on #187, F4)`,
    async (h) => {
      // The fresh login is the target's own: it proves once an answer comes.
      h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
      const json = await killedThenLoggedIn(h, spareRefreshed());
      const failing = profileFails(h, answer);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
      waitsUnread(h, spareRefreshed(), json);
      failing.stop();
      h.clock.advance(5_000);
      assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
      assert.equal(liveText(h.s), h.s.liveBytes);
    },
  );
}

withSeat(
  "#181 proof (3) F4: a profile read that keeps failing past the rollback's bound: halted, nothing written",
  async (h) => {
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    const json = await killedThenLoggedIn(h, spareRefreshed());
    const by = state(h).swap?.rollbackBy ?? null;
    assert.equal(typeof by, "number", "the stop wait's bound runs");
    profileFails(h, () => new Response("{}", { status: 503 }));
    let result = await h.swap.rollback(EAR, "retry");
    let polls = 1;
    while (result === "rollback_due" && polls < 1_000) {
      waitsUnread(h, spareRefreshed(), json);
      h.clock.advance(30_000);
      result = await h.swap.rollback(EAR, "retry");
      polls += 1;
    }
    assert.equal(result, "halted");
    assert.ok(h.clock.now() >= (by as number), "halted only past the bound");
    pastBoundNamesTheRead(h);
    assert.equal(liveText(h.s), spareRefreshed());
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "#181 proof (3) F4: a written swap's rollback (no stop wait, so no bound yet) with no profile answer: a bound starts, and past it, halted",
  async (h) => {
    await written(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    // A person's fresh login to the target's own account: only its profile proves it.
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    plant(h.s.live, spareRefreshed());
    assert.equal(state(h).swap?.rollbackBy, null);
    profileFails(h, () => new Response("{}", { status: 500 }));
    const asked = h.clock.now();
    // Not yet due, only polled: it waits in the phase it is in.
    assert.equal(await h.swap.rollback(EAR, "retry"), "written");
    const by = state(h).swap?.rollbackBy ?? null;
    assert.equal(
      by,
      asked + SWAP_LIMITS.rollbackSeamMs,
      "bounded from the first unanswered read",
    );
    waitsUnread(h, spareRefreshed(), json, "written");
    h.clock.value = (by as number) + 1;
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    pastBoundNamesTheRead(h);
    assert.equal(liveText(h.s), spareRefreshed());
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "#181 proof (3) F4: a login changed while the rollback waits on an unanswered read: halted, the new login live",
  async (h) => {
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    const json = await killedThenLoggedIn(h, spareRefreshed());
    const failing = profileFails(h, () => new Response("{}", { status: 500 }));
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    // Between the polls another account's login lands; then the endpoint answers again.
    plant(h.s.live, PERSON_LOGIN);
    failing.stop();
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json);
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "#181 proof (3): the same, the profile read answers naming no account: a definite answer, halted at once",
  async (h) => {
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    const json = await killedThenLoggedIn(h, spareRefreshed());
    profileFails(h, () =>
      Response.json({ organization: { name: DUMMY.email } }),
    );
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    haltedUnproven(h, spareRefreshed(), json, /its profile names no account/u);
  },
);

withSeat(
  "#181 proof (4) control: the running seat refreshes its own token (the target's account) between polls, then our SIGTERM: proven by its profile, it restores",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    plant(h.s.live, spareRefreshed());
    h.world.capture = IDLE_BOX;
    const reads = profileReads(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(
      h.procs.terms,
      [CLAUDE, NEW_CLAUDE],
      "stopped by our SIGTERM",
    );
    assert.equal(profileReads(h), reads + 1, "proven by its profile");
    assert.equal(liveText(h.s), h.s.liveBytes, "the outgoing login is back");
    assert.ok(!h.said.some((line) => /halted/u.test(line)));
  },
);

withSeat(
  "#181 proof (4b) control: a person kills the seat and logs in afresh to the target's own account, no hold: the account the rollback moves off, so it restores",
  async (h) => {
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    await killedThenLoggedIn(h, spareRefreshed());
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    // The target's fresh login is kept as this rollback's .failed backup, as any restore keeps it.
    const [failed, ...more] = failedBackups(h);
    assert.deepEqual(more, []);
    assert.equal(
      readFileSync(join(h.s.backups, failed ?? ""), "utf8"),
      spareRefreshed(),
    );
  },
);

withSeat(
  "#181 proof (5) control: nothing changed (the seat stopped, the live file still the swap's own write): it restores, proven by its bytes, no profile read",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    resumedExits(h);
    const reads = profileReads(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.equal(
      profileReads(h),
      reads,
      "no profile read: the bytes are the swap's own",
    );
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "#181 proof (5b) control: nothing changed across our own SIGTERM: it restores, proven by its bytes",
  async (h) => {
    await inStopWait(h);
    const reads = profileReads(h);
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "rolled_back");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    assert.equal(profileReads(h), reads);
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "#181 proof: the rollback's own trigger was another account's profile and the seat then refreshed that login: unproven, halted (which account a refresh is can't be told from a person's login)",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    // dueWhileRunning's trigger: the target's stored token names main. The seat refreshes it.
    const refreshed = creds(DUMMY.spare, DUMMY.spareRefresh, NOW + 7_200_000);
    plant(h.s.live, refreshed);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    h.world.capture = IDLE_BOX;
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.deepEqual(h.procs.terms, [CLAUDE, NEW_CLAUDE]);
    haltedUnproven(h, refreshed, json, /its profile names another account/u);
  },
);

withSeat(
  "#181 proof (6): recover's rolling_back with another account's login live (no hold): halted, nothing relabelled; that site is proven by bytes (the outgoing backup), not by a profile",
  async (h) => {
    await crashAfterReverseRename(h);
    h.r.dead = false;
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    plant(h.s.live, PERSON_LOGIN);
    const reads = profileReads(h);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "halted");
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.equal(existsSync(relabelTemp(h.s)), false);
    assert.equal(profileReads(h), reads, "no profile read at that site");
  },
);

withSeat(
  "#181 proof (6b) control: recover's rolling_back with the outgoing login live: relabels, no profile read",
  async (h) => {
    await crashAfterReverseRename(h);
    h.r.dead = false;
    const reads = profileReads(h);
    const after = h.restart();
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.equal(liveText(h.s), h.s.liveBytes);
    assert.equal(
      Object.hasOwn(readJson(h.s).oauthAccount, "profileFetchedAt"),
      false,
    );
    assert.equal(profileReads(h), reads);
  },
);

withSeat(
  "#181 proof (7): the live file changes between the profile read and the write (a match on the old bytes): halted, nothing written",
  async (h) => {
    assert.equal(await dueWhileRunning(h), "rollback_due");
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    plant(h.s.live, spareRefreshed());
    resumedExits(h);
    const json = readFileSync(claudeJsonPath(h.s), "utf8");
    const late = spareRefreshed("dummy-swap-spare-late-access");
    const trap = duringFetch(h, "profile", () => plant(h.s.live, late));
    h.clock.advance(5_000);
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    assert.equal(trap.fired(), true, "the profile was read, and matched");
    assert.equal(liveText(h.s), late, "the late login live");
    assert.equal(readFileSync(claudeJsonPath(h.s), "utf8"), json, "no relabel");
    assert.deepEqual(failedBackups(h), []);
    assert.equal(tempThere(h.s), false);
    ownHoldKept(h);
  },
);

test("#181 proof (8): the rollback's reverse write rests on a proof of whose login is live, bound to the generation its final synchronous block re-reads; recover's relabel rests on the outgoing backup's bytes", () => {
  const source = readFileSync(
    new URL("../src/account-swap.ts", import.meta.url),
    "utf8",
  );
  const method = (head: string): string => {
    const start = source.indexOf(head);
    assert.ok(start > 0, `${head} is in the source`);
    const rest = source.slice(start + head.length);
    const next = rest.search(
      /^ {2}(?:private |public )?(?:async )?[a-zA-Z]+\(/mu,
    );
    return source
      .slice(start, start + head.length + (next === -1 ? rest.length : next))
      .replace(/\/\/.*$/gmu, "");
  };
  // The proof: the token and its generation from one checked read, the request with no await
  // before it, for the target's uuid; only a match (or the swap's own bytes) proves.
  const proof = method("private async targetProven(");
  const read = proof.indexOf("this.liveToken(ear, dir)");
  const ask = proof.indexOf("await readProfileMatches(");
  assert.ok(read > 0 && ask > read, "the token read, then the request");
  assert.equal(
    proof.slice(read, ask).includes("await "),
    false,
    "no await between the read of the bytes and the request",
  );
  assert.match(
    proof.slice(ask),
    /^await readProfileMatches\(\s*live\.token,\s*record\.toUuid,/u,
  );
  assert.match(proof, /record\.writtenGeneration/u);
  assert.match(proof, /asked === "match"/u);
  // Every rollback reverse write: the proof awaited before the method's last await, then acted
  // on, and its generation compared with the one re-read, after that last await.
  const sites: string[] = [];
  for (const head of ["private async rollbackNow("]) {
    const body = method(head);
    for (const m of body.matchAll(/this\.restore\(/gu)) {
      const at = m.index ?? 0;
      sites.push(head);
      const within = body.slice(0, body.lastIndexOf("\n", at));
      const lastAwait = within.lastIndexOf("await ");
      const proven = within.indexOf(
        "await this.targetProven(ear, record, dir)",
      );
      assert.ok(
        proven > 0 && proven < lastAwait,
        `${head}: proven before its last await`,
      );
      const tail = within.slice(lastAwait);
      // 🌿 on #187 (F1): rez's answer is the last await before the write, on every path (no
      // branch skips it after the profile read).
      assert.match(
        tail,
        /^await this\.ask\(ear, config\);/u,
        `${head}: rez asked after the proof, as the last await`,
      );
      const between = within.slice(proven, lastAwait);
      assert.equal(
        /\bif \(!?rezFresh\)/u.test(between),
        false,
        `${head}: no path skips rez after the proof`,
      );
      const reread = tail.indexOf("const now = this.generation(ear, dir)");
      const acted = tail.indexOf('"why" in proven');
      const bound = tail.indexOf("proven.generation !== now");
      assert.ok(
        reread > 0,
        `${head}: the generation re-read after the last await`,
      );
      assert.ok(acted > reread, `${head}: an unproven login halts there`);
      assert.ok(
        bound > acted,
        `${head}: the proof bound to the re-read generation`,
      );
    }
  }
  assert.equal(sites.length, 1, "one rollback reverse write site");
  // recover's reverse relabel: the live bytes are the outgoing backup, byte for byte, their own
  // generation re-read after the last await (a profile naming the target would refuse every
  // legitimate finish there: the live login is the outgoing account's).
  const recover = method("private async recoverNow(");
  const relabel = recover.indexOf("this.relabelFile(");
  const within = recover.slice(0, recover.lastIndexOf("\n", relabel));
  const pinned = within.indexOf("liveGeneration = read.stat.generation");
  const bytes = within.indexOf("sameBytes(live, old)");
  assert.ok(
    pinned > 0 && bytes > pinned,
    "the outgoing login proven by its bytes",
  );
  assert.match(
    within.slice(within.lastIndexOf("await ")),
    /nowGeneration !== liveGeneration/u,
  );
  // restore's own relabel follows its own rename and read-back with no await (r4's check).
});

for (const [name, login] of [
  ["holds no token", "{}"],
  ["is not JSON", "not credentials"],
] as Array<[string, string]>) {
  withSeat(
    `#181 proof (3b): running at poll N, killed and the live file ${name} before N+1: halted, nothing written over it`,
    async (h) => {
      const json = await killedThenLoggedIn(h, login);
      const reads = profileReads(h);
      assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
      assert.equal(profileReads(h), reads, "no token, so nothing asked");
      haltedUnproven(h, login, json, /no token could be read/u);
    },
  );
}

// ---- 🌿's review of #187 at 1bb563e (6207924100) ------------------------------------------------
//
// His repro tests were not posted (they stayed in his review worktree); these are rebuilt from the
// review's prose, under his names, with the file's own rig.

/**
 * A due rollback whose seat ran at poll N, then (before N+1) its own refresh of the target's
 * login landed and a person stopped it: the next poll's proof needs a profile read.
 */
async function refreshedThenStopped(h: Rig): Promise<void> {
  h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
  await killedThenLoggedIn(h, spareRefreshed());
}

withSeat(
  "review187 R5: after a restart (rez asked first, by the hold proof), rez reads not-held while the profile read is out: rez is asked again after it, nothing written",
  async (h) => {
    await refreshedThenStopped(h);
    const after = h.restart();
    let atFlip = -1;
    let atRename = -1;
    const trap = duringFetch(h, "profile", () => {
      atFlip = h.world.rezPolls;
      h.world.rezAnswer = () => "not-held";
    });
    h.r.hooks.beforeRename = (_from, to) => {
      if (to === h.s.live) atRename = h.world.rezPolls;
    };
    const result = await after.recover(EAR);
    assert.equal(trap.fired(), true);
    assert.ok(
      h.world.rezPolls > atFlip,
      `rez asks: at flip=${atFlip}, after=${h.world.rezPolls}`,
    );
    assert.equal(atRename, -1, "no reverse rename");
    assert.equal(result, "rollback_due");
    assert.equal(liveText(h.s), spareRefreshed());
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "review187 R5 control: the same flip with no restart (rez asked after the read): it waits, nothing written",
  async (h) => {
    await refreshedThenStopped(h);
    const trap = duringFetch(h, "profile", () => {
      h.world.rezAnswer = () => "not-held";
    });
    assert.equal(await h.swap.rollback(EAR, "retry"), "rollback_due");
    assert.equal(trap.fired(), true);
    assert.equal(liveText(h.s), spareRefreshed());
    assert.deepEqual(failedBackups(h), []);
    ownHoldKept(h);
  },
);

withSeat(
  "review187 R5 positive control: after a restart, rez still reading held after the profile read: it restores",
  async (h) => {
    await refreshedThenStopped(h);
    const after = h.restart();
    const asks = h.world.rezPolls;
    assert.equal(await after.recover(EAR), "rolled_back");
    assert.ok(
      h.world.rezPolls >= asks + 2,
      "asked by the hold proof and again after the read",
    );
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "review187 R3: a restart in writing; a person's login lands between recover's byte check and its generation read; a later rollback: halted, never restored over it without a profile read",
  async (h) => {
    await arm(h);
    h.r.hooks.afterRename = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    assert.equal(phase(h), "writing");
    h.r.hooks = {};
    h.r.dead = false;
    // After recover read the live bytes (the target's), and before it reads the live file's
    // generation: the first read of any other file (the backup) lands a person's login.
    let liveRead = false;
    let landed = false;
    h.r.hooks.afterOp = (op, path) => {
      if (op !== "read") return;
      if (path === h.s.live) liveRead = true;
      else if (liveRead && !landed) {
        landed = true;
        plant(h.s.live, PERSON_LOGIN);
      }
    };
    const after = h.restart();
    assert.equal(await after.recover(EAR), "written");
    h.r.hooks = {};
    assert.equal(landed, true);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    const reads = profileReads(h);
    h.clock.advance(5_000);
    const result = await after.rollback(EAR, "retry");
    assert.equal(
      profileReads(h),
      reads + 1,
      `profile reads during rollback: ${profileReads(h) - reads}`,
    );
    assert.equal(result, "halted");
    assert.match(state(h).swap?.why ?? "", UNPROVEN_RE);
    assert.equal(liveText(h.s), PERSON_LOGIN);
    assert.deepEqual(failedBackups(h), []);
  },
);

withSeat(
  "review187 R3 control: a restart in writing with nothing landing: written, and a later rollback restores on the swap's own bytes, no profile read",
  async (h) => {
    await arm(h);
    h.r.hooks.afterRename = () => {
      h.r.dead = true;
    };
    await h.swap.seam(EAR, SESSION, CLAUDE);
    h.r.hooks = {};
    h.r.dead = false;
    const after = h.restart();
    assert.equal(await after.recover(EAR), "written");
    const reads = profileReads(h);
    h.clock.advance(5_000);
    assert.equal(await after.rollback(EAR, "retry"), "rolled_back");
    assert.equal(profileReads(h), reads);
    assert.equal(liveText(h.s), h.s.liveBytes);
  },
);

withSeat(
  "review187 F4: a 401 on the profile read halts at once, with no wait",
  async (h) => {
    h.world.profiles.set(SPARE_REFRESHED, UUIDS.spare);
    const json = await killedThenLoggedIn(h, spareRefreshed());
    h.world.profileStatus = 401;
    assert.equal(await h.swap.rollback(EAR, "retry"), "halted");
    haltedUnproven(h, spareRefreshed(), json, /its profile read was refused/u);
  },
);
