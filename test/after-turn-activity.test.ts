/**
 * #263, second review: another plugin's Stop hook (ralph-loop, security-guidance) can
 * continue a Stop without frond-ear's pressure hook knowing. The session's activity after
 * the Stop shows it: a PostToolUse pressure report from its main thread (not a subagent's,
 * which carries agent_id; nor a shim tool call, which can't say whose it is). A Stop
 * still in its grace is dropped; wakes the Stop armed that haven't fired go back to unarmed
 * for the next Stop. A UserPromptSubmit report marks a new turn. Also: promise takes
 * valid_from / valid_until and its wake leads with stale past them.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { PressureReport } from "../src/pressure.ts";
import { pressureHookInput, runPressure } from "../src/pressure.ts";

import { PRINCIPAL, ROOM, harness, testConfig } from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const GRACE = 2_000;

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

function wakes(shim: Shim) {
  return shim.connection.events().filter((event) => event.meta.kind === "wake");
}

async function cliMessage(
  h: H,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  const client = h.attach(undefined, { role: "cli" });
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await client.send({ id, ear: "scribe", ...fields } as never);
  const result = client.connection.results().find((item) => item.id === id);
  assert.ok(result, `${String(fields.type)} answered`);
  return result;
}

/** The seam hook's Stop report: a Stop another plugin may yet continue, unseen. */
const seam = (h: H) =>
  cliMessage(h, { type: "compact_seam", sessionId: A, event: "Stop" });

/** The pressure hook's report from `event`: PostToolUse is the turn running. */
const hook = (
  h: H,
  event: "PostToolUse" | "UserPromptSubmit",
  subagent = false,
) =>
  cliMessage(h, {
    type: "pressure",
    sessionId: A,
    event,
    ...(subagent ? { subagent: true } : {}),
    tokens: 90_000,
    band: null,
    boundary: null,
    at: h.clock.now(),
  });

async function afterTurn(h: H, shim: Shim, seconds: number): Promise<number> {
  const set = await h.call(shim, "schedule", {
    after_turn_seconds: seconds,
    note: "after this turn",
  });
  assert.equal(set.ok, true, set.text);
  return Number(/^schedule (\d+) set/u.exec(set.text)?.[1]);
}

const armedAt = (h: H, id: number) => h.store.wakes.schedule(id)?.armedAt;

test("foreign block, activity inside the grace: the waiting Stop is dropped, nothing is pushed mid-turn; the real Stop arms", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 0);
    await seam(h); // another plugin's Stop hook continues this turn; frond-ear isn't told
    h.timers.advance(GRACE / 2);
    await hook(h, "PostToolUse"); // the continued turn runs a tool
    h.timers.advance(10 * GRACE);
    assert.equal(armedAt(h, id), null);
    assert.equal(wakes(shim).length, 0, "not delivered mid-turn");

    const endAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, id), endAt);
    assert.equal(wakes(shim).length, 1, "delivered at the real turn end");
  } finally {
    h.dispose();
  }
});

test("foreign block, activity after the grace: an armed wake not yet fired goes back to unarmed, and the next Stop arms it", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    const firstAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(
      armedAt(h, id),
      firstAt,
      "armed: frond-ear heard no continuation",
    );

    // A shim tool call alone is not activity: a subagent's calls come the same way.
    h.timers.advance(MINUTE);
    const listed = await h.call(shim, "schedules", {});
    assert.equal(listed.ok, true, listed.text);
    assert.equal(armedAt(h, id), firstAt, "a shim call puts nothing back");
    // The continued turn's main thread runs a tool: its PostToolUse report.
    await hook(h, "PostToolUse");
    assert.equal(armedAt(h, id), null, "back to unarmed");
    assert.equal(h.store.wakes.schedule(id)?.nextDue, null);
    assert.equal(h.store.wakes.schedule(id)?.deferrals, 1);
    h.timers.advance(600 * SECOND);
    assert.equal(wakes(shim).length, 0, "not at the old due time");

    const endAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, id), endAt);
    h.timers.advance(300 * SECOND);
    assert.equal(wakes(shim).length, 1, "at the real turn end + 300 s");
  } finally {
    h.dispose();
  }
});

