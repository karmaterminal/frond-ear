// `frond-ear status --ear <name>` (#151): a reader asking about one ear gets that ear's row
// and the daemon-wide fields that aren't about any other ear, and nothing of another ear's.
// An unknown ear, an unknown argument or a daemon that can't scope its answer refuses, with
// nothing on stdout. Without --ear the output is the daemon's status reply, byte for byte.
//
// The canticle part comes from the real sources, never a stub (🪨 on #153): a RecordClient
// (host-daemon) fed record v1 lines as its socket would, and an embedded CanticleReceptor
// fed signed datagrams over loopback UDP, each tuned for two ears, with stations and
// streams only bravo tunes.
import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as cbor from "../src/canticle/cbor.ts";
import { streamId } from "../src/canticle/ids.ts";
import { Manifest } from "../src/canticle/manifest.ts";
import { CanticleReceptor } from "../src/canticle/receptor.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { MAX_LIVE, RECORD_V } from "../src/canticle/records.ts";
import { KIND_ITEM, SIGN_DOMAIN } from "../src/canticle/wire.ts";
import type { CliRequest } from "../src/client.ts";
import { parseConfig } from "../src/config.ts";
import { StructuredLogger } from "../src/logger.ts";
import { runStatus, type StatusIo } from "../src/status-cli.ts";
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
/** A station only bravo tunes, and a stream only bravo tunes on a station alpha tunes too. */
const BRAVO_TUNE = ["bravo-station:bravo-stream", "ops:ops.bravo"];
const BRAVO_PREVIEW = "bravo's unconfirmed reply";
/** Every name that is bravo's alone: none may appear anywhere in alpha's view. */
const BRAVO_NAMES = [
  "bravo",
  "bravo-station",
  "bravo-stream",
  "ops:ops.bravo",
  "bravo-station:bravo-stream",
];
const logger = new StructuredLogger(() => {});

/**
 * The host-daemon source the daemon reads: a real RecordClient (tuned for both ears, as
 * cli.ts builds it), its own consumer fed record v1 lines as its socket would. On air:
 * `ops` (alpha's ops.fleet, bravo's ops.bravo), `bravo-station` (bravo's alone) and
 * `quiet-station` (nobody's). The live set overflows, so alpha's stream, bravo's two and
 * the untuned share each lose records, and `omitted` names each tuned one.
 */
function hostSource(
  clock: { now(): number },
  traffic: Traffic = { flood: true, bravo: 1 },
): RecordClient {
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune: { alpha: ALPHA_TUNE, bravo: BRAVO_TUNE },
    logger,
    clock,
  });
  const host = new Host(clock);
  let seq = 0;
  const feed = (type: string, extra: Record<string, unknown> = {}) =>
    client.consumer.feed(
      { v: RECORD_V, type, rec_seq: ++seq, run: "a1b2", ...extra },
      clock.now(),
    );
  feed("hello");
  feed("landing_state", { mute: null, breaker: "closed" });
  feed("health", { last_datagram_at: clock.now(), reasons: [] });
  for (const [name, state] of [
    ["ops", "EQUIPPED_SPEAKING"],
    ["bravo-station", "EQUIPPED_SPEAKING"],
    ["quiet-station", "EQUIPPED_QUIET"],
  ]) {
    feed("presence", {
      station: { name, principal: null },
      key_id: OPS,
      state,
    });
  }
  const sing = (
    n: number,
    station: string,
    stream: string,
    o: Parameters<Host["fields"]>[1] = {},
  ) =>
    feed("frame", host.fields(n, { station, stream, ttlMs: 3_600_000, ...o }));
  for (let n = 1; n <= 5; n++) sing(n, "quiet-station", "chatter");
  if (traffic.flood) {
    for (let n = 1; n <= MAX_LIVE + 5; n++) sing(n, "ops", "ops.fleet");
    for (let n = 1; n <= MAX_LIVE / 2 + 10; n++) {
      sing(n, "bravo-station", "bravo-stream");
    }
    for (let n = 1; n <= MAX_LIVE / 2 + 10; n++) sing(n, "ops", "ops.bravo");
    return client;
  }
  // No contention: alpha's three records, and bravo's `traffic.bravo` of each kind on each
  // of its streams: deliverable, refused by the host, and expired on arrival.
  for (let n = 1; n <= 3; n++) sing(n, "ops", "ops.fleet");
  for (const [station, stream] of [
    ["bravo-station", "bravo-stream"],
    ["ops", "ops.bravo"],
  ] as const) {
    for (let n = 1; n <= traffic.bravo; n++) {
      sing(n, station, stream);
      sing(100 + n, station, stream, { admission: "over_quota" });
      sing(200 + n, station, stream, {
        times: { local_expiry_at: clock.now() - 1 },
      });
    }
  }
  return client;
}

