/**
 * #177 X0, 🕯 on #219: the Codex launch exactly as the attach advice prints it. The
 * shim runs as its own process (node cli.ts shim) with only the env that advice names,
 * no CLAUDE_CODE_SESSION_ID, on a real Unix socket to the daemon. The pull paths need a
 * session id: schedule, leave_letter and letters pull must work there.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CLI, codexHooks, targetAdvice } from "../src/advice.ts";
import { listenUnix } from "../src/server.ts";
import { shimSessionId } from "../src/shim.ts";
import { harness, testConfig } from "./helpers.ts";

function codexConfig() {
  return testConfig({
    ears: {
      scribe: { target: "codex", dms: true, attachCanary: false, channels: {} },
    },
  });
}

/** The --env pairs of the advised `codex mcp add` command. */
function advisedEnv(socketPath: string): Record<string, string> {
  const ear = codexConfig().ears.scribe;
  assert.ok(ear);
  const advice = targetAdvice(
    { name: "scribe", ...ear },
    { FROND_EAR_SOCKET: socketPath },
  );
  assert.ok(advice);
  assert.ok(advice.attach.includes(`${CLI} shim`), advice.attach);
  const env: Record<string, string> = {};
  for (const [, key, value] of advice.attach.matchAll(/--env (\w+)=(\S+)/gu)) {
    env[key!] = value!;
  }
  return env;
}

