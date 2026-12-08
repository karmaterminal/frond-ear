// #198: `frond-ear copilot-extension --ear <n> --allow-in <dir>` pre-allows the extension's
// launch in a lane's work dir, so an unattended Copilot CLI session (1.0.122 asks first)
// attaches without the consent dialog. It merges the entry Copilot's own "always allow in
// this repo" writes into $COPILOT_HOME/permissions-config.json, proven live on #198, under the
// key Copilot reads (#202: a repository's main root for a dir inside one).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// A namespace import, so each test fails on its own where the module lacks a name.
import * as copilot from "../src/copilot-permissions.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const ENTRY = {
  kind: "extension-permission-access",
  extensionName: "user:frond-ear",
};

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      ...(cwd ? { cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function setup(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "frond-ear-allow-in-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "copilot-home");
  const lane = join(root, "lane");
  const other = join(root, "other-lane");
  mkdirSync(lane);
  mkdirSync(other);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    COPILOT_HOME: home,
    FROND_EAR_SOCKET: join(root, "daemon.sock"),
  };
  delete env.FROND_EAR_TCP;
  const permissions = join(home, "permissions-config.json");
  const read = () => JSON.parse(readFileSync(permissions, "utf8")) as unknown;
  const install = (...dirs: string[]) =>
    run(
      [
        "copilot-extension",
        "--ear",
        "lane",
        ...dirs.flatMap((dir) => ["--allow-in", dir]),
      ],
      env,
    );
  return { root, home, lane, other, env, permissions, read, install };
}

test("allow-in: a missing permissions-config.json is created with exactly the entry, 0600, and read back", async (t) => {
  const { home, lane, permissions, read, install } = setup(t);
  const result = await install(lane);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [lane]: { tool_approvals: [ENTRY] } },
  });
  assert.equal(statSync(permissions).mode & 0o777, 0o600);
  assert.match(result.stdout, /read back/u);
  assert.ok(result.stdout.includes(lane), result.stdout);
  assert.ok(
    result.stdout.includes('"kind": "extension-permission-access"'),
    result.stdout,
  );
  // No temp file is left beside it.
  assert.deepEqual(
    (await import("node:fs"))
      .readdirSync(home)
      .filter((name) => name.startsWith("permissions-config.json")),
    ["permissions-config.json"],
  );
  // The Copilot home records the lane dir for the ear, for doctor (#202).
  assert.deepEqual(copilot.recordedLaneDirs(home, "lane"), [lane]);
});

test("allow-in: other locations, other kinds and other keys are kept; the entry is appended", async (t) => {
  const { home, lane, other, permissions, read, install } = setup(t);
  mkdirSync(home, { recursive: true });
  const before = {
    version: 3,
    locations: {
      [other]: {
        tool_approvals: [{ kind: "shell", command: "git status" }, ENTRY],
        trusted: true,
      },
      [lane]: {
        tool_approvals: [
          { kind: "extension-permission-access", extensionName: "user:other" },
        ],
        note: "kept",
      },
    },
    somethingElse: { a: 1 },
  };
  writeFileSync(permissions, JSON.stringify(before), { mode: 0o644 });
  const result = await install(lane);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    ...before,
    locations: {
      ...before.locations,
      [lane]: {
        tool_approvals: [...before.locations[lane]!.tool_approvals, ENTRY],
        note: "kept",
      },
    },
  });
  // Tightened to 0600 even though the file was 0644.
  assert.equal(statSync(permissions).mode & 0o777, 0o600);
});

test("allow-in: dedupes: a dir already allowed, the same dir twice, and a reinstall add nothing", async (t) => {
  const { lane, other, read, install, home, env } = setup(t);
  assert.equal((await install(lane, lane)).code, 0);
  assert.equal((await install(lane, other)).code, 0);
  const again = await install(lane);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /already allowed/u);
  assert.deepEqual(read(), {
    locations: {
      [lane]: { tool_approvals: [ENTRY] },
      [other]: { tool_approvals: [ENTRY] },
    },
  });
  // A reinstall without --allow-in keeps the recorded lane dirs, and touches no permission.
  const plain = await run(["copilot-extension", "--ear", "lane"], env);
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(copilot.recordedLaneDirs(home, "lane"), [lane, other]);
});

