// A refused live reload (#189). #188 made the loader refuse a key it doesn't read; a live reload
// that hits one keeps the running config and logs `config.reload_rejected`, and until #189 that
// line in the journal was all there was. The next restart then exits 1 on the same file, and an
// ear that won't start looks just like a quiet room. Real processes here: a dry-run daemon on
// its own socket, the channel shim, and the MCP SDK client standing in for Claude Code. The
// config file is rewritten on disk, so the reload is the daemon's own (its watcher, its catch).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { runDoctor } from "../src/onboard.ts";
import { BOT, CHANNEL, PRINCIPAL } from "./helpers.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

const GOOD = {
  botUserId: BOT,
  principals: [PRINCIPAL],
  ears: {
    scribe: {
      target: "claude-channel",
      attachCanary: true,
      channels: { [CHANNEL]: "mentions" },
    },
  },
};

/** GOOD with a misspelt ear setting: #188 refuses it, naming the real one. */
const BAD = {
  ...GOOD,
  ears: { scribe: { ...GOOD.ears.scribe, attachCanery: true } },
};

interface ChannelNotification {
  content: string;
  meta: Record<string, string>;
}

interface Rejection {
  said: string;
  kind: string;
  at: string;
  since: string;
  refusals: number;
  runningConfigLoadedAt: string;
  path?: string;
  reason?: string;
  hint?: string;
}

interface EarView {
  ear: string;
  paused: boolean;
  reloadRejected?: Rejection;
}

async function waitFor<T>(
  probe: () => T | undefined,
  what: string,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The environment of a daemon that can only be this test's: no seat's ear variables. */
function isolated(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("FROND_EAR_") && !key.startsWith("DISCORD_")) {
      env[key] = value;
    }
  }
  return Object.assign(env, {
    XDG_STATE_HOME: join(directory, "state"),
    XDG_RUNTIME_DIR: directory,
    FROND_EAR_CONFIG: join(directory, "frond-ear.json"),
    FROND_EAR_DATABASE: join(directory, "state", "ear.db"),
    FROND_EAR_ATTACHMENTS: join(directory, "attachments"),
    FROND_EAR_SOCKET: join(directory, "run", "daemon.sock"),
  });
}

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** `doctor` in this process, against the test daemon's socket: its JSON and its text. */
async function doctor(
  configPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  checks: Array<{
    name: string;
    ok: boolean;
    required: boolean;
    detail: string;
    hint?: string;
  }>;
  text: string;
}> {
  const runOnce = async (json: boolean) => {
    let out = "";
    const sink = {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    } as unknown as NodeJS.WritableStream;
    await runDoctor(
      [
        "--config",
        configPath,
        "--timeout-ms",
        "3000",
        ...(json ? ["--json"] : []),
      ],
      { stdin: process.stdin, stdout: sink, stderr: sink, env },
    );
    return out;
  };
  const report = JSON.parse(await runOnce(true)) as {
    checks: Array<{
      name: string;
      ok: boolean;
      required: boolean;
      detail: string;
      hint?: string;
    }>;
  };
  return { checks: report.checks, text: await runOnce(false) };
}