/** The host's traffic: a flooded live set, or none, with `bravo` records of each kind. */
interface Traffic {
  flood: boolean;
  bravo: number;
}

interface Fixture {
  h: Harness;
  /** One exchange with the daemon as a CLI client, as the real client makes it. */
  request: (message: CliRequest) => Promise<{ ok: boolean; text: string }>;
  dispose: () => void;
}

/**
 * Two ears, each with something of its own in every field status can carry one in: its row,
 * an applied tune, an unconfirmed send, a cooling chat, an owed read-back and a counter.
 */
async function twoEars(traffic?: Traffic): Promise<Fixture> {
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
          alpha: { mode: "digest" },
          bravo: { mode: "digest", stations: { "bravo-station": "immediate" } },
        },
        exposure: { enabled: true },
      },
    }),
    {
      // As cli.ts wires the daemon to its canticle source.
      canticleStatus: () => source!.status(),
      canticleHear: (ear) => source!.hearView(ear),
      canticleGuide: (ear) => source!.guideView(ear),
    },
  );
  source = hostSource(h.clock, traffic);
  const alpha = h.attach("alpha");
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
  // Every chat heard so far owes a read-back, as after a fresh Gateway session.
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
    [script, CHANNEL, "a script's unconfirmed send"],
  ] as const) {
    await h.call(client, "reply", { chat_id: chat, text });
    h.clock.advance(1_000);
  }
  h.store.increment("wakes_dropped_unacked.alpha", 2);
  h.store.increment("wakes_dropped_unacked.bravo", 3);
  h.store.increment("canticle_exposure_evicted.bravo", 1);
  const cli = h.attach(undefined, { role: "cli" });
  let id = 1_000;
  const request = async (msg: CliRequest) => {
    const at = ++id;
    await cli.send({ ...msg, id: at } as never);
    const result = cli.connection.results().find((r) => r.id === at);
    if (!result) throw new Error("no result");
    return { ok: result.ok, text: result.text };
  };
  return { h, request, dispose: () => h.dispose() };
}

function io(request: StatusIo["request"]) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: CliRequest[] = [];
  return {
    out,
    err,
    asked,
    io: {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
      env: {},
      request: async (msg: CliRequest) => {
        asked.push(msg);
        return request!(msg);
      },
    } satisfies StatusIo,
  };
}

interface FullStatus {
  ears: Array<{ name: string }>;
  ambiguousSends: Array<{ preview: string; sessionEar: string | null }>;
  catchUp: { owed: number };
  botLoopCooling: string[];
  ambientWakeCooling: string[];
  counters: Record<string, number>;
  canticle: {
    appliedTune: Record<string, string[]>;
    stations: Record<string, string>;
    liveSet: {
      shares: Record<string, number>;
      omitted: Record<string, unknown>;
    };
  };
}

test("status: without --ear the output is the daemon's status reply, byte for byte", async () => {
  const f = await twoEars();
  try {
    const raw = await f.request({ type: "status" });
    assert.equal(raw.text, JSON.stringify(f.h.daemon.status(), null, 2));
    const run = io(f.request);
    assert.equal(await runStatus([], run.io), 0);
    assert.equal(run.out.join(""), `${raw.text}\n`);
    assert.deepEqual(run.err, []);
    assert.deepEqual(run.asked, [{ type: "status" }]);
  } finally {
    f.dispose();
  }
});

