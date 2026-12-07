// `ear_status` (#155) answers with one ear's view, the one `frond-ear status --ear` prints
// (#153's Daemon.earStatus): the ear's own row whole, and of the daemon-wide fields only what
// isn't about another ear. The fixture is two ears on a real canticle source (a RecordClient
// fed as its socket would be), and bravo has something of its own in every field: a tune and
// a station only it follows, live records and live-set omissions on that stream, an
// unconfirmed send with a marked preview, a cooling chat, an owed read-back, a counter, and a
// config reload refused for a key in bravo's entry (#189).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { RecordClient } from "../src/canticle/record-client.ts";
import { MAX_LIVE, RECORD_V } from "../src/canticle/records.ts";
import { reloadConfigFile } from "../src/config-reload.ts";
import { StructuredLogger } from "../src/logger.ts";
import { advisory, Host, OPS } from "./canticle-host.ts";
import {
  AMBIENT,
  BOT,
  CHANNEL,
  harness,
  message,
  PEER_BOT,
  PRINCIPAL,
  ROOM,
  testConfig,
  type Harness,
} from "./helpers.ts";

const ALPHA_TUNE = ["ops:ops.fleet"];
/** A station and stream only bravo tunes, with its own key id. */
const ZULU = "zulu";
const ZULU_STREAM = "zulu.watch";
const ZULU_KEY = "5a5a5a5a5a5a5a5a";
const BRAVO_TUNE = [`${ZULU}:${ZULU_STREAM}`];
const BRAVO_PREVIEW = "BRAVO-PREVIEW-MARKER-7f3c";
const SCRIPT_PREVIEW = "SCRIPT-PREVIEW-MARKER-2d9e";
const ALPHA_SESSION = "11111111-aaaa-4aaa-8aaa-0000000000a1";
const ALPHA_NEXT_SESSION = "11111111-aaaa-4aaa-8aaa-0000000000a2";

/** Everything of bravo's: none of it may appear anywhere in alpha's ear_status. */
const BRAVO_MARKERS = [
  "bravo",
  ROOM,
  ZULU,
  ZULU_STREAM,
  `${ZULU}:${ZULU_STREAM}`,
  BRAVO_PREVIEW,
  SCRIPT_PREVIEW,
];

interface Fixture {
  h: Harness;
  alpha: ReturnType<Harness["attach"]>;
  dispose: () => void;
}