test("allow-in: Copilot's lock file left from an earlier run doesn't refuse (#202)", async (t) => {
  // Live on 1.0.122 (#202): Copilot creates permissions-config.json.transaction.lock at its
  // first start and never removes it; only a flock on it means a write is under way.
  const { home, lane, permissions, read, install } = setup(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(permissions, JSON.stringify({ locations: {} }));
  writeFileSync(`${permissions}.transaction.lock`, "");
  const result = await install(lane);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [lane]: { tool_approvals: [ENTRY] } },
  });
});

const FLOCK = spawnSync("flock", ["--version"]).status === 0;

test(
  "allow-in: refuses while Copilot holds its flock, and writes nothing (#202)",
  {
    skip:
      process.platform !== "linux" || !FLOCK
        ? "needs Linux and flock(1)"
        : false,
  },
  async (t) => {
    const { home, lane, permissions } = setup(t);
    mkdirSync(home, { recursive: true });
    writeFileSync(permissions, JSON.stringify({ locations: {} }));
    const lock = `${permissions}.transaction.lock`;
    writeFileSync(lock, "");
    const holder = spawn("flock", ["--exclusive", lock, "sleep", "30"], {
      stdio: "ignore",
    });
    t.after(() => holder.kill());
    for (
      let i = 0;
      i < 100 && (copilot.lockHolders(lock) ?? []).length === 0;
      i++
    ) {
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.ok(
      (copilot.lockHolders(lock) ?? []).length > 0,
      "flock(1) holds the lock",
    );
    assert.throws(
      () => copilot.allowExtensionIn(home, [lane], { lockWaitMs: 200 }),
      /transaction\.lock is held \(pid \d+/u,
    );
    assert.equal(
      readFileSync(permissions, "utf8"),
      JSON.stringify({ locations: {} }),
    );
  },
);

test("allow-in: a write of Copilot's between the merge's read and the rename is kept (#202)", (t) => {
  const { home, lane, other, permissions, read } = setup(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(permissions, JSON.stringify({ locations: {} }));
  const copilots = {
    locations: {
      [other]: { tool_approvals: [{ kind: "shell", command: "ls" }] },
    },
  };
  const result = copilot.allowExtensionIn(home, [lane], {
    beforeCommit: (attempt) => {
      // Copilot renames its own write in while ours waits in the temp file.
      if (attempt === 1) writeFileSync(permissions, JSON.stringify(copilots));
    },
  });
  assert.deepEqual(result.added, [lane]);
  assert.deepEqual(read(), {
    locations: {
      [other]: copilots.locations[other],
      [lane]: { tool_approvals: [ENTRY] },
    },
  });
  // A file that changes under every merge is left as its writer left it.
  let n = 0;
  assert.throws(
    () =>
      copilot.allowExtensionIn(home, [join(lane, "..", "x")], {
        attempts: 3,
        beforeCommit: () =>
          writeFileSync(permissions, JSON.stringify({ n: ++n })),
      }),
    /changed under each of 3 merges/u,
  );
  assert.deepEqual(read(), { n: 3 });
});

function git(...args: string[]): void {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=test", ...args],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
}

test("allow-in: a dir inside a git repo is allowed under the repo's root, as Copilot reads it (#202)", async (t) => {
  // Live on 1.0.122 (#202): started in repo/sub, Copilot's "always allow in this repo" wrote
  // the key repo; an entry under repo/sub was never read, and the launch still prompted.
  const { root, home, read, install } = setup(t);
  const repo = join(root, "repo");
  mkdirSync(join(repo, "sub", "deep"), { recursive: true });
  git("init", "-q", repo);
  const result = await install(join(repo, "sub", "deep"));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [repo]: { tool_approvals: [ENTRY] } },
  });
  assert.match(
    result.stdout,
    /keys a dir inside a git repository by the repository's root/u,
  );
  // The ledger keeps the lane asked for, and the key it mapped to then (🕯 on #202).
  assert.deepEqual(copilot.recordedLaneDirs(home, "lane"), [
    join(repo, "sub", "deep"),
  ]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, "frond-ear", "allow-in.json"), "utf8")),
    { ears: { lane: [{ lane: join(repo, "sub", "deep"), key: repo }] } },
  );
});

test("allow-in: a linked worktree is allowed under its main checkout's root, as Copilot reads it (#202)", async (t) => {
  // Live on 1.0.122 (#202): started in a linked worktree's subdir, Copilot wrote the main
  // checkout's root, not the worktree's.
  const { root, read, install } = setup(t);
  const repo = join(root, "repo");
  const worktree = join(root, "wt");
  git("init", "-q", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", repo, "worktree", "add", "-q", worktree);
  mkdirSync(join(worktree, "deep"));
  const result = await install(join(worktree, "deep"));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [repo]: { tool_approvals: [ENTRY] } },
  });
});

