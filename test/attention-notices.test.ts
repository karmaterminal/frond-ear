// Daemon notices obey set_attention (#191). The ear's contract says nothing, principals included,
// breaks a silence the session chose, and held messages stay in inbox; 🍃's review of #190 found
// frond-ear's own notices pushed through one anyway. Here a notice the silence covers is held:
// not pushed, shown in inbox and ear_status, and never pushed later. A silence for everything
// holds a whole notice; a silence for one chat holds what a notice says about that chat. Under
// mentions a notice counts as addressed. The kinds that still come through are named, each for a
// reason (held-notices.ts PIERCES_SILENCE), and the instructions and README name them too.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { reloadConfigFile } from "../src/config-reload.ts";
import { parseConfig } from "../src/config.ts";
import { ELECTIVE_LIMITS } from "../src/elective.ts";
import { StructuredLogger } from "../src/logger.ts";
import { channelInstructions } from "../src/render.ts";
import { TOOLS } from "../src/shim.ts";
import type { DiscordMessage } from "../src/types.ts";
import {
  BOT,
  CHANNEL,
  PRINCIPAL,
  ROOM,
  harness,
  message,
  type Harness,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const HOUR = 3_600_000;

/** One ear with two chats, so a silence for one of them leaves the other heard. */
const DOCUMENT = {
  botUserId: BOT,
  principals: [PRINCIPAL],
  ears: {
    scribe: {
      attachCanary: false,
      channels: { [CHANNEL]: "mentions", [ROOM]: "mentions" },
    },
  },
};

type Shim = ReturnType<Harness["attach"]>;

interface Held {
  kind: string;
  at: string;
  chats?: string[];
}

function setup(
  document: Record<string, unknown> = DOCUMENT,
  channels: Record<string, DiscordMessage[]> = {},
  path?: string,
): {
  h: Harness;
  /** Writes `content` as the config file and runs the daemon's own reload step. */
  reload: (content: object) => void;
} {
  const h = harness(parseConfig(document), {
    history: historyOf(channels),
    ...(path ? { path } : {}),
  });
  const file = join(h.directory, "frond-ear.json");
  const logger = new StructuredLogger(() => {});
  return {
    h,
    reload(content) {
      writeFileSync(file, JSON.stringify(content));
      reloadConfigFile(h.daemon, file, logger);
    },
  };
}

/** A refused reload: a misspelt top-level setting (#188 refuses it). */
const refused = (word = "pasued") => ({ ...DOCUMENT, [word]: true });

/** History as Discord's REST API returns it: newest first, at most `limit`, no guild_id. */
function historyOf(
  channels: Record<string, DiscordMessage[]>,
): (channelId: string, limit: number) => DiscordMessage[] {
  return (channelId, limit) =>
    [...(channels[channelId] ?? [])]
      .reverse()
      .slice(0, limit)
      .map((item) => {
        const copy = { ...item };
        delete copy.guild_id;
        return copy;
      });
}

/** Lets the read-back's awaits run (RecordingRest answers at once). */
async function settled(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function kinds(shim: Shim): string[] {
  return shim.connection.events().map((event) => event.meta.kind ?? "");
}

function of(shim: Shim, kind: string) {
  return shim.connection.events().filter((event) => event.meta.kind === kind);
}

async function held(h: Harness, shim: Shim): Promise<Held[]> {
  const status = await h.call(shim, "ear_status", {});
  assert.equal(status.ok, true, status.text);
  const doc = JSON.parse(status.text) as {
    ears: Array<{ name: string; heldNotices: Held[] }>;
  };
  return doc.ears.find((ear) => ear.name === "scribe")!.heldNotices;
}

/** Anchors each chat with one message heard live, then lets them flush. */
function anchor(
  h: Harness,
  ...chats: string[]
): Record<string, DiscordMessage[]> {
  const channels: Record<string, DiscordMessage[]> = {};
  for (const chatId of chats) {
    const heard = message({ channel_id: chatId, content: "heard live" });
    h.daemon.ingest(heard);
    channels[chatId] = [heard];
  }
  h.timers.advance(60_000);
  return channels;
}

// ---- the failing case first (#191's Done-when) ------------------------------------------

test("a silence for everything holds a daemon notice: nothing is pushed, and inbox and ear_status show it", async () => {
  const s = setup();
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    const set = await s.h.call(shim, "set_attention", { mode: "silent" });
    assert.equal(set.ok, true, set.text);
    s.reload(refused());
    s.h.timers.advance(60_000);
    assert.deepEqual(kinds(shim), [], "nothing pierces a chosen silence");
    const [notice, ...more] = await held(s.h, shim);
    assert.deepEqual(more, []);
    assert.equal(notice?.kind, "reload_rejected");
    assert.equal(notice?.at, new Date(s.h.clock.now() - 60_000).toISOString());
    assert.equal(notice?.chats, undefined, "about the ear, not a chat");
    const inbox = await s.h.call(shim, "inbox", {});
    assert.match(inbox.text, /kind="reload_rejected"/u);
    assert.match(inbox.text, /frond-ear refused a change to its config file/u);
    assert.match(inbox.text, /pasued: unknown key/u);
    assert.match(inbox.text, /\(1 held notice read\)/u);
    // Read once, like a held message.
    assert.deepEqual(await held(s.h, shim), []);
    const again = await s.h.call(shim, "inbox", {});
    assert.match(again.text, /^inbox empty: nothing unseen/u);
    assert.deepEqual(kinds(shim), []);
  } finally {
    s.h.dispose();
  }
});

test("a silence for one chat holds what a notice says about that chat; the rest of it is pushed", async () => {
  const channels: Record<string, DiscordMessage[]> = {};
  const s = setup(DOCUMENT, channels);
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    Object.assign(channels, anchor(s.h, CHANNEL, ROOM));
    await s.h.call(shim, "set_attention", { chat_id: CHANNEL, mode: "silent" });
    const before = shim.connection.events().length;
    // Discord dropped the session; one message went to each chat meanwhile.
    channels[CHANNEL]!.push(message({ content: "missed in the quiet chat" }));
    channels[ROOM]!.push(
      message({ channel_id: ROOM, content: "missed in the other" }),
    );
    s.h.daemon.gatewayReady();
    await settled();
    const told = of(shim, "catch_up");
    assert.equal(told.length, 1, "one notice is pushed");
    assert.match(
      told[0]!.content,
      new RegExp(`chat ${ROOM}: 1 message read back`, "u"),
    );
    assert.doesNotMatch(
      told[0]!.content,
      new RegExp(CHANNEL, "u"),
      "nothing of the silenced chat",
    );
    assert.equal(shim.connection.events().length, before + 1);
    assert.deepEqual(
      (await held(s.h, shim)).map(({ kind, chats }) => ({ kind, chats })),
      [{ kind: "catch_up", chats: [CHANNEL] }],
    );
    // inbox for the other chat doesn't show it; for the silenced chat it does.
    const other = await s.h.call(shim, "inbox", { chat_id: ROOM });
    assert.doesNotMatch(other.text, /kind="catch_up"/u);
    const quiet = await s.h.call(shim, "inbox", { chat_id: CHANNEL });
    assert.match(
      quiet.text,
      new RegExp(`kind="catch_up"[^\\n]*${CHANNEL}`, "u"),
    );
    assert.match(
      quiet.text,
      new RegExp(`chat ${CHANNEL}: 1 message read back`, "u"),
    );
    assert.match(
      quiet.text,
      /missed in the quiet chat/u,
      "the message itself, held too",
    );
    assert.deepEqual(await held(s.h, shim), []);
  } finally {
    s.h.dispose();
  }
});

