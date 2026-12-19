/**
 * After-turn wakes (#263): `after_turn_seconds` on schedule and promise. A wake is stored
 * unarmed until the same session's next Stop report (`compact_seam`, the Stop hook's
 * `frond-ear compact-seam --hook`), whatever the ear's compaction config; then it is due at
 * that report's time plus N. Another session's Stop, or a compaction, never arms it; not
 * armed within 6 h, it ends expired-unarmed with a receipt and never fires.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { parseConfig, type Config } from "../src/config.ts";
import { parsePromise } from "../src/promises.ts";
import { AFTER_TURN_LIMITS, parseSchedule } from "../src/wakes.ts";
import {
  CHANNEL,
  PRINCIPAL,
  ROOM,
  harness,
  message,
  testConfig,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/**
 * These pin what a Stop arms, so a Stop arms at once here (limits.afterTurnGraceMs 0);
 * test/after-turn-grace.test.ts pins the grace a continued Stop is dropped in.
 */
const noGrace = () => testConfig({ limits: { afterTurnGraceMs: 0 } });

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

/** The seat's Stop hook, as `frond-ear compact-seam --hook` reports it. */
const stop = (h: H, sessionId: string) =>
  cliMessage(h, { type: "compact_seam", sessionId, event: "Stop" });

async function afterTurn(h: H, shim: Shim, seconds = 300): Promise<number> {
  const set = await h.call(shim, "schedule", {
    after_turn_seconds: seconds,
    note: "after this turn: look at the review again",
  });
  assert.equal(set.ok, true, set.text);
  const id = /^schedule (\d+) set/u.exec(set.text)?.[1];
  assert.ok(id, set.text);
  return Number(id);
}

const LINE = {
  claim: "figs answers in the room",
  settle: {
    check: "room_message",
    chat_id: ROOM,
    author_id: PRINCIPAL,
    expect: "present",
  },
};

async function promiseAfterTurn(
  h: H,
  shim: Shim,
  args: Record<string, unknown> = {},
): Promise<number> {
  const made = await h.call(shim, "promise", {
    idem_key: "after-turn-1",
    reason: "look again once this turn has ended",
    body: "Asked figs for a look; read his answer first.",
    assumed: [LINE],
    after_turn_seconds: 120,
    ...args,
  });
  assert.equal(made.ok, true, made.text);
  const id = /^promise (\d+) made/u.exec(made.text)?.[1];
  assert.ok(id, made.text);
  return Number(id);
}

function schedulesView(h: H): {
  unarmed: number;
  nextDueAt: number | null;
  lastStopAt: number | null;
  promises: { live: number; unarmed: number };
} {
  const status = h.daemon.status("scribe") as {
    ears: Array<{ schedules: ReturnType<typeof schedulesView> }>;
  };
  const view = status.ears[0]?.schedules;
  assert.ok(view);
  return view;
}

function compactionView(h: H): { enabled: boolean } {
  const status = h.daemon.status("scribe") as {
    ears: Array<{ compaction: { enabled: boolean } }>;
  };
  const view = status.ears[0]?.compaction;
  assert.ok(view);
  return view;
}

test("after-turn: the same session's Stop arms it, due at the Stop's time plus N, with elective compaction off", async () => {
  const h = harness(noGrace());
  try {
    assert.equal(compactionView(h).enabled, false, "the default: off");
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, null);
    assert.equal(schedulesView(h).unarmed, 1);
    assert.equal(schedulesView(h).nextDueAt, null);
    const listed = await h.call(shim, "schedules", {});
    assert.match(listed.text, /unarmed until this session's next Stop report/u);

    // The turn runs on: nothing is due while it is unarmed, however long that takes.
    h.timers.advance(20 * MINUTE);
    assert.equal(wakes(shim).length, 0);

    const stopAt = h.clock.now();
    const seam = await stop(h, A);
    assert.equal(seam.ok, true, seam.text);
    assert.match(seam.text, new RegExp(`armed after-turn schedule ${id}`, "u"));
    assert.equal(h.store.wakes.schedule(id)?.armedAt, stopAt);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, stopAt + 300 * SECOND);
    assert.equal(schedulesView(h).unarmed, 0);
    assert.equal(schedulesView(h).nextDueAt, stopAt + 300 * SECOND);
    assert.equal(schedulesView(h).lastStopAt, stopAt);

    // A later Stop doesn't move it: it was armed once.
    h.timers.advance(MINUTE);
    await stop(h, A);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, stopAt + 300 * SECOND);

    h.timers.advance(300 * SECOND - MINUTE - 1);
    assert.equal(wakes(shim).length, 0, "not before Stop + N");
    h.timers.advance(1);
    const [wake] = wakes(shim);
    assert.ok(wake, "fires at Stop + N");
    assert.equal(wake.meta.schedule_id, String(id));
    assert.equal(
      wake.meta.first_due,
      new Date(stopAt + 300 * SECOND).toISOString(),
    );
    assert.equal(wake.meta.ended, "done");
  } finally {
    h.dispose();
  }
});