test("allow-in: a --separate-git-dir checkout is keyed by the checkout, even with its git dir named .git (🕯 on #202)", async (t) => {
  // Live on 1.0.122 (#202): started in a --separate-git-dir checkout whose git dir is
  // meta/.git, Copilot wrote the checkout (lane), not meta. ddc0ac1d wrote meta (🕯's repro).
  const { root, read, install } = setup(t);
  const lane = join(root, "sep-lane");
  mkdirSync(join(root, "meta"));
  git("init", "-q", "--separate-git-dir", join(root, "meta", ".git"), lane);
  mkdirSync(join(lane, "deep"));
  const result = await install(join(lane, "deep"));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [lane]: { tool_approvals: [ENTRY] } },
  });
  // A git dir named anything else: the same, keyed by the checkout.
  const other = join(root, "sep-other");
  git("init", "-q", "--separate-git-dir", join(root, "sep-git"), other);
  assert.equal((await install(other)).code, 0);
  assert.ok(
    other in (read() as { locations: Record<string, unknown> }).locations,
  );
});

test("allow-in: a linked worktree of a bare repository named .git is refused (🕯 on #202 at ea93dfa1)", async (t) => {
  // 🕯's repro: `git init --bare <parent>/.git` plus `worktree add`. ea93dfa1 keyed it by the
  // bare repo's parent, a key never observed live; there is no main checkout to key by.
  const { root, lane, permissions, install } = setup(t);
  assert.equal((await install(lane)).code, 0); // a grant on file, which the refusal must keep
  const seed = join(root, "seed");
  git("init", "-q", seed);
  git("-C", seed, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(join(root, "bareparent"));
  git("clone", "-q", "--bare", seed, join(root, "bareparent", ".git"));
  git(
    "-C",
    join(root, "bareparent", ".git"),
    "worktree",
    "add",
    "-q",
    join(root, "bwt"),
  );
  const before = readFileSync(permissions, "utf8");
  const refused = await install(join(root, "bwt"));
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /bare repository/u);
  assert.equal(readFileSync(permissions, "utf8"), before);
});

test("allow-in: a linked worktree of a separate-git-dir repo is keyed as Copilot reads it, or refused (#202)", async (t) => {
  // Live on 1.0.122 (#202): a linked worktree of the meta/.git repo above was keyed meta,
  // the checkout git's own worktree list names as main.
  const { root, permissions, read, install } = setup(t);
  const lane = join(root, "sep-lane");
  mkdirSync(join(root, "meta"));
  git("init", "-q", "--separate-git-dir", join(root, "meta", ".git"), lane);
  git("-C", lane, "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", lane, "worktree", "add", "-q", join(root, "lwt"));
  const linked = await install(join(root, "lwt"));
  assert.equal(linked.code, 0, linked.stderr);
  assert.deepEqual(Object.keys((read() as { locations: object }).locations), [
    join(root, "meta"),
  ]);
  // Its git dir not named .git: never observed, refused.
  const before = readFileSync(permissions, "utf8");
  const other = join(root, "sep-other");
  git("init", "-q", "--separate-git-dir", join(root, "sep-git"), other);
  git("-C", other, "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", other, "worktree", "add", "-q", join(root, "lwt2"));
  const refused = await install(join(root, "lwt2"));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /never seen to key/u);
  assert.equal(readFileSync(permissions, "utf8"), before);
});

test("allow-in: a dir inside a submodule is refused: its key was never observed (#202)", async (t) => {
  const { root, permissions, install } = setup(t);
  const upstream = join(root, "upstream");
  const top = join(root, "super");
  git("init", "-q", upstream);
  git("-C", upstream, "commit", "-q", "--allow-empty", "-m", "init");
  git("init", "-q", top);
  git(
    "-C",
    top,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    upstream,
    "mod",
  );
  const result = await install(join(top, "mod"));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /inside a submodule/u);
  assert.ok(!existsSync(permissions));
});