test("a session arriving at a silenced ear is pushed only its attach handshake; every other attach notice is held", async () => {
  const document = {
    ...DOCUMENT,
    ears: { scribe: { ...DOCUMENT.ears.scribe, attachCanary: true } },
  };
  const channels: Record<string, DiscordMessage[]> = {};
  const s = setup(document, channels);
  try {
    // A chooses silence for the ear, is offered a mention, and is lost with a send unconfirmed.
    const a = s.h.attach("scribe", { sessionId: A });
    const offered = message({
      author: { id: PRINCIPAL },
      mentions: [{ id: BOT }],
      content: "offered to a",
    });
    s.h.daemon.ingest(offered);
    channels[CHANNEL] = [offered];
    s.h.timers.advance(60_000);
    const batch = of(a, "mention")[0];
    await a.send({ type: "offered", batchId: batch!.batchId as number });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const discordSend = s.h.rest.sendMessage.bind(s.h.rest);
    s.h.rest.sendMessage = async (...args) => {
      await discordSend(...args);
      throw new TypeError("fetch failed");
    };
    await s.h.call(a, "reply", { chat_id: CHANNEL, text: "on my way" });
    s.h.rest.sendMessage = discordSend;
    a.close();
    // With no session holding the ear: a read-back, and a refused reload.
    channels[CHANNEL]!.push(message({ content: "sent while nobody held it" }));
    s.h.daemon.gatewayReady();
    await settled();
    s.reload(refused());

    const b = s.h.attach("scribe", { sessionId: B });
    assert.deepEqual(kinds(b), ["attach"], "the handshake alone comes through");
    const all = ["catch_up", "digest", "reload_rejected", "send_check"];
    assert.deepEqual(
      (await held(s.h, b)).map((notice) => notice.kind).sort(),
      all,
    );
    // B's own shim reconnects before reading: each attach tells the digest and the
    // unconfirmed sends afresh, replacing the held copy, and B was told the refusal already.
    const again = s.h.attach("scribe", { sessionId: B });
    assert.deepEqual(kinds(again), ["attach"]);
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind).sort(),
      all,
      "nothing held twice",
    );
    const inbox = await s.h.call(again, "inbox", {});
    for (const kind of all) {
      assert.equal(
        inbox.text.match(new RegExp(`kind="${kind}"`, "gu"))?.length,
        1,
        kind,
      );
    }
    assert.match(inbox.text, /on my way/u);
    assert.match(
      inbox.text,
      /offered to a/u,
      "the offered message itself is read too",
    );
    // Read: the digest's messages are seen now; the send is still unconfirmed, so a later
    // attach holds its check again.
    const later = s.h.attach("scribe", { sessionId: B });
    assert.deepEqual(kinds(later), ["attach"]);
    assert.deepEqual(
      (await held(s.h, later)).map((notice) => notice.kind),
      ["send_check"],
    );
  } finally {
    s.h.dispose();
  }
});