async function launch(env: Record<string, string>, socketPath: string) {
  const h = harness(codexConfig());
  const server = await listenUnix(h.daemon, socketPath);
  // Only PATH and what the advice names: never this process's own Claude env.
  const child = spawn(process.execPath, [CLI, "shim"], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const answers = new Map<number, { text: string; isError: boolean }>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      const line = JSON.parse(buffer.slice(0, at)) as {
        id?: number;
        result?: { content?: Array<{ text: string }>; isError?: boolean };
      };
      buffer = buffer.slice(at + 1);
      if (typeof line.id === "number" && line.result) {
        answers.set(line.id, {
          text: line.result.content?.[0]?.text ?? "",
          isError: line.result.isError === true,
        });
      }
    }
  });
  let id = 0;
  const request = async (method: string, params: object) => {
    const n = ++id;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`,
    );
    const deadline = Date.now() + 10_000;
    while (!answers.has(n)) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${method}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return answers.get(n)!;
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-test", version: "0" },
  });
  return {
    h,
    call: (name: string, args: Record<string, unknown>) =>
      request("tools/call", { name, arguments: args }),
    close: async () => {
      child.stdin.end();
      child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      h.dispose();
    },
  };
}

test("codex launch as advised: the shim process with no Claude env mints its own session id, so schedule, leave_letter and letters pull work (🕯 on #219)", async () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-codex-launch-"));
  const socketPath = join(directory, "daemon.sock");
  const env = advisedEnv(socketPath);
  assert.equal(env.FROND_EAR_SESSION_ID, "auto");
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  const codex = await launch(env, socketPath);
  try {
    const set = await codex.call("schedule", {
      at: new Date(codex.h.clock.now() + 600_000).toISOString(),
      note: "check the build",
    });
    assert.equal(set.isError, false, set.text);
    const left = await codex.call("leave_letter", {
      reason: "before the compaction",
      body: "the thread in flight",
    });
    assert.equal(left.isError, false, left.text);
    const pulled = await codex.call("letters", { pull: true });
    assert.match(pulled.text, /1 letter from you/u);
    assert.match(pulled.text, /the thread in flight/u);
  } finally {
    await codex.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("codex launch control: without FROND_EAR_SESSION_ID=auto the same launch has no id, and schedule refuses", async () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-codex-launch-"));
  const socketPath = join(directory, "daemon.sock");
  const { FROND_EAR_SESSION_ID: _, ...env } = advisedEnv(socketPath);
  const codex = await launch(env, socketPath);
  try {
    const set = await codex.call("schedule", {
      at: new Date(codex.h.clock.now() + 600_000).toISOString(),
      note: "check the build",
    });
    assert.equal(set.isError, true);
    assert.match(set.text, /does not know this session's id/u);
  } finally {
    await codex.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shimSessionId: Claude's id wins; auto mints a fresh id per call; a fixed value is never taken", () => {
  assert.equal(
    shimSessionId({
      CLAUDE_CODE_SESSION_ID: "c1",
      FROND_EAR_SESSION_ID: "auto",
    }),
    "c1",
  );
  const a = shimSessionId({ FROND_EAR_SESSION_ID: "auto" });
  const b = shimSessionId({ FROND_EAR_SESSION_ID: "auto" });
  assert.match(a ?? "", /^auto-[0-9a-f-]{36}$/u);
  assert.notEqual(a, b);
  assert.equal(shimSessionId({ FROND_EAR_SESSION_ID: "shared-id" }), undefined);
  assert.equal(shimSessionId({}), undefined);
});

/** `frond-ear release --hook` as Codex runs it: no CLAUDE_PID, this test process its parent. */
async function codexHook(
  socketPath: string,
  input: Record<string, unknown>,
): Promise<{ code: number | null; out: string }> {
  // Both the shim and this hook are children of this test process, as both are of Codex.
  const hook = spawn(
    process.execPath,
    [CLI, "release", "--ear", "scribe", "--hook"],
    {
      env: { PATH: process.env.PATH ?? "", FROND_EAR_SOCKET: socketPath },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let out = "";
  hook.stdout.setEncoding("utf8");
  hook.stdout.on("data", (chunk: string) => {
    out += chunk;
  });
  hook.stdin.end(JSON.stringify(input));
  const code = await new Promise<number | null>((resolve) =>
    hook.on("close", resolve),
  );
  return { code, out };
}

async function withLetter(
  run: (
    socketPath: string,
    codex: Awaited<ReturnType<typeof launch>>,
  ) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-codex-launch-"));
  const socketPath = join(directory, "daemon.sock");
  const codex = await launch(advisedEnv(socketPath), socketPath);
  try {
    const left = await codex.call("leave_letter", {
      reason: "before the compaction",
      body: "the thread in flight: X2 end to end",
    });
    assert.equal(left.isError, false, left.text);
    await run(socketPath, codex);
  } finally {
    await codex.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("codex launch, X2: the interactive thread's release --hook (no CLAUDE_PID, Codex's own thread id, a transcript) prints the shim's letter inline", async () => {
  await withLetter(async (socketPath) => {
    const { code, out } = await codexHook(socketPath, {
      session_id: "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d",
      transcript_path:
        "/tmp/codex-home/sessions/2026/12/11/rollout-019b1c2d.jsonl",
      cwd: "/tmp/project",
      hook_event_name: "SessionStart",
      source: "compact",
    });
    assert.equal(code, 0, out);
    assert.match(out, /the thread in flight: X2 end to end/u);
    assert.match(out, /ack nonce "[^"]+" settles it/u);
  });
});

test("codex launch, X2 control (🕯 on #220): Codex's background memory session (same process, transcript_path null) gets no letter, and it stays waiting", async () => {
  await withLetter(async (socketPath, codex) => {
    const { code, out } = await codexHook(socketPath, {
      session_id: "019b1c2d-0000-7000-8000-00000000bead",
      transcript_path: null,
      cwd: "/tmp/codex-home",
      hook_event_name: "SessionStart",
      source: "startup",
    });
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /the thread in flight/u);
    assert.doesNotMatch(out, /ack nonce/u);
    const status = await codex.call("ear_status", {});
    const ear = (
      JSON.parse(status.text) as {
        ears: { sessionId?: string; letters: Record<string, number> }[];
      }
    ).ears[0];
    assert.equal(ear?.letters.waiting, 1, "the letter still waits");
    assert.equal(ear?.letters.deliveredUnsettled, 0, "nothing delivered");
    assert.match(ear?.sessionId ?? "", /^auto-/u, "the holder keeps its id");
  });
});

test("codex launch, X6: the advised SessionStart hook, run through a shell as Codex runs it, prints the shim's letter inline", async () => {
  await withLetter(async (socketPath) => {
    const hooks = codexHooks(
      { name: "scribe", target: "codex" },
      { FROND_EAR_SOCKET: socketPath },
    );
    const command = hooks.hooks.SessionStart?.[0]?.hooks[0]?.command;
    assert.ok(command);
    // Codex runs `<login shell> -lc <command>` (command_runner.rs); sh stands in for it.
    const hook = spawn("/bin/sh", ["-c", command], {
      env: { PATH: process.env.PATH ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    hook.stdout.setEncoding("utf8");
    hook.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    hook.stdin.end(
      JSON.stringify({
        session_id: "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d",
        transcript_path:
          "/tmp/codex-home/sessions/2026/12/11/rollout-019b1c2d.jsonl",
        cwd: "/tmp/project",
        hook_event_name: "SessionStart",
        source: "compact",
      }),
    );
    const code = await new Promise<number | null>((resolve) =>
      hook.on("close", resolve),
    );
    assert.equal(code, 0, out);
    assert.match(out, /the thread in flight: X2 end to end/u);
    assert.match(out, /ack nonce "[^"]+" settles it/u);
  });
});
