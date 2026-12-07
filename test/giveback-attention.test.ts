// Given-back batches obey the attention the session holds now (#193). A batch pushed but never
// confirmed is given back when its session lets go of the ear, and the next attach is offered it
// again. 🍃's review of #192 found it offered through a set_attention silence chosen after the
// push: a given-back row went back to `queued` by the wake it was admitted with. Now the attach
// narrows it to the attention in force then, before anything flushes: under a silence it is held
// (in inbox, never pushed), under mentions only what is addressed wakes and the rest is context,
// and with no narrowing, a lapsed silence included, it goes again as before.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { DiscordMessage } from "../src/types.ts";
import {
  BOT,
  CHANNEL,
  DM,
  PRINCIPAL,
  ROOM,
  SILENT,
  harness,
  message,
  testConfig,
  type Harness,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";

type Shim = ReturnType<Harness["attach"]>;

/** The Discord batches a shim was pushed (a notice has no batch id). */
function batches(shim: Shim) {
  return shim.connection.events().filter((event) => event.batchId !== null);
}

/** A principal's mention in CHANNEL, and a DM, each pushed in a batch nobody confirms. */
function pushUnconfirmed(h: Harness, shim: Shim): void {
  h.daemon.ingest(
    message({
      author: { id: PRINCIPAL },
      mentions: [{ id: BOT }],
      content: "a mention never confirmed",
    }),
  );
  const { guild_id: _unused, ...dm } = message({
    channel_id: DM,
    author: { id: PRINCIPAL },
    content: "a dm never confirmed",
  });
  h.daemon.ingest(dm);
  h.timers.advance(1_000);
  assert.equal(batches(shim).length, 2, "each chat's batch was pushed");
}

/** Room chatter in ROOM, pushed in one batch nobody confirms. */
function pushChatter(h: Harness, shim: Shim): number {
  h.daemon.ingest(message({ channel_id: ROOM, content: "chatter one" }));
  h.daemon.ingest(message({ channel_id: ROOM, content: "chatter two" }));
  h.timers.advance(4_000);
  const batch = batches(shim).find((event) => event.meta.chat_id === ROOM);
  assert.equal(batch?.meta.kind, "room");
  assert.equal(batch?.meta.count, "2");
  return batch?.batchId as number;
}

/** What a silence held: nothing pushed, every row stored, and inbox reads each one once. */
async function assertHeld(h: Harness, shim: Shim): Promise<void> {
  h.timers.advance(60_000);
  assert.deepEqual(
    shim.connection.events(),
    [],
    "nothing is pushed through the silence",
  );
  const counts = h.store.stateCounts("scribe");
  assert.deepEqual(
    { stored: counts.stored, queued: counts.queued, offered: counts.offered },
    { stored: 2, queued: 0, offered: 0 },
    "the given-back rows wait inbox-only, as rows heard during the silence do",
  );
  const inbox = await h.call(shim, "inbox", {});
  assert.match(inbox.text, /a mention never confirmed/u);
  assert.match(inbox.text, /a dm never confirmed/u);
  assert.match(inbox.text, /\(2 marked seen\)/u);
  // Lifting the silence pushes nothing it held, and nothing goes twice.
  await h.call(shim, "set_attention", { mode: "configured" });
  h.timers.advance(60_000);
  assert.deepEqual(shim.connection.events(), []);
  assert.equal(h.store.stateCounts("scribe").seen, 2);
}

// ---- under a silence ----------------------------------------------------------------------

test("a silence chosen after a push holds the batch given back: the same session's next attach is pushed nothing (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    const set = await h.call(first, "set_attention", { mode: "silent" });
    assert.equal(set.ok, true, set.text);
    first.close(); // never confirmed "offered": both batches are given back
    await assertHeld(h, h.attach("scribe", { sessionId: A }));
  } finally {
    h.dispose();
  }
});

test("a new session inheriting the silence is pushed nothing given back either (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent" });
    first.close();
    await assertHeld(h, h.attach("scribe", { sessionId: B }));
  } finally {
    h.dispose();
  }
});

test("a takeover gives back under the silence too: the new session is pushed nothing (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent" });
    // Still attached: the new attach supersedes it, and the give-back runs then.
    const second = h.attach("scribe", { sessionId: B });
    assert.deepEqual(first.connection.received.at(-1), {
      type: "detached",
      reason: "superseded",
    });
    await assertHeld(h, second);
  } finally {
    h.dispose();
  }
});