test("allow-in: / and $HOME are refused, and so is a dir whose repo root is $HOME (#202)", async (t) => {
  const { root, home, permissions, install } = setup(t);
  for (const dir of ["/", root]) {
    const result = await install(dir);
    assert.equal(result.code, 1, dir);
    assert.match(result.stderr, /far past one lane; refused/u);
  }
  // A dotfiles repo at $HOME: every dir under it maps to $HOME.
  git("init", "-q", root);
  mkdirSync(join(root, "lane-in-home"));
  const dotfiles = await install(join(root, "lane-in-home"));
  assert.equal(dotfiles.code, 1);
  assert.match(dotfiles.stderr, /\(\$HOME\)/u);
  assert.ok(!existsSync(permissions));
  assert.ok(!existsSync(join(home, "extensions", "frond-ear", "config.json")));
});

test("allow-in: a legacy permissions file a new permissions-config.json would orphan is refused (#202)", async (t) => {
  const { root, lane, install, env } = setup(t);
  // The default home (~/.copilot): Copilot migrates $XDG_CONFIG_HOME/.copilot's
  // permissions-config.json into it at start, unless ~/.copilot already has one.
  const defaultEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_CONFIG_HOME: join(root, "xdg"),
  };
  delete defaultEnv.COPILOT_HOME;
  const xdg = join(root, "xdg", ".copilot");
  mkdirSync(xdg, { recursive: true });
  writeFileSync(
    join(xdg, "permissions-config.json"),
    JSON.stringify({ locations: {} }),
  );
  const xdgRun = await run(
    ["copilot-extension", "--ear", "lane", "--allow-in", lane],
    defaultEnv,
  );
  assert.equal(xdgRun.code, 1);
  assert.match(xdgRun.stderr, /legacy Copilot permissions file/u);
  assert.ok(!existsSync(join(root, ".copilot", "permissions-config.json")));
  // An extensionless permissions-config in the home itself.
  const { home, permissions, install: installHere } = setup(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "permissions-config"), "{}");
  const here = await installHere(lane);
  assert.equal(here.code, 1);
  assert.match(here.stderr, /legacy Copilot permissions file/u);
  assert.ok(!existsSync(permissions));
  void install;
});

test("allow-in: a symlinked or relative dir is recorded by its real path", async (t) => {
  const { root, lane, other, read, install, env } = setup(t);
  const link = join(root, "lane-link");
  symlinkSync(lane, link);
  const result = await install(link);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(read(), {
    locations: { [lane]: { tool_approvals: [ENTRY] } },
  });
  // A relative path resolves against the working directory.
  const relative = await run(
    ["copilot-extension", "--ear", "lane", "--allow-in", "other-lane"],
    env,
    root,
  );
  assert.equal(relative.code, 0, relative.stderr);
  assert.deepEqual(Object.keys((read() as { locations: object }).locations), [
    lane,
    other,
  ]);
});

test("allow-in: a file, a missing path or an unreadable permissions file is refused, and nothing changes", async (t) => {
  const { root, home, lane, permissions, install } = setup(t);
  const file = join(root, "not-a-dir");
  writeFileSync(file, "x");
  const notDir = await install(file);
  assert.equal(notDir.code, 1);
  assert.match(notDir.stderr, /not a directory/u);
  const missing = await install(join(root, "nowhere"));
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--allow-in/u);
  assert.ok(!existsSync(permissions));

  mkdirSync(home, { recursive: true });
  writeFileSync(permissions, "{ not json");
  const garbled = await install(lane);
  assert.equal(garbled.code, 1);
  assert.match(garbled.stderr, /permissions-config\.json/u);
  assert.equal(readFileSync(permissions, "utf8"), "{ not json");

  writeFileSync(permissions, JSON.stringify({ locations: { [lane]: [] } }));
  const shape = await install(lane);
  assert.equal(shape.code, 1);
  assert.equal(
    readFileSync(permissions, "utf8"),
    JSON.stringify({ locations: { [lane]: [] } }),
  );
});

test("allow-in: a failed install leaves no launch allow behind (🕯 on #202)", async (t) => {
  // 🕯's repro at 7fc8d904: a valid lane plus a --dir that is a file exited 1 at mkdir, with
  // the grant already in permissions-config.json and nothing recording it.
  const { root, home, lane, permissions, env } = setup(t);
  const notADir = join(root, "a-file");
  writeFileSync(notADir, "x");
  const result = await run(
    [
      "copilot-extension",
      "--ear",
      "lane",
      "--dir",
      notADir,
      "--allow-in",
      lane,
    ],
    env,
  );
  assert.ok(!existsSync(permissions), "no grant");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no launch allow written/u);
  assert.equal(copilot.recordedLaneDirs(home, "lane"), undefined);
});

