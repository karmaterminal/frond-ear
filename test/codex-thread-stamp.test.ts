/**
 * frond-ear#233: on a pull target, a letter or schedule records the Codex thread its holder
 * was on when it was left or set (the thread of the holder's most recent tied hook), and a
 * later tie of that thread hands it on by that stamp alone: whatever else its holder served,
 * and whether or not that holder is still in the bounded record. Unstamped rows (left before
 * any tie, or before the column existed) keep #232's rule; promises never move; a pushed ear
 * stamps nothing. One test per row of the design's table on the issue, plus the migration.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { EventStore } from "../src/store.ts";
import { harness, testConfig } from "./helpers.ts";

const MINTED = "auto-0b0e1d2c-3a4b-4c5d-8e6f-708192a3b4c5";
const MINTED_AGAIN = "auto-5e34b4da-1716-4d2f-a479-8675ef888b25";
const MINTED_THIRD = "auto-c0c0c0c0-1111-4222-8333-944444444444";
const T1 = "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d";
const T2 = "019b1c2d-0000-7a8b-9c0d-1e2f3a4b5c6d";
const CODEX_PID = 4242;
const SHIM_HOST_PIDS = [CODEX_PID, 4000, 1200];
const HOOK_PIDS = [5150, CODEX_PID, 4000, 1200];
const NONCE = "threadstamp1";
const HOUR = 60 * 60_000;

function setup(target: "codex" | "claude-channel" = "codex") {
  const h = harness(
    testConfig({
      ears: {
        scribe: { target, dms: true, attachCanary: false, channels: {} },
      },
    }),
    { nonce: NONCE },
  );
  const cli = h.attach(undefined, { role: "cli" });
  let id = 33_000;
  const send = async (
    message: Record<string, unknown>,
    { tick = 1 }: { tick?: number } = {},
  ) => {
    const sent = ++id;
    h.clock.advance(1_000);
    await cli.send({ id: sent, ear: "scribe", ...message } as never);
    const result = cli.connection.results().find((item) => item.id === sent);
    assert.ok(result, "the cli message answered");
    // A tool call comes after its turn's hook: never on the same clock tick (#232), unless
    // a test asks for the same tick.
    h.clock.advance(tick);
    return result as { ok: boolean; text: string; notice?: string };
  };
  /** A turn hook from the Codex process naming `thread` (T1 by default). */
  const report = (
    extra: Record<string, unknown> = {},
    options: { tick?: number } = {},
  ) =>
    send(
      {
        type: "pressure",
        sessionId: T1,
        tokens: 40_000,
        band: 0,
        boundary: null,
        at: h.clock.now() + 1_000,
        event: "UserPromptSubmit",
        hookPids: HOOK_PIDS,
        ...extra,
      },
      options,
    );
  const release = (extra: Record<string, unknown> = {}) =>
    send({
      type: "release",
      sessionId: T1,
      source: "resume",
      hookPids: HOOK_PIDS,
      ...extra,
    });
  const shim = (sessionId: string) =>
    h.attach("scribe", { sessionId, hostPids: SHIM_HOST_PIDS });
  const schedule = (note: RegExp) => {
    const found = h.store.wakes
      .schedules("scribe")
      .find((row) => note.test(row.note));
    assert.ok(found, `a schedule matching ${note}`);
    return found;
  };
  const letter = (body: RegExp) => {
    const found = h.store.letters("scribe").find((row) => body.test(row.body));
    assert.ok(found, `a letter matching ${body}`);
    return found;
  };
  /** A second connection on the harness's own store file, for what no tool shows. */
  const raw = <T>(work: (database: DatabaseSync) => T): T => {
    const database = new DatabaseSync(join(h.directory, "ear.db"));
    try {
      return work(database);
    } finally {
      database.close();
    }
  };
  return { h, report, release, shim, schedule, letter, raw };
}

type Setup = ReturnType<typeof setup>;

/** `client` sets an hourly schedule and leaves a letter, both tagged with `word`. */
async function leaveWork(
  s: Setup,
  client: ReturnType<Setup["shim"]>,
  word: string,
) {
  const set = await s.h.call(client, "schedule", {
    every: "1h",
    note: `the sweep: ${word}`,
  });
  assert.equal(set.ok, true, set.text);
  const left = await s.h.call(client, "leave_letter", {
    reason: `on ${word}`,
    body: `the thread in flight: ${word}`,
  });
  assert.equal(left.ok, true, left.text);
}