test("after a crash, the first attach gives back under the stored silence (#193)", async () => {
  const h = harness();
  const path = join(h.directory, "crash.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first);
    await before.call(first, "set_attention", { mode: "silent" });
    // The daemon dies with both batches still unconfirmed: no shutdown, no give-back.
    before.store.close();
    const after = harness(testConfig(), { path });
    try {
      assert.equal(
        after.store.stateCounts("scribe").offered,
        2,
        "the start leaves them to the first attach",
      );
      await assertHeld(after, after.attach("scribe", { sessionId: A }));
    } finally {
      after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("what a shutdown gave back stays held across the restart while the silence holds (#193)", async () => {
  const h = harness();
  const path = join(h.directory, "restart.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first);
    await before.call(first, "set_attention", { mode: "silent" });
    before.daemon.shutdown();
    before.store.close();
    const after = harness(testConfig(), { path });
    try {
      await assertHeld(after, after.attach("scribe", { sessionId: A }));
    } finally {
      after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("a silence that lapsed while the daemon was down holds nothing its shutdown gave back (#193)", async () => {
  const h = harness();
  const path = join(h.directory, "restart-lapsed.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first);
    await before.call(first, "set_attention", {
      mode: "silent",
      ttl_seconds: 60,
    });
    before.daemon.shutdown();
    before.store.close();
    const after = harness(testConfig(), {
      path,
      now: before.clock.now() + 61_000,
    });
    try {
      const again = after.attach("scribe", { sessionId: A });
      assert.equal(batches(again).length, 2, "both go again at the attach");
    } finally {
      after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("a silence for one chat holds only that chat's given-back batch; the other goes again (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    h.daemon.ingest(
      message({
        author: { id: PRINCIPAL },
        mentions: [{ id: BOT }],
        content: "in the silenced chat",
      }),
    );
    const chatter = pushChatter(h, first);
    assert.equal(batches(first).length, 2);
    await h.call(first, "set_attention", { chat_id: CHANNEL, mode: "silent" });
    first.close();
    const again = h.attach("scribe", { sessionId: A });
    h.timers.advance(60_000);
    const pushed = batches(again);
    assert.equal(pushed.length, 1, "only the heard chat's batch goes again");
    assert.equal(pushed[0]?.meta.chat_id, ROOM);
    assert.match(pushed[0]?.content ?? "", /chatter one[\s\S]*chatter two/u);
    assert.ok((pushed[0]?.batchId as number) > chatter, "under a new batch id");
    assert.doesNotMatch(pushed[0]?.content ?? "", /in the silenced chat/u);
    assert.equal(h.store.stateCounts("scribe").stored, 1);
    const inbox = await h.call(again, "inbox", { chat_id: CHANNEL });
    assert.match(inbox.text, /in the silenced chat/u);
  } finally {
    h.dispose();
  }
});

// ---- the attention at the attach, not at the give-back -------------------------------------

test("a silence that lapsed between the give-back and the next attach holds nothing (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent", ttl_seconds: 60 });
    first.close(); // given back while the silence holds
    h.clock.advance(61_000); // and it lapses before anyone attaches
    const again = h.attach("scribe", { sessionId: B });
    const contents = batches(again)
      .map((event) => event.content)
      .join("\n");
    assert.equal(
      batches(again).length,
      2,
      "the attach hears with no narrowing",
    );
    assert.match(contents, /a mention never confirmed/u);
    assert.match(contents, /a dm never confirmed/u);
    assert.equal(h.store.stateCounts("scribe").stored, 0);
  } finally {
    h.dispose();
  }
});

test("a reload while nobody holds the ear leaves the silence to the attach: lapsed by then, it holds nothing (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent", ttl_seconds: 60 });
    first.close();
    h.clock.advance(10_000);
    h.daemon.reloadConfig(testConfig()); // while the silence still holds
    h.clock.advance(51_000);
    const again = h.attach("scribe", { sessionId: A });
    assert.equal(batches(again).length, 2, "both go again at the attach");
  } finally {
    h.dispose();
  }
});

test("a reload while nobody holds the ear, with the silence still in force at the attach, holds (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent" });
    first.close();
    h.daemon.reloadConfig(testConfig());
    await assertHeld(h, h.attach("scribe", { sessionId: B }));
  } finally {
    h.dispose();
  }
});

