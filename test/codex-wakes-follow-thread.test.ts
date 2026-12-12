/**
 * frond-ear#229: Codex restarts its MCP server around a compaction, so the new shim mints
 * a new id. #224 moves the earlier holder's letters when a tied hook names the same thread
 * under the new holder; the schedules and owed wakes that holder set stayed keyed to the
 * gone id, so `schedules owed: true` showed nothing. They now move with the letters, under
 * the same proof (a hook from the holder's own host process, naming the same thread).
 * Controls: another thread moves nothing, and a pushed ear never moves anything.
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
const HOUR = 60 * 60_000;

function setup(target: "codex" | "claude-channel" = "codex") {
  const h = harness(
    testConfig({
      ears: {
        scribe: { target, dms: true, attachCanary: false, channels: {} },
      },
    }),
  );
  const cli = h.attach(undefined, { role: "cli" });
  let id = 29_000;
  const report = async (
    extra: Record<string, unknown> = {},
    { tick = 1 }: { tick?: number } = {},
  ) => {
    const sent = ++id;
    h.clock.advance(1_000);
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
    h.clock.advance(tick);
    return result as { ok: boolean; text: string };
  };
  const shim = (sessionId: string) =>
    h.attach("scribe", { sessionId, hostPids: SHIM_HOST_PIDS });
  return { h, report, shim };
}

/** A holder ties the thread, sets an hourly schedule, and an occurrence comes due. */
async function setAndDue(s: ReturnType<typeof setup>, tie = true) {
  const first = s.shim(MINTED);
  if (tie) {
    await s.report();
  }
  const set = await s.h.call(first, "schedule", {
    every: "1h",
    note: "the hourly sweep: osprey",
  });
  assert.equal(set.ok, true, set.text);
  s.h.timers.advance(HOUR);
  first.close();
}

test("codex: the earlier holder's schedule and owed wake follow the thread to the new minted holder", async () => {
  const s = setup();
  try {
    await setAndDue(s);
    const next = s.shim(MINTED_AGAIN);
    const tied = await s.report();
    assert.equal(tied.ok, true, tied.text);
    const owed = await s.h.call(next, "schedules", { owed: true });
    assert.equal(owed.ok, true, owed.text);
    assert.match(owed.text, /the hourly sweep: osprey/u);
    const nonce = /ack nonce "([0-9a-f]+)"/u.exec(owed.text)?.[1];
    assert.ok(nonce, `a nonce to settle it: ${owed.text}`);
    const acked = await s.h.call(next, "ack", { nonce });
    assert.equal(acked.ok, true, acked.text);
    assert.match(acked.text, /settled/u);
    const listed = await s.h.call(next, "schedules", {});
    assert.match(listed.text, /osprey/u, "the schedule is the new holder's");
  } finally {
    s.h.dispose();
  }
});

test("codex control: a hook naming another thread under the new holder moves nothing", async () => {
  const s = setup();
  try {
    await setAndDue(s);
    const next = s.shim(MINTED_AGAIN);
    await s.report({ sessionId: OTHER_THREAD });
    const owed = await s.h.call(next, "schedules", { owed: true });
    assert.doesNotMatch(owed.text, /osprey/u);
  } finally {
    s.h.dispose();
  }
});

test("claude control: a pushed ear's schedule never moves to another session", async () => {
  const s = setup("claude-channel");
  try {
    // A pushed ear's hooks name the session itself; nothing ties a thread to a holder.
    await setAndDue(s, false);
    const next = s.shim(MINTED_AGAIN);
    await s.report({ sessionId: MINTED_AGAIN });
    const owed = await s.h.call(next, "schedules", { owed: true });
    assert.doesNotMatch(owed.text, /osprey/u);
  } finally {
    s.h.dispose();
  }
});

test("codex control: a promise's schedule stays with its first holder (a promise is never handed on)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    const set = await s.h.call(first, "schedule", {
      every: "1h",
      note: "the hourly sweep: osprey",
    });
    const scheduleId = Number(/schedule (\d+) set/u.exec(set.text)?.[1]);
    assert.ok(scheduleId, set.text);
    const made = await s.h.call(first, "promise", {
      idem_key: "fe229-kept",
      reason: "look again after the resume",
      body: "the promised look: heron",
      in_seconds: 600,
      assumed: [
        {
          claim: "the sweep schedule is active",
          settle: {
            check: "schedule_state",
            schedule_id: scheduleId,
            expect: "active",
          },
        },
      ],
    });
    assert.equal(made.ok, true, made.text);
    first.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    const line = (pattern: RegExp) =>
      listed.text.split("\n").find((row) => pattern.test(row)) ?? "";
    assert.match(
      line(/osprey/u),
      /set by this session/u,
      "the plain schedule moved",
    );
    assert.equal(
      line(/note: promise: look again after the resume/u),
      "",
      "the promise's schedule stays its first holder's, so this session isn't shown it",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex: a one-shot that fired and ended moves with its owed wake, so the successor can list and read it (🪨 🕯 🌫 on #232)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    const set = await s.h.call(first, "schedule", {
      at: s.h.clock.now() + 10 * 60_000,
      note: "the one-shot look: kingfisher",
    });
    assert.equal(set.ok, true, set.text);
    const id = Number(/schedule (\d+) set/u.exec(set.text)?.[1]);
    assert.ok(id, set.text);
    s.h.timers.advance(HOUR);
    first.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const owed = await s.h.call(next, "schedules", { owed: true });
    assert.match(owed.text, /kingfisher/u, "the owed wake moved");
    const listed = await s.h.call(next, "schedules", {});
    const row =
      listed.text.split("\n").find((line) => /kingfisher/u.test(line)) ?? "";
    assert.match(row, /set by this session/u, "the ended schedule moved too");
    assert.match(row, /\bdone\b/u, "and stays ended: it is not re-armed");
    assert.doesNotMatch(row, /\bactive\b/u);
    const read = await s.h.call(next, "schedules", { read: id });
    assert.equal(read.ok, true, read.text);
    assert.match(read.text, /kingfisher/u);
    const nonce = /ack nonce "([0-9a-f]+)"/u.exec(owed.text)?.[1];
    assert.ok(nonce, owed.text);
    const acked = await s.h.call(next, "ack", { nonce });
    assert.match(acked.text, /settled/u, "the successor settles it");
    const after = await s.h.call(next, "schedules", { owed: true });
    assert.doesNotMatch(
      after.text,
      /kingfisher/u,
      "nothing owed after the ack",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex control: a holder that served two threads hands a successor on T1 only what it set on T1 (🪨 on #232, #233)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "T1's sweep: osprey",
    });
    await s.report({ sessionId: OTHER_THREAD });
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "T2's sweep: heron",
    });
    const left = await s.h.call(first, "leave_letter", {
      reason: "on T2",
      body: "T2's thread in flight: heron",
    });
    assert.equal(left.ok, true, left.text);
    first.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    assert.doesNotMatch(listed.text, /heron/u, "T2's schedule is not T1's");
    assert.match(
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "",
      /set by this session/u,
      "T1's schedule, stamped T1, is (#233)",
    );
    const letters = await s.h.call(next, "letters", {});
    assert.doesNotMatch(
      letters.text,
      /by this session/u,
      "T2's letter is not handed to T1",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex: a holder that served only this thread still hands its work on, after another holder served another thread", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "T1's sweep: osprey",
    });
    first.close();
    const other = s.shim("auto-7c7c7c7c-1111-4222-8333-944444444444");
    await s.report({ sessionId: OTHER_THREAD });
    other.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    const row =
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "";
    assert.match(row, /set by this session/u);
  } finally {
    s.h.dispose();
  }
});