test("at attach, a silence for one chat holds that chat's part of the digest and of the unconfirmed sends", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    for (const chatId of [CHANNEL, ROOM]) {
      s.h.daemon.ingest(
        message({
          channel_id: chatId,
          author: { id: PRINCIPAL },
          mentions: [{ id: BOT }],
          content: `offered in ${chatId}`,
        }),
      );
    }
    s.h.timers.advance(60_000);
    for (const batch of of(a, "mention")) {
      await a.send({ type: "offered", batchId: batch.batchId as number });
    }
    const discordSend = s.h.rest.sendMessage.bind(s.h.rest);
    s.h.rest.sendMessage = async (...args) => {
      await discordSend(...args);
      throw new TypeError("fetch failed");
    };
    for (const chatId of [CHANNEL, ROOM]) {
      await s.h.call(a, "reply", {
        chat_id: chatId,
        text: `reply in ${chatId}`,
      });
    }
    s.h.rest.sendMessage = discordSend;
    await s.h.call(a, "set_attention", { chat_id: CHANNEL, mode: "silent" });

    const b = s.h.attach("scribe", { sessionId: B });
    assert.deepEqual(kinds(b), ["digest", "send_check"]);
    for (const event of b.connection.events()) {
      assert.match(event.content, new RegExp(ROOM, "u"));
      assert.doesNotMatch(
        event.content,
        new RegExp(CHANNEL, "u"),
        event.meta.kind,
      );
      assert.equal(event.meta.count, "1");
    }
    assert.deepEqual(
      (await held(s.h, b)).map(({ kind, chats }) => ({ kind, chats })),
      [
        { kind: "digest", chats: [CHANNEL] },
        { kind: "send_check", chats: [CHANNEL] },
      ],
    );
    const inbox = await s.h.call(b, "inbox", { chat_id: CHANNEL });
    assert.match(inbox.text, new RegExp(`reply in ${CHANNEL}`, "u"));
    assert.match(inbox.text, new RegExp(`offered in ${CHANNEL}`, "u"));
  } finally {
    s.h.dispose();
  }
});

test("a held list the daemon can't read is dropped and counted: the attach, the next hold and inbox still work", async () => {
  const s = setup();
  try {
    s.h.store.setRuntimeState("notices.held.scribe", "{torn write");
    const shim = s.h.attach("scribe", { sessionId: A });
    await s.h.call(shim, "set_attention", { mode: "silent" });
    s.reload(refused());
    assert.deepEqual(kinds(shim), []);
    assert.deepEqual(
      (await held(s.h, shim)).map((notice) => notice.kind),
      ["reload_rejected"],
    );
    const inbox = await s.h.call(shim, "inbox", {});
    assert.match(inbox.text, /kind="reload_rejected"/u);
    assert.equal(s.h.store.counters()["notices_held_unreadable.scribe"], 1);
  } finally {
    s.h.dispose();
  }
});

// ---- mentions ------------------------------------------------------------------------------