// A choice without a ttl can change only by a session that holds the ear, so a reload narrows by
// it as on main; only one with a ttl that governs the chat waits for the attach.
for (const [governs, choices] of [
  ["a silence for every chat without a ttl", [{ mode: "silent" }]],
  [
    "the chat's own silence without a ttl, under a ttl'd mentions for every chat",
    [
      { chat_id: ROOM, mode: "silent" },
      { mode: "mentions", ttl_seconds: 3_600 },
    ],
  ],
] as const) {
  test(`${governs} still narrows at a reload while nobody holds the ear: an overflow drops what was had first (#193)`, async () => {
    const config = (roomMode: string) =>
      testConfig({
        limits: { maxPendingPerEar: 4 },
        ears: {
          scribe: {
            attachCanary: false,
            channels: { [CHANNEL]: "mentions", [ROOM]: roomMode },
          },
        },
      });
    const h = harness(config("room"));
    try {
      const first = h.attach("scribe", { sessionId: A });
      // A message the session was handed and confirmed, not yet acted on.
      h.daemon.ingest(
        message({
          author: { id: PRINCIPAL },
          mentions: [{ id: BOT }],
          content: "had already",
        }),
      );
      h.timers.advance(1_000);
      await first.send({
        type: "offered",
        batchId: batches(first)[0]?.batchId as number,
      });
      pushChatter(h, first);
      for (const choice of choices) {
        await h.call(first, "set_attention", { ...choice });
      }
      first.close();
      h.daemon.reloadConfig(config("mentions")); // ROOM's ceiling narrows while nobody holds the ear
      assert.equal(
        h.store.stateCounts("scribe").stored,
        2,
        "the silence, which cannot lapse, still narrows the given-back chatter",
      );
      for (const index of [1, 2]) {
        h.daemon.ingest(
          message({
            channel_id: ROOM,
            content: `heard in the silence ${index}`,
          }),
        );
      }
      const counts = h.store.stateCounts("scribe");
      assert.deepEqual(
        { offered: counts.offered, dropped: counts.dropped },
        { offered: 0, dropped: 1 },
        "the overflow drops the message the session had, before any it never received",
      );
      const inbox = await h.call(
        h.attach("scribe", { sessionId: A }),
        "inbox",
        {},
      );
      assert.match(inbox.text, /chatter one[\s\S]*chatter two/u);
    } finally {
      h.dispose();
    }
  });
}

test("a restart while the silence holds leaves it to the first attach: lapsed by then, it holds nothing (#193)", async () => {
  const h = harness();
  const path = join(h.directory, "restart-lapsing.db");
  try {
    const before = harness(testConfig(), { path });
    const first = before.attach("scribe", { sessionId: A });
    pushUnconfirmed(before, first);
    await before.call(first, "set_attention", {
      mode: "silent",
      ttl_seconds: 60,
    });
    before.daemon.shutdown();
    before.store.close();
    const after = harness(testConfig(), {
      path,
      now: before.clock.now() + 30_000, // the silence still holds at the start
    });
    try {
      after.clock.advance(31_000);
      const again = after.attach("scribe", { sessionId: A });
      assert.equal(batches(again).length, 2, "both go again at the attach");
    } finally {
      after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});

test("a silence in force at the attach holds a batch given back before it governed the chat (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    await h.call(first, "set_attention", { mode: "silent" });
    await h.call(first, "set_attention", {
      chat_id: ROOM,
      mode: "room",
      ttl_seconds: 10,
    });
    pushChatter(h, first); // ROOM is heard, by its own choice
    first.close(); // given back while ROOM is still heard
    h.clock.advance(7_000); // ROOM's choice lapses: the silence for every chat governs it now
    const again = h.attach("scribe", { sessionId: A });
    h.timers.advance(60_000);
    assert.deepEqual(again.connection.events(), []);
    assert.equal(h.store.stateCounts("scribe").stored, 2);
    const inbox = await h.call(again, "inbox", { chat_id: ROOM });
    assert.match(inbox.text, /chatter one[\s\S]*chatter two/u);
  } finally {
    h.dispose();
  }
});

test("an attach narrows all that waits to the attention then, not only what was given back (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    await h.call(first, "set_attention", { mode: "silent" });
    await h.call(first, "set_attention", {
      chat_id: ROOM,
      mode: "room",
      ttl_seconds: 10,
    });
    pushChatter(h, first);
    // Heard while ROOM was heard, and still in its quiet window when the session leaves.
    h.daemon.ingest(message({ channel_id: ROOM, content: "not yet flushed" }));
    first.close();
    assert.equal(h.store.stateCounts("scribe").queued, 3);
    h.clock.advance(7_000);
    const again = h.attach("scribe", { sessionId: A });
    h.timers.advance(60_000);
    assert.deepEqual(again.connection.events(), []);
    assert.equal(h.store.stateCounts("scribe").stored, 3);
  } finally {
    h.dispose();
  }
});

