// An `inbox` read of a batch the host never confirmed (#196). `inbox` marks seen exactly what it
// returns, offered rows included, so it can settle rows of a push whose `offered` never came: the
// Copilot extension skips the confirmation when `session.send` throws, and a shim can die between
// its write and the callback. The give-back then deleted the batch while those rows still named
// it, and the foreign key failed: the detach threw, a shutdown rejected, and every later attach
// (a restart's too) got no welcome. An overflow that drops an offered row of such a batch did the
// same. Now the read settles the rows it returned, not the batch: the give-back leaves them as
// they are, sends back only the rest, and the batch goes. A store an older build left in that
// state is repaired as the daemon starts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  BOT,
  CHANNEL,
  PRINCIPAL,
  harness,
  message,
  testConfig,
  type Harness,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";

type Shim = ReturnType<Harness["attach"]>;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The Discord batches a shim was pushed (a notice has no batch id). */
function batches(shim: Shim) {
  return shim.connection.events().filter((event) => event.batchId !== null);
}

/** Principal mentions in CHANNEL, pushed together in one batch nobody confirms. */
function pushUnconfirmed(h: Harness, shim: Shim, contents: string[]): number {
  for (const content of contents) {
    h.daemon.ingest(
      message({
        author: { id: PRINCIPAL },
        mentions: [{ id: BOT }],
        content,
      }),
    );
  }
  h.timers.advance(1_000);
  const pushed = batches(shim);
  assert.equal(pushed.length, 1, "the chat's batch was pushed");
  assert.equal(pushed[0]?.meta.count, String(contents.length));
  return pushed[0]?.batchId as number;
}

/** What a give-back did: "ok", or the error it threw (or a shutdown rejected with). */
async function gaveBack(work: () => unknown): Promise<string> {
  try {
    await work();
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** An attach's outcome: welcomed or not, and the reasons of every message the daemon failed. */
async function attachOutcome(
  h: Harness,
  sessionId: string,
): Promise<{
  shim: Shim;
  outcome: { welcomed: boolean | undefined; failed: string[] };
}> {
  const shim = h.attach("scribe", { sessionId });
  await flush();
  const welcome = shim.connection.received.find(
    (item) => item.type === "welcome",
  ) as { attached?: boolean } | undefined;
  return {
    shim,
    outcome: { welcomed: welcome?.attached, failed: failures(h) },
  };
}

/** What each start-up repair of rows naming an unconfirmed batch logged. */
function repairs(h: Harness): Array<{ batches: unknown; rows: unknown }> {
  return h.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "ear.repaired_unconfirmed_batches")
    .map((line) => ({ batches: line.batches, rows: line.rows }));
}

function failures(h: Harness): string[] {
  return h.logs
    .map((line) => JSON.parse(line) as { event?: string; reason?: string })
    .filter((line) => line.event === "client.message_failed")
    .map((line) => line.reason ?? "");
}

/**
 * The ledger read straight from the file: every row still naming a batch the host never
 * confirmed, by state, and what the foreign key check finds.
 */
function ledger(path: string): {
  unconfirmed: Record<string, number>;
  foreignKeys: number;
} {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const unconfirmed: Record<string, number> = {};
    for (const row of database
      .prepare(
        `SELECT e.state AS state, COUNT(*) AS count FROM events e
           JOIN batches b ON b.id = e.batch_id
          WHERE b.offered_at IS NULL GROUP BY e.state`,
      )
      .all() as Array<{ state: string; count: number }>) {
      unconfirmed[row.state] = row.count;
    }
    return {
      unconfirmed,
      foreignKeys: database.prepare("PRAGMA foreign_key_check").all().length,
    };
  } finally {
    database.close();
  }
}

function counts(h: Harness) {
  const all = h.store.stateCounts("scribe");
  return {
    offered: all.offered,
    queued: all.queued,
    seen: all.seen,
    dropped: all.dropped,
  };
}

// ---- the give-back after an inbox read ------------------------------------------------------

test("a detach after inbox read an unconfirmed batch gives back without a foreign key failure, and the next attach is welcomed (#196)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first, ["read by inbox before any confirmation"]);
    const inbox = await h.call(first, "inbox", {});
    assert.match(inbox.text, /read by inbox before any confirmation/u);
    assert.match(inbox.text, /\(1 marked seen\)/u);
    const detach = await gaveBack(() => first.close());
    const { shim, outcome } = await attachOutcome(h, A);
    assert.deepEqual(
      { detach, ...outcome },
      { detach: "ok", welcomed: true, failed: [] },
    );
    h.timers.advance(60_000);
    assert.deepEqual(batches(shim), [], "what inbox read is not pushed again");
    assert.deepEqual(counts(h), { offered: 0, queued: 0, seen: 1, dropped: 0 });
    assert.deepEqual(ledger(join(h.directory, "ear.db")), {
      unconfirmed: {},
      foreignKeys: 0,
    });
  } finally {
    h.dispose();
  }
});