test("under mentions a daemon notice counts as addressed to the session: it is pushed", async () => {
  const channels: Record<string, DiscordMessage[]> = {};
  const s = setup(DOCUMENT, channels);
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    Object.assign(channels, anchor(s.h, CHANNEL, ROOM));
    await s.h.call(shim, "set_attention", { mode: "mentions" });
    await s.h.call(shim, "set_attention", {
      chat_id: CHANNEL,
      mode: "mentions",
    });
    s.reload(refused());
    const context = s.h.store.stateCounts("scribe").context;
    channels[CHANNEL]!.push(message({ content: "chatter, not addressed" }));
    s.h.daemon.gatewayReady();
    await settled();
    assert.deepEqual(kinds(shim), ["reload_rejected", "catch_up"]);
    assert.match(
      of(shim, "catch_up")[0]!.content,
      new RegExp(`chat ${CHANNEL}: 1 message read back`, "u"),
    );
    assert.deepEqual(await held(s.h, shim), []);
    // The chatter it read back is still only context, as under mentions it is.
    assert.equal(s.h.store.stateCounts("scribe").context, context + 1);
  } finally {
    s.h.dispose();
  }
});

test("a chat's own choice beats a silence for everything, for what a notice says about it", async () => {
  const channels: Record<string, DiscordMessage[]> = {};
  const s = setup(DOCUMENT, channels);
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    Object.assign(channels, anchor(s.h, CHANNEL, ROOM));
    await s.h.call(shim, "set_attention", { mode: "silent" });
    await s.h.call(shim, "set_attention", { chat_id: ROOM, mode: "mentions" });
    channels[CHANNEL]!.push(message({ content: "quiet" }));
    channels[ROOM]!.push(message({ channel_id: ROOM, content: "heard" }));
    s.h.daemon.gatewayReady();
    await settled();
    s.reload(refused());
    const told = of(shim, "catch_up");
    assert.equal(told.length, 1);
    assert.match(told[0]!.content, new RegExp(`chat ${ROOM}: 1 message`, "u"));
    assert.doesNotMatch(told[0]!.content, new RegExp(CHANNEL, "u"));
    assert.deepEqual(
      (await held(s.h, shim)).map(({ kind, chats }) => ({ kind, chats })),
      [
        { kind: "catch_up", chats: [CHANNEL] },
        { kind: "reload_rejected", chats: undefined },
      ],
      "about the ear, a notice follows the silence for everything",
    );
  } finally {
    s.h.dispose();
  }
});

// ---- when the silence ends -------------------------------------------------------------

test("a silence that lapses (ttl) pushes nothing it held; later notices are pushed, and the held one is read once", async () => {
  const channels: Record<string, DiscordMessage[]> = {};
  const s = setup(DOCUMENT, channels);
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    Object.assign(channels, anchor(s.h, CHANNEL));
    await s.h.call(shim, "set_attention", { mode: "silent", ttl_seconds: 60 });
    channels[CHANNEL]!.push(message({ content: "first gap" }));
    s.h.daemon.gatewayReady();
    await settled();
    const before = shim.connection.events().length;
    s.h.timers.advance(61_000);
    assert.equal(
      shim.connection.events().length,
      before,
      "no burst when it lapses",
    );
    channels[CHANNEL]!.push(message({ content: "second gap" }));
    s.h.daemon.gatewayReady();
    await settled();
    assert.equal(of(shim, "catch_up").length, 1, "the next one is pushed");
    assert.equal((await held(s.h, shim)).length, 1);
    const inbox = await s.h.call(shim, "inbox", {});
    assert.equal(inbox.text.match(/kind="catch_up"/gu)?.length, 1);
    // The same session reattaching is told nothing twice.
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(kinds(again), []);
    assert.deepEqual(await held(s.h, again), []);
  } finally {
    s.h.dispose();
  }
});

test("a silence reset with mode configured pushes nothing it held, and a held refusal is not told again", async () => {
  const s = setup();
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    await s.h.call(shim, "set_attention", { mode: "silent" });
    s.reload(refused());
    await s.h.call(shim, "set_attention", { mode: "configured" });
    s.h.timers.advance(60_000);
    assert.deepEqual(kinds(shim), []);
    // The same bad file saved again, and the same session's shim reconnecting: told already.
    s.reload(refused());
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(kinds(again), []);
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["reload_rejected"],
    );
    // A different refusal is news, and with the silence gone it is pushed: it says all the
    // held one did, so it replaces it.
    s.reload(refused("dmz"));
    assert.deepEqual(kinds(again), ["reload_rejected"]);
    assert.deepEqual(await held(s.h, again), []);
  } finally {
    s.h.dispose();
  }
});

// ---- the named exceptions ------------------------------------------------------------------

