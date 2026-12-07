// The store of notices a set_attention silence held (#191): what it keeps of each kind, for how
// long, and what it does with a saved list it can't read. test/attention-notices.test.ts drives
// it through the daemon.
import assert from "node:assert/strict";
import test from "node:test";

import { HELD_PER_KIND, HeldNotices } from "../src/held-notices.ts";
import { StructuredLogger } from "../src/logger.ts";
import { CHANNEL, ROOM, harness, type Harness } from "./helpers.ts";

const DAY = 24 * 3_600_000;

function setup(retentionMs = 14 * DAY): {
  h: Harness;
  held: HeldNotices;
  logged: string[];
} {
  const h = harness();
  const logged: string[] = [];
  const held = new HeldNotices({
    store: h.store,
    clock: h.clock,
    logger: new StructuredLogger((line) => logged.push(line)),
    retentionMs: () => retentionMs,
  });
  return { h, held, logged };
}

const notice = (kind: string, content = kind) => ({
  content,
  meta: { kind },
});

test(`at most ${HELD_PER_KIND} of a kind are kept: the oldest goes, counted, and other kinds stay`, () => {
  const { h, held, logged } = setup();
  try {
    held.hold("scribe", notice("reload_rejected"), [], null);
    for (let index = 0; index <= HELD_PER_KIND; index += 1) {
      h.clock.advance(1_000);
      held.hold("scribe", notice("catch_up", `run ${index}`), [CHANNEL], null);
    }
    const kept = held.list("scribe");
    assert.equal(kept.length, HELD_PER_KIND + 1);
    assert.deepEqual(
      kept
        .filter((item) => item.kind === "catch_up")
        .map((item) => item.content),
      Array.from({ length: HELD_PER_KIND }, (_, index) => `run ${index + 1}`),
    );
    assert.equal(kept[0]?.kind, "reload_rejected", "another kind is untouched");
    assert.equal(h.store.counters()["notices_held_dropped.scribe"], 1);
    assert.deepEqual(
      logged.map((line) => {
        const { event, ear, kind, dropped } = JSON.parse(line) as Record<
          string,
          unknown
        >;
        return { event, ear, kind, dropped };
      }),
      [
        {
          event: "ear.notice_held_dropped",
          ear: "scribe",
          kind: "catch_up",
          dropped: 1,
        },
      ],
    );
  } finally {
    h.dispose();
  }
});

test("a held notice older than retention goes, as a held message does", () => {
  const { h, held } = setup(DAY);
  try {
    held.hold("scribe", notice("catch_up", "old"), [CHANNEL], null);
    h.clock.advance(DAY / 2);
    held.hold("scribe", notice("catch_up", "newer"), [CHANNEL], null);
    h.clock.advance(DAY / 2);
    assert.deepEqual(
      held.list("scribe").map((item) => item.content),
      ["newer"],
    );
    assert.deepEqual(
      held.take("scribe").map((item) => item.content),
      ["newer"],
    );
    assert.equal(h.store.runtimeState("notices.held.scribe"), undefined);
  } finally {
    h.dispose();
  }
});

test("take with a chat takes only what is about that chat; drop takes kinds; each ear is its own", () => {
  const { h, held } = setup();
  try {
    held.hold("scribe", notice("catch_up", "quiet chat"), [CHANNEL], null);
    held.hold("scribe", notice("catch_up", "both"), [CHANNEL, ROOM], null);
    held.hold("scribe", notice("digest", "room only"), [ROOM], null);
    held.hold("scribe", notice("reload_rejected", "the ear"), [], null);
    held.hold("other", notice("reload_rejected", "another ear"), [], null);
    assert.deepEqual(
      held.take("scribe", CHANNEL).map((item) => item.content),
      ["quiet chat", "both"],
    );
    assert.deepEqual(
      held.list("scribe").map((item) => item.content),
      ["room only", "the ear"],
    );
    held.drop("scribe", ["digest"]);
    assert.deepEqual(
      held.list("scribe").map((item) => item.content),
      ["the ear"],
    );
    assert.deepEqual(
      held.list("other").map((item) => item.content),
      ["another ear"],
    );
  } finally {
    h.dispose();
  }
});

test("a saved list is read back whole, the session it was held for and its refs included", () => {
  const { h, held } = setup();
  try {
    held.hold("scribe", notice("wake_note"), [], "session-a");
    held.hold("scribe", notice("send_check"), [CHANNEL], null, ["n1", "n2"]);
    assert.deepEqual(
      held
        .list("scribe")
        .map(({ kind, chats, session, refs }) => ({
          kind,
          chats,
          session,
          refs,
        })),
      [
        { kind: "wake_note", chats: [], session: "session-a", refs: [] },
        {
          kind: "send_check",
          chats: [CHANNEL],
          session: null,
          refs: ["n1", "n2"],
        },
      ],
    );
    assert.equal(
      h.store.counters()["notices_held_unreadable.scribe"],
      undefined,
    );
  } finally {
    h.dispose();
  }
});

test("a saved list that can't be read is dropped and counted, never thrown on; the next hold starts afresh", () => {
  for (const saved of [
    "{not json",
    JSON.stringify({ kind: "catch_up" }),
    ...[
      { at: "soon" },
      { meta: { n: 1 } },
      { chats: [7] },
      { session: 7 },
      { session: undefined },
      { refs: [7] },
      { refs: undefined },
    ].map((bad) =>
      JSON.stringify([
        {
          kind: "catch_up",
          at: 1,
          content: "",
          meta: {},
          chats: [],
          session: null,
          refs: [],
          ...bad,
        },
      ]),
    ),
  ]) {
    const { h, held, logged } = setup();
    try {
      h.store.setRuntimeState("notices.held.scribe", saved);
      assert.deepEqual(held.list("scribe"), [], saved);
      assert.equal(h.store.runtimeState("notices.held.scribe"), undefined);
      assert.equal(h.store.counters()["notices_held_unreadable.scribe"], 1);
      assert.match(logged[0] ?? "", /"event":"ear\.notices_held_unreadable"/u);
      held.hold("scribe", notice("digest"), [CHANNEL], null);
      assert.deepEqual(
        held.list("scribe").map((item) => item.kind),
        ["digest"],
      );
    } finally {
      h.dispose();
    }
  }
});