test("case 1: a holder that served T only hands work stamped T to a fresh holder tied to T", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    assert.equal(s.schedule(/osprey/u).thread, T1, "the schedule is stamped");
    assert.equal(s.letter(/osprey/u).thread, T1, "the letter is stamped");
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_AGAIN);
    const letters = await s.h.call(b, "letters", {});
    assert.match(letters.text, /by this session/u);
  } finally {
    s.h.dispose();
  }
});

test("case 2: a holder that served T1 then T2 hands its T1-stamped work to a fresh holder tied to T1", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    await s.report({ sessionId: T2 });
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(
      s.schedule(/osprey/u).setter,
      MINTED_AGAIN,
      "the T1 schedule follows T1",
    );
    assert.equal(
      s.letter(/osprey/u).sessionId,
      MINTED_AGAIN,
      "the T1 letter follows T1",
    );
    const listed = await s.h.call(b, "schedules", {});
    assert.match(
      listed.text.split("\n").find((line) => /osprey/u.test(line)) ?? "",
      /set by this session/u,
    );
  } finally {
    s.h.dispose();
  }
});

test("case 3: a holder that served T1 then T2 keeps its T2-stamped work when a fresh holder ties T1", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await s.report({ sessionId: T2 });
    await leaveWork(s, a, "heron");
    assert.equal(s.schedule(/heron/u).thread, T2);
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/heron/u).setter, MINTED, "T2's schedule stays");
    assert.equal(s.letter(/heron/u).sessionId, MINTED, "T2's letter stays");
  } finally {
    s.h.dispose();
  }
});

test("case 4: one Codex process on T1 → T2 → T1 is released T1's letter at the next T1 turn after the detour", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    const left = await s.h.call(a, "leave_letter", {
      reason: "before the resume",
      body: "the thread in flight: merlin",
    });
    assert.equal(left.ok, true, left.text);
    a.close();
    await s.release();
    s.shim(MINTED_AGAIN);
    const other = await s.report({ sessionId: T2 });
    assert.doesNotMatch(other.notice ?? "", /merlin/u, "not on T2");
    const compacted = await s.report({
      sessionId: T2,
      boundary: "2026-12-12T03:20:00.000Z",
    });
    assert.doesNotMatch(
      compacted.notice ?? "",
      /merlin/u,
      "T2's compaction is not handed T1's letter",
    );
    const resumed = await s.report();
    assert.match(
      resumed.notice ?? "",
      /the thread in flight: merlin/u,
      "back on T1, the armed release hands T1's letter over",
    );
    assert.equal(s.letter(/merlin/u).sessionId, MINTED_AGAIN);
  } finally {
    s.h.dispose();
  }
});

test("case 5: a holder evicted from the record still hands its T-stamped work to the next holder tied to T", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    a.close();
    // 16 more holders, each on its own thread: A leaves pull.holders, and T1 leaves pull.threads.
    for (let n = 0; n < 16; n += 1) {
      const passing = s.shim(
        `auto-${String(n).padStart(8, "0")}-1111-4222-8333-944444444444`,
      );
      await s.report({
        sessionId: `019b1c2d-${String(n).padStart(4, "0")}-7a8b-9c0d-1e2f3a4b5c6e`,
      });
      passing.close();
    }
    const holders = JSON.parse(
      s.h.store.runtimeState("pull.holders.scribe") ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(holders[MINTED], undefined, "A is no longer in the record");
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_AGAIN);
  } finally {
    s.h.dispose();
  }
});

test("case 6: A (T1) → B (T2) → C (T1): A's T1-stamped work moves from A to C directly", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report({ sessionId: T2 });
    assert.equal(s.schedule(/osprey/u).setter, MINTED, "B is not T1's");
    b.close();
    s.shim(MINTED_THIRD);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_THIRD);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_THIRD);
  } finally {
    s.h.dispose();
  }
});

test("case 6, through a holder that moved on: A (T1) → B (T1, then T2) → C (T1): the work reaches C", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN, "B took it");
    await s.report({ sessionId: T2 });
    b.close();
    s.shim(MINTED_THIRD);
    await s.report();
    assert.equal(
      s.schedule(/osprey/u).setter,
      MINTED_THIRD,
      "the stamp carries it on, though B served T2 too",
    );
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_THIRD);
  } finally {
    s.h.dispose();
  }
});