test("status: the two-ear fixture puts something of bravo's in every field (so --ear's checks bite)", async () => {
  const f = await twoEars();
  try {
    const full = f.h.daemon.status() as FullStatus;
    assert.deepEqual(
      full.ears.map((ear) => ear.name),
      ["alpha", "bravo"],
    );
    assert.deepEqual(
      full.ambiguousSends.map((send) => [send.preview, send.sessionEar]),
      [
        ["alpha's unconfirmed reply", "alpha"],
        [BRAVO_PREVIEW, "bravo"],
        ["a script's unconfirmed send", null],
      ],
    );
    assert.equal(full.catchUp.owed, 2);
    assert.deepEqual(full.botLoopCooling.sort(), [CHANNEL, ROOM].sort());
    assert.deepEqual(full.ambientWakeCooling.sort(), [CHANNEL, ROOM].sort());
    assert.equal(full.counters["wakes_dropped_unacked.bravo"], 3);
    assert.deepEqual(full.canticle.appliedTune.bravo, BRAVO_TUNE);
    // The real source's union-wide fields name bravo's station and streams.
    assert.ok("bravo-station" in full.canticle.stations);
    for (const share of ["bravo-station:bravo-stream", "ops:ops.bravo"]) {
      assert.ok(share in full.canticle.liveSet.shares, `${share} live`);
      assert.ok(share in full.canticle.liveSet.omitted, `${share} omitted`);
    }
    assert.ok("ops:ops.fleet" in full.canticle.liveSet.omitted);
    assert.ok("untuned" in full.canticle.liveSet.omitted);
    // bravo's row carries its own canticle delivery, naming its station.
    const text = JSON.stringify(full);
    for (const name of BRAVO_NAMES) {
      assert.ok(text.includes(name), `plain status names ${name}`);
    }
  } finally {
    f.dispose();
  }
});

test("status --ear alpha: alpha's row and the daemon-wide link and receive fields, and no field from bravo", async () => {
  const f = await twoEars();
  try {
    const full = f.h.daemon.status() as FullStatus & Record<string, unknown>;
    const run = io(f.request);
    assert.equal(await runStatus(["--ear", "alpha"], run.io), 0);
    assert.deepEqual(run.err, []);
    const text = run.out.join("");
    for (const bravo of [
      ...BRAVO_NAMES,
      ROOM,
      BRAVO_PREVIEW,
      "a script's unconfirmed send",
    ]) {
      assert.ok(!text.includes(bravo), `--ear alpha leaks ${bravo}`);
    }
    assert.deepEqual(run.asked, [{ type: "status", ear: "alpha" }]);
    const doc = JSON.parse(text) as Record<string, unknown> & FullStatus;
    assert.deepEqual(Object.keys(doc), [
      "ear",
      "paused",
      "gateway",
      "canticle",
      "ears",
      "ambiguousSends",
      "catchUp",
      "botLoopCooling",
      "ambientWakeCooling",
      "counters",
    ]);
    assert.equal(doc.ear, "alpha");
    // alpha's row is the very row the full status carries.
    assert.deepEqual(doc.ears, [full.ears[0]]);
    // Daemon-wide: one pause and one Gateway link for every ear; canticle is the next test's.
    assert.equal(doc.paused, full.paused);
    assert.deepEqual(doc.gateway, full.gateway);
    // Only what alpha's own session sent; a script's send is no session's (#49).
    assert.deepEqual(
      doc.ambiguousSends.map((send) => [send.preview, send.sessionEar]),
      [["alpha's unconfirmed reply", "alpha"]],
    );
    assert.deepEqual(doc.catchUp, {
      ...(full.catchUp as object),
      owed: 1,
    });
    assert.deepEqual(doc.botLoopCooling, [CHANNEL]);
    assert.deepEqual(doc.ambientWakeCooling, [CHANNEL]);
    // Only alpha's own counters: daemon totals sum every ear's traffic.
    assert.deepEqual(doc.counters, { "wakes_dropped_unacked.alpha": 2 });
  } finally {
    f.dispose();
  }
});

test("status --ear: an ear the daemon doesn't serve refuses, names no ear, and prints nothing", async () => {
  const f = await twoEars();
  try {
    const run = io(f.request);
    assert.equal(await runStatus(["--ear", "charlie"], run.io), 1);
    assert.deepEqual(run.out, []);
    const err = run.err.join("");
    assert.match(err, /no ear this daemon serves/u);
    for (const name of ["alpha", "bravo"]) {
      assert.ok(!err.includes(name), `the refusal names ${name}`);
    }
    // The daemon itself refuses, whatever client asks: an unknown name, an inherited
    // property's name, and a name that isn't a string.
    for (const ear of ["charlie", "constructor", "", 5]) {
      const reply = await f.request({ type: "status", ear } as never);
      assert.equal(reply.ok, false, `status for ${String(ear)} refuses`);
      assert.ok(!reply.text.includes("alpha") && !reply.text.includes("bravo"));
    }
  } finally {
    f.dispose();
  }
});

