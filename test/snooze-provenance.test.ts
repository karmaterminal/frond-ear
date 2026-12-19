/**
 * #263, second half: configurable schedule caps (many wakes in one turn), a wake due
 * mid-turn delivered at once, `schedules` snooze with a cap that is never silent, and
 * provenance on every wake (who asked, when, in which turn; valid_until's stale lead).
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { DatabaseSync } from "node:sqlite";

import { harness, testConfig } from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** frond-ear's text form of a time: ISO 8601 without milliseconds. */
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/u, "Z");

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

const stop = (h: H, sessionId: string) =>
  cliMessage(h, { type: "compact_seam", sessionId, event: "Stop" });

async function setAt(
  h: H,
  shim: Shim,
  inMs: number,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const set = await h.call(shim, "schedule", {
    at: new Date(h.clock.now() + inMs).toISOString(),
    note: "look at the review again",
    ...extra,
  });
  assert.equal(set.ok, true, set.text);
  const id = /^schedule (\d+) set/u.exec(set.text)?.[1];
  assert.ok(id, set.text);
  return Number(id);
}

test("caps: the defaults hold 40 wakes laid down in one turn; the 49th of a session is refused, naming the config key", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    for (let index = 0; index < 40; index += 1) {
      await setAt(h, shim, (index + 1) * 10 * MINUTE);
    }
    for (let index = 0; index < 8; index += 1) {
      await setAt(h, shim, (index + 41) * 10 * MINUTE);
    }
    const refused = await h.call(shim, "schedule", {
      at: new Date(h.clock.now() + 20 * HOUR).toISOString(),
      note: "one too many",
    });
    assert.equal(refused.ok, false);
    assert.match(
      refused.text,
      /limit per session is 48, limits\.schedulesPerSession/u,
    );
    const status = h.daemon.status("scribe") as {
      ears: Array<{ schedules: { caps?: unknown; active: number } }>;
    };
    assert.equal(status.ears[0]?.schedules.active, 48);
  } finally {
    h.dispose();
  }
});

test("caps: config validation (at least 1, at most 1000, per-session at most per-ear; maxSnoozes at least 1); an unset session cap follows a lowered ear cap", () => {
  const base = testConfig();
  assert.equal(base.limits.schedulesPerSession, 48);
  assert.equal(base.limits.schedulesPerEar, 96);
  assert.equal(base.limits.maxSnoozes, 5);
  const raw = (limits: Record<string, unknown>) => testConfig({ limits });
  assert.throws(
    () => raw({ schedulesPerSession: 0 }),
    /limits\.schedulesPerSession/u,
  );
  assert.throws(
    () => raw({ schedulesPerSession: 2_000, schedulesPerEar: 2_000 }),
    /at most 1000/u,
  );
  assert.throws(
    () => raw({ schedulesPerSession: 50, schedulesPerEar: 40 }),
    /schedulesPerSession must be at most limits\.schedulesPerEar/u,
  );
  assert.throws(() => raw({ maxSnoozes: 0 }), /limits\.maxSnoozes/u);
  assert.equal(raw({ maxSnoozes: 1 }).limits.maxSnoozes, 1);
  assert.equal(raw({ schedulesPerEar: 10 }).limits.schedulesPerSession, 10);
  assert.equal(raw({ schedulesPerEar: 200 }).limits.schedulesPerSession, 48);
  assert.equal(testConfig().limits.afterTurnGraceMs, 2_000);
  assert.equal(raw({ afterTurnGraceMs: 0 }).limits.afterTurnGraceMs, 0);
  assert.throws(() => raw({ afterTurnGraceMs: 30_001 }), /at most 30000/u);
});

test("mid-turn: a wake that comes due while a turn runs is pushed at its due time, with no Stop needed", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    await stop(h, A); // the turn before ended; a new one runs from here, no Stop yet
    const id = await setAt(h, shim, 2 * MINUTE);
    h.timers.advance(2 * MINUTE);
    const [wake] = wakes(shim);
    assert.ok(wake, "delivered inside the turn, not held for its end");
    assert.equal(wake.meta.schedule_id, String(id));
  } finally {
    h.dispose();
  }
});

