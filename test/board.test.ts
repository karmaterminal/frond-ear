// The board (#249): one read across every chat the ear serves, of what waits unseen (how
// many, how old, who from) beside how each chat may wake the session, the held notices, the
// compaction hold and the next wake. A read only: it marks nothing seen. figs's ask
// (2026-12-13): a departures board for what you did not let wake you.
import assert from "node:assert/strict";
import test from "node:test";

import {
  AMBIENT,
  CHANNEL,
  PRINCIPAL,
  ROOM,
  harness,
  message,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";

test("board: per chat, what waits unseen, how old, and who from; it marks nothing seen, inbox does", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        author: { id: AMBIENT, username: "rune" },
        content: "chatter one",
      }),
    );
    h.clock.advance(60_000);
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        author: { id: AMBIENT, username: "rune" },
        content: "chatter two",
      }),
    );
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        author: { id: PRINCIPAL, username: "figs" },
        content: "chatter three",
      }),
    );
    const before = h.store.stateCounts("scribe");

    const board = await h.call(shim, "board", {});
    assert.equal(board.ok, true, board.text);
    const lines = board.text.split("\n");
    assert.match(
      lines[0] ?? "",
      /^board · ear scribe · .* nothing is marked seen/,
    );
    const room = lines.find((line) => line.includes(ROOM));
    assert.ok(room, board.text);
    assert.match(room, /3 waiting · oldest \d+[smhd] · rune 2, figs 1$/);
    const channel = lines.find((line) => line.includes(CHANNEL));
    assert.match(String(channel), /nothing waiting$/);
    assert.ok(lines.includes("held notices: none"), board.text);
    assert.ok(lines.includes("compaction hold: none"), board.text);
    assert.ok(
      lines.some((line) => line.startsWith("wakes: none scheduled · owed 0")),
      board.text,
    );

    assert.deepEqual(
      h.store.stateCounts("scribe"),
      before,
      "the board marked nothing",
    );
    const inbox = await h.call(shim, "inbox", { chat_id: ROOM });
    assert.match(inbox.text, /chatter one/, "inbox still has them");

    const after = await h.call(shim, "board", {});
    assert.match(
      String(after.text.split("\n").find((line) => line.includes(ROOM))),
      /nothing waiting$/,
      "inbox read and marked them",
    );
  } finally {
    h.dispose();
  }
});

test("board: names the next wake and a compaction hold when there are", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const set = await h.call(shim, "schedule", {
      at: h.clock.now() + 3 * 3_600_000,
      note: "a wake for the board",
    });
    assert.equal(set.ok, true, set.text);
    const hold = await h.call(shim, "hold_compaction", {
      reason: "mid-review",
      ttl_seconds: 1_800,
    });
    assert.equal(hold.ok, true, hold.text);

    const board = await h.call(shim, "board", {});
    const lines = board.text.split("\n");
    assert.ok(
      lines.some((line) => /^wakes: next .*Z \(in 3h\) · owed 0$/.test(line)),
      board.text,
    );
    assert.ok(
      lines.some((line) =>
        /^compaction hold: until .*Z \(mid-review\)$/.test(line),
      ),
      board.text,
    );
  } finally {
    h.dispose();
  }
});