test("status: an unknown or extra argument refuses before the daemon is asked, and prints nothing", async () => {
  const f = await twoEars();
  try {
    for (const argv of [
      ["--bogus"],
      ["extra"],
      ["--json"],
      ["--ear"],
      ["--ear", ""],
      ["--ear=alpha", "--ear=bravo"],
      ["--ear", "alpha", "extra"],
      ["--ear", "alpha", "--bogus"],
    ]) {
      const run = io(f.request);
      assert.equal(await runStatus(argv, run.io), 1, argv.join(" "));
      assert.deepEqual(run.out, [], argv.join(" "));
      assert.deepEqual(run.asked, [], argv.join(" "));
      assert.match(run.err.join(""), /usage: frond-ear status/u);
    }
  } finally {
    f.dispose();
  }
});

test("status --ear: a daemon that answers without scoping to the ear (an older one) refuses, and prints nothing", async () => {
  const f = await twoEars();
  try {
    // An older daemon ignores the request's `ear` and answers with the whole status.
    const unscoped = io(() => f.request({ type: "status" }));
    assert.equal(await runStatus(["--ear", "alpha"], unscoped.io), 1);
    assert.deepEqual(unscoped.out, []);
    assert.match(unscoped.err.join(""), /did not scope/u);
    assert.ok(!unscoped.err.join("").includes("bravo"));
    // A scoped answer for another ear is no answer for this one.
    const other = io(() => f.request({ type: "status", ear: "bravo" }));
    assert.equal(await runStatus(["--ear", "alpha"], other.io), 1);
    assert.deepEqual(other.out, []);
    // Text that isn't a status document.
    const garbled = io(async () => ({ ok: true, text: "not json" }));
    assert.equal(await runStatus(["--ear", "alpha"], garbled.io), 1);
    assert.deepEqual(garbled.out, []);
  } finally {
    f.dispose();
  }
});

test("status: ear_status answers with the same one-ear view as --ear (#155)", async () => {
  const f = await twoEars();
  try {
    const shim = f.h.attach("alpha");
    const result = await f.h.call(shim, "ear_status", {});
    assert.equal(
      result.text,
      JSON.stringify(f.h.daemon.earStatus("alpha"), null, 2),
    );
  } finally {
    f.dispose();
  }
});

/** Alpha's one-ear view, as `status --ear alpha` prints it. */
async function alphaView(
  request: Fixture["request"],
): Promise<{ text: string; doc: Record<string, unknown> }> {
  const run = io(request);
  assert.equal(await runStatus(["--ear", "alpha"], run.io), 0);
  assert.deepEqual(run.err, []);
  const text = run.out.join("");
  return { text, doc: JSON.parse(text) as Record<string, unknown> };
}

type Obj = Record<string, unknown>;

test("status --ear alpha, host-daemon source: canticle keeps alpha's own stations, shares and drops and the source's health, and names nothing of bravo's", async () => {
  const f = await twoEars();
  try {
    const full = (f.h.daemon.status() as { canticle: Obj }).canticle;
    const { text, doc } = await alphaView(f.request);
    for (const name of BRAVO_NAMES) {
      assert.ok(!text.includes(name), `--ear alpha names ${name}`);
    }
    // nobody's station isn't alpha's either.
    assert.ok(!text.includes("quiet-station"));
    const canticle = doc.canticle as Obj;
    const live = full.liveSet as {
      max: number;
      shares: Obj;
      omitted: Obj;
    };
    assert.deepEqual(canticle, {
      ...Object.fromEntries(
        Object.entries(full).filter(
          ([key]) =>
            !["stations", "liveSet", "appliedTune", "counts"].includes(key),
        ),
      ),
      // Stations alpha's tune admits, as the embedded source's hear scopes them.
      stations: { ops: (full.stations as Obj).ops },
      // alpha's own share and its drops, and the untuned share every ear's hear shows;
      // no `size`: beside these it would give the other ears' live count.
      liveSet: {
        max: live.max,
        shares: {
          "ops:ops.fleet": live.shares["ops:ops.fleet"],
          ...("untuned" in live.shares ? { untuned: live.shares.untuned } : {}),
        },
        omitted: {
          "ops:ops.fleet": live.omitted["ops:ops.fleet"],
          untuned: live.omitted.untuned,
        },
      },
      appliedTune: { alpha: ALPHA_TUNE },
      // The source's own counts, but those that tally records over every ear's streams.
      counts: Object.fromEntries(
        Object.entries(full.counts as Obj).filter(
          ([key]) => key !== "live_overflow" && key !== "live_overflow_tuned",
        ),
      ),
    });
    // alpha's health is intact: the source's word and reasons, as plain status has them.
    assert.equal((doc.canticle as Obj).receiveHealth, "degraded");
    assert.deepEqual((doc.canticle as Obj).reasons, full.reasons);
    assert.ok((live.shares["ops:ops.fleet"] as number) > 0);
  } finally {
    f.dispose();
  }
});