test("case 7: a promise stamped T never moves; a plain schedule stamped T beside it does", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    const set = await s.h.call(a, "schedule", {
      every: "1h",
      note: "the sweep: osprey",
    });
    const scheduleId = Number(/schedule (\d+) set/u.exec(set.text)?.[1]);
    assert.ok(scheduleId, set.text);
    const made = await s.h.call(a, "promise", {
      idem_key: "fe233-kept",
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
    const promised = s.schedule(/^promise: look again/u);
    assert.equal(promised.thread, T1, "the promise's schedule is stamped");
    const promiseLetter = () =>
      s.raw(
        (database) =>
          database
            .prepare(
              "SELECT session_id AS sessionId, thread FROM letters WHERE body LIKE '%heron%'",
            )
            .get() as { sessionId: string; thread: string | null },
      );
    assert.equal(promiseLetter().thread, T1, "the promise's letter is stamped");
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN, "the plain one");
    assert.equal(
      s.schedule(/^promise: look again/u).setter,
      MINTED,
      "the promise's schedule stays",
    );
    assert.equal(
      promiseLetter().sessionId,
      MINTED,
      "the promise's letter stays",
    );
  } finally {
    s.h.dispose();
  }
});

/** Clears the stamps, as on rows left before the column existed. */
function unstamp(s: Setup) {
  s.raw((database) => {
    database.exec("UPDATE letters SET thread = NULL");
    database.exec("UPDATE schedules SET thread = NULL");
  });
}

test("case 8: an unstamped row moves under #232's rule when both holders served T only", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    unstamp(s);
    assert.equal(s.schedule(/osprey/u).thread, null);
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_AGAIN);
  } finally {
    s.h.dispose();
  }
});

test("case 8 control: an unstamped row stays when its holder served another thread too (#232's rule)", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await leaveWork(s, a, "osprey");
    unstamp(s);
    await s.report({ sessionId: T2 });
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED, "nothing says T1");
    assert.equal(s.letter(/osprey/u).sessionId, MINTED);
  } finally {
    s.h.dispose();
  }
});

test("case 8 control: an unstamped row left on the very tick the earlier holder's record began does not move (a tie on the clock is no order, 🌻 🌫 on #232)", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report({}, { tick: 0 });
    await leaveWork(s, a, "osprey");
    unstamp(s);
    const holders = JSON.parse(
      s.h.store.runtimeState("pull.holders.scribe") ?? "{}",
    ) as Record<string, { since: number }>;
    const since = holders[MINTED]?.since;
    assert.equal(
      s.schedule(/osprey/u).createdAt,
      since,
      "the schedule shares the record's tick",
    );
    assert.equal(
      s.letter(/osprey/u).leftAt,
      since,
      "the letter shares the record's tick",
    );
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(
      s.schedule(/osprey/u).setter,
      MINTED,
      "the unstamped schedule stays",
    );
    assert.equal(
      s.letter(/osprey/u).sessionId,
      MINTED,
      "the unstamped letter stays",
    );
  } finally {
    s.h.dispose();
  }
});

test("case 9: work set before the holder's first tie is unstamped, and falls to #232's rule", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await leaveWork(s, a, "heron");
    assert.equal(s.schedule(/heron/u).thread, null, "no tie, no stamp");
    assert.equal(s.letter(/heron/u).thread, null);
    await s.report();
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(
      s.schedule(/heron/u).setter,
      MINTED,
      "set before A's record began: #232 keeps it A's",
    );
    assert.equal(s.letter(/heron/u).sessionId, MINTED);
  } finally {
    s.h.dispose();
  }
});

test("case 10: a pushed ear stamps nothing and moves nothing", async () => {
  const s = setup("claude-channel");
  try {
    const a = s.shim(MINTED);
    // A pushed ear's hook names the session itself; nothing ties a thread to a holder.
    await s.report({ sessionId: MINTED });
    await leaveWork(s, a, "osprey");
    assert.equal(s.schedule(/osprey/u).thread, null);
    assert.equal(s.letter(/osprey/u).thread, null);
    assert.equal(
      s.h.store.runtimeState("pull.holders.scribe"),
      undefined,
      "no pull holder record",
    );
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report({ sessionId: MINTED_AGAIN });
    assert.equal(s.schedule(/osprey/u).setter, MINTED);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED);
  } finally {
    s.h.dispose();
  }
});