test("the kinds that come through a silence are exactly the named ones, and the instructions and README name each", async () => {
  // Imported here, so on a tree without it only this case fails, each other for its own reason.
  const { PIERCES_SILENCE } = await import("../src/held-notices.ts");
  assert.deepEqual([...PIERCES_SILENCE].sort(), [
    "attach",
    "elective_compaction",
    "letter",
    "wake",
  ]);
  // The server instructions: the attention sentence itself names each exception.
  const instructions = channelInstructions(parseConfig(DOCUMENT), "scribe");
  const attention =
    /set_attention is yours:[^\n]*/u.exec(instructions)?.[0] ?? "";
  for (const named of [
    /a silence you chose holds all, principals too, but /u,
    /\battach\b/u,
    /\bdetached\b/u,
    /\bwakes?\b/u,
    /\bletters?\b/u,
    /\bcompactions?\b/u,
  ]) {
    assert.match(attention, named);
  }
  // The README's attention entry names each kind, and says why.
  const readme = readFileSync(
    join(import.meta.dirname, "..", "README.md"),
    "utf8",
  );
  const entry =
    /^- \*\*Attention\.\*\*[^\n]*(\n {2}[^\n]*)*/mu.exec(readme)?.[0] ?? "";
  for (const kind of [...PIERCES_SILENCE, "detached"]) {
    assert.match(
      entry,
      new RegExp(`kind="${kind}"`, "u"),
      `README names ${kind}`,
    );
  }
  assert.match(entry, /`inbox`/u);
  assert.match(entry, /`ear_status`/u);
  // Canticle's notes keep canticle's own mute, and the docs say what that does (review of c65c347, F1).
  assert.match(
    entry,
    /`kind="canticle"` notes keep canticle's own mute[^\n]*withdrawn[^\n]*goes when it lifts, if that is within the hour/u,
  );
  const tool = TOOLS.find((item) => item.name === "set_attention")!;
  assert.match(tool.description, /frond-ear's own notices/u);
  assert.match(
    tool.description,
    /record already pushed to you was withdrawn waits and goes when it lifts, if within the hour it lives/u,
  );
});

test("what the session set for itself comes through a silence: its wake and its letter; another session's are held as notes", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const set = await s.h.call(a, "schedule", {
      every: "1h",
      note: "check CI",
    });
    assert.equal(set.ok, true, set.text);
    s.h.timers.advance(HOUR);
    assert.equal(of(a, "wake").length, 1, "A's own wake");
    await s.h.call(a, "leave_letter", {
      reason: "seam",
      body: "threads in flight",
    });
    const cli = s.h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 1,
      ear: "scribe",
      sessionId: A,
      source: "compact",
    });
    assert.equal(of(a, "letter").length, 1, "A's own letter");

    const b = s.h.attach("scribe", { sessionId: B });
    await cli.send({
      type: "release",
      id: 2,
      ear: "scribe",
      sessionId: B,
      source: "startup",
    });
    assert.deepEqual(
      kinds(b),
      [],
      "nothing of A's, not even a note, reaches B",
    );
    assert.deepEqual((await held(s.h, b)).map((notice) => notice.kind).sort(), [
      "letter_note",
      "wake_note",
    ]);
    const inbox = await s.h.call(b, "inbox", {});
    assert.match(inbox.text, /kind="wake_note"[\s\S]*session aaaaaaaa/u);
    assert.match(
      inbox.text,
      /kind="letter_note"[\s\S]*left by another session/u,
    );
    assert.doesNotMatch(inbox.text, /check CI|threads in flight/u);
  } finally {
    s.h.dispose();
  }
});

test("the outcome of the session's own request_compaction comes through a silence", async () => {
  const h = harness(
    parseConfig({
      ...DOCUMENT,
      ears: {
        scribe: {
          ...DOCUMENT.ears.scribe,
          compaction: { enabled: true, tmuxTarget: "seat-scribe" },
        },
      },
    }),
  );
  try {
    const shim = h.attach("scribe", { sessionId: A });
    await h.call(shim, "set_attention", { mode: "silent" });
    await h.call(shim, "leave_letter", { reason: "seam", body: "threads" });
    const armed = await h.call(shim, "request_compaction", {
      reason: "a clean seam",
    });
    assert.equal(armed.ok, true, armed.text);
    h.timers.advance(ELECTIVE_LIMITS.armMs);
    await settled();
    const told = of(shim, "elective_compaction");
    assert.equal(told.length, 1);
    assert.match(told[0]!.content, /no idle seam/u);
  } finally {
    h.dispose();
  }
});

// ---- where held notices go ---------------------------------------------------------------