// ---- the embedded source: a real CanticleReceptor hearing signed datagrams ----------

const vectors = JSON.parse(
  readFileSync(
    new URL("./fixtures/canticle/frame-v2-candidates.json", import.meta.url),
    "utf8",
  ),
) as {
  keys: Record<string, { secret: string; key_id: string }>;
  manifest: unknown;
};
const T0 = 1_790_000_000_000;

/** A signed item on `chatter` from fixture station `station` (test1 or test2). */
function datagram(station: string, seq: number): Uint8Array {
  const key = vectors.keys[station]!;
  const sk = createPrivateKey({
    key: Buffer.from("302e020100300506032b657004220420" + key.secret, "hex"),
    format: "der",
    type: "pkcs8",
  });
  const m: cbor.CborMap = new Map();
  const fields: Record<number, cbor.CborValue | number> = {
    1: 1,
    2: streamId("chatter"),
    3: seq,
    4: T0,
    5: T0 + 60_000,
    6: 1,
    7: 1,
    8: new TextEncoder().encode(`item ${seq}`),
    11: 0,
    13: 1,
  };
  for (const [k, v] of Object.entries(fields))
    m.set(BigInt(k), typeof v === "number" ? BigInt(v) : v);
  const unsigned = Buffer.concat([
    Buffer.from([0x42, 0x43, 2, KIND_ITEM]),
    Buffer.from(key.key_id, "hex"),
    cbor.encode(m),
  ]);
  const sig = sign(null, Buffer.concat([SIGN_DOMAIN, unsigned]), sk);
  return new Uint8Array(Buffer.concat([unsigned, sig]));
}

class MemoryStore {
  readonly values = new Map<string, string>();
  readonly journals = new Map<string, string[]>();
  runtimeState(name: string) {
    return this.values.get(name);
  }
  runtimeJournal(name: string) {
    return [...(this.journals.get(name) ?? [])];
  }
  appendRuntimeJournal(name: string, value: string) {
    this.journals.set(name, [...(this.journals.get(name) ?? []), value]);
  }
  checkpointRuntimeState(name: string, value: string) {
    this.values.set(name, value);
    this.journals.delete(name);
  }
}