test("case 11: work set on the very tick of the holder's first tie is stamped, and the stamp decides", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report({}, { tick: 0 });
    await leaveWork(s, a, "osprey");
    a.close();
    s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/osprey/u).setter, MINTED_AGAIN);
    assert.equal(s.letter(/osprey/u).sessionId, MINTED_AGAIN);
    assert.equal(s.schedule(/osprey/u).thread, T1, "stamped on that tick");
  } finally {
    s.h.dispose();
  }
});

test("case 12: a fired one-shot stamped T moves with its owed wake, though its holder went on to T2", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    const set = await s.h.call(a, "schedule", {
      at: s.h.clock.now() + 10 * 60_000,
      note: "the one-shot look: kingfisher",
    });
    assert.equal(set.ok, true, set.text);
    await s.report({ sessionId: T2 });
    s.h.timers.advance(HOUR);
    assert.equal(s.schedule(/kingfisher/u).state, "done", "it fired");
    a.close();
    const b = s.shim(MINTED_AGAIN);
    await s.report();
    assert.equal(s.schedule(/kingfisher/u).setter, MINTED_AGAIN);
    assert.equal(s.schedule(/kingfisher/u).state, "done", "and stays ended");
    const owed = await s.h.call(b, "schedules", { owed: true });
    assert.match(owed.text, /kingfisher/u, "the owed wake moved with it");
    const nonce = /ack nonce "([0-9a-f]+)"/u.exec(owed.text)?.[1];
    assert.ok(nonce, owed.text);
    const acked = await s.h.call(b, "ack", { nonce });
    assert.match(acked.text, /settled/u, "the successor settles it");
  } finally {
    s.h.dispose();
  }
});

test("stamp: the holder's current thread is its most recent tie, not the first of its threads (T1 → T2 → T1)", async () => {
  const s = setup();
  try {
    const a = s.shim(MINTED);
    await s.report();
    await s.report({ sessionId: T2 });
    await s.report();
    await leaveWork(s, a, "osprey");
    assert.equal(s.schedule(/osprey/u).thread, T1);
    await s.report({ sessionId: T2 });
    await leaveWork(s, a, "heron");
    assert.equal(s.schedule(/heron/u).thread, T2);
  } finally {
    s.h.dispose();
  }
});

test("migration: a store whose letters and schedules have no thread column opens, keeps every row, and reads them unstamped", () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-thread-stamp-"));
  try {
    const path = join(directory, "ear.db");
    const before = new EventStore(path);
    const letterIds = [1, 2].map((n) =>
      before.leaveLetter({
        ear: "scribe",
        sessionId: MINTED,
        reason: `letter ${n}`,
        body: `body ${n}`,
        bytes: 6,
        assumed: [],
        heard: [],
        leftAt: 1_000,
        expiresAt: 10_000_000,
        releasesAtLeave: 0,
        copyUnchecked: null,
        thread: T1,
      }),
    );
    const scheduleId = before.wakes.addSchedule({
      ear: "scribe",
      setter: MINTED,
      kind: "every",
      note: "the sweep: osprey",
      periodMs: HOUR,
      firstDue: 2_000,
      nextDue: 2_000,
      target: null,
      cursor: null,
      createdAt: 1_000,
      expiresAt: 10_000_000,
      thread: T1,
    });
    before.close();
    // The shape an earlier build left: no thread column on either table.
    const database = new DatabaseSync(path);
    database.exec("ALTER TABLE letters DROP COLUMN thread");
    database.exec("ALTER TABLE schedules DROP COLUMN thread");
    database.close();

    const upgraded = new EventStore(path);
    try {
      const letters = upgraded.letters("scribe");
      assert.deepEqual(
        letters.map((row) => [row.id, row.sessionId, row.body, row.thread]),
        [
          [letterIds[0], MINTED, "body 1", null],
          [letterIds[1], MINTED, "body 2", null],
        ],
      );
      const schedules = upgraded.wakes.schedules("scribe");
      assert.deepEqual(
        schedules.map((row) => [row.id, row.setter, row.note, row.thread]),
        [[scheduleId, MINTED, "the sweep: osprey", null]],
      );
    } finally {
      upgraded.close();
    }
    // A second open finds the columns already there.
    new EventStore(path).close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