test("a live reload refused for an unknown key keeps the previous config and says so in ear_status, status and doctor, until a reload is taken (#189)", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-reload-"));
  const env = isolated(directory);
  const configPath = env.FROND_EAR_CONFIG!;
  const socket = env.FROND_EAR_SOCKET!;
  writeFileSync(configPath, JSON.stringify(GOOD));

  let daemonStderr = "";
  const daemon: ChildProcess = spawn(
    process.execPath,
    [CLI, "daemon", "--dry-run"],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  daemon.stderr?.on("data", (chunk: Buffer) => {
    daemonStderr += chunk.toString();
  });
  const client = new Client(
    { name: "fake-claude-code", version: "0.0.0" },
    { capabilities: {} },
  );
  t.after(async () => {
    await client.close().catch(() => undefined);
    daemon.kill("SIGTERM");
    await new Promise((resolve) => daemon.once("close", resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  /** How many times the daemon's journal has logged `event`. */
  const logged = (event: string) =>
    daemonStderr
      .split("\n")
      .filter((line) => line.includes(`"event":"${event}"`)).length;

  await waitFor(() => (existsSync(socket) ? true : undefined), "daemon socket");
  const notifications: ChannelNotification[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    if (notification.method === "notifications/claude/channel") {
      notifications.push(notification.params as unknown as ChannelNotification);
    }
  };
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "shim"],
      env: {
        ...(env as Record<string, string>),
        FROND_EAR_EAR: "scribe",
        CLAUDE_CODE_SESSION_ID: "session-reload",
      },
      stderr: "inherit",
    }),
  );
  const earStatus = async (): Promise<EarView> => {
    const result = await client.callTool({ name: "ear_status", arguments: {} });
    assert.notEqual(result.isError, true);
    return JSON.parse(
      (result.content as Array<{ text: string }>)[0]?.text ?? "{}",
    ) as EarView;
  };
  const rejectedNotices = () =>
    notifications.filter((item) => item.meta.kind === "reload_rejected");
  // The shim holds events until the client listens; past the attach event they flow in order,
  // so a tool's answer arrives after any event the daemon pushed before it.
  await waitFor(
    () => notifications.find((item) => item.meta.kind === "attach"),
    "attach event",
  );
  assert.equal((await earStatus()).ear, "scribe");

  // A valid reload is taken, as before: the watcher is live and the pause is in force.
  writeFileSync(configPath, JSON.stringify({ ...GOOD, paused: true }));
  await waitFor(
    () => (logged("config.reloaded") === 1 ? true : undefined),
    "the first reload",
  );
  const paused = await earStatus();
  assert.equal(paused.paused, true);
  assert.equal(paused.reloadRejected, undefined, "nothing refused yet");

  // The edit lifts the pause but misspells a setting: #188 refuses the whole file.
  writeFileSync(configPath, JSON.stringify({ ...BAD, paused: false }));
  await waitFor(
    () => (logged("config.reload_rejected") === 1 ? true : undefined),
    "the refused reload",
  );
  const refused = await earStatus();
  assert.equal(refused.paused, true, "the daemon is on the previous config");
  const rejection = refused.reloadRejected;
  assert.ok(rejection, "ear_status shows the refused reload");
  assert.equal(rejection.kind, "unknown_key");
  assert.equal(rejection.path, "ears.scribe.attachCanery");
  assert.match(
    rejection.reason ?? "",
    /^ears\.scribe\.attachCanery: unknown key, not a setting; did you mean ears\.scribe\.attachCanary\?/u,
  );
  assert.match(
    rejection.hint ?? "",
    /use ears\.scribe\.attachCanary instead of ears\.scribe\.attachCanery, or delete it/u,
  );
  assert.equal(rejection.refusals, 1);
  assert.equal(rejection.since, rejection.at);
  assert.ok(Number.isFinite(Date.parse(rejection.at)), rejection.at);
  assert.ok(
    Date.parse(rejection.runningConfigLoadedAt) <= Date.parse(rejection.at),
    "the running config was loaded before the refusal",
  );
  assert.match(
    rejection.said,
    /still running on the config it loaded at .*its next restart .*would exit 1 on this file/u,
  );
  // One notice reached the session: the refusal, where it is, and what stands.
  assert.equal(rejectedNotices().length, 1);
  const notice = rejectedNotices()[0]!;
  assert.match(notice.content, /ears\.scribe\.attachCanery/u);
  assert.match(notice.content, /still running on the config it loaded at/u);
  assert.match(notice.content, /ear_status/u);

  // The same bad file again (an editor's second write, a tool rewriting it): counted, no new notice.
  writeFileSync(configPath, JSON.stringify({ ...BAD, paused: false }));
  await waitFor(
    () => (logged("config.reload_rejected") === 2 ? true : undefined),
    "the second refused reload",
  );
  const again = await earStatus();
  assert.equal(again.paused, true);
  assert.equal(again.reloadRejected?.refusals, 2);
  assert.equal(again.reloadRejected?.since, rejection.since);
  assert.ok(Date.parse(again.reloadRejected!.at) >= Date.parse(rejection.at));
  // ear_status's answer went out after anything the refusal pushed: still one notice.
  assert.equal(rejectedNotices().length, 1, "no notice for the same refusal");

  // `frond-ear status --ear` is the same one-ear view; plain `status` carries it whole.
  const scoped = await run(["status", "--ear", "scribe"], env);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.deepEqual(
    (JSON.parse(scoped.stdout) as EarView).reloadRejected,
    again.reloadRejected,
  );
  const whole = await run(["status"], env);
  assert.equal(whole.code, 0, whole.stderr);
  assert.deepEqual(
    (JSON.parse(whole.stdout) as EarView).reloadRejected,
    again.reloadRejected,
  );

  // doctor says it: a required check, with the path, what stands, and the fix.
  const pending = await doctor(configPath, env);
  const check = pending.checks.find((item) => item.name === "config reload");
  assert.ok(check, `doctor has a config reload check: ${pending.text}`);
  assert.equal(check.ok, false);
  assert.equal(check.required, true);
  assert.match(check.detail, /ears\.scribe\.attachCanery/u);
  assert.match(check.detail, /refused 2 reloads/u);
  assert.match(check.detail, /still running on the config it loaded at/u);
  assert.match(check.detail, /next restart .*would exit 1/u);
  assert.match(check.hint ?? "", /use ears\.scribe\.attachCanary instead/u);
  assert.match(pending.text, /✗ config reload: /u);
  assert.match(pending.text, /\n {6}fix: .*ears\.scribe\.attachCanary/u);

  // The fix is taken like any valid reload, and the record goes with it.
  writeFileSync(configPath, JSON.stringify({ ...GOOD, paused: false }));
  await waitFor(
    () => (logged("config.reloaded") === 2 ? true : undefined),
    "the fixed reload",
  );
  const fixed = await earStatus();
  assert.equal(fixed.paused, false, "the fixed config is in force");
  assert.equal(fixed.reloadRejected, undefined, "the record goes");
  const clear = await doctor(configPath, env);
  assert.equal(
    clear.checks.some((item) => item.name === "config reload"),
    false,
    clear.text,
  );
  assert.equal(clear.checks.find((item) => item.name === "config")?.ok, true);
  assert.equal(rejectedNotices().length, 1, "a taken reload sends no notice");
});

test("a daemon started on a config with an unknown key still exits 1, naming the key (#188 unchanged by #189)", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-reload-start-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = isolated(directory);
  writeFileSync(env.FROND_EAR_CONFIG!, JSON.stringify(BAD));
  const started = await run(["daemon", "--dry-run"], env);
  assert.equal(started.code, 1);
  assert.match(started.stderr, /ears\.scribe\.attachCanery: unknown key/u);
  assert.equal(existsSync(env.FROND_EAR_SOCKET!), false, "it never listened");
});
