/**
 * frond-ear#230: a SessionStart release that arrives while no session holds the ear is
 * armed, to fire when the session attaches. On a pull target the hook names Codex's thread
 * id while the shim attaches under a minted id, so matching the two by id never fired it.
 * The arm keeps the hook's ancestor pids: a shim whose host process is among them is that
 * thread's holder, the thread is tied to it (its earlier holder's letters move), and the
 * letters come out in the next turn hook that names that thread from that process (never at
 * attach: the process alone can't say which thread it is on now, 🌻 on #231). Controls: a
 * shim from another process, the same process on another thread, a lapsed arm and an arm
 * with no pids fire nothing; a pushed ear keeps its id match.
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
const NONCE = "armedpull001";

const config = (target: "codex" | "claude-channel") =>
  testConfig({
    ears: {
      scribe: { target, dms: true, attachCanary: false, channels: {} },
    },
  });

function setup(target: "codex" | "claude-channel" = "codex") {
  const h = harness(config(target), { nonce: NONCE });
  const cli = h.attach(undefined, { role: "cli" });
  let id = 23_000;
  const send = async (message: Record<string, unknown>) => {
    const sent = ++id;
    h.clock.advance(1_000);
    await cli.send({ id: sent, ear: "scribe", ...message } as never);
    const result = cli.connection.results().find((item) => item.id === sent);
    assert.ok(result, "the cli message answered");
    // A tool call comes after its turn's hook: never on the same clock tick (#232).
    h.clock.advance(1);
    return result as { ok: boolean; text: string; notice?: string };
  };
  const report = (extra: Record<string, unknown> = {}) =>
    send({
      type: "pressure",
      sessionId: CODEX_THREAD,
      tokens: 40_000,
      band: 0,
      boundary: null,
      at: h.clock.now() + 1_000,
      event: "UserPromptSubmit",
      hookPids: HOOK_PIDS,
      ...extra,
    });
  const release = (extra: Record<string, unknown> = {}) =>
    send({
      type: "release",
      sessionId: CODEX_THREAD,
      source: "resume",
      hookPids: HOOK_PIDS,
      ...extra,
    });
  const shim = (sessionId: string, hostPids = SHIM_HOST_PIDS) =>
    h.attach("scribe", { sessionId, hostPids });
  return { h, report, release, shim };
}

/** A Codex session that left a letter under its minted id, then went (a resume ahead). */
async function leftAndGone(s: ReturnType<typeof setup>) {
  const before = s.shim(MINTED);
  await s.report();
  const left = await s.h.call(before, "leave_letter", {
    reason: "before the resume",
    body: "the thread in flight: merlin",
  });
  assert.equal(left.ok, true, left.text);
  before.close();
}

test("codex: a release armed before the shim attaches fires for the shim of that Codex process", async () => {
  const s = setup();
  try {
    await leftAndGone(s);
    const armed = await s.release();
    assert.equal(armed.ok, true, armed.text);
    assert.match(armed.text, /no session holds ear scribe yet/u);
    const holder = s.shim(MINTED_AGAIN);
    const tied = await s.h.call(holder, "ear_status", {});
    assert.match(tied.text, /"armed": true/u, "tied, not yet fired");
    const next = await s.report();
    assert.equal(next.ok, true, next.text);
    assert.match(next.notice ?? "", /the thread in flight: merlin/u);
    assert.match(next.notice ?? "", new RegExp(`ack nonce "${NONCE}"`, "u"));
    const again = await s.report();
    assert.equal(again.notice, undefined, "it fires once");
    const spent = await s.h.call(holder, "ear_status", {});
    assert.match(spent.text, /"armed": false/u, "the arm is spent");
    const acked = await s.h.call(holder, "ack", { nonce: NONCE });
    assert.match(acked.text, /1 letter settled/u);
  } finally {
    s.h.dispose();
  }
});