test("a takeover after inbox read an unconfirmed batch welcomes the new session (#196)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first, ["read before the takeover"]);
    await h.call(first, "inbox", {});
    // Still attached: the new attach supersedes it, and the give-back runs inside its hello.
    const { shim, outcome } = await attachOutcome(h, B);
    assert.deepEqual(outcome, { welcomed: true, failed: [] });
    assert.deepEqual(first.connection.received.at(-1), {
      type: "detached",
      reason: "superseded",
    });
    h.timers.advance(60_000);
    assert.deepEqual(batches(shim), []);
    assert.deepEqual(counts(h), { offered: 0, queued: 0, seen: 1, dropped: 0 });
  } finally {
    h.dispose();
  }
});

test("a shutdown after inbox read an unconfirmed batch resolves, and the restarted daemon welcomes the next attach (#196)", async () => {
  const h = harness();
  const path = join(h.directory, "shutdown.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first, ["read before the shutdown"]);
    await before.call(first, "inbox", {});
    const shutdown = await gaveBack(() => before.daemon.shutdown());
    before.store.close();
    const after = harness(testConfig(), { path });
    try {
      const { shim, outcome } = await attachOutcome(after, A);
      assert.deepEqual(
        { shutdown, ...outcome },
        { shutdown: "ok", welcomed: true, failed: [] },
      );
      after.timers.advance(60_000);
      assert.deepEqual(batches(shim), []);
      assert.deepEqual(counts(after), {
        offered: 0,
        queued: 0,
        seen: 1,
        dropped: 0,
      });
    } finally {
      await after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("only what inbox returned stays seen: the rest of the unconfirmed batch goes again, once (#196)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    const pushed = pushUnconfirmed(h, first, [
      "oldest never read",
      "middle never read",
      "newest read by inbox",
    ]);
    const inbox = await h.call(first, "inbox", { limit: 1 });
    assert.match(inbox.text, /newest read by inbox/u);
    assert.doesNotMatch(inbox.text, /never read/u);
    assert.match(inbox.text, /\(1 marked seen\)/u);
    assert.equal(await gaveBack(() => first.close()), "ok");
    const { shim, outcome } = await attachOutcome(h, A);
    assert.deepEqual(outcome, { welcomed: true, failed: [] });
    h.timers.advance(60_000);
    const again = batches(shim);
    assert.equal(again.length, 1, "the rest goes again in one batch");
    assert.ok((again[0]?.batchId as number) > pushed, "under a new batch id");
    assert.equal(again[0]?.meta.count, "2");
    assert.match(
      again[0]?.content ?? "",
      /oldest never read[\s\S]*middle never read/u,
    );
    assert.doesNotMatch(again[0]?.content ?? "", /newest read by inbox/u);
    assert.deepEqual(counts(h), { offered: 2, queued: 0, seen: 1, dropped: 0 });
  } finally {
    h.dispose();
  }
});

test("a confirmation that comes after the inbox read confirms the batch as before: nothing is given back (#196)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    const pushed = pushUnconfirmed(h, first, ["read, then confirmed late"]);
    await h.call(first, "inbox", {});
    await first.send({ type: "offered", batchId: pushed });
    assert.equal(h.store.latestConfirmedBatch("scribe"), pushed);
    assert.equal(await gaveBack(() => first.close()), "ok");
    const { shim, outcome } = await attachOutcome(h, A);
    assert.deepEqual(outcome, { welcomed: true, failed: [] });
    h.timers.advance(60_000);
    assert.deepEqual(batches(shim), []);
    assert.deepEqual(counts(h), { offered: 0, queued: 0, seen: 1, dropped: 0 });
    assert.equal(
      h.store.latestConfirmedBatch("scribe"),
      pushed,
      "the batch stays, confirmed",
    );
  } finally {
    h.dispose();
  }
});

// ---- the overflow's drop, the same delete ---------------------------------------------------

test("an overflow that dropped a row of an unconfirmed batch leaves it dropped at the give-back, and the next attach is welcomed (#196)", async () => {
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first, ["offered and dropped", "offered and kept"]);
    // Two more mentions put four unseen rows over the cap of three: the oldest offered one goes.
    for (const content of ["heard after one", "heard after two"]) {
      h.daemon.ingest(
        message({
          author: { id: PRINCIPAL },
          mentions: [{ id: BOT }],
          content,
        }),
      );
    }
    assert.deepEqual(counts(h), { offered: 1, queued: 2, seen: 0, dropped: 1 });
    const detach = await gaveBack(() => first.close());
    // Read before the attach pushes what was given back in a batch of its own.
    const afterDetach = ledger(join(h.directory, "ear.db"));
    const { shim, outcome } = await attachOutcome(h, A);
    assert.deepEqual(
      { detach, afterDetach, ...outcome },
      {
        detach: "ok",
        afterDetach: { unconfirmed: {}, foreignKeys: 0 },
        welcomed: true,
        failed: [],
      },
    );
    h.timers.advance(60_000);
    const content = batches(shim)
      .map((event) => event.content)
      .join("\n");
    assert.match(content, /offered and kept/u);
    assert.match(content, /heard after one[\s\S]*heard after two/u);
    assert.doesNotMatch(content, /offered and dropped/u);
    assert.deepEqual(counts(h), { offered: 3, queued: 0, seen: 0, dropped: 1 });
  } finally {
    h.dispose();
  }
});

