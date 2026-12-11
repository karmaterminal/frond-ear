/**
 * #177 X2: a pull target's letters come back inline in the SessionStart hook's own output.
 * Codex injects that output into the model after a compaction (the 12-03 spike), so the
 * release itself is the delivery. The letter's owner is the ear holder's id (a Codex shim
 * mints `auto-<uuid>`), never the hook's session_id, which is Codex's own thread id. A hook
 * from another session id is tied to the holder only when the shim's own parent process (the
 * Codex that spawned it) is among the hook's ancestors. Each codex case has a control.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { harness, testConfig } from "./helpers.ts";

const MINTED = "auto-0b0e1d2c-3a4b-4c5d-8e6f-708192a3b4c5";
const CODEX_THREAD = "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d";
const CODEX_PID = 4242;
const SHIM_HOST_PIDS = [CODEX_PID, 4000, 1200];
const NONCE = "x2n0nce00001";

const config = (target: "codex" | "claude-channel") =>
  testConfig({
    ears: {
      scribe: { target, dms: true, attachCanary: false, channels: {} },
    },
  });

async function leftLetter(target: "codex" | "claude-channel") {
  const h = harness(config(target), { nonce: NONCE });
  const shim = h.attach("scribe", {
    sessionId: MINTED,
    hostPids: SHIM_HOST_PIDS,
  });
  const left = await h.call(shim, "leave_letter", {
    reason: "before the compaction",
    body: "the thread in flight: X2",
  });
  assert.equal(left.ok, true, left.text);
  const cli = h.attach(undefined, { role: "cli" });
  let id = 9_000;
  const release = async (extra: Record<string, unknown>) => {
    const sent = ++id;
    await cli.send({
      type: "release",
      id: sent,
      ear: "scribe",
      source: "compact",
      ...extra,
    } as never);
    const result = cli.connection.results().find((item) => item.id === sent);
    assert.ok(result, "the release answered");
    return result;
  };
  return { h, shim, release };
}

async function status(
  h: Awaited<ReturnType<typeof leftLetter>>["h"],
  shim: Awaited<ReturnType<typeof leftLetter>>["shim"],
) {
  const read = await h.call(shim, "ear_status");
  assert.equal(read.ok, true, read.text);
  return JSON.parse(read.text) as {
    ears: { sessionId?: string; letters: Record<string, number> }[];
  };
}

test("codex: the holder's own release prints the letter inline with the nonce that settles it", async () => {
  const { h, shim, release } = await leftLetter("codex");
  try {
    const result = await release({ sessionId: MINTED });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /the thread in flight: X2/u);
    assert.match(result.text, new RegExp(`ack nonce "${NONCE}"`, "u"));
    assert.equal(shim.connection.events().length, 0, "nothing pushed");
    const acked = await h.call(shim, "ack", { nonce: NONCE });
    assert.equal(acked.ok, true, acked.text);
    assert.match(acked.text, /1 letter settled/u);
    const after = await status(h, shim);
    assert.equal(after.ears[0]?.letters.settled, 1);
  } finally {
    h.dispose();
  }
});

// hookPids reach the daemon only from a hook with a transcript: the CLI withholds them for
// Codex's background memory session (transcript_path null, 🕯 on #220; the real-process
// control is in codex-launch.test.ts).
test("codex: a hook naming Codex's own thread id, under the shim's Codex process, gets the holder's letter", async () => {
  const { h, shim, release } = await leftLetter("codex");
  try {
    const result = await release({
      sessionId: CODEX_THREAD,
      hookPids: [5150, CODEX_PID, 4000, 1200],
    });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /the thread in flight: X2/u);
    assert.match(result.text, new RegExp(`ack nonce "${NONCE}"`, "u"));
    const after = await status(h, shim);
    assert.equal(
      after.ears[0]?.sessionId,
      MINTED,
      "the holder keeps its minted id: letters and wakes stay its own",
    );
    const acked = await h.call(shim, "ack", { nonce: NONCE });
    assert.match(acked.text, /1 letter settled/u);
  } finally {
    h.dispose();
  }
});

test("codex: a hook from another process tree is refused and its letter stays undelivered", async () => {
  const { h, shim, release } = await leftLetter("codex");
  try {
    const result = await release({
      sessionId: CODEX_THREAD,
      hookPids: [7777, 7000, 1200],
    });
    assert.equal(result.ok, false, result.text);
    assert.doesNotMatch(result.text, /the thread in flight/u);
    const after = await status(h, shim);
    assert.equal(after.ears[0]?.letters.deliveredUnsettled, 0);
    assert.equal(after.ears[0]?.letters.waiting, 1);
  } finally {
    h.dispose();
  }
});

test("codex: a hook that names another session and gives no pids prints no letter", async () => {
  const { h, shim, release } = await leftLetter("codex");
  try {
    const result = await release({ sessionId: CODEX_THREAD });
    assert.doesNotMatch(result.text, /the thread in flight/u);
    const after = await status(h, shim);
    assert.equal(after.ears[0]?.letters.deliveredUnsettled, 0);
  } finally {
    h.dispose();
  }
});

test("codex control: a claude-channel ear still pushes the letter as an event, not in the hook's text", async () => {
  const { h, shim, release } = await leftLetter("claude-channel");
  try {
    const result = await release({ sessionId: MINTED });
    assert.equal(result.ok, true, result.text);
    assert.doesNotMatch(result.text, /the thread in flight/u);
    const pushed = shim.connection
      .events()
      .filter((event) => /the thread in flight: X2/u.test(event.content));
    assert.equal(pushed.length, 1, "the letter went out as a channel event");
  } finally {
    h.dispose();
  }
});

test("codex control: hookPids never tie a claude-channel ear's hook (its tie is CLAUDE_PID)", async () => {
  const { h, shim, release } = await leftLetter("claude-channel");
  try {
    const result = await release({
      sessionId: CODEX_THREAD,
      hookPids: [5150, CODEX_PID],
    });
    assert.doesNotMatch(result.text, /delivered/u);
    const pushed = shim.connection
      .events()
      .filter((event) => /the thread in flight: X2/u.test(event.content));
    assert.equal(pushed.length, 0);
  } finally {
    h.dispose();
  }
});

test("codex: a tied hook clears a doubt an earlier untied hook left, and the holder keeps its minted id (🌻 on #220)", async () => {
  const { h, shim, release } = await leftLetter("codex");
  try {
    const untied = await release({ sessionId: CODEX_THREAD });
    assert.equal(untied.ok, false, untied.text);
    const refused = await h.call(shim, "schedule", {
      every: "1h",
      note: "the hourly sweep",
    });
    assert.equal(refused.ok, false, "in doubt: schedule refuses");
    const tied = await release({
      sessionId: CODEX_THREAD,
      hookPids: [5150, CODEX_PID, 4000, 1200],
    });
    assert.equal(tied.ok, true, tied.text);
    assert.match(tied.text, /the thread in flight: X2/u);
    const set = await h.call(shim, "schedule", {
      every: "1h",
      note: "the hourly sweep",
    });
    assert.equal(set.ok, true, set.text);
    const after = await status(h, shim);
    assert.equal(after.ears[0]?.sessionId, MINTED);
  } finally {
    h.dispose();
  }
});