test("allow-in: two installs at once into one large file both keep their grant (🕯 on #202)", async (t) => {
  // 🕯's repro at 7fc8d904: two concurrent --allow-in runs against a 50 MB file both exited 0
  // and read back their own entry, and the file kept only one.
  const { home, lane, other, permissions, read, env } = setup(t);
  mkdirSync(home, { recursive: true });
  const filler: Record<string, unknown> = {};
  for (let i = 0; i < 300_000; i++) {
    filler[`/filler/${i}`] = {
      tool_approvals: [{ kind: "shell", command: "ls" }],
    };
  }
  writeFileSync(permissions, JSON.stringify({ locations: filler }));
  const [first, second] = await Promise.all([
    run(["copilot-extension", "--ear", "lane", "--allow-in", lane], env),
    run(["copilot-extension", "--ear", "lane", "--allow-in", other], env),
  ]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const locations = (read() as { locations: Record<string, unknown> })
    .locations;
  assert.deepEqual(locations[lane], { tool_approvals: [ENTRY] });
  assert.deepEqual(locations[other], { tool_approvals: [ENTRY] });
  assert.equal(Object.keys(locations).length, 300_002);
  assert.deepEqual(
    copilot.recordedLaneDirs(home, "lane")?.sort(),
    [lane, other].sort(),
  );
});

test("allow-in: another frond-ear's live writer lock is waited for, then refused; a dead one's is taken over (#202)", (t) => {
  const { home, lane, permissions, read } = setup(t);
  mkdirSync(home, { recursive: true });
  const lock = `${permissions}.frond-ear.lock`;
  // A live pid (this process) holds it: wait, then refuse, writing nothing.
  writeFileSync(lock, `${process.pid}\n`);
  assert.throws(
    () => copilot.allowExtensionIn(home, [lane], { writerWaitMs: 150 }),
    /held by another frond-ear/u,
  );
  assert.ok(!existsSync(permissions));
  // A pid that no longer exists: refused, never taken over, and left in place (🕯 on #202).
  writeFileSync(lock, "2147483646\n");
  assert.throws(
    () => copilot.allowExtensionIn(home, [lane]),
    /left by a frond-ear run that is gone \(pid 2147483646\)/u,
  );
  assert.equal(readFileSync(lock, "utf8"), "2147483646\n");
  assert.ok(!existsSync(permissions));
  // Its own lock is released after a write.
  rmSync(lock);
  copilot.allowExtensionIn(home, [lane]);
  assert.deepEqual(read(), {
    locations: { [lane]: { tool_approvals: [ENTRY] } },
  });
  assert.ok(!existsSync(lock), "released");
});

test("allow-in: two runs meeting one stale writer lock both refuse and leave it; neither takes it over (🕯 on #202)", async (t) => {
  // 🕯 at ddc0ac1d: two reclaimers of one stale lock could each unlink the other's fresh
  // lock and merge at once. Now no run removes a lock but its own: both refuse.
  const { home, lane, other, permissions, env } = setup(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(permissions, JSON.stringify({ locations: {} }));
  const lock = `${permissions}.frond-ear.lock`;
  writeFileSync(lock, "2147483646\n");
  const [first, second] = await Promise.all([
    run(["copilot-extension", "--ear", "lane", "--allow-in", lane], env),
    run(["copilot-extension", "--ear", "lane", "--allow-in", other], env),
  ]);
  for (const result of [first, second]) {
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /pid 2147483646/u);
  }
  assert.equal(readFileSync(lock, "utf8"), "2147483646\n");
  assert.equal(
    readFileSync(permissions, "utf8"),
    JSON.stringify({ locations: {} }),
  );
});

test("allow-in: a malformed lane ledger refuses the install and is left as it is (🕯 on #202)", async (t) => {
  // 🕯 at 3f166aa: a corrupt allow-in.json read as empty, and the next install rewrote it
  // with only the new ear, dropping every other ear's record.
  const { home, lane, permissions, install } = setup(t);
  const ledger = join(home, "frond-ear", "allow-in.json");
  mkdirSync(join(home, "frond-ear"), { recursive: true });
  for (const bytes of ["{not-json", JSON.stringify({ ears: { other: 5 } })]) {
    writeFileSync(ledger, bytes);
    const result = await install(lane);
    assert.equal(readFileSync(ledger, "utf8"), bytes, "left as it is");
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes(ledger), result.stderr);
    assert.ok(!existsSync(permissions), "no grant");
    assert.ok(
      !existsSync(join(home, "extensions", "frond-ear", "config.json")),
    );
  }
});