async function twoEars(): Promise<Fixture> {
  let source: RecordClient | undefined;
  const h = harness(
    testConfig({
      ears: {
        alpha: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
        bravo: { attachCanary: false, channels: { [ROOM]: "mentions" } },
      },
      botLoop: { maxEvents: 1, windowMs: 60_000, cooldownMs: 60_000 },
      ambientWake: { maxEvents: 1, windowMs: 60_000, cooldownMs: 300_000 },
      canticle: {
        enabled: true,
        source: "host-daemon",
        hostSocket: "/nonexistent/canticle.sock",
        tune: { alpha: ALPHA_TUNE, bravo: BRAVO_TUNE },
        wakeKeys: advisory([OPS]),
        delivery: {
          alpha: { mode: "digest", windowMs: 600_000 },
          bravo: { mode: "digest", windowMs: 600_000 },
        },
      },
    }),
    {
      // Wired as the daemon's own start wires a host-daemon source (src/cli.ts).
      canticleStatus: () => source!.status(),
      canticleHear: (ear) => source!.hearView(ear),
      canticleGuide: (ear) => source!.guideView(ear),
    },
  );
  source = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune: { alpha: ALPHA_TUNE, bravo: BRAVO_TUNE },
    logger: new StructuredLogger(() => {}),
    clock: h.clock,
  });
  // Feed the source's own consumer, as its socket would.
  const host = new Host(h.clock);
  let seq = 0;
  const feed = (type: string, extra: Record<string, unknown>) =>
    source!.consumer.feed(
      { v: RECORD_V, type, rec_seq: ++seq, run: "a1b2", ...extra },
      h.clock.now(),
    );
  feed("hello", {});
  feed("landing_state", { mute: null, breaker: "closed" });
  feed("health", { last_datagram_at: h.clock.now(), reasons: [] });
  for (const [name, key] of [
    ["ops", OPS],
    [ZULU, ZULU_KEY],
  ] as const) {
    feed("presence", {
      station: { name, principal: null },
      key_id: key,
      state: "EQUIPPED_SPEAKING",
    });
  }
  feed("frame", host.fields(1, { station: "ops", stream: "ops.fleet" }));
  // bravo's stream fills the live set past its bound, so it has shares and omissions too.
  for (let n = 1; n <= MAX_LIVE + 3; n++) {
    feed(
      "frame",
      host.fields(n, { station: ZULU, stream: ZULU_STREAM, key: ZULU_KEY }),
    );
  }

  const alpha = h.attach("alpha", { sessionId: ALPHA_SESSION });
  const bravo = h.attach("bravo");
  const script = h.attach(undefined, { role: "cli" }); // what `frond-ear send` is
  for (const chat of [CHANNEL, ROOM]) {
    for (const author of [
      { id: PEER_BOT, bot: true },
      { id: PEER_BOT, bot: true },
      { id: AMBIENT, username: "someone" },
      { id: AMBIENT, username: "someone" },
    ]) {
      h.daemon.ingest(
        message({ channel_id: chat, author, mentions: [{ id: BOT }] }),
      );
    }
  }
  h.store.oweCatchUp();
  // Discord takes each post, but no response arrives: each send stays unconfirmed.
  const discordSend = h.rest.sendMessage.bind(h.rest);
  h.rest.sendMessage = async (...args) => {
    await discordSend(...args);
    throw new TypeError("fetch failed");
  };
  for (const [client, chat, text] of [
    [alpha, CHANNEL, "alpha's unconfirmed reply"],
    [bravo, ROOM, BRAVO_PREVIEW],
    [script, CHANNEL, SCRIPT_PREVIEW],
  ] as const) {
    await h.call(client, "reply", { chat_id: chat, text });
    h.clock.advance(1_000);
  }
  h.store.increment("wakes_dropped_unacked.alpha", 2);
  h.store.increment("wakes_dropped_unacked.bravo", 3);
  h.store.increment("canticle_exposure_evicted.bravo", 1);
  // An edit that puts bravo's tune on its ear entry: the live reload refuses it, naming bravo.
  const configPath = join(h.directory, "frond-ear.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      botUserId: BOT,
      principals: [PRINCIPAL],
      ears: {
        alpha: { channels: { [CHANNEL]: "mentions" } },
        bravo: { channels: { [ROOM]: "mentions" }, tune: BRAVO_TUNE },
      },
    }),
  );
  reloadConfigFile(h.daemon, configPath, new StructuredLogger(() => {}));
  return { h, alpha, dispose: () => h.dispose() };
}

interface Row {
  name: string;
  [field: string]: unknown;
}

interface View {
  ears: Row[];
  ambiguousSends: Array<{ preview: string; sessionEar: string | null }>;
  canticle: Record<string, unknown> & {
    appliedTune: Record<string, string[]>;
  };
  counters: Record<string, number>;
  [field: string]: unknown;
}

const leaks = (text: string) => BRAVO_MARKERS.filter((m) => text.includes(m));

test("ear_status fixture: bravo's tune, station, stream, live set and send preview are all in the daemon's full status", async () => {
  const f = await twoEars();
  try {
    const full = f.h.daemon.status() as View;
    const text = JSON.stringify(full);
    assert.deepEqual(leaks(text), BRAVO_MARKERS, "every marker bites");
    assert.deepEqual(full.canticle.appliedTune.bravo, BRAVO_TUNE);
    const liveSet = full.canticle.liveSet as {
      shares: Record<string, number>;
      omitted: Record<string, unknown>;
    };
    assert.ok(liveSet.shares[`${ZULU}:${ZULU_STREAM}`]! > 0);
    assert.ok(liveSet.omitted[`${ZULU}:${ZULU_STREAM}`]);
    assert.ok(
      full.ambiguousSends.some((send) => send.preview === BRAVO_PREVIEW),
    );
    const refused = full.reloadRejected as { path: string; hint: string };
    assert.equal(refused.path, "ears.bravo.tune");
    assert.match(refused.hint, /canticle\.tune\.bravo/u);
  } finally {
    f.dispose();
  }
});

