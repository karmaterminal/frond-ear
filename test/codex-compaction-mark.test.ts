/**
 * #177 X2, as the live run on Codex 0.172.0 found it (12-11): a manual /compact runs no
 * SessionStart hook, and Codex restarts its MCP server around it, so the new shim mints a
 * new id and the letter's owner is gone. Two fixes, each with a control:
 * - continuity: a tied hook naming the same Codex thread under a new minted holder moves
 *   the earlier holder's letters to the new one; another thread moves nothing;
 * - the trigger: the first pressure report from a turn (PostToolUse, UserPromptSubmit) that
 *   carries a new compaction boundary for the thread releases the letters into the hook's
 *   output (`notice`); the same boundary again, a first-seen thread, or a pushed ear, nothing.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { harness, testConfig } from "./helpers.ts";

const MINTED = "auto-0b0e1d2c-3a4b-4c5d-8e6f-708192a3b4c5";
const MINTED_AGAIN = "auto-5e34b4da-1716-4d2f-a479-8675ef888b25";
const CODEX_THREAD = "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d";
const OTHER_THREAD = "019b1c2d-0000-7a8b-9c0d-1e2f3a4b5c6d";
const CODEX_PID = 4242;
const SHIM_HOST_PIDS = [CODEX_PID, 4000, 1200];
const HOOK_PIDS = [5150, CODEX_PID, 4000, 1200];
const NONCE = "x2mark000001";
const BEFORE = "2026-12-11T20:19:00.000Z";
const AFTER = "2026-12-11T20:20:59.000Z";

const config = (target: "codex" | "claude-channel") =>
  testConfig({
    ears: {
      scribe: { target, dms: true, attachCanary: false, channels: {} },
    },
  });

function setup(target: "codex" | "claude-channel" = "codex") {
  const h = harness(config(target), { nonce: NONCE });
  const cli = h.attach(undefined, { role: "cli" });
  let id = 11_000;
  const report = async (extra: Record<string, unknown>) => {
    const sent = ++id;
    h.clock.advance(1_000); // each hook run is newer evidence than the last
    await cli.send({
      type: "pressure",
      id: sent,
      ear: "scribe",
      sessionId: CODEX_THREAD,
      tokens: 40_000,
      band: 0,
      boundary: null,
      at: h.clock.now(),
      event: "UserPromptSubmit",
      hookPids: HOOK_PIDS,
      ...extra,
    } as never);
    const result = cli.connection.results().find((item) => item.id === sent);
    assert.ok(result, "the report answered");
    // A tool call comes after its turn's hook: never on the same clock tick (#232).
    h.clock.advance(1);
    return result as { ok: boolean; text: string; notice?: string };
  };
  const shim = (sessionId: string) =>
    h.attach("scribe", { sessionId, hostPids: SHIM_HOST_PIDS });
  return { h, report, shim };
}

async function leave(
  h: ReturnType<typeof setup>["h"],
  holder: ReturnType<ReturnType<typeof setup>["shim"]>,
) {
  const left = await h.call(holder, "leave_letter", {
    reason: "before the compaction",
    body: "the thread in flight: kestrel",
  });
  assert.equal(left.ok, true, left.text);
}

test("codex: a new compaction boundary releases the holder's letter into the hook's output once", async () => {
  const { h, report, shim } = setup();
  try {
    const holder = shim(MINTED);
    const first = await report({ boundary: null });
    assert.equal(first.notice, undefined, "no compaction yet");
    await leave(h, holder);
    const compacted = await report({
      boundary: AFTER,
      tokens: null,
      band: null,
    });
    assert.equal(compacted.ok, true, compacted.text);
    assert.match(compacted.notice ?? "", /the thread in flight: kestrel/u);
    assert.match(
      compacted.notice ?? "",
      new RegExp(`ack nonce "${NONCE}"`, "u"),
    );
    const again = await report({ boundary: AFTER, tokens: 41_000, band: 0 });
    assert.equal(
      again.notice,
      undefined,
      "the same boundary releases nothing twice",
    );
    const acked = await h.call(holder, "ack", { nonce: NONCE });
    assert.match(acked.text, /1 letter settled/u);
  } finally {
    h.dispose();
  }
});

test("codex control: the first boundary a thread reports only records it", async () => {
  const { h, report, shim } = setup();
  try {
    const holder = shim(MINTED);
    await leave(h, holder);
    const first = await report({ boundary: BEFORE });
    assert.equal(first.notice, undefined, "an old compaction releases nothing");
    const next = await report({ boundary: AFTER });
    assert.match(next.notice ?? "", /kestrel/u, "a later one does");
  } finally {
    h.dispose();
  }
});

test("codex control: a Stop event or an untied hook releases nothing", async () => {
  const { h, report, shim } = setup();
  try {
    const holder = shim(MINTED);
    await report({ boundary: BEFORE });
    await leave(h, holder);
    const stop = await report({ boundary: AFTER, event: "Stop" });
    assert.equal(stop.notice, undefined, "only a turn's hooks carry it");
    const stranger = await report({
      boundary: "2026-12-11T20:30:00.000Z",
      hookPids: [5150, 777, 1],
    });
    assert.equal(stranger.ok, false, "another process's thread is refused");
    assert.equal(stranger.notice, undefined);
  } finally {
    h.dispose();
  }
});

test("claude control: a pushed ear's report never releases letters at a boundary", async () => {
  const { h, report, shim } = setup("claude-channel");
  try {
    const holder = shim(MINTED);
    await report({ sessionId: MINTED, boundary: BEFORE, hookPids: undefined });
    await leave(h, holder);
    const next = await report({
      sessionId: MINTED,
      boundary: AFTER,
      hookPids: undefined,
    });
    assert.equal(next.notice, undefined);
  } finally {
    h.dispose();
  }
});

test("codex: the same thread under a new minted holder keeps the letter the old holder left", async () => {
  const { h, report, shim } = setup();
  try {
    const before = shim(MINTED);
    await report({ boundary: null });
    await leave(h, before);
    // Codex restarts its MCP server around the compaction: the shim goes, a new one mints anew.
    before.close();
    shim(MINTED_AGAIN);
    const compacted = await report({
      boundary: AFTER,
      tokens: null,
      band: null,
    });
    assert.match(compacted.notice ?? "", /the thread in flight: kestrel/u);
    assert.ok(
      h.logs.some(
        (line) =>
          line.includes("letters.pull_reowned") && line.includes('"moved":1'),
      ),
      "the move is logged",
    );
  } finally {
    h.dispose();
  }
});

test("codex control: another thread under the new holder takes nothing", async () => {
  const { h, report, shim } = setup();
  try {
    const before = shim(MINTED);
    await report({ boundary: null });
    await leave(h, before);
    before.close();
    shim(MINTED_AGAIN);
    await report({ sessionId: OTHER_THREAD, boundary: null });
    const compacted = await report({
      sessionId: OTHER_THREAD,
      boundary: AFTER,
      tokens: null,
      band: null,
    });
    assert.equal(
      compacted.notice,
      undefined,
      "a different thread is a different session",
    );
  } finally {
    h.dispose();
  }
});

test("codex: a thread left for another and resumed (T1 → T2 → T1) keeps its letter and boundary (🌻 on #224)", async () => {
  const { h, report, shim } = setup();
  try {
    const first = shim(MINTED);
    await report({ boundary: null });
    await leave(h, first);
    first.close();
    const second = shim(MINTED_AGAIN);
    await report({ sessionId: OTHER_THREAD, boundary: null });
    second.close();
    shim("auto-7c7c7c7c-1111-4222-8333-944444444444");
    const resumed = await report({ boundary: AFTER, tokens: null, band: null });
    assert.match(resumed.notice ?? "", /the thread in flight: kestrel/u);
  } finally {
    h.dispose();
  }
});

test("codex control: past the bound of 16 threads, the oldest thread is forgotten and moves nothing", async () => {
  const { h, report, shim } = setup();
  try {
    const first = shim(MINTED);
    await report({ boundary: null });
    await leave(h, first);
    for (let n = 0; n < 16; n += 1) {
      await report({
        sessionId: `019b1c2d-${String(n).padStart(4, "0")}-7a8b-9c0d-1e2f3a4b5c6e`,
        boundary: null,
      });
    }
    first.close();
    shim(MINTED_AGAIN);
    const back = await report({ boundary: AFTER, tokens: null, band: null });
    assert.equal(
      back.notice,
      undefined,
      "a forgotten thread is a first-seen one",
    );
  } finally {
    h.dispose();
  }
});