test("snooze by seconds: settles the wake, the same schedule comes due again with its note and record, counted", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await setAt(h, shim, 5 * MINUTE);
    h.timers.advance(5 * MINUTE);
    const [first] = wakes(shim);
    assert.ok(first);
    assert.equal(first.meta.snoozes, "0");
    assert.match(first.content, /unless you snooze it/u);
    const nonce = first.meta.nonce;
    assert.ok(typeof nonce === "string");

    const snoozed = await h.call(shim, "schedules", {
      snooze: nonce,
      seconds: 600,
    });
    assert.equal(snoozed.ok, true, snoozed.text);
    assert.match(
      snoozed.text,
      new RegExp(`schedule ${id} snoozed \\(1 of 5\\)`, "u"),
    );
    assert.equal(
      h.store.wakes.owed("scribe").length,
      0,
      "the wake it had is settled",
    );
    assert.equal(h.store.wakes.schedule(id)?.state, "active");
    assert.equal(h.store.wakes.schedule(id)?.snoozes, 1);

    h.timers.advance(600 * SECOND - 1);
    assert.equal(wakes(shim).length, 1, "not before the snooze ends");
    h.timers.advance(1);
    const second = wakes(shim)[1];
    assert.ok(second, "fires again at the snooze's end");
    assert.equal(second.meta.schedule_id, String(id));
    assert.equal(second.meta.snoozes, "1");
    assert.match(
      second.content,
      /look at the review again/u,
      "the original note",
    );
    assert.match(second.content, /snoozed 1 time of 5/u);
    assert.equal(second.meta.asked_at, first.meta.asked_at, "provenance kept");
  } finally {
    h.dispose();
  }
});

test("snooze after_turn: unarmed until this session's next Stop, then due at once", async () => {
  const h = harness(testConfig({ limits: { afterTurnGraceMs: 0 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await setAt(h, shim, 5 * MINUTE);
    h.timers.advance(5 * MINUTE);
    const nonce = wakes(shim)[0]?.meta.nonce;
    const snoozed = await h.call(shim, "schedules", {
      snooze: nonce,
      after_turn: true,
    });
    assert.equal(snoozed.ok, true, snoozed.text);
    assert.match(snoozed.text, /next Stop report/u);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, null, "unarmed");
    h.timers.advance(30 * MINUTE);
    assert.equal(wakes(shim).length, 1, "nothing while the turn runs on");
    await stop(h, B); // another session's Stop: refused, arms nothing
    assert.equal(h.store.wakes.schedule(id)?.nextDue, null);
    const stopAt = h.clock.now();
    await stop(h, A);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, stopAt);
    h.timers.advance(0);
    assert.equal(wakes(shim).length, 2, "due the moment the turn ended");
  } finally {
    h.dispose();
  }
});

test("snooze after_turn: unarmed for 6 h from the snooze (not from creation), it ends expired-unarmed", async () => {
  const h = harness(testConfig({ limits: { afterTurnGraceMs: 0 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await setAt(h, shim, 5 * HOUR);
    h.timers.advance(5 * HOUR);
    const nonce = wakes(shim)[0]?.meta.nonce;
    await h.call(shim, "schedules", { snooze: nonce, after_turn: true });
    h.timers.advance(2 * HOUR); // 7 h after creation, 2 h after the snooze
    assert.equal(h.store.wakes.schedule(id)?.state, "active");
    h.timers.advance(4 * HOUR);
    assert.equal(h.store.wakes.schedule(id)?.state, "expired");
    assert.match(
      h.store.wakes.schedule(id)?.endReason ?? "",
      /^expired-unarmed/u,
    );
  } finally {
    h.dispose();
  }
});

test("snooze cap: the wake at the cap says so, and a further snooze is refused", async () => {
  const h = harness(testConfig({ limits: { maxSnoozes: 2 } }));
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await setAt(h, shim, 5 * MINUTE);
    h.timers.advance(5 * MINUTE);
    for (let round = 1; round <= 2; round += 1) {
      const nonce = wakes(shim).at(-1)?.meta.nonce;
      const snoozed = await h.call(shim, "schedules", {
        snooze: nonce,
        seconds: 60,
      });
      assert.equal(snoozed.ok, true, snoozed.text);
      h.timers.advance(MINUTE);
    }
    const last = wakes(shim).at(-1);
    assert.ok(last);
    assert.equal(last.meta.snoozes, "2");
    assert.match(
      last.content,
      /snooze cap reached: snoozed 2 times, and it can't be snoozed again/u,
    );
    assert.doesNotMatch(last.content, /unless you snooze it/u);
    const refused = await h.call(shim, "schedules", {
      snooze: id,
      seconds: 60,
    });
    assert.equal(refused.ok, false);
    assert.match(
      refused.text,
      /snoozed 2 times, the cap \(limits\.maxSnoozes\)/u,
    );
  } finally {
    h.dispose();
  }
});

test("snooze refusals: before it is due, recurring, bad arguments, another session's", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await setAt(h, shim, 5 * MINUTE);
    const early = await h.call(shim, "schedules", { snooze: id, seconds: 60 });
    assert.equal(early.ok, false);
    assert.match(early.text, /no wake owed to snooze/u);

    const every = await h.call(shim, "schedule", { every: 600, note: "tick" });
    const everyId = Number(/^schedule (\d+) set/u.exec(every.text)?.[1]);
    const recurring = await h.call(shim, "schedules", {
      snooze: everyId,
      seconds: 60,
    });
    assert.match(recurring.text, /recurring/u);

    h.timers.advance(5 * MINUTE);
    const nonce = wakes(shim)[0]?.meta.nonce;
    for (const [args, pattern] of [
      [{ snooze: nonce }, /exactly one of seconds/u],
      [
        { snooze: nonce, seconds: 60, after_turn: true },
        /exactly one of seconds/u,
      ],
      [{ snooze: nonce, seconds: 30 }, /at least 60/u],
      [
        { snooze: "feedfacecafe", seconds: 60 },
        /not a wake delivered to this session/u,
      ],
    ] as const) {
      const refused = await h.call(shim, "schedules", args);
      assert.equal(refused.ok, false, JSON.stringify(args));
      assert.match(refused.text, pattern);
    }
    assert.equal(h.store.wakes.schedule(id)?.snoozes, 0, "nothing changed");

    const other = h.attach("scribe", { sessionId: B });
    const theirs = await h.call(other, "schedules", {
      snooze: nonce,
      seconds: 60,
    });
    assert.equal(theirs.ok, false);
    assert.equal(h.store.wakes.schedule(id)?.snoozes, 0);
  } finally {
    h.dispose();
  }
});

test("provenance: every wake says who asked, when, in which turn, and the trigger as asked", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const stopAt = h.clock.now();
    await stop(h, A);
    h.timers.advance(MINUTE);
    const askedAt = h.clock.now();
    const at = askedAt + 10 * MINUTE;
    await setAt(h, shim, 10 * MINUTE, {
      assumed: ["pr:owner/repo#12 head=abc123", "figs is away until 18:00"],
    });
    h.timers.advance(10 * MINUTE);
    const [wake] = wakes(shim);
    assert.ok(wake);
    assert.equal(wake.meta.asked_by, "aaaaaaaa");
    assert.equal(wake.meta.asked_at, new Date(askedAt).toISOString());
    assert.equal(wake.meta.stale, undefined);
    assert.match(
      wake.content,
      /provenance \(frond-ear's record of the ask\):/u,
    );
    assert.match(
      wake.content,
      new RegExp(
        `asked by session aaaaaaaa on ear scribe at ${iso(askedAt)}, in the turn after the Stop at ${iso(stopAt)}`,
        "u",
      ),
    );
    assert.match(
      wake.content,
      new RegExp(`trigger as asked: at ${iso(at)}`, "u"),
    );
    assert.match(
      wake.content,
      /it rested on \(your words then\):\n> pr:owner\/repo#12 head=abc123\n> figs is away until 18:00/u,
    );
    assert.match(
      wake.content,
      /^frond-ear: a wake from schedule/u,
      "no stale lead",
    );
  } finally {
    h.dispose();
  }
});