test("a held notice is the ear's: it outlasts a daemon restart, a tap never sees it, and only the holder's inbox takes it", async () => {
  const h = harness();
  const path = join(h.directory, "kept.db");
  try {
    const channels: Record<string, DiscordMessage[]> = {};
    const s = setup(DOCUMENT, channels, path);
    const shim = s.h.attach("scribe", { sessionId: A });
    const tap = s.h.attach("scribe", { role: "tap" });
    Object.assign(channels, anchor(s.h, CHANNEL));
    await s.h.call(shim, "set_attention", { mode: "silent" });
    channels[CHANNEL]!.push(message({ content: "sent in the gap" }));
    s.h.daemon.gatewayReady();
    await settled();
    s.reload(refused());
    assert.deepEqual(
      kinds(tap),
      [],
      "a tap sees what the session is sent: nothing",
    );
    s.h.daemon.shutdown();
    s.h.store.close();

    const after = harness(parseConfig(DOCUMENT), { path });
    const back = after.attach("scribe", { sessionId: A });
    assert.deepEqual(kinds(back), []);
    // The read-back's notice is kept; the refusal lived in the daemon's memory only, and the
    // start took its config whole, so the held notice of it went with it.
    assert.deepEqual(
      (await held(after, back)).map((notice) => notice.kind),
      ["catch_up"],
    );
    // Another client reads it without taking it.
    const reader = after.attach(undefined, { role: "cli" });
    const peek = await after.call(reader, "inbox", { ear: "scribe" });
    assert.match(peek.text, /kind="catch_up"/u);
    assert.match(peek.text, /read-only/u);
    assert.equal((await held(after, back)).length, 1);
    const read = await after.call(back, "inbox", {});
    assert.match(read.text, /kind="catch_up"/u);
    assert.deepEqual(await held(after, back), []);
    after.daemon.shutdown();
    after.store.close();
  } finally {
    h.dispose();
  }
});

// ---- the independent review of c65c347 (#192) ----------------------------------------------

test("a held refusal goes once a reload is taken: it no longer stands", async () => {
  const s = setup();
  try {
    const shim = s.h.attach("scribe", { sessionId: A });
    await s.h.call(shim, "set_attention", { mode: "silent" });
    s.reload(refused());
    assert.deepEqual(
      (await held(s.h, shim)).map((notice) => notice.kind),
      ["reload_rejected"],
    );
    s.reload(DOCUMENT);
    assert.deepEqual(await held(s.h, shim), []);
    const inbox = await s.h.call(shim, "inbox", {});
    assert.match(inbox.text, /^inbox empty: nothing unseen/u);
  } finally {
    s.h.dispose();
  }
});

test("a letter note held for one session goes when another takes the ear; the same session keeps its own", async () => {
  const s = setup();
  try {
    const b = s.h.attach("scribe", { sessionId: B });
    await s.h.call(b, "leave_letter", { reason: "seam", body: "B's thoughts" });
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const cli = s.h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 1,
      ear: "scribe",
      sessionId: A,
      source: "compact",
    });
    assert.deepEqual(
      (await held(s.h, a)).map((notice) => notice.kind),
      ["letter_note"],
    );
    // A's shim reconnects: the note is still A's, and still true.
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["letter_note"],
    );
    // B takes the ear: a note telling A that B's letter is held from it is no note for B.
    const back = s.h.attach("scribe", { sessionId: B });
    await cli.send({
      type: "release",
      id: 2,
      ear: "scribe",
      sessionId: B,
      source: "compact",
    });
    assert.deepEqual(kinds(back), ["letter"], "B's own letter");
    assert.deepEqual(await held(s.h, back), []);
    const inbox = await s.h.call(back, "inbox", {});
    assert.doesNotMatch(inbox.text, /left by another session/u);
  } finally {
    s.h.dispose();
  }
});

test("a wake note held for one session goes when another takes the ear, even while the config is paused", async () => {
  const s = setup();
  try {
    const b = s.h.attach("scribe", { sessionId: B });
    await s.h.call(b, "schedule", { every: "1h", note: "B's own" });
    s.h.timers.advance(HOUR);
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    // A's shim reconnects under its silence: B's wake is named to A, held.
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["wake_note"],
    );
    s.reload({ ...DOCUMENT, paused: true });
    const back = s.h.attach("scribe", { sessionId: B });
    assert.deepEqual(await held(s.h, back), []);
    const inbox = await s.h.call(back, "inbox", {});
    assert.doesNotMatch(inbox.text, /owed to other sessions/u);
  } finally {
    s.h.dispose();
  }
});

test("each release replaces a held note that only named held letters; one that told a letter expired is kept", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "leave_letter", {
      reason: "short",
      body: "short-lived",
      expires_in_seconds: 60,
    });
    await s.h.call(a, "leave_letter", { reason: "long", body: "long-lived" });
    const b = s.h.attach("scribe", { sessionId: B });
    await s.h.call(b, "set_attention", { mode: "silent" });
    s.h.clock.advance(120_000);
    const cli = s.h.attach(undefined, { role: "cli" });
    for (let index = 0; index < 11; index += 1) {
      await cli.send({
        type: "release",
        id: 10 + index,
        ear: "scribe",
        sessionId: B,
        source: "compact",
      });
      s.h.clock.advance(1_000);
    }
    assert.deepEqual(
      (await held(s.h, b)).map((notice) => notice.kind),
      ["letter_note", "letter_note"],
      "the one that told the expiry, and the latest",
    );
    assert.equal(
      s.h.store.counters()["notices_held_dropped.scribe"],
      undefined,
    );
    const inbox = await s.h.call(b, "inbox", {});
    assert.match(inbox.text, /expired unsettled/u);
  } finally {
    s.h.dispose();
  }
});