test("after-turn 0: armed and due at the same Stop report, delivered right after the turn ends", async () => {
  const h = harness(noGrace());
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 0);
    h.timers.advance(7 * MINUTE);
    assert.equal(wakes(shim).length, 0, "not while the turn runs");
    const stopAt = h.clock.now();
    await stop(h, A);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, stopAt);
    h.timers.advance(0);
    const [wake] = wakes(shim);
    assert.ok(wake, "pushed at the boundary");
    assert.equal(wake.meta.first_due, new Date(stopAt).toISOString());
  } finally {
    h.dispose();
  }
});

test("after-turn: another session's Stop is refused or arms nothing of this one's; a Stop before the ask doesn't arm it", async () => {
  const h = harness(noGrace());
  try {
    const a = h.attach("scribe", { sessionId: A });
    // A Stop from before the ask is not this turn's end.
    await stop(h, A);
    h.timers.advance(1);
    const id = await afterTurn(h, a);
    assert.equal(h.store.wakes.schedule(id)?.armedAt, null);

    // B's Stop while A holds the ear: refused, nothing armed.
    const refused = await stop(h, B);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /not held by session bbbbbbbb/u);
    assert.equal(h.store.wakes.schedule(id)?.armedAt, null);

    // B takes the ear: its Stop is accepted, and still arms nothing of A's.
    a.close();
    h.attach("scribe", { sessionId: B });
    const theirs = await stop(h, B);
    assert.equal(theirs.ok, true, theirs.text);
    assert.doesNotMatch(theirs.text, /armed after-turn/u);
    assert.equal(h.store.wakes.schedule(id)?.armedAt, null);
    assert.equal(schedulesView(h).unarmed, 1);

    // A back: its own Stop arms it.
    h.attach("scribe", { sessionId: A });
    const mine = await stop(h, A);
    assert.match(mine.text, /armed after-turn schedule/u);
    assert.notEqual(h.store.wakes.schedule(id)?.armedAt, null);
  } finally {
    h.dispose();
  }
});

test("after-turn: a compaction alone doesn't arm it; unarmed for 6 h it ends expired-unarmed with a receipt and never fires", async () => {
  const h = harness(noGrace());
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 60);
    const made = h.clock.now();
    // SessionStart compact (the release) and PreCompact: neither is a turn end.
    const released = await cliMessage(h, {
      type: "release",
      sessionId: A,
      source: "compact",
    });
    assert.equal(released.ok, true, released.text);
    await cliMessage(h, { type: "precompact", sessionId: A, trigger: "auto" });
    assert.equal(h.store.wakes.schedule(id)?.armedAt, null);

    h.timers.advance(AFTER_TURN_LIMITS.armWindowMs - 1);
    assert.equal(wakes(shim).length, 0);
    assert.equal(h.store.wakes.schedule(id)?.state, "active");
    h.timers.advance(1);
    const schedule = h.store.wakes.schedule(id);
    assert.equal(schedule?.state, "expired");
    assert.match(schedule?.endReason ?? "", /^expired-unarmed/u);
    const [receipt] = wakes(shim);
    assert.ok(receipt, "the receipt is delivered as the schedule's end wake");
    assert.equal(receipt.meta.ended, "expired-unarmed");
    assert.equal(receipt.meta.ticks, "0", "it never fired");
    assert.match(receipt.content, /ended expired-unarmed/u);
    assert.equal(
      h.store.wakes.wakesOf(id).filter((wake) => wake.kind === "tick").length,
      0,
    );
    // A Stop now arms nothing: it has ended.
    const late = await stop(h, A);
    assert.doesNotMatch(late.text, /armed after-turn/u);
    assert.equal(
      made + AFTER_TURN_LIMITS.armWindowMs,
      h.clock.now(),
      "ended exactly at the window's end",
    );
    const read = await h.call(shim, "schedules", { read: id });
    assert.match(read.text, /expired-unarmed/u);
  } finally {
    h.dispose();
  }
});