/** A daemon over a real embedded receptor that hears alpha's test1 and bravo's test2. */
async function embeddedRun(bravo: number): Promise<{
  full: Obj;
  fullText: string;
  text: string;
  doc: Obj;
  /** What alpha's session is shown by ear_status (#155). */
  earStatus: string;
}> {
  const raw = {
    botUserId: BOT,
    principals: [PRINCIPAL],
    ears: {
      alpha: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
      bravo: { attachCanary: false, channels: { [ROOM]: "mentions" } },
    },
    canticle: {
      enabled: true,
      source: "embedded",
      manifestPath: "unused",
      bindHost: "127.0.0.1",
      port: 1, // the receptor below binds an ephemeral port
      tune: { alpha: ["test1:chatter"], bravo: ["test2:chatter"] },
    },
  };
  const config = parseConfig(raw);
  let bound: Socket | undefined;
  const receptor = new CanticleReceptor({
    config: { ...config.canticle!, port: 0 },
    manifest: Manifest.fromJson(vectors.manifest),
    store: new MemoryStore(),
    logger,
    clock: { now: () => T0 + 1_000 },
    socket: () => (bound = createSocket("udp4")),
  });
  receptor.start();
  const h = harness(config, {
    canticleStatus: () => receptor.status(),
    canticleHear: (ear) => receptor.hearView(ear),
  });
  try {
    await new Promise((r) => bound!.once("listening", r));
    const { port } = bound!.address();
    const sender = createSocket("udp4");
    // alpha's one item; bravo's `bravo` items, and as many with a broken signature.
    const tampered = (seq: number) => {
      const bytes = datagram("test2", seq);
      bytes[bytes.length - 1]! ^= 0xff;
      return bytes;
    };
    const datagrams = [datagram("test1", 1)];
    for (let n = 1; n <= bravo; n++) {
      datagrams.push(datagram("test2", n), tampered(100 + n));
    }
    for (const bytes of datagrams) {
      const arrived = new Promise((r) =>
        bound!.once("message", () => setImmediate(r)),
      );
      sender.send(bytes, port, "127.0.0.1");
      await arrived;
    }
    sender.close();
    const full = (h.daemon.status() as { canticle: Obj }).canticle;
    const fullText = JSON.stringify(h.daemon.status());
    const cli = h.attach(undefined, { role: "cli" });
    let id = 0;
    const { text, doc } = await alphaView(async (msg) => {
      const at = ++id;
      await cli.send({ ...msg, id: at } as never);
      const result = cli.connection.results().find((r) => r.id === at)!;
      return { ok: result.ok, text: result.text };
    });
    // ear_status (#155): the same view, as alpha's own session is shown it.
    const shim = h.attach("alpha");
    const status = await h.call(shim, "ear_status", {});
    assert.equal(status.ok, true);
    return { full, fullText, text, doc, earStatus: status.text };
  } finally {
    receptor.stop();
    h.dispose();
  }
}

test("status --ear alpha, embedded source: canticle keeps the stations alpha's tune admits and the source's health, and names nothing of bravo's", async () => {
  const { full, fullText, text, doc } = await embeddedRun(1);
  // Positive control: the source's status names bravo's station.
  assert.deepEqual(Object.keys(full.stations as Obj).sort(), [
    "test1",
    "test2",
  ]);
  assert.ok(fullText.includes("test2"));
  assert.ok(!text.includes("test2"), "--ear alpha names bravo's station");
  assert.ok(!text.includes("bravo"), "--ear alpha names bravo");
  assert.deepEqual(doc.canticle, {
    ...Object.fromEntries(
      Object.entries(full).filter(
        ([key]) =>
          ![
            "stations",
            "appliedTune",
            "counts",
            "onAir",
            "journal",
            "evidence",
          ].includes(key),
      ),
    ),
    stations: { test1: (full.stations as Obj).test1 },
    appliedTune: { alpha: ["test1:chatter"] },
    // Only the source's own durability count: every other one tallies datagrams or items
    // from any station, so it moves with bravo's traffic.
    counts: { saveFailures: (full.counts as Obj).saveFailures },
  });
});

/** A status text with the per-run random parts (send nonces) masked. */
const masked = (text: string) =>
  text.replace(/"nonce": "[0-9a-f]+"/gu, '"nonce": "…"');

test("status --ear alpha, embedded source: no number in alpha's view moves with bravo's traffic (1 or 5 of bravo's items and broken datagrams)", async () => {
  // embedded: bravo's items and broken datagrams.
  const embedded = [await embeddedRun(1), await embeddedRun(5)];
  assert.notEqual(
    embedded[0]!.fullText,
    embedded[1]!.fullText,
    "positive control: plain status moves with bravo's traffic",
  );
  assert.equal(
    embedded[0]!.text,
    embedded[1]!.text,
    "embedded: alpha's view moves with bravo's traffic",
  );
});

test("status --ear alpha, host-daemon source: no number in alpha's view moves with bravo's traffic (1 or 5 of bravo's deliverable, refused and expired records)", async () => {
  // host-daemon, no contention: bravo's deliverable, refused and expired records.
  const host: Array<{ full: string; alpha: string }> = [];
  for (const bravo of [1, 5]) {
    const f = await twoEars({ flood: false, bravo });
    try {
      host.push({
        full: masked(JSON.stringify(f.h.daemon.status())),
        alpha: masked((await alphaView(f.request)).text),
      });
    } finally {
      f.dispose();
    }
  }
  assert.notEqual(
    host[0]!.full,
    host[1]!.full,
    "positive control: plain status moves with bravo's traffic",
  );
  assert.equal(
    host[0]!.alpha,
    host[1]!.alpha,
    "host-daemon: alpha's view moves with bravo's traffic",
  );
});