// ---- a store already in that state ----------------------------------------------------------

test("a daemon that died after inbox read an unconfirmed batch starts repaired, says so, and welcomes the next attach (#196)", async () => {
  const h = harness();
  const path = join(h.directory, "crash.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first, ["read, then the daemon died"]);
    await before.call(first, "inbox", {});
    // The daemon dies with the batch unconfirmed: no shutdown, no give-back.
    before.store.close();
    assert.deepEqual(ledger(path).unconfirmed, { seen: 1 }, "the broken state");
    const after = harness(testConfig(), { path });
    try {
      const atStart = ledger(path);
      const { shim, outcome } = await attachOutcome(after, A);
      assert.deepEqual(
        { atStart, repairs: repairs(after), ...outcome },
        {
          atStart: { unconfirmed: {}, foreignKeys: 0 },
          repairs: [{ batches: 1, rows: 1 }],
          welcomed: true,
          failed: [],
        },
        "repaired as the daemon starts, before any attach, and said so",
      );
      after.timers.advance(60_000);
      assert.deepEqual(batches(shim), []);
      assert.deepEqual(counts(after), {
        offered: 0,
        queued: 0,
        seen: 1,
        dropped: 0,
      });
    } finally {
      await after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("a store built in the broken state (seen and dropped rows naming an unconfirmed batch) recovers on start: no lost row, none twice (#196)", async () => {
  const h = harness();
  const path = join(h.directory, "poisoned.db");
  try {
    // A fresh store's schema, then the state an older build left behind, written directly: one
    // unconfirmed batch whose rows were read by inbox, dropped by an overflow, or still offered.
    const fresh = harness(testConfig(), { path });
    await fresh.daemon.shutdown();
    fresh.store.close();
    const database = new DatabaseSync(path);
    try {
      database.exec("PRAGMA foreign_keys = ON");
      const now = fresh.clock.now();
      const batch = Number(
        database
          .prepare(
            `INSERT INTO batches (ear, chat_id, kind, attach_generation, created_at)
             VALUES ('scribe', ?, 'mention', 1, ?)`,
          )
          .run(CHANNEL, now).lastInsertRowid,
      );
      const insert = database.prepare(
        `INSERT INTO events (message_id, ear, chat_id, guild_id, author_id, author_name, is_bot,
           trust, wake, priority, content, ts, state, batch_id, created_at, updated_at)
         VALUES (?, 'scribe', ?, NULL, ?, 'figs', 0, 'principal', 1, 1, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [index, state, content] of [
        [1, "seen", "poisoned row inbox read"],
        [2, "dropped", "poisoned row an overflow dropped"],
        [3, "offered", "poisoned row still offered"],
      ] as const) {
        insert.run(
          String(1_100_000_000_000_000n + BigInt(index)),
          CHANNEL,
          PRINCIPAL,
          content,
          "2026-09-25T12:00:00.000Z",
          state,
          batch,
          now,
          now,
        );
      }
      // An older build's give-back fails on exactly this state.
      assert.throws(
        () => database.prepare("DELETE FROM batches WHERE id = ?").run(batch),
        (error: Error) => /FOREIGN KEY constraint failed/u.test(error.message),
      );
    } finally {
      database.close();
    }
    assert.deepEqual(ledger(path).unconfirmed, {
      dropped: 1,
      offered: 1,
      seen: 1,
    });
    const after = harness(testConfig(), { path });
    try {
      const atStart = ledger(path);
      const { shim, outcome } = await attachOutcome(after, A);
      assert.deepEqual(
        { atStart, repairs: repairs(after), ...outcome },
        {
          atStart: { unconfirmed: { offered: 1 }, foreignKeys: 0 },
          repairs: [{ batches: 1, rows: 2 }],
          welcomed: true,
          failed: [],
        },
        "repaired as the daemon starts, said so, and the attach gives back the rest",
      );
      after.timers.advance(60_000);
      const pushed = batches(shim);
      assert.equal(pushed.length, 1, "the offered row goes again");
      assert.match(pushed[0]?.content ?? "", /poisoned row still offered/u);
      assert.doesNotMatch(
        pushed[0]?.content ?? "",
        /inbox read|overflow dropped/u,
      );
      assert.deepEqual(counts(after), {
        offered: 1,
        queued: 0,
        seen: 1,
        dropped: 1,
      });
      assert.deepEqual(ledger(path), {
        unconfirmed: { offered: 1 },
        foreignKeys: 0,
      });
    } finally {
      await after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("a start with nothing to repair says nothing about it (#196)", async () => {
  const h = harness();
  try {
    assert.deepEqual(repairs(h), []);
  } finally {
    h.dispose();
  }
});