test("after-turn promise: armed by its owner's Stop, it fires at Stop + N with the letter and its observations", async () => {
  const h = harness(noGrace());
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await promiseAfterTurn(h, shim);
    const pending = h.store.promises.get(id);
    assert.equal(pending?.dueAt, null);
    assert.equal(pending?.armedAt, null);
    assert.equal(schedulesView(h).promises.unarmed, 1);
    const read = await h.call(shim, "promises", { read: id });
    assert.match(read.text, /unarmed until its owner's next Stop report/u);

    h.timers.advance(10 * MINUTE);
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        author: { id: PRINCIPAL, username: "figs" },
        content: "looked: fine",
      }),
    );
    const stopAt = h.clock.now();
    const seam = await stop(h, A);
    assert.match(seam.text, /armed after-turn schedule/u);
    const armed = h.store.promises.get(id);
    assert.equal(armed?.armedAt, stopAt);
    assert.equal(armed?.dueAt, stopAt + 120 * SECOND);
    assert.equal(schedulesView(h).promises.unarmed, 0);

    h.timers.advance(120 * SECOND - 1);
    assert.equal(h.store.promises.get(id)?.state, "pending");
    h.timers.advance(1);
    assert.equal(h.store.promises.get(id)?.state, "fired");
    const wake = wakes(shim).at(-1);
    assert.equal(wake?.meta.promise_id, String(id));
    assert.match(wake?.content ?? "", /line 1: satisfied/u);
  } finally {
    h.dispose();
  }
});

test("after-turn promise: never armed, it ends expired-unarmed with a receipt to its owner, and never fires", async () => {
  const h = harness(noGrace());
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await promiseAfterTurn(h, shim);
    await cliMessage(h, { type: "release", sessionId: A, source: "compact" });
    h.timers.advance(AFTER_TURN_LIMITS.armWindowMs);
    const ended = h.store.promises.get(id);
    assert.equal(ended?.state, "expired-unarmed");
    assert.equal(ended?.wanted, null, "never inferred as a drop");
    assert.equal(ended?.firedAt, null);
    const receipt = wakes(shim).at(-1);
    assert.equal(receipt?.meta.promise_id, String(id));
    assert.equal(receipt?.meta.promise_state, "expired-unarmed");
    assert.match(receipt?.content ?? "", /ended expired-unarmed/u);
  } finally {
    h.dispose();
  }
});

test("after-turn: unarmed rows survive a daemon restart, show in ear_status, and the restarted daemon's Stop arms them", async () => {
  const h1 = harness(noGrace());
  const path = join(h1.directory, "ear.db");
  try {
    const shim = h1.attach("scribe", { sessionId: A });
    const scheduleId = await afterTurn(h1, shim, 90);
    const promiseId = await promiseAfterTurn(h1, shim);
    shim.close();
    h1.daemon.shutdown();
    h1.store.close();

    const h2 = harness(noGrace(), { path });
    try {
      h2.clock.value = h1.clock.now() + MINUTE;
      const again = h2.attach("scribe", { sessionId: A });
      const view = schedulesView(h2);
      assert.equal(view.unarmed, 2, "the schedule and the promise's trigger");
      assert.deepEqual(view.promises, { live: 1, unarmed: 1 });
      assert.equal(view.lastStopAt, null, "no Stop heard since this start");
      const stopAt = h2.clock.now();
      const seam = await stop(h2, A);
      assert.equal(seam.ok, true, seam.text);
      assert.equal(h2.store.wakes.schedule(scheduleId)?.armedAt, stopAt);
      assert.equal(h2.store.promises.get(promiseId)?.armedAt, stopAt);
      h2.timers.advance(90 * SECOND);
      assert.ok(
        wakes(again).some(
          (wake) => wake.meta.schedule_id === String(scheduleId),
        ),
        "the schedule fired at Stop + 90 s",
      );
    } finally {
      h2.dispose();
    }
  } finally {
    try {
      h1.store.close();
    } catch {
      // already closed
    }
    rmSync(h1.directory, { recursive: true, force: true });
  }
});