test("a held digest goes once nothing it names is left unacted; while some is, it stays", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    for (const chatId of [CHANNEL, ROOM]) {
      s.h.daemon.ingest(
        message({
          channel_id: chatId,
          author: { id: PRINCIPAL },
          mentions: [{ id: BOT }],
          content: `hello in ${chatId}`,
        }),
      );
    }
    s.h.timers.advance(60_000);
    for (const batch of of(a, "mention")) {
      await a.send({ type: "offered", batchId: batch.batchId as number });
    }
    await s.h.call(a, "set_attention", { mode: "silent" });
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(
      (await held(s.h, again)).map(({ kind, chats }) => ({ kind, chats })),
      [{ kind: "digest", chats: [CHANNEL, ROOM] }],
    );
    await s.h.call(again, "ack", { chat_id: CHANNEL });
    assert.equal((await held(s.h, again)).length, 1, "ROOM's is still unacted");
    await s.h.call(again, "ack", { chat_id: ROOM });
    assert.deepEqual(await held(s.h, again), []);
    const inbox = await s.h.call(again, "inbox", {});
    assert.doesNotMatch(inbox.text, /kind="digest"/u);
  } finally {
    s.h.dispose();
  }
});

test("a held check of unconfirmed sends goes once a resent reply confirms them", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const discordSend = s.h.rest.sendMessage.bind(s.h.rest);
    s.h.rest.sendMessage = async (...args) => {
      await discordSend(...args);
      throw new TypeError("fetch failed");
    };
    await s.h.call(a, "reply", { chat_id: CHANNEL, text: "on my way" });
    s.h.rest.sendMessage = discordSend;
    const again = s.h.attach("scribe", { sessionId: A });
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["send_check"],
    );
    const resent = await s.h.call(again, "reply", {
      chat_id: CHANNEL,
      text: "on my way",
    });
    assert.equal(resent.ok, true, resent.text);
    assert.deepEqual(await held(s.h, again), []);
  } finally {
    s.h.dispose();
  }
});

test("a session holding another ear reads none of this ear's held notices through inbox; a client holding no ear does", async () => {
  const two = {
    botUserId: BOT,
    principals: [PRINCIPAL],
    ears: {
      alpha: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
      bravo: { attachCanary: false, channels: { [ROOM]: "mentions" } },
    },
  };
  const s = setup(two);
  try {
    const alpha = s.h.attach("alpha", { sessionId: A });
    const bravo = s.h.attach("bravo", { sessionId: B });
    await s.h.call(bravo, "set_attention", { mode: "silent" });
    // bravo's own setting, misspelt: alpha's view withholds it (#189), bravo's names it.
    s.reload({
      ...two,
      ears: { ...two.ears, bravo: { ...two.ears.bravo, attachCanery: true } },
    });
    assert.equal(of(alpha, "reload_rejected").length, 1);
    const snoop = await s.h.call(alpha, "inbox", { ear: "bravo" });
    assert.doesNotMatch(snoop.text, /kind="reload_rejected"|attachCanery/u);
    const cli = s.h.attach(undefined, { role: "cli" });
    const host = await s.h.call(cli, "inbox", { ear: "bravo" });
    assert.match(host.text, /kind="reload_rejected"/u);
  } finally {
    s.h.dispose();
  }
});

// ---- the confirm pass on 1832079 -------------------------------------------------------------

test("a held letter note that told a letter expired outlasts a session change: nothing would tell it again", async () => {
  const B2 = "bbbbbbbb-2222-2222-3333-444444444444";
  const s = setup();
  try {
    const b = s.h.attach("scribe", { sessionId: B });
    await s.h.call(b, "leave_letter", {
      reason: "seam",
      body: "B's thoughts",
      expires_in_seconds: 60,
    });
    await s.h.call(b, "set_attention", { mode: "silent" });
    s.h.clock.advance(120_000);
    const cli = s.h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 1,
      ear: "scribe",
      sessionId: B,
      source: "compact",
    });
    assert.deepEqual(
      (await held(s.h, b)).map((notice) => notice.kind),
      ["letter_note"],
    );
    // B's /clear: the ear turns to B2, and B2's SessionStart releases.
    await b.send({ type: "session", sessionId: B2 });
    await cli.send({
      type: "release",
      id: 2,
      ear: "scribe",
      sessionId: B2,
      source: "clear",
    });
    assert.deepEqual(
      (await held(s.h, b)).map((notice) => notice.kind),
      ["letter_note"],
    );
    const inbox = await s.h.call(b, "inbox", {});
    assert.match(inbox.text, /letter 1 expired unsettled/u);
  } finally {
    s.h.dispose();
  }
});