test("ear_status (#155), host-daemon source: alpha's session is shown none of bravo's names, stream keys or send previews, and all of its own fields", async () => {
  const f = await twoEars();
  try {
    const shim = f.h.attach("alpha");
    const result = await f.h.call(shim, "ear_status", {});
    assert.equal(result.ok, true);
    // A whole-JSON scan: bravo's station, streams and station:stream keys, its chat, its
    // session's send preview, a script's send preview and the station nobody tunes.
    const markers = [
      ...BRAVO_NAMES,
      BRAVO_PREVIEW,
      "a script's unconfirmed send",
      "quiet-station",
      ROOM,
    ];
    assert.deepEqual(
      markers.filter((marker) => result.text.includes(marker)),
      [],
      "ear_status names these",
    );
    const doc = JSON.parse(result.text) as Obj;
    const full = f.h.daemon.status("alpha") as Obj;
    assert.equal(doc.ear, "alpha");
    // alpha's row whole: delivery, who holds the ear, attention, letters, schedules,
    // pressure, hold, canticle delivery, custody and exposure, room egress.
    assert.deepEqual(doc.ears, full.ears);
    const row = (doc.ears as Obj[])[0]!;
    for (const field of [
      "delivery",
      "sessionId",
      "shimPid",
      "attention",
      "letters",
      "schedules",
      "pressure",
      "hold",
      "canticleDelivery",
      "canticleExposure",
      "roomEgress",
    ]) {
      assert.ok(Object.hasOwn(row, field), `alpha's row keeps ${field}`);
    }
    assert.equal(doc.paused, full.paused);
    assert.deepEqual(doc.gateway, full.gateway);
    // The source's health is alpha's too.
    const canticle = doc.canticle as Obj;
    const source = full.canticle as Obj;
    for (const field of ["source", "state", "receiveHealth", "reasons"]) {
      assert.deepEqual(canticle[field], source[field], `canticle.${field}`);
    }
    assert.deepEqual(canticle.appliedTune, { alpha: ALPHA_TUNE });
    assert.deepEqual(
      (doc.ambiguousSends as Array<{ preview: string }>).map((s) => s.preview),
      ["alpha's unconfirmed reply"],
    );
    assert.deepEqual(doc.counters, { "wakes_dropped_unacked.alpha": 2 });
  } finally {
    f.dispose();
  }
});

test("ear_status (#155), embedded source: alpha's session is shown the --ear view's canticle, and nothing of bravo's", async () => {
  const { fullText, doc, earStatus } = await embeddedRun(1);
  assert.ok(fullText.includes("test2"), "positive control");
  for (const marker of ["test2", "bravo", ROOM]) {
    assert.ok(!earStatus.includes(marker), `ear_status names ${marker}`);
  }
  assert.deepEqual((JSON.parse(earStatus) as Obj).canticle, doc.canticle);
});

test("ear_status (#155), embedded source: no number alpha's session is shown moves with bravo's traffic (1 or 5 of bravo's items and broken datagrams)", async () => {
  const embedded = [await embeddedRun(1), await embeddedRun(5)];
  assert.notEqual(
    embedded[0]!.fullText,
    embedded[1]!.fullText,
    "positive control: plain status moves with bravo's traffic",
  );
  assert.equal(
    embedded[0]!.earStatus,
    embedded[1]!.earStatus,
    "embedded: alpha's ear_status moves with bravo's traffic",
  );
});

test("ear_status (#155), host-daemon source: no number alpha's session is shown moves with bravo's traffic (1 or 5 of bravo's deliverable, refused and expired records)", async () => {
  const host: Array<{ full: string; alpha: string }> = [];
  for (const bravo of [1, 5]) {
    const f = await twoEars({ flood: false, bravo });
    try {
      const shim = f.h.attach("alpha");
      const result = await f.h.call(shim, "ear_status", {});
      assert.equal(result.ok, true);
      host.push({
        full: masked(JSON.stringify(f.h.daemon.status())),
        alpha: masked(result.text),
      });
    } finally {
      f.dispose();
    }
  }
  assert.notEqual(
    host[0]!.full,
    host[1]!.full,
    "positive control: plain status moves with bravo's traffic",
  );
  assert.equal(
    host[0]!.alpha,
    host[1]!.alpha,
    "host-daemon: alpha's ear_status moves with bravo's traffic",
  );
});
