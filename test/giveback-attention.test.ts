// Given-back batches obey the attention the session holds now (#193). A batch pushed but never
// confirmed is given back when its session lets go of the ear, and the next attach is offered it
// again. 🍃's review of #192 found it offered through a set_attention silence chosen after the
// push: a given-back row went back to `queued` by the wake it was admitted with. Now the attach
// narrows it to the attention in force then, before anything flushes: under a silence it is held
// (in inbox, never pushed), under mentions only what is addressed wakes and the rest is context,
// and with no narrowing, a lapsed silence included, it goes again as before.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import {
  BOT,
  CHANNEL,
  DM,
  PRINCIPAL,
  ROOM,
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