// ---- under mentions ---------------------------------------------------------------------

test("under mentions, given-back chatter waits as context and is not pushed on its own (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first);
    await h.call(first, "set_attention", { chat_id: ROOM, mode: "mentions" });
    first.close();
    const again = h.attach("scribe", { sessionId: B });
    h.timers.advance(60_000);
    assert.deepEqual(
      again.connection.events(),
      [],
      "unaddressed chatter does not wake a session that chose mentions",
    );
    const counts = h.store.stateCounts("scribe");
    assert.deepEqual(
      { context: counts.context, queued: counts.queued },
      { context: 2, queued: 0 },
    );
    // As chatter heard under mentions: it rides along with the next addressed message.
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        mentions: [{ id: BOT }],
        content: "hey scribe",
      }),
    );
    h.timers.advance(2_000);
    const pushed = batches(again);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0]?.meta.count, "3");
    assert.match(
      pushed[0]?.content ?? "",
      /chatter one[\s\S]*chatter two[\s\S]*hey scribe/u,
      "in order, the given-back chatter first",
    );
  } finally {
    h.dispose();
  }
});

test("under mentions, a given-back mention still wakes the next attach, its chatter alongside (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    h.daemon.ingest(message({ channel_id: ROOM, content: "chatter first" }));
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        mentions: [{ id: BOT }],
        content: "hey scribe",
      }),
    );
    h.timers.advance(1_000);
    const [given] = batches(first);
    assert.equal(given?.meta.count, "2");
    await h.call(first, "set_attention", { chat_id: ROOM, mode: "mentions" });
    first.close();
    const again = h.attach("scribe", { sessionId: A });
    const pushed = batches(again);
    assert.equal(pushed.length, 1, "pushed at the attach, once");
    assert.match(pushed[0]?.content ?? "", /chatter first[\s\S]*hey scribe/u);
    assert.ok((pushed[0]?.batchId as number) > (given?.batchId as number));
    h.timers.advance(60_000);
    assert.equal(batches(again).length, 1, "and never again");
    await again.send({
      type: "offered",
      batchId: pushed[0]?.batchId as number,
    });
    const ack = await h.call(again, "ack", {});
    assert.match(ack.text, /^2 events marked seen/u);
  } finally {
    h.dispose();
  }
});

// ---- with no narrowing ------------------------------------------------------------------

test("with no narrowing, a given-back batch goes again as before (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    const given = pushChatter(h, first);
    // The config's own mode, said aloud: nothing narrower than the ceiling.
    await h.call(first, "set_attention", { chat_id: ROOM, mode: "room" });
    first.close();
    assert.equal(h.store.stateCounts("scribe").queued, 2);
    const again = h.attach("scribe", { sessionId: B });
    const pushed = batches(again);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0]?.meta.kind, "room");
    assert.match(pushed[0]?.content ?? "", /chatter one[\s\S]*chatter two/u);
    assert.ok((pushed[0]?.batchId as number) > given, "under a new batch id");
    h.timers.advance(60_000);
    assert.equal(batches(again).length, 1, "once");
  } finally {
    h.dispose();
  }
});

test("a silence that lapsed before the give-back narrows nothing: the batch goes again (#193)", async () => {
  const h = harness();
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushUnconfirmed(h, first);
    await h.call(first, "set_attention", { mode: "silent", ttl_seconds: 60 });
    h.clock.advance(61_000);
    first.close();
    const again = h.attach("scribe", { sessionId: A });
    h.timers.advance(2_000);
    const contents = batches(again)
      .map((event) => event.content)
      .join("\n");
    assert.equal(batches(again).length, 2);
    assert.match(contents, /a mention never confirmed/u);
    assert.match(contents, /a dm never confirmed/u);
  } finally {
    h.dispose();
  }
});

// ---- under overflow ---------------------------------------------------------------------

// A given-back row was offered once. An overflow drops it before any row of its kind nobody was
// offered: `queued` or `stored`, it goes with the rows still offered; as `context`, before the
// context nobody was offered. 🌊's review of #194 found a silence without a ttl left it `queued`
// after a detach, so an overflow dropped a newer message nobody had been offered first, a
// `stored` one. A choice without a ttl now narrows it at the detach, as a reload does; with a ttl
// (J2) it waits by its wake for the attach, since the choice may lapse first.