test("provenance: read past valid_until, the wake leads with stale; before valid_from, with not yet valid", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const until = h.clock.now() + 5 * MINUTE;
    await setAt(h, shim, 10 * MINUTE, {
      valid_until: new Date(until).toISOString(),
    });
    const from = h.clock.now() + 2 * HOUR;
    await setAt(h, shim, 20 * MINUTE, {
      valid_from: new Date(from).toISOString(),
    });
    h.timers.advance(20 * MINUTE);
    const [stale, early] = wakes(shim);
    assert.ok(stale && early);
    assert.ok(
      stale.content.startsWith(
        `stale: this was valid until ${iso(until)}; re-read before acting.`,
      ),
      stale.content.slice(0, 120),
    );
    assert.equal(stale.meta.stale, "true");
    assert.equal(stale.meta.valid_until, new Date(until).toISOString());
    assert.ok(early.content.startsWith("not yet valid: this is valid from"));
    assert.equal(early.meta.stale, "not-yet-valid");
  } finally {
    h.dispose();
  }
});

test("provenance: validation, and a schedule stored before #263 says it has no record", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    for (const [extra, pattern] of [
      [
        { valid_until: new Date(h.clock.now() - MINUTE).toISOString() },
        /valid_until is not in the future/u,
      ],
      [
        {
          valid_from: new Date(h.clock.now() + 2 * HOUR).toISOString(),
          valid_until: new Date(h.clock.now() + HOUR).toISOString(),
        },
        /valid_until must be after valid_from/u,
      ],
      [{ assumed: "one string" }, /assumed must be a list/u],
      [{ assumed: Array.from({ length: 9 }, () => "x") }, /limit is 8/u],
      [{ assumed: ["x".repeat(201)] }, /at most 200 characters/u],
    ] as const) {
      const refused = await h.call(shim, "schedule", {
        at: new Date(h.clock.now() + 10 * MINUTE).toISOString(),
        note: "n",
        ...extra,
      });
      assert.equal(refused.ok, false, JSON.stringify(extra));
      assert.match(refused.text, pattern);
    }
    const id = await setAt(h, shim, 5 * MINUTE);
    (h.store as unknown as { database: DatabaseSync }).database
      .prepare("UPDATE schedules SET prov = NULL WHERE id = ?")
      .run(id);
    h.timers.advance(5 * MINUTE);
    const [wake] = wakes(shim);
    assert.ok(wake);
    assert.match(wake.content, /provenance: none recorded/u);
    assert.equal(wake.meta.asked_by, undefined);
  } finally {
    h.dispose();
  }
});