test("ear_status: alpha's session sees none of bravo's tune, station, streams, sends or counters", async () => {
  const f = await twoEars();
  try {
    const result = await f.h.call(f.alpha, "ear_status", {});
    assert.equal(result.ok, true);
    assert.deepEqual(leaks(result.text), [], "alpha's ear_status leaks");
    const doc = JSON.parse(result.text) as View;
    assert.equal(doc.ear, "alpha");
    assert.deepEqual(doc.canticle.appliedTune, { alpha: ALPHA_TUNE });
    assert.deepEqual(
      doc.ambiguousSends.map((send) => [send.preview, send.sessionEar]),
      [["alpha's unconfirmed reply", "alpha"]],
    );
    assert.deepEqual(doc.counters, { "wakes_dropped_unacked.alpha": 2 });
    // The refused reload stands for alpha too (one config file for every ear), without its words.
    const refused = doc.reloadRejected as { withheld?: string; path?: string };
    assert.match(refused.withheld ?? "", /names another ear/u);
    assert.equal(refused.path, undefined);
    // ear_status and `frond-ear status --ear alpha` are the one view.
    assert.equal(
      result.text,
      JSON.stringify(f.h.daemon.earStatus("alpha"), null, 2),
    );
  } finally {
    f.dispose();
  }
});

test("ear_status: alpha's own fields are kept whole (its row, the link, the pause, canticle receive health)", async () => {
  const f = await twoEars();
  try {
    const full = f.h.daemon.status("alpha") as View;
    const doc = JSON.parse(
      (await f.h.call(f.alpha, "ear_status", {})).text,
    ) as View;
    // The row is the very row status carries: delivery, who holds the ear, attention,
    // letters, schedules, pressure, hold, canticle delivery and custody, room egress.
    assert.deepEqual(doc.ears, full.ears);
    const row = doc.ears[0]!;
    assert.equal(row.name, "alpha");
    for (const field of [
      "attached",
      "registered",
      "delivery",
      "sessionId",
      "shimPid",
      "channels",
      "events",
      "attention",
      "letters",
      "schedules",
      "pressure",
      "hold",
      "canticleDelivery",
      "roomEgress",
    ]) {
      assert.ok(Object.hasOwn(row, field), `alpha's row keeps ${field}`);
    }
    assert.equal(row.sessionId, ALPHA_SESSION);
    assert.equal(doc.paused, full.paused);
    assert.deepEqual(doc.gateway, full.gateway);
    // One canticle source for every ear: its link and receive health are alpha's too.
    for (const field of [
      "source",
      "state",
      "receiveHealth",
      "reasons",
      "lastFailure",
      "joinSnapshot",
      "run",
      "mute",
      "breaker",
    ]) {
      assert.deepEqual(
        doc.canticle[field],
        full.canticle[field],
        `canticle.${field} kept`,
      );
    }
  } finally {
    f.dispose();
  }
});

test("ear_status: a session that lost its ear sees that ear (who holds it now), and nothing of another ear's", async () => {
  const f = await twoEars();
  try {
    const next = f.h.attach("alpha", { sessionId: ALPHA_NEXT_SESSION });
    assert.ok(next);
    const result = await f.h.call(f.alpha, "ear_status", {});
    assert.equal(result.ok, true);
    assert.deepEqual(leaks(result.text), []);
    const doc = JSON.parse(result.text) as View;
    assert.equal(doc.ear, "alpha");
    assert.equal(doc.ears[0]!.sessionId, ALPHA_NEXT_SESSION);
  } finally {
    f.dispose();
  }
});

test("ear_status: a session that holds no ear gets the ear it names, and a refusal naming no ear otherwise", async () => {
  const f = await twoEars();
  try {
    const loose = f.h.attach(undefined);
    const named = await f.h.call(loose, "ear_status", { ear: "alpha" });
    assert.equal(named.ok, true);
    assert.deepEqual(leaks(named.text), []);
    assert.equal(
      named.text,
      JSON.stringify(f.h.daemon.earStatus("alpha"), null, 2),
    );
    for (const args of [{}, { ear: "charlie" }, { ear: "constructor" }]) {
      const refused = await f.h.call(loose, "ear_status", args);
      assert.equal(refused.ok, false, JSON.stringify(args));
      assert.ok(
        !refused.text.includes("alpha") && !refused.text.includes("bravo"),
        `the refusal for ${JSON.stringify(args)} names an ear: ${refused.text}`,
      );
    }
  } finally {
    f.dispose();
  }
});