/** Two messages heard in ROOM while nobody holds the ear: one more than the cap of 3 holds. */
function overflow(h: Harness): void {
  for (const index of [1, 2]) {
    h.daemon.ingest(
      message({ channel_id: ROOM, content: `never offered ${index}` }),
    );
  }
  assert.equal(h.store.stateCounts("scribe").dropped, 1, "one row overflowed");
  assert.equal(
    h.store.counters().overflow_dropped,
    1,
    "and its drop is counted",
  );
}

/** What survived: both messages nobody was offered and the newer chatter; the older went. */
async function assertGivenBackDropped(h: Harness, shim: Shim): Promise<void> {
  const inbox = await h.call(shim, "inbox", {});
  assert.match(inbox.text, /never offered 1/u, "nobody was offered it");
  assert.match(inbox.text, /never offered 2/u);
  assert.match(inbox.text, /chatter two/u);
  assert.doesNotMatch(
    inbox.text,
    /chatter one/u,
    "the overflow took the oldest row the session was offered",
  );
}

// What the detach leaves waiting: narrowed by the choice that governs the chat (its own, else the
// one for every chat) when that choice has no ttl, as a reload while nobody holds the ear does;
// left by its wake for the attach when it has one.
for (const [label, choices, expected] of [
  ["a silence for every chat without a ttl", [{ mode: "silent" }], "stored"],
  [
    "a silence for every chat with a ttl",
    [{ mode: "silent", ttl_seconds: 60 }],
    "queued",
  ],
  ["mentions for every chat without a ttl", [{ mode: "mentions" }], "context"],
  [
    "mentions for every chat with a ttl",
    [{ mode: "mentions", ttl_seconds: 60 }],
    "queued",
  ],
  [
    "the chat's own silence without a ttl, under mentions with a ttl for every chat",
    [
      { mode: "mentions", ttl_seconds: 60 },
      { chat_id: ROOM, mode: "silent" },
    ],
    "stored",
  ],
  [
    "the chat's own silence with a ttl, under a silence without one for every chat",
    [{ mode: "silent" }, { chat_id: ROOM, mode: "silent", ttl_seconds: 60 }],
    "queued",
  ],
] as const) {
  test(`under ${label}, the detach leaves the given-back chatter ${expected} (#194)`, async () => {
    const h = harness();
    try {
      const first = h.attach("scribe", { sessionId: A });
      pushChatter(h, first);
      for (const choice of choices) {
        await h.call(first, "set_attention", { ...choice });
      }
      first.close();
      const counts = h.store.stateCounts("scribe");
      assert.deepEqual(
        {
          queued: counts.queued,
          context: counts.context,
          stored: counts.stored,
        },
        { queued: 0, context: 0, stored: 0, [expected]: 2 },
      );
    } finally {
      h.dispose();
    }
  });
}

// Only the choice stands until the attach: the config can change by a reload, so the detach leaves
// the ceiling to the attach (the independent review's G1 on #194).
for (const narrowed of ["mentions", "silent"]) {
  test(`a ceiling narrowed to ${narrowed} while the ear was held, and widened again before the attach, holds nothing given back under a choice without a ttl (#194)`, async () => {
    const config = (mode: string) =>
      testConfig({
        ears: {
          scribe: {
            attachCanary: false,
            channels: {
              [CHANNEL]: { mode: "mentions" },
              [ROOM]: { mode },
              [SILENT]: { mode: "silent" },
            },
          },
        },
      });
    const h = harness(config("room"));
    try {
      const first = h.attach("scribe", { sessionId: A });
      pushChatter(h, first);
      await h.call(first, "set_attention", { chat_id: ROOM, mode: "room" });
      h.daemon.reloadConfig(config(narrowed)); // the batch is still unconfirmed
      first.close();
      h.daemon.reloadConfig(config("room")); // widened again before anyone attaches
      const next = h.attach("scribe", { sessionId: B });
      h.timers.advance(60_000);
      const pushed = batches(next);
      assert.equal(pushed.length, 1, "config and choice both say room now");
      assert.match(pushed[0]?.content ?? "", /chatter one[\s\S]*chatter two/u);
    } finally {
      h.dispose();
    }
  });
}