test("a UserPromptSubmit report is a new turn: activity after it leaves what the last Stop armed armed", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    const stopAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    await hook(h, "UserPromptSubmit");
    await hook(h, "PostToolUse");
    await h.call(shim, "schedules", {});
    assert.equal(
      armedAt(h, id),
      stopAt,
      "still armed: that Stop ended its turn",
    );
  } finally {
    h.dispose();
  }
});

test("a wake that already fired stays fired; activity only puts back what hasn't", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const fired = await afterTurn(h, shim, 0);
    const later = await afterTurn(h, shim, 600);
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(
      wakes(shim).length,
      1,
      "the offset-0 wake fired at the grace end",
    );
    await hook(h, "PostToolUse");
    assert.equal(h.store.wakes.schedule(fired)?.state, "done");
    assert.equal(armedAt(h, later), null, "the unfired one went back");
    assert.equal(wakes(shim).length, 1);
  } finally {
    h.dispose();
  }
});

test("deferrals are bounded: after 8, an armed wake stays armed", async () => {
  const h = harness(testConfig({ limits: { afterTurnGraceMs: 0 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 3_600);
    for (let round = 1; round <= 8; round += 1) {
      await seam(h);
      assert.notEqual(armedAt(h, id), null);
      await hook(h, "PostToolUse");
      assert.equal(armedAt(h, id), null, `deferred ${round}`);
      h.timers.advance(SECOND);
    }
    const stopAt = h.clock.now();
    await seam(h);
    await hook(h, "PostToolUse");
    assert.equal(armedAt(h, id), stopAt, "the ninth time it stays armed");
    assert.equal(h.store.wakes.schedule(id)?.deferrals, 8);
  } finally {
    h.dispose();
  }
});

test("a new turn inside the grace (UserPromptSubmit) arms the waiting Stop at once, at its own time; that turn's activity puts nothing back", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    const stopAt = h.clock.now();
    await seam(h);
    h.timers.advance(300); // a queued channel event starts the next turn at +0.3 s
    await hook(h, "UserPromptSubmit");
    assert.equal(
      armedAt(h, id),
      stopAt,
      "armed now, from the Stop that ended the turn",
    );
    h.timers.advance(GRACE);
    await hook(h, "PostToolUse"); // the new turn's first tool
    assert.equal(
      armedAt(h, id),
      stopAt,
      "the new turn's activity puts nothing back",
    );
    h.timers.advance(300 * SECOND - 300 - GRACE);
    assert.equal(wakes(shim).length, 1, "due at that Stop + 300 s");
  } finally {
    h.dispose();
  }
});

test("a background subagent's tool use (agent_id in the hook input) is not the session's activity", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 600);
    const stopAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE / 2);
    await hook(h, "PostToolUse", true); // inside the grace: the Stop still arms
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, id), stopAt);
    for (let call = 0; call < 20; call += 1) {
      h.timers.advance(10 * SECOND);
      await hook(h, "PostToolUse", true);
    }
    assert.equal(
      armedAt(h, id),
      stopAt,
      "still armed: the parent's turn ended",
    );
    assert.equal(h.store.wakes.schedule(id)?.deferrals, 0);
    h.timers.advance(600 * SECOND);
    assert.equal(wakes(shim).length, 1, "fires at Stop + 600 s");
  } finally {
    h.dispose();
  }
});