test("codex control: a shim from another process does not fire the arm", async () => {
  const s = setup();
  try {
    await leftAndGone(s);
    await s.release();
    const stranger = s.shim(MINTED_AGAIN, [9090, 4000, 1200]);
    const refused = await s.report();
    assert.equal(refused.ok, false, "its host is not among the hook's pids");
    assert.equal(refused.notice, undefined);
    const listed = await s.h.call(stranger, "letters", {});
    assert.match(
      listed.text,
      /by session auto-0b0/u,
      "the letter stays its first holder's",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex control: an arm that lapsed fires nothing", async () => {
  const s = setup();
  try {
    await leftAndGone(s);
    await s.release();
    s.h.clock.advance(11 * 60_000);
    s.shim(MINTED_AGAIN);
    const next = await s.report();
    assert.equal(next.ok, true, next.text);
    assert.equal(next.notice, undefined, "a lapsed arm is dropped");
  } finally {
    s.h.dispose();
  }
});

test("codex control: a release arming with no hook pids fires nothing for a minted shim", async () => {
  const s = setup();
  try {
    await leftAndGone(s);
    await s.release({ hookPids: undefined });
    s.shim(MINTED_AGAIN);
    const next = await s.report();
    assert.equal(next.notice, undefined, "no pids, no proof");
  } finally {
    s.h.dispose();
  }
});

test("codex: a compaction mark and a tied arm in the same hook release the letter once", async () => {
  const s = setup();
  try {
    const before = s.shim(MINTED);
    await s.report({ boundary: "2026-12-12T03:00:00.000Z" });
    const left = await s.h.call(before, "leave_letter", {
      reason: "before the resume",
      body: "the thread in flight: merlin",
    });
    assert.equal(left.ok, true, left.text);
    before.close();
    await s.release();
    const holder = s.shim(MINTED_AGAIN);
    const next = await s.report({ boundary: "2026-12-12T03:10:00.000Z" });
    assert.equal(
      (next.notice ?? "").split("the thread in flight: merlin").length - 1,
      1,
      "the letter once, not twice",
    );
    const spent = await s.h.call(holder, "ear_status", {});
    assert.match(spent.text, /"armed": false/u, "the mark spent the arm");
  } finally {
    s.h.dispose();
  }
});

test("codex control: the same Codex process on another thread neither takes nor is handed the armed thread's letter, and back on that thread it is (🌻 on #231, #233)", async () => {
  const s = setup();
  try {
    await leftAndGone(s);
    await s.release();
    s.shim(MINTED_AGAIN);
    const other = await s.report({ sessionId: OTHER_THREAD });
    assert.equal(other.notice, undefined, "a prompt on T2 releases nothing");
    const compacted = await s.report({
      sessionId: OTHER_THREAD,
      boundary: "2026-12-12T03:20:00.000Z",
    });
    assert.doesNotMatch(
      compacted.notice ?? "",
      /merlin/u,
      "T2's compaction is not handed T1's letter",
    );
    // Back on T1 the letter, stamped T1 when it was left, is handed to this shim though it
    // served T2 in between, and the armed release puts it out in this turn (#233). Before
    // the stamp, nothing recorded which thread it was left on, so it stayed its first
    // holder's (🪨 on #232).
    const resumed = await s.report();
    assert.match(resumed.notice ?? "", /the thread in flight: merlin/u);
  } finally {
    s.h.dispose();
  }
});

test("claude control: a pushed ear's arm still fires by id at attach, and only for that id", async () => {
  const s = setup("claude-channel");
  try {
    const first = s.shim(MINTED);
    const left = await s.h.call(first, "leave_letter", {
      reason: "before the compaction",
      body: "the thread in flight: merlin",
    });
    assert.equal(left.ok, true, left.text);
    first.close();
    await s.release({ sessionId: MINTED, hookPids: undefined });
    const stranger = s.shim(MINTED_AGAIN);
    const letters = (shim: typeof stranger) =>
      shim.connection.events().filter((event) => event.meta?.kind === "letter");
    assert.equal(letters(stranger).length, 0, "another id is not handed it");
    stranger.close();
    const same = s.shim(MINTED);
    assert.equal(letters(same).length, 1, "the same id is, at attach");
  } finally {
    s.h.dispose();
  }
});