// Under mentions the given-back chatter is context at the next attach. Without a ttl it is
// narrowed at the detach, so it overflows with context, before the context nobody was offered,
// whether or not a reload came first (the independent review's F1 on #194).
for (const [label, choice] of [
  ["mentions for every chat without a ttl", { mode: "mentions" }],
  [
    "the chat's own mentions without a ttl",
    { chat_id: ROOM, mode: "mentions" },
  ],
] as const) {
  for (const reload of [false, true]) {
    test(`under ${label}, an overflow after a detach${reload ? " and a reload" : ""} drops given-back chatter before chatter nobody was offered (#194)`, async () => {
      const config = testConfig({ limits: { maxPendingPerEar: 3 } });
      const h = harness(config);
      try {
        const first = h.attach("scribe", { sessionId: A });
        pushChatter(h, first);
        await h.call(first, "set_attention", { ...choice });
        first.close();
        if (reload) {
          h.daemon.reloadConfig(config);
        }
        for (const index of [1, 2]) {
          // Unaddressed under mentions: context, and nobody was offered it.
          h.daemon.ingest(
            message({ channel_id: ROOM, content: `ambient ${index}` }),
          );
        }
        assert.equal(h.store.stateCounts("scribe").dropped, 1);
        const next = h.attach("scribe", { sessionId: B });
        h.timers.advance(60_000);
        assert.deepEqual(batches(next), [], "nothing addressed: nothing wakes");
        const inbox = await h.call(next, "inbox", {});
        assert.match(inbox.text, /ambient 1/u, "nobody was offered it");
        assert.match(inbox.text, /ambient 2/u);
        assert.match(inbox.text, /chatter two/u);
        assert.doesNotMatch(inbox.text, /chatter one/u);
      } finally {
        h.dispose();
      }
    });
  }
}

test("mentions with a ttl leaves the give-back to the attach: queued, it outlasts chatter nobody was offered, and goes again when the choice lapses (#194)", async () => {
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first);
    await h.call(first, "set_attention", { mode: "mentions", ttl_seconds: 60 });
    first.close();
    for (const index of [1, 2]) {
      h.daemon.ingest(
        message({ channel_id: ROOM, content: `ambient ${index}` }),
      );
    }
    // Ambient context goes first, as before a row still offered: the chatter may wake again.
    assert.equal(h.store.stateCounts("scribe").dropped, 1);
    h.clock.advance(61_000);
    const next = h.attach("scribe", { sessionId: B });
    const pushed = batches(next);
    assert.equal(pushed.length, 1, "the chatter goes again, the choice lapsed");
    const content = pushed[0]?.content ?? "";
    assert.match(content, /New for you:[\s\S]*chatter one[\s\S]*chatter two/u);
    assert.match(content, /ambient 2/u, "context rides along");
    assert.doesNotMatch(content, /ambient 1/u);
  } finally {
    h.dispose();
  }
});

for (const [label, choice] of [
  ["a silence for every chat without a ttl", { mode: "silent" }],
  [
    "a silence for every chat with a ttl (J2)",
    { mode: "silent", ttl_seconds: 3_600 },
  ],
  ["the chat's own silence without a ttl", { chat_id: ROOM, mode: "silent" }],
  [
    "the chat's own silence with a ttl",
    { chat_id: ROOM, mode: "silent", ttl_seconds: 3_600 },
  ],
] as const) {
  for (const reload of [false, true]) {
    test(`under ${label}, an overflow after a detach${reload ? " and a reload" : ""} drops what was given back before what nobody was offered (#194)`, async () => {
      const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
      try {
        const first = h.attach("scribe", { sessionId: A });
        pushChatter(h, first);
        await h.call(first, "set_attention", { ...choice });
        first.close(); // both chatter rows are given back
        if (reload) {
          h.daemon.reloadConfig(
            testConfig({ limits: { maxPendingPerEar: 3 } }),
          );
        }
        overflow(h);
        const next = h.attach("scribe", { sessionId: B });
        h.timers.advance(60_000);
        assert.deepEqual(
          next.connection.events(),
          [],
          "the silence still holds at the attach",
        );
        await assertGivenBackDropped(h, next);
      } finally {
        h.dispose();
      }
    });
  }
}

test("a silence with a ttl that lapses after the overflow: the newer given-back row goes again, and what nobody was offered stays in inbox (J2, #194)", async () => {
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first);
    await h.call(first, "set_attention", { mode: "silent", ttl_seconds: 60 });
    first.close();
    overflow(h);
    h.clock.advance(61_000);
    const next = h.attach("scribe", { sessionId: B });
    h.timers.advance(60_000);
    const pushed = batches(next);
    assert.equal(pushed.length, 1, "the given-back chatter goes again");
    assert.match(pushed[0]?.content ?? "", /chatter two/u);
    assert.doesNotMatch(pushed[0]?.content ?? "", /chatter one/u);
    assert.doesNotMatch(
      pushed[0]?.content ?? "",
      /never offered/u,
      "heard in the silence: held, not pushed when it lapses",
    );
    await next.send({
      type: "offered",
      batchId: pushed[0]?.batchId as number,
    });
    await assertGivenBackDropped(h, next);
  } finally {
    h.dispose();
  }
});