test("a put-back starts the wake's 6 h arm window again", async () => {
  const h = harness(testConfig({ limits: { afterTurnGraceMs: 0 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 60);
    h.timers.advance(5 * 60 * MINUTE); // 5 h after the ask
    await seam(h);
    await hook(h, "PostToolUse");
    const backAt = h.clock.now();
    assert.equal(h.store.wakes.schedule(id)?.unarmedSince, backAt);
    h.timers.advance(2 * 60 * MINUTE); // 7 h after the ask, 2 h after the put-back
    assert.equal(h.store.wakes.schedule(id)?.state, "active");
    await seam(h);
    assert.notEqual(armedAt(h, id), null, "the next Stop still arms it");
  } finally {
    h.dispose();
  }
});

const LINE = {
  claim: "figs answers in the room",
  settle: {
    check: "room_message",
    chat_id: ROOM,
    author_id: PRINCIPAL,
    expect: "present",
  },
};

test("an armed after-turn promise goes back to unarmed on activity, and its owner's next Stop arms it again", async () => {
  const h = harness(testConfig({ limits: { afterTurnGraceMs: 0 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const made = await h.call(shim, "promise", {
      idem_key: "activity-1",
      reason: "look again once this turn has ended",
      body: "read the answer first",
      assumed: [LINE],
      after_turn_seconds: 120,
    });
    assert.equal(made.ok, true, made.text);
    const id = Number(/^promise (\d+) made/u.exec(made.text)?.[1]);
    await seam(h);
    assert.notEqual(h.store.promises.get(id)?.armedAt, null);
    await hook(h, "PostToolUse");
    assert.equal(h.store.promises.get(id)?.armedAt, null, "back to unarmed");
    h.timers.advance(MINUTE);
    const endAt = h.clock.now();
    await seam(h);
    assert.equal(h.store.promises.get(id)?.armedAt, endAt);
    h.timers.advance(120 * SECOND);
    assert.ok(
      wakes(shim).some((wake) => wake.meta.promise_id === String(id)),
      "fires at the real turn end + 120 s",
    );
  } finally {
    h.dispose();
  }
});

test("promise: valid_until is kept, and its wake read after it leads with stale; malformed, it names its key", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const until = h.clock.now() + MINUTE;
    const made = await h.call(shim, "promise", {
      idem_key: "valid-1",
      reason: "look again",
      body: "read the answer first",
      assumed: [LINE],
      in_seconds: 180,
      valid_until: new Date(until).toISOString(),
    });
    assert.equal(made.ok, true, made.text);
    const id = Number(/^promise (\d+) made/u.exec(made.text)?.[1]);
    h.timers.advance(180 * SECOND);
    const wake = wakes(shim).find(
      (event) => event.meta.promise_id === String(id),
    );
    assert.ok(wake, "it came due");
    assert.ok(
      wake.content.startsWith(
        `stale: this was valid until ${new Date(until).toISOString().replace(".000Z", "Z")}; re-read before acting.`,
      ),
      wake.content.slice(0, 160),
    );
    assert.equal(wake.meta.stale, "true");
    assert.equal(wake.meta.valid_until, new Date(until).toISOString());

    const bad = await h.call(shim, "promise", {
      idem_key: "valid-2",
      reason: "r",
      body: "b",
      assumed: [LINE],
      in_seconds: 180,
      valid_until: "soon",
    });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /^valid_until must be an ISO 8601 time/u);
  } finally {
    h.dispose();
  }
});

test("the pressure hook passes only that a hook fired inside a subagent (agent_id present), never the id", () => {
  const base = {
    session_id: A,
    transcript_path: "/tmp/t.jsonl",
    hook_event_name: "PostToolUse",
  };
  assert.equal(pressureHookInput(JSON.stringify(base)).subagent, undefined);
  assert.equal(
    pressureHookInput(
      JSON.stringify({ ...base, agent_id: "agent-123", agent_type: "Explore" }),
    ).subagent,
    true,
  );
  assert.equal(
    pressureHookInput(JSON.stringify({ ...base, agent_type: "Explore" }))
      .subagent,
    undefined,
    "agent_type alone (an --agent session's main thread) is not a subagent",
  );

  const dir = mkdtempSync(join(tmpdir(), "fe-subagent-"));
  try {
    const transcript = join(dir, "s.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 89_890,
            cache_creation_input_tokens: 50,
            output_tokens: 50,
          },
        },
      })}\n`,
    );
    const reports: PressureReport[] = [];
    runPressure(["--hook", "--ear", "scribe"], {
      stdin: JSON.stringify({
        ...base,
        transcript_path: transcript,
        agent_id: "agent-secret-id",
      }),
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: { XDG_STATE_HOME: join(dir, "state") },
      onReading: (report) => reports.push(report),
    });
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.subagent, true);
    assert.doesNotMatch(JSON.stringify(reports[0]), /agent-secret-id/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