test("after-turn validation: exclusive with at, in_seconds and every; 0 to 7 days; whole seconds", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const note = { note: "x" };
  assert.deepEqual(
    (({ afterTurnMs, firstDue, kind }) => ({ afterTurnMs, firstDue, kind }))(
      parseSchedule({ ...note, after_turn_seconds: 60 }, now),
    ),
    { afterTurnMs: 60 * SECOND, firstDue: null, kind: "at" },
  );
  for (const other of [
    { at: "2026-12-19T13:00:00Z" },
    { every: "1h" },
    { in_seconds: 600 },
  ]) {
    assert.throws(
      () => parseSchedule({ ...note, after_turn_seconds: 300, ...other }, now),
      /after_turn_seconds is its own trigger/u,
      JSON.stringify(other),
    );
  }
  assert.equal(
    parseSchedule({ ...note, after_turn_seconds: 0 }, now).afterTurnMs,
    0,
    "0: the moment this turn ends",
  );
  for (const bad of [-1, -60, 90.5, "300", 7 * 24 * 3600 + 1]) {
    assert.throws(
      () => parseSchedule({ ...note, after_turn_seconds: bad }, now),
      /after_turn_seconds must be a whole number of seconds from 0/u,
      String(bad),
    );
  }
  const base = {
    idem_key: "k",
    reason: "r",
    body: "b",
    assumed: [LINE],
  };
  const made = parsePromise({ ...base, after_turn_seconds: 60 }, now);
  assert.equal(made.dueAt, null);
  assert.equal(made.afterTurnMs, 60 * SECOND);
  assert.ok(
    made.expiresAt > now + AFTER_TURN_LIMITS.armWindowMs + 60 * SECOND,
    "it can't expire before its latest possible due time",
  );
  for (const other of [{ at: "2026-12-19T13:00:00Z" }, { in_seconds: 600 }]) {
    assert.throws(
      () => parsePromise({ ...base, after_turn_seconds: 300, ...other }, now),
      /exactly one of at, in_seconds or after_turn_seconds/u,
    );
  }
  assert.throws(
    () => parsePromise({ ...base, after_turn_seconds: -5 }, now),
    /from 0/u,
  );
  // The 60 s floor is in_seconds' alone: a turn-relative promise may be due at the Stop.
  assert.equal(
    parsePromise({ ...base, after_turn_seconds: 0 }, now).afterTurnMs,
    0,
  );
  assert.throws(
    () => parsePromise({ ...base, in_seconds: 30 }, now),
    /at least 60 seconds from now/u,
  );
  assert.throws(
    () =>
      parsePromise(
        { ...base, after_turn_seconds: 3600, expires_in_seconds: 3600 },
        now,
      ),
    /an after-turn promise can come due as late as/u,
  );
  // The trigger is hashed as asked: the same ask later dedupes.
  assert.equal(
    parsePromise({ ...base, after_turn_seconds: 60 }, now).payloadHash,
    parsePromise({ ...base, after_turn_seconds: 60 }, now + HOUR).payloadHash,
  );
});

function earConfig(target: string): Config {
  const base = testConfig();
  return parseConfig({
    botUserId: base.botUserId,
    principals: base.principals,
    peerAgents: base.peerAgents,
    labels: base.labels,
    mentionPatterns: base.mentionPatterns,
    ears: {
      scribe: {
        target,
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" }, [ROOM]: { mode: "room" } },
      },
    },
  });
}

test("after-turn: refused on a Copilot or Codex ear, with the reason; nothing is set", async () => {
  for (const target of ["copilot-extension", "codex"]) {
    const h = harness(earConfig(target));
    try {
      const shim = h.attach("scribe", { sessionId: A });
      const set = await h.call(shim, "schedule", {
        after_turn_seconds: 120,
        note: "x",
      });
      assert.equal(set.ok, false, target);
      assert.match(set.text, /after_turn_seconds needs a claude-channel ear/u);
      const made = await h.call(shim, "promise", {
        idem_key: "k",
        reason: "r",
        body: "b",
        assumed: [LINE],
        after_turn_seconds: 120,
      });
      assert.equal(made.ok, false, target);
      assert.equal(h.store.wakes.schedules("scribe").length, 0);
      assert.equal(h.store.promises.all("scribe").length, 0);
    } finally {
      h.dispose();
    }
  }
});

/** The promises table as it was before #263: no expired-unarmed state, no after-turn columns. */
const V1_PROMISES = `
  CREATE TABLE promises_v1 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ear TEXT NOT NULL, owner TEXT NOT NULL, issuer TEXT NOT NULL, idem_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    letter_id INTEGER UNIQUE, schedule_id INTEGER UNIQUE, proposed_first_act TEXT,
    lines TEXT NOT NULL, baseline TEXT NOT NULL, observed TEXT, due_at INTEGER,
    expires_at INTEGER NOT NULL, chain_id INTEGER, hop INTEGER NOT NULL CHECK (hop >= 1),
    max_chain INTEGER NOT NULL, max_cost INTEGER NOT NULL, chain_cost INTEGER NOT NULL,
    continues INTEGER UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'settled', 'dropped',
      'orphaned', 'cancelled', 'expired-unsettled', 'bound-reached')),
    wanted TEXT CHECK (wanted IN ('keep', 'drop', 'revise')),
    verdict_note TEXT, created_at INTEGER NOT NULL, fired_at INTEGER, ended_at INTEGER,
    end_reason TEXT,
    UNIQUE (ear, owner, idem_key),
    CHECK ((wanted IS NULL) = (state NOT IN ('settled', 'dropped'))),
    CHECK (state = 'bound-reached' OR (hop <= max_chain AND chain_cost <= max_cost)),
    CHECK (state <> 'bound-reached' OR (letter_id IS NULL AND schedule_id IS NULL))
  );`;