for (const [label, choice] of [
  ["without a ttl", { mode: "silent" }],
  ["with a ttl", { mode: "silent", ttl_seconds: 3_600 }],
] as const) {
  test(`what a shutdown gave back under a silence ${label} still drops first after the restart (#194)`, async () => {
    const h = harness();
    const path = join(h.directory, "overflow-restart.db");
    const config = testConfig({ limits: { maxPendingPerEar: 3 } });
    try {
      const before = harness(config, { path });
      const first = before.attach("scribe", { sessionId: A });
      pushChatter(before, first);
      await before.call(first, "set_attention", { ...choice });
      before.daemon.shutdown(); // gives the chatter back
      before.store.close();
      const after = harness(config, { path, now: before.clock.now() + 1_000 });
      try {
        overflow(after); // before any session attaches
        const next = after.attach("scribe", { sessionId: A });
        after.timers.advance(60_000);
        assert.deepEqual(next.connection.events(), []);
        await assertGivenBackDropped(after, next);
      } finally {
        after.daemon.shutdown();
        after.store.close();
      }
    } finally {
      h.dispose();
    }
  });
}

// A read-back after an outage admits a chat's missed messages after newer ones heard live, so
// one can be older than a given-back row: by state alone (even both `stored`) it went first.
for (const reload of [false, true]) {
  test(`a message read back after the give-back, older than it, outlasts it in an overflow${reload ? " after a reload" : ""} (#194)`, async () => {
    const anchor = message({ channel_id: SILENT, author: { id: BOT } });
    const missed = message({
      channel_id: SILENT,
      content: "missed in the outage",
    });
    const config = testConfig({ limits: { maxPendingPerEar: 3 } });
    const silent: DiscordMessage[] = [anchor];
    const h = harness(config, {
      history: (channelId, limit) =>
        [...(channelId === SILENT ? silent : [])]
          .reverse()
          .slice(0, limit)
          .map(({ guild_id: _unused, ...item }) => item),
    });
    try {
      assert.equal(h.daemon.ingest(anchor), "rejected", "its own: heard only");
      const first = h.attach("scribe", { sessionId: A });
      pushChatter(h, first); // newer than the message missed in SILENT
      await h.call(first, "set_attention", { mode: "silent" });
      first.close();
      if (reload) {
        h.daemon.reloadConfig(config); // narrows the given-back chatter to `stored`
        assert.equal(h.store.stateCounts("scribe").stored, 2);
      }
      silent.push(missed); // sent while the Gateway session was gone
      h.daemon.gatewayReady();
      for (let index = 0; index < 10; index += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(h.store.counters().catch_up_read, 1, "read back");
      h.daemon.ingest(
        message({ channel_id: ROOM, content: "never offered, live" }),
      );
      assert.equal(h.store.stateCounts("scribe").dropped, 1);
      const inbox = await h.call(
        h.attach("scribe", { sessionId: B }),
        "inbox",
        {},
      );
      assert.match(
        inbox.text,
        /missed in the outage/u,
        "nobody was offered it",
      );
      assert.match(inbox.text, /never offered, live/u);
      assert.match(inbox.text, /chatter two/u);
      assert.doesNotMatch(inbox.text, /chatter one/u);
    } finally {
      h.dispose();
    }
  });
}

test("context read back after the give-back, older than it, outlasts given-back chatter narrowed to context (#194)", async () => {
  const anchor = message({ author: { id: BOT } });
  const missed = message({ content: "missed in the outage" }); // unaddressed in a mentions chat
  const channel: DiscordMessage[] = [anchor];
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }), {
    history: (channelId, limit) =>
      [...(channelId === CHANNEL ? channel : [])]
        .reverse()
        .slice(0, limit)
        .map(({ guild_id: _unused, ...item }) => item),
  });
  try {
    assert.equal(h.daemon.ingest(anchor), "rejected", "its own: heard only");
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first); // newer than the message missed in CHANNEL
    await h.call(first, "set_attention", { mode: "mentions" });
    first.close(); // the chatter waits as context, given back
    channel.push(missed);
    h.daemon.gatewayReady();
    for (let index = 0; index < 10; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(h.store.counters().catch_up_read, 1, "read back");
    h.daemon.ingest(message({ channel_id: ROOM, content: "ambient, live" }));
    assert.equal(h.store.stateCounts("scribe").dropped, 1);
    const inbox = await h.call(
      h.attach("scribe", { sessionId: B }),
      "inbox",
      {},
    );
    assert.match(inbox.text, /missed in the outage/u, "nobody was offered it");
    assert.match(inbox.text, /ambient, live/u);
    assert.match(inbox.text, /chatter two/u);
    assert.doesNotMatch(inbox.text, /chatter one/u);
  } finally {
    h.dispose();
  }
});