test("a held check of unconfirmed sends stays while their resend is in flight", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const discordSend = s.h.rest.sendMessage.bind(s.h.rest);
    s.h.rest.sendMessage = async (...args) => {
      await discordSend(...args);
      throw new TypeError("fetch failed");
    };
    await s.h.call(a, "reply", { chat_id: CHANNEL, text: "on my way" });
    const again = s.h.attach("scribe", { sessionId: A });
    // The resend hangs, then fails without a definite answer: still unconfirmed.
    let fail = () => {};
    s.h.rest.sendMessage = () =>
      new Promise((_, reject) => {
        fail = () => reject(new TypeError("fetch failed"));
      });
    await again.send({
      type: "call",
      id: 9_001,
      tool: "reply",
      args: { chat_id: CHANNEL, text: "on my way" },
    });
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["send_check"],
      "listed while the resend is in flight",
    );
    fail();
    await settled();
    const resent = again.connection.results().find((item) => item.id === 9_001);
    assert.equal(resent?.ok, false);
    assert.deepEqual(
      (await held(s.h, again)).map((notice) => notice.kind),
      ["send_check"],
    );
    const inbox = await s.h.call(again, "inbox", {});
    assert.match(inbox.text, /kind="send_check"/u);
  } finally {
    s.h.dispose();
  }
});

// ---- the confirm pass on 00b2711 -------------------------------------------------------------

test('inbox names the session a held notice was held for, whom its "this session" means', async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "leave_letter", {
      reason: "short",
      body: "short-lived",
      expires_in_seconds: 60,
    });
    await s.h.call(a, "leave_letter", { reason: "long", body: "long-lived" });
    const b = s.h.attach("scribe", { sessionId: B });
    await s.h.call(b, "set_attention", { mode: "silent" });
    s.h.clock.advance(120_000);
    const cli = s.h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 1,
      ear: "scribe",
      sessionId: B,
      source: "compact",
    });
    // A takes the ear back: the note told B of A's held letter and of A's expired one; it
    // stays for the expiry, and its header says it was B's.
    const back = s.h.attach("scribe", { sessionId: A });
    const inbox = await s.h.call(back, "inbox", {});
    assert.match(
      inbox.text,
      /kind="letter_note" · held for session bbbbbbbb\n[^\n]*left by another session than this one \(letter 2 from session aaaaaaaa/u,
    );
    assert.match(inbox.text, /letter 1 expired unsettled/u);
  } finally {
    s.h.dispose();
  }
});

test("a held send check is true of the sends it names: another send in the chat, in flight or unconfirmed, doesn't keep it", async () => {
  const s = setup();
  try {
    const a = s.h.attach("scribe", { sessionId: A });
    await s.h.call(a, "set_attention", { mode: "silent" });
    const discordSend = s.h.rest.sendMessage.bind(s.h.rest);
    const lose: typeof discordSend = async (...args) => {
      await discordSend(...args);
      throw new TypeError("fetch failed");
    };
    s.h.rest.sendMessage = lose;
    await s.h.call(a, "reply", { chat_id: CHANNEL, text: "on my way" });
    s.h.rest.sendMessage = discordSend;
    const again = s.h.attach("scribe", { sessionId: A });
    const resent = await s.h.call(again, "reply", {
      chat_id: CHANNEL,
      text: "on my way",
    });
    assert.equal(resent.ok, true, resent.text);
    assert.deepEqual(await held(s.h, again), []);
    // Another reply to the same chat, held in flight, then lost: it is unconfirmed, but the
    // held check named the first one, which was confirmed.
    let finish = () => {};
    s.h.rest.sendMessage = (...args) =>
      new Promise((resolve, reject) => {
        finish = () => void lose(...args).then(resolve, reject);
      });
    await again.send({
      type: "call",
      id: 9_002,
      tool: "reply",
      args: { chat_id: CHANNEL, text: "something else" },
    });
    assert.deepEqual(await held(s.h, again), [], "while it is in flight");
    finish();
    await settled();
    assert.equal(
      (s.h.daemon.status("scribe") as { ambiguousSends: unknown[] })
        .ambiguousSends.length,
      1,
    );
    assert.deepEqual(await held(s.h, again), [], "once it is unconfirmed");
  } finally {
    s.h.dispose();
  }
});