const V1_COLUMNS = `id, ear, owner, issuer, idem_key, payload_hash, revision, letter_id,
  schedule_id, proposed_first_act, lines, baseline, observed, due_at, expires_at, chain_id, hop,
  max_chain, max_cost, chain_cost, continues, state, wanted, verdict_note, created_at, fired_at,
  ended_at, end_reason`;

test("after-turn migration: a promises table from before #263 is rebuilt in place, rows, ids and guards kept, and its promise still fires", async () => {
  const h1 = harness(noGrace());
  const path = join(h1.directory, "ear.db");
  try {
    const shim = h1.attach("scribe", { sessionId: A });
    const made = await h1.call(shim, "promise", {
      idem_key: "old-1",
      reason: "made before the upgrade",
      body: "b",
      assumed: [LINE],
      in_seconds: 600,
    });
    assert.equal(made.ok, true, made.text);
    shim.close();
    h1.daemon.shutdown();
    h1.store.close();
    // Put the table back into its pre-#263 shape, as an older build left it, with an
    // AUTOINCREMENT mark past its rows (a pruned promise 7).
    const side = new DatabaseSync(path);
    side.exec(`
      DROP TRIGGER promises_letter_fixed;
      DROP TRIGGER promises_letter_kept;
      ${V1_PROMISES}
      INSERT INTO promises_v1 (${V1_COLUMNS}) SELECT ${V1_COLUMNS} FROM promises;
      DROP TABLE promises;
      ALTER TABLE promises_v1 RENAME TO promises;
      UPDATE sqlite_sequence SET seq = 7 WHERE name = 'promises';
      CREATE TRIGGER promises_letter_kept BEFORE DELETE ON letters
        WHEN EXISTS (SELECT 1 FROM promises WHERE letter_id = OLD.id)
        BEGIN SELECT RAISE(ABORT, 'a promise''s letter goes only with its promise'); END;
    `);
    const old = side
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'promises'")
      .get() as { sql: string };
    assert.doesNotMatch(old.sql, /expired-unarmed/u);
    side.close();

    const h2 = harness(noGrace(), { path });
    try {
      h2.clock.value = h1.clock.now();
      const upgraded = new DatabaseSync(path, { readOnly: true });
      try {
        const sql = (
          upgraded
            .prepare("SELECT sql FROM sqlite_master WHERE name = 'promises'")
            .get() as { sql: string }
        ).sql;
        assert.match(sql, /'expired-unarmed'/u);
        assert.match(sql, /after_turn_ms/u);
        const triggers = (
          upgraded
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'promises_%' ORDER BY name",
            )
            .all() as Array<{ name: string }>
        ).map((row) => row.name);
        assert.deepEqual(triggers, [
          "promises_armed_guard",
          "promises_letter_fixed",
          "promises_letter_kept",
          "promises_one_shot",
          "promises_payload_immutable",
          "promises_terminal_final",
        ]);
      } finally {
        upgraded.close();
      }
      const kept = h2.store.promises.get(1);
      assert.equal(kept?.state, "pending");
      assert.equal(kept?.idemKey, "old-1");
      assert.equal(kept?.afterTurnMs, null);
      // The guards came back with the table.
      const writer = new DatabaseSync(path);
      try {
        assert.throws(
          () => writer.prepare("UPDATE promises SET payload_hash = 'x'").run(),
          /payload is immutable/u,
        );
        assert.throws(
          () =>
            writer
              .prepare("DELETE FROM letters WHERE id = ?")
              .run(kept?.letterId ?? -1),
          /goes only with its promise/u,
        );
      } finally {
        writer.close();
      }
      const again = h2.attach("scribe", { sessionId: A });
      const next = await promiseAfterTurn(h2, again);
      assert.equal(next, 8, "a pruned id is never handed out again");
      h2.timers.advance(10 * MINUTE);
      assert.equal(h2.store.promises.get(1)?.state, "fired");
    } finally {
      h2.dispose();
    }
  } finally {
    try {
      h1.store.close();
    } catch {
      // already closed
    }
    rmSync(h1.directory, { recursive: true, force: true });
  }
});