test("with no choice at all, an overflow drops given-back chatter before a silent channel's message nobody was offered (#194)", async () => {
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first);
    first.close(); // given back `queued`, by its wake
    for (const index of [1, 2]) {
      h.daemon.ingest(
        message({ channel_id: SILENT, content: `never offered ${index}` }),
      );
    }
    assert.equal(h.store.stateCounts("scribe").dropped, 1);
    const next = h.attach("scribe", { sessionId: B });
    h.timers.advance(60_000);
    const pushed = batches(next);
    assert.equal(pushed.length, 1, "the newer chatter goes again");
    assert.match(pushed[0]?.content ?? "", /chatter two/u);
    assert.doesNotMatch(pushed[0]?.content ?? "", /chatter one/u);
    const inbox = await h.call(next, "inbox", { chat_id: SILENT });
    assert.match(inbox.text, /never offered 1[\s\S]*never offered 2/u);
  } finally {
    h.dispose();
  }
});

test("ambient context still overflows before what was given back, as it does before what is still offered (#194)", async () => {
  const h = harness(testConfig({ limits: { maxPendingPerEar: 3 } }));
  try {
    const first = h.attach("scribe", { sessionId: A });
    pushChatter(h, first);
    first.close();
    for (const index of [1, 2]) {
      // Unaddressed in a mentions chat: context, history that historyLimit bounds anyway.
      h.daemon.ingest(message({ content: `ambient ${index}` }));
    }
    assert.equal(h.store.stateCounts("scribe").dropped, 1);
    const next = h.attach("scribe", { sessionId: B });
    const pushed = batches(next);
    assert.equal(pushed.length, 1);
    assert.match(pushed[0]?.content ?? "", /chatter one[\s\S]*chatter two/u);
    const inbox = await h.call(next, "inbox", { chat_id: CHANNEL });
    assert.doesNotMatch(inbox.text, /ambient 1/u);
    assert.match(inbox.text, /ambient 2/u);
  } finally {
    h.dispose();
  }
});

test("a store from before the mark opens with it: its rows read as never given back (#194)", async () => {
  const h = harness();
  const path = join(h.directory, "unmarked.db");
  const config = testConfig({ limits: { maxPendingPerEar: 4 } });
  try {
    const before = harness(config, { path });
    for (const index of [1, 2]) {
      before.daemon.ingest(
        message({ channel_id: SILENT, content: `held before ${index}` }),
      );
    }
    before.daemon.shutdown();
    before.store.close();
    const database = new DatabaseSync(path);
    const columns = () =>
      (
        database.prepare("PRAGMA table_info(events)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
    if (columns().includes("given_back")) {
      database.exec("ALTER TABLE events DROP COLUMN given_back");
    }
    database.close();
    const after = harness(config, { path });
    try {
      const reopened = new DatabaseSync(path, { readOnly: true });
      try {
        assert.ok(
          (
            reopened.prepare("PRAGMA table_info(events)").all() as Array<{
              name: string;
            }>
          ).some((column) => column.name === "given_back"),
          "the open adds the mark",
        );
      } finally {
        reopened.close();
      }
      const first = after.attach("scribe", { sessionId: A });
      pushChatter(after, first);
      first.close(); // given back `queued`, marked
      after.daemon.ingest(
        message({ channel_id: ROOM, content: "never offered" }),
      );
      assert.equal(after.store.stateCounts("scribe").dropped, 1);
      const inbox = await after.call(
        after.attach("scribe", { sessionId: B }),
        "inbox",
        {},
      );
      assert.match(
        inbox.text,
        /held before 1/u,
        "held before the mark, never offered: unmarked",
      );
      assert.match(inbox.text, /held before 2/u);
      assert.doesNotMatch(inbox.text, /chatter one/u);
    } finally {
      after.daemon.shutdown();
      after.store.close();
    }
  } finally {
    h.dispose();
  }
});