test("codex: a successor that already served another thread is still handed what was stamped with this one (#233; before it, 🪨 on #232, nothing)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "T1's sweep: osprey",
    });
    first.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report({ sessionId: OTHER_THREAD });
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    assert.match(
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "",
      /set by this session/u,
      "T1's schedule, stamped T1, is handed to a shim that was T2's too",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex control: a holder evicted from the record and back on T1 hands on only what it left since (🌻 🌫 on #232)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report();
    await s.report({ sessionId: OTHER_THREAD });
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "T2's sweep: heron",
    });
    first.close();
    for (let n = 0; n < 16; n += 1) {
      const passing = s.shim(
        `auto-${String(n).padStart(8, "0")}-1111-4222-8333-944444444444`,
      );
      await s.report({
        sessionId: `019b1c2d-${String(n).padStart(4, "0")}-7a8b-9c0d-1e2f3a4b5c6e`,
      });
      passing.close();
    }
    const back = s.shim(MINTED);
    await s.report();
    await s.h.call(back, "schedule", {
      every: "1h",
      note: "T1's sweep: osprey",
    });
    s.h.timers.advance(HOUR);
    back.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    assert.doesNotMatch(listed.text, /heron/u, "the older T2 schedule stays");
    const row =
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "";
    assert.match(row, /set by this session/u, "what it left since moves");
    const owed = await s.h.call(next, "schedules", { owed: true });
    assert.doesNotMatch(
      owed.text,
      /heron/u,
      "a fresh wake of the older schedule is still older work",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex: work set on the very tick the holder's record began moves by its stamp, not by the clock (#233; before it, 🌻 🌫 on #232, it stayed)", async () => {
  const s = setup();
  try {
    const first = s.shim(MINTED);
    await s.report({}, { tick: 0 });
    await s.h.call(first, "schedule", {
      every: "1h",
      note: "same tick: osprey",
    });
    first.close();
    const next = s.shim(MINTED_AGAIN);
    await s.report();
    const listed = await s.h.call(next, "schedules", {});
    assert.match(
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "",
      /set by this session/u,
      "stamped with the thread its tie named on that tick",
    );
  } finally {
    s.h.dispose();
  }
});

test("codex: single-thread continuity carries on past the first transfer (A → B → C) (🌫 on #232)", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await s.h.call(a, "schedule", { every: "1h", note: "T1's sweep: osprey" });
    const left = await s.h.call(a, "leave_letter", {
      reason: "before the compactions",
      body: "the thread in flight: osprey",
    });
    assert.equal(left.ok, true, left.text);
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report();
    b.close();
    const c = s.shim("auto-c0c0c0c0-1111-4222-8333-944444444444");
    await s.report();
    const listed = await s.h.call(c, "schedules", {});
    const row =
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "";
    assert.match(row, /set by this session/u, "the schedule reached C");
    const letters = await s.h.call(c, "letters", {});
    assert.match(letters.text, /by this session/u, "the letter reached C");
  } finally {
    s.h.dispose();
  }
});

test("codex control: inherited proof covers only what was handed on, not a holder's own work before its record (🌫 on #232)", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await s.h.call(a, "schedule", { every: "1h", note: "T1's sweep: osprey" });
    a.close();
    const b = s.shim(MINTED_AGAIN);
    s.h.clock.advance(1);
    await s.h.call(b, "schedule", { every: "1h", note: "unproven: heron" });
    await s.report();
    b.close();
    const c = s.shim("auto-c0c0c0c0-1111-4222-8333-944444444444");
    await s.report();
    const listed = await s.h.call(c, "schedules", {});
    assert.match(
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "",
      /set by this session/u,
      "the inherited schedule carries on",
    );
    assert.doesNotMatch(
      listed.text,
      /heron/u,
      "B's own work from before its record stays B's",
    );
  } finally {
    s.h.dispose();
  }
});
