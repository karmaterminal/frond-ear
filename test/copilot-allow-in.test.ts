// #198: `frond-ear copilot-extension --ear <n> --allow-in <dir>` pre-allows the extension's
// launch in a lane's work dir, so an unattended Copilot CLI session (1.0.122 asks first)
// attaches without the consent dialog. It merges the entry Copilot's own "always allow in
// this repo" writes into $COPILOT_HOME/permissions-config.json, proven live on #198.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  // The extension's config.json records the lane dir, for doctor.
  const config = JSON.parse(
    readFileSync(join(home, "extensions", "frond-ear", "config.json"), "utf8"),
  ) as { allowIn: string[] };
  assert.deepEqual(config.allowIn, [lane]);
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
  const config = JSON.parse(
    readFileSync(join(home, "extensions", "frond-ear", "config.json"), "utf8"),
  ) as { allowIn: string[] };
  assert.deepEqual(config.allowIn, [lane, other]);
});

test("allow-in: refuses while Copilot holds the transaction lock, and writes nothing", async (t) => {
  const { home, lane, permissions, install } = setup(t);
  mkdirSync(home, { recursive: true });
  writeFileSync(permissions, JSON.stringify({ locations: {} }));
  writeFileSync(`${permissions}.transaction.lock`, "");
  const result = await install(lane);
  assert.equal(result.code, 1);
  assert.match(
    result.stderr,
    /a Copilot session may be writing; stop it first/u,
  );
  assert.equal(
    readFileSync(permissions, "utf8"),
    JSON.stringify({ locations: {} }),
  );
  assert.ok(
    !existsSync(join(home, "extensions", "frond-ear", "config.json")),
    "nothing installed on a refusal",
  );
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
