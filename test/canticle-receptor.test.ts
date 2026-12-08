import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as cbor from "../src/canticle/cbor.ts";
import { streamId } from "../src/canticle/ids.ts";
import {
  MARK_SAVE_BEACONS,
  MARK_SAVE_MS,
  OFFSET_SAMPLES,
  type SafetyState,
} from "../src/canticle/listener.ts";
import { Manifest } from "../src/canticle/manifest.ts";
import { CanticleReceptor, type StateStore } from "../src/canticle/receptor.ts";
import { parseConfig, type CanticleConfig } from "../src/config.ts";
import { StructuredLogger } from "../src/logger.ts";
import { EventStore } from "../src/store.ts";
import { KIND_BEACON, KIND_ITEM, SIGN_DOMAIN } from "../src/canticle/wire.ts";

const vectors = JSON.parse(
  readFileSync(
    new URL("./fixtures/canticle/frame-v2-candidates.json", import.meta.url),
    "utf8",
  ),
) as {
  now_ms: number;
  keys: Record<string, { secret: string; key_id: string }>;
  manifest: unknown;
  parse: Array<{ name: string; datagram_hex: string }>;
  sequences: Array<{ name: string; datagrams_hex: string[] }>;
};
const manifest = Manifest.fromJson(vectors.manifest);
const clock = { now: () => vectors.now_ms };
const vec = (name: string) =>
  Buffer.from(vectors.parse.find((c) => c.name === name)!.datagram_hex, "hex");
const logger = new StructuredLogger(() => {});

/** The durable store a crash leaves behind: snapshot + guard journal, nothing in memory. */
class MemoryStore {
  readonly values = new Map<string, string>();
  readonly journals = new Map<string, string[]>();
  appends = 0;
  checkpoints = 0;
  runtimeState(name: string) {
    return this.values.get(name);
  }
  setRuntimeState(name: string, value: string) {
    this.values.set(name, value);
  }
  runtimeJournal(name: string) {
    return [...(this.journals.get(name) ?? [])];
  }
  appendRuntimeJournal(name: string, value: string) {
    this.appends += 1;
    this.journals.set(name, [...(this.journals.get(name) ?? []), value]);
  }
  checkpointRuntimeState(name: string, value: string) {
    this.checkpoints += 1;
    this.values.set(name, value);
    this.journals.delete(name);
  }
  get journalLength() {
    return this.journals.get("canticle.listener_state")?.length ?? 0;
  }
}

// Signed frames beyond the fixtures (same key as test1), for keyed and epoch guards.
const T0 = 1_790_000_000_000;
const CHATTER = streamId("chatter");
const sk = createPrivateKey({
  key: Buffer.from(
    "302e020100300506032b657004220420" + vectors.keys.test1!.secret,
    "hex",
  ),
  format: "der",
  type: "pkcs8",
});
const kid = Buffer.from(vectors.keys.test1!.key_id, "hex");
function item(o: {
  seq: number;
  epoch?: number;
  issued?: number;
  stateKey?: string;
}): Uint8Array {
  const issued = o.issued ?? T0;
  const m: cbor.CborMap = new Map();
  const fields: Record<number, cbor.CborValue | number> = {
    1: o.epoch ?? 1,
    2: CHATTER,
    3: o.seq,
    4: issued,
    5: issued + 60_000,
    6: 1,
    7: 1,
    8: new TextEncoder().encode(`item ${o.seq}`),
    11: 0,
    13: 1,
  };
  if (o.stateKey !== undefined) fields[10] = o.stateKey;
  for (const [k, v] of Object.entries(fields))
    m.set(BigInt(k), typeof v === "number" ? BigInt(v) : v);
  const unsigned = Buffer.concat([
    Buffer.from([0x42, 0x43, 2, KIND_ITEM]),
    kid,
    cbor.encode(m),
  ]);
  const sig = sign(null, Buffer.concat([SIGN_DOMAIN, unsigned]), sk);
  return new Uint8Array(Buffer.concat([unsigned, sig]));
}

const noSocket = () =>
  ({ on: () => {}, bind: () => {}, close: () => {} }) as never;
/** A started receptor on `store` whose tick only runs when the test calls it. */
function harness(store: StateStore, now: { t: number }) {
  let tick: (() => void) | undefined;
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store,
    logger,
    clock: { now: () => now.t },
    timers: {
      setTimeout: (fn: () => void) => ((tick = fn), 1),
      clearTimeout: () => {},
    },
    socket: noSocket,
  });
  receptor.start();
  return { receptor, tick: () => tick!() };
}
const evidence = (r: CanticleReceptor) =>
  (r.status() as { evidence: Record<string, number> }).evidence;

const config = (over: Partial<CanticleConfig> = {}): CanticleConfig => ({
  enabled: true,
  manifestPath: "unused",
  bindHost: "127.0.0.1",
  port: 0, // tests bind an ephemeral port
  binding: "lan",
  tune: { gloss: ["*:chatter"], other: ["test2:chatter"] },
  autoTune: [],
  allowStandingWake: false,
  source: "embedded",
  hostSocket: "/nonexistent/canticle.sock",
  wakeKeys: [],
  wakeClasses: {},
  muted: false,
  delivery: {},
  derivedPublication: false,
  roomPolicy: "observe",
  exposure: { enabled: false, maxAgeMs: 604_800_000, maxRecords: 10_000 },
  ...over,
});

test("receptor: a datagram over real loopback UDP lands in the tuned ear's live set", async () => {
  let bound: Socket | undefined;
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store: new MemoryStore(),
    logger,
    clock,
    socket: () => (bound = createSocket("udp4")),
  });
  receptor.start();
  await new Promise((r) => bound!.once("listening", r));
  const { port } = bound!.address();
  const sender = createSocket("udp4");
  const arrived = new Promise((r) =>
    bound!.once("message", () => setImmediate(r)),
  );
  sender.send(vec("valid-item-named-stream"), port, "127.0.0.1");
  await arrived;
  sender.close();
  const live = receptor.live("gloss");
  assert.equal(live.length, 1);
  assert.equal(live[0]!.station, "test1");
  assert.equal(live[0]!.stream, "chatter");
  assert.equal(live[0]!.text, "hello, station");
  assert.equal(live[0]!.class, "chatter");
  assert.deepEqual(
    receptor.live("other"),
    [],
    "an ear tuned to another station hears nothing",
  );
  const status = receptor.status() as {
    state: string;
    counts: { datagrams: number; items: number };
  };
  assert.equal(status.state, "listening");
  assert.equal(status.counts.datagrams, 1);
  assert.equal(status.counts.items, 1);
  receptor.stop();
});

test("receptor: safety state persists across a restart (a PLUCK still holds)", () => {
  const store = new MemoryStore();
  const seq = vectors.sequences.find(
    (s) => s.name === "pluck-before-original",
  )!;
  const [pluck, original] = seq.datagrams_hex.map((h) => Buffer.from(h, "hex"));
  const first = new CanticleReceptor({
    config: config(),
    manifest,
    store,
    logger,
    clock,
  });
  first.receive(pluck!);
  assert.equal(store.journalLength, 1, "journaled after a change");
  const second = new CanticleReceptor({
    config: config(),
    manifest,
    store,
    logger,
    clock,
  });
  second.receive(original!);
  assert.deepEqual(second.live("gloss"), []);
  assert.deepEqual(
    (second.status() as { evidence: Record<string, number> }).evidence,
    { plucked: 1 },
  );
});

test("receptor: refuses to start on a corrupt saved state rather than forgetting it", () => {
  const store = new MemoryStore();
  store.setRuntimeState("canticle.listener_state", "{not json");
  assert.throws(
    () =>
      new CanticleReceptor({
        config: config(),
        manifest,
        store,
        logger,
        clock,
      }),
    /refusing to start/,
  );
});

test("receptor: a garbage datagram is evidence, never a throw", () => {
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store: new MemoryStore(),
    logger,
    clock,
  });
  receptor.receive(Buffer.from("not a frame"));
  receptor.receive(new Uint8Array(0));
  assert.equal(
    (receptor.status() as { counts: { evidence: number } }).counts.evidence,
    2,
  );
});

// ---- config

const base = {
  botUserId: "1",
  ears: { gloss: { channels: { "2": "room" } } },
};

test("config: canticle is optional and absent by default", () => {
  assert.equal(parseConfig(base).canticle, undefined);
});

test("config: canticle defaults and validation", () => {
  const c = parseConfig({
    ...base,
    canticle: {
      enabled: true,
      manifestPath: "/m.json",
      tune: { gloss: ["*:ops.fleet"] },
    },
  });
  // Plain copy: the parsed maps are null-prototype (#204), the literal below is not.
  assert.deepEqual(JSON.parse(JSON.stringify(c.canticle)) as unknown, {
    enabled: true,
    manifestPath: "/m.json",
    bindHost: "0.0.0.0",
    port: 9999,
    binding: "lan",
    tune: { gloss: ["*:ops.fleet"] },
    // binary-canticle#119 slice 1: no rules, and no standing wake allowance, unless set.
    autoTune: [],
    allowStandingWake: false,
    source: "embedded",
    hostSocket: c.canticle!.hostSocket,
    wakeKeys: [],
    wakeClasses: {},
    muted: false,
    delivery: {},
    derivedPublication: false,
    roomPolicy: "observe",
    // The exposure ledger (#117) is off unless set.
    exposure: { enabled: false, maxAgeMs: 604_800_000, maxRecords: 10_000 },
  });
  const bad = (canticle: unknown) => () => parseConfig({ ...base, canticle });
  assert.throws(bad({ enabled: true }), /manifestPath is required/);
  assert.throws(bad({ tune: { nobody: ["*:chatter"] } }), /no such ear/);
  assert.throws(bad({ tune: { gloss: ["chatter"] } }), /station:stream/);
  assert.throws(bad({ tune: { toString: ["*:chatter"] } }), /no such ear/);
  assert.throws(bad({ binding: "galaxy" }), /binding must be/);
  assert.throws(bad({ port: 70_000 }), /at most 65535/);
});

test("receptor: hearView is sighted after a datagram, then blind (unknown, not offline) after 30 s of total silence", async () => {
  let now = vectors.now_ms;
  let bound: Socket | undefined;
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store: new MemoryStore(),
    logger,
    clock: { now: () => now },
    socket: () => (bound = createSocket("udp4")),
  });
  assert.equal(receptor.hearView("gloss").blind, true, "not bound yet");
  receptor.start();
  await new Promise((r) => bound!.once("listening", r));
  assert.equal(
    receptor.hearView("gloss").blind,
    true,
    "bound, but nothing heard yet",
  );
  receptor.receive(vec("valid-item-named-stream"));
  const sighted = receptor.hearView("gloss");
  assert.equal(sighted.blind, false);
  assert.equal(sighted.items.length, 1);
  now += 31_000;
  const blind = receptor.hearView("gloss");
  assert.equal(blind.blind, true);
  assert.ok(
    blind.stations.length > 0 &&
      blind.stations.every((st) => st.presence === "unknown"),
  );
  receptor.stop();
});

test("receptor: a plain admission defers its save to the tick; a failing store never throws", () => {
  const store = new MemoryStore();
  let tick: (() => void) | undefined;
  const timers = {
    setTimeout: (fn: () => void) => ((tick = fn), 1),
    clearTimeout: () => {},
  };
  const fakeSocket = () =>
    ({ on: () => {}, bind: () => {}, close: () => {} }) as never;
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store,
    logger,
    clock,
    timers,
    socket: fakeSocket,
  });
  receptor.start();
  // The key's first frame adopts its epoch: a raised guard, journaled at once.
  receptor.receive(vec("rfc-vector-1-item"));
  assert.equal(store.appends, 1, "epoch adoption is journaled");
  assert.equal(store.values.size, 0, "journaled, not snapshotted");
  receptor.receive(vec("valid-item-named-stream"));
  assert.equal(receptor.live("gloss").length, 1);
  assert.equal(store.appends, 1, "no journal record for an item");
  assert.equal(store.values.size, 0, "no synchronous snapshot for an item");
  tick!();
  assert.ok(store.values.has("canticle.listener_state"), "saved on the tick");

  const broken = new CanticleReceptor({
    config: config(),
    manifest,
    store: {
      runtimeState: () => undefined,
      runtimeJournal: () => [],
      appendRuntimeJournal: () => {
        throw new Error("disk full");
      },
      checkpointRuntimeState: () => {
        throw new Error("disk full");
      },
    },
    logger,
    clock,
    timers,
    socket: fakeSocket,
  });
  const seq = vectors.sequences.find(
    (s) => s.name === "pluck-before-original",
  )!;
  assert.doesNotThrow(() =>
    broken.receive(Buffer.from(seq.datagrams_hex[0]!, "hex")),
  );
  assert.equal(
    (broken.status() as { counts: { saveFailures: number } }).counts
      .saveFailures,
    2,
    "the append, then the checkpoint fallback",
  );
  assert.equal(broken.health().state, "failed");
  receptor.stop();
});

test("receptor: event-less admissions (untuned, unnamed) never write a snapshot synchronously (🌿 #27 B1)", () => {
  const store = new MemoryStore();
  let tick: (() => void) | undefined;
  let now = vectors.now_ms;
  const receptor = new CanticleReceptor({
    config: config({ tune: { gloss: ["*:somewhere-else"] } }),
    manifest,
    store,
    logger,
    clock: { now: () => now },
    timers: {
      setTimeout: (fn: () => void) => ((tick = fn), 1),
      clearTimeout: () => {},
    },
    socket: () => ({ on: () => {}, bind: () => {}, close: () => {} }) as never,
  });
  receptor.start();
  receptor.receive(vec("ttl-clamped-not-rejected")); // first frame: epoch adoption, urgent
  assert.equal(store.appends, 1);
  now += 1_000;
  receptor.receive(vec("valid-item-named-stream")); // admitted, untuned: no event
  now += 1_000;
  receptor.receive(vec("rfc-vector-1-item")); // admitted, unnamed stream: no event
  assert.equal(store.values.size, 0, "no snapshot per event-less admission");
  assert.equal(store.appends, 1, "no journal record per event-less admission");
  tick!();
  assert.ok(store.values.has("canticle.listener_state"), "the tick saves it");
  receptor.stop();
});

// ---- crash safety of raised guards (🌊 #27 review at a188297): every accepted guard is
// durable when receive() returns. A "crash" is a fresh receptor built from the store alone,
// before any tick.

test("receptor: a second PLUCK 10 ms after the first survives a crash before the tick (🌊 repro)", () => {
  const store = new MemoryStore();
  const now = { t: vectors.now_ms };
  const { receptor: first } = harness(store, now);
  const [pluck, original] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  first.receive(vec("rfc-vector-2-pluck"));
  now.t += 10;
  first.receive(pluck!);
  // crash: nothing but the store survives; no tick ran.
  const { receptor: second } = harness(store, now);
  second.receive(original!);
  assert.deepEqual(
    second.live("gloss"),
    [],
    "the withdrawn item never reappears",
  );
  assert.deepEqual(evidence(second), { plucked: 1 });
});

test("receptor: a supersession mark raised inside the window survives a crash before the tick", () => {
  const store = new MemoryStore();
  const now = { t: T0 + 10_000 };
  const { receptor: first } = harness(store, now);
  first.receive(item({ seq: 1 })); // first frame: epoch adopted
  now.t += 10;
  first.receive(item({ seq: 3, stateKey: "k", issued: T0 + 5_000 })); // mark raised
  const { receptor: second } = harness(store, now);
  second.receive(item({ seq: 2, stateKey: "k", issued: T0 + 1_000 }));
  assert.deepEqual(
    evidence(second),
    { superseded: 1 },
    "the older value is refused",
  );
  second.receive(item({ seq: 3, stateKey: "k", issued: T0 + 5_000 }));
  assert.deepEqual(
    second.live("gloss").map((i) => i.seq),
    ["3"],
    "the newest value still resurfaces once (its dedup row is journaled with the mark)",
  );
});

test("receptor: an epoch advance inside the window survives a crash before the tick", () => {
  const store = new MemoryStore();
  const now = { t: T0 + 10_000 };
  const { receptor: first } = harness(store, now);
  first.receive(item({ seq: 1, epoch: 1 }));
  now.t += 10;
  first.receive(item({ seq: 1, epoch: 3 })); // epoch advance
  const { receptor: second } = harness(store, now);
  second.receive(item({ seq: 9, epoch: 2 }));
  assert.deepEqual(evidence(second), { "epoch-regression": 1 });
  assert.deepEqual(second.live("gloss"), []);
});

test("receptor: guards are journaled O(1) each; the tick checkpoints and truncates; keyed churn stays bounded", () => {
  const store = new MemoryStore();
  const now = { t: T0 + 10_000 };
  const { receptor, tick } = harness(store, now);
  receptor.receive(item({ seq: 1 }));
  assert.equal(store.appends, 1, "epoch adoption is journaled at once");
  assert.equal(store.checkpoints, 0, "no full snapshot per guard");
  tick();
  assert.equal(store.checkpoints, 1);
  assert.equal(store.journalLength, 0, "a checkpoint truncates the journal");
  // Keyed churn at line rate: every datagram raises the same key's mark.
  const N = 10_000;
  for (let i = 0; i < N; i++) {
    receptor.receive(item({ seq: 10 + i, stateKey: "k", issued: T0 + i }));
  }
  assert.equal(store.appends, 1 + N, "one small record per raised guard");
  assert.ok(
    store.journalLength <= 4_096,
    `journal holds at most the cap (${store.journalLength})`,
  );
  assert.equal(
    store.checkpoints,
    1 + Math.floor(N / 4_096),
    "a full snapshot only each time the journal reaches its cap",
  );
  for (const line of store.journals.get("canticle.listener_state") ?? []) {
    assert.ok(line.length < 1_024, "each record is small, not O(state)");
  }
  // And the churn's last mark survives a crash.
  const { receptor: second } = harness(store, now);
  second.receive(item({ seq: 9, stateKey: "k", issued: T0 + N - 2 }));
  assert.deepEqual(evidence(second), { superseded: 1 });
});

test("receptor: the guard journal round-trips through the real event store (SQLite), and a checkpoint empties it", () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-canticle-"));
  try {
    const path = join(directory, "events.sqlite");
    const now = { t: vectors.now_ms };
    const [pluck, original] = vectors.sequences
      .find((s) => s.name === "pluck-before-original")!
      .datagrams_hex.map((h) => Buffer.from(h, "hex"));
    let db = new EventStore(path);
    const { receptor: first } = harness(db, now);
    first.receive(vec("rfc-vector-2-pluck"));
    now.t += 10;
    first.receive(pluck!);
    assert.equal(db.runtimeJournal("canticle.listener_state").length, 2);
    assert.equal(db.runtimeState("canticle.listener_state"), undefined);
    db.close(); // crash: no tick, no stop()
    db = new EventStore(path);
    const { receptor: second, tick } = harness(db, now);
    second.receive(original!);
    assert.deepEqual(second.live("gloss"), []);
    assert.deepEqual(evidence(second), { plucked: 1 });
    tick();
    assert.deepEqual(db.runtimeJournal("canticle.listener_state"), []);
    assert.ok(db.runtimeState("canticle.listener_state"));
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("receptor: a torn last journal record is ignored; earlier records still apply", () => {
  const store = new MemoryStore();
  const now = { t: vectors.now_ms };
  const { receptor: first } = harness(store, now);
  const [pluck, original] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  first.receive(pluck!);
  const journal = store.journals.get("canticle.listener_state")!;
  assert.equal(journal.length, 1);
  journal.push(journal[0]!.slice(0, 17)); // a crash mid-append
  const { receptor: second } = harness(store, now);
  second.receive(original!);
  assert.deepEqual(evidence(second), { plucked: 1 });
});

test("receptor: a torn tail is checkpointed away at startup, so a later append can't strand it (🌫 #27 repro)", () => {
  const store = new MemoryStore();
  const now = { t: vectors.now_ms };
  const [pluck, original] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  const { receptor: first } = harness(store, now);
  first.receive(pluck!);
  const journal = store.journals.get("canticle.listener_state")!;
  journal.push(journal[0]!.slice(0, 17)); // a crash mid-append
  const { receptor: second } = harness(store, now);
  assert.equal(
    store.journalLength,
    0,
    "replayed journal folded into the snapshot",
  );
  assert.deepEqual(second.health(), { state: "ok" });
  second.receive(vec("rfc-vector-2-pluck")); // a new guard, appended after the old tail
  assert.equal(store.journalLength, 1);
  // crash again before the tick: the next start must not see the torn row as mid-journal.
  const { receptor: third } = harness(store, now);
  third.receive(original!);
  assert.deepEqual(
    third.live("gloss"),
    [],
    "the withdrawn item never reappears",
  );
  assert.deepEqual(evidence(third), { plucked: 1 });
});

test("receptor: a corrupt journal record that isn't the last still refuses to start", () => {
  const store = new MemoryStore();
  const now = { t: vectors.now_ms };
  const [pluck] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  const { receptor: first } = harness(store, now);
  first.receive(pluck!);
  store.journals.get("canticle.listener_state")!.unshift("{garbage");
  assert.throws(() => harness(store, now), /refusing to start/);
});

test("receptor: a failed guard append falls back to a checkpoint; the PLUCK survives a pre-tick restart (🌫 #27 repro)", () => {
  const store = new MemoryStore();
  const append = store.appendRuntimeJournal.bind(store);
  let failAppend = false;
  store.appendRuntimeJournal = (name: string, value: string) => {
    if (failAppend) throw new Error("disk");
    append(name, value);
  };
  const now = { t: vectors.now_ms };
  const [pluck, original] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  const { receptor: first } = harness(store, now);
  first.receive(vec("rfc-vector-2-pluck"));
  failAppend = true;
  now.t += 10;
  first.receive(pluck!);
  assert.equal(
    store.checkpoints,
    1,
    "the failed append was covered by a checkpoint",
  );
  assert.deepEqual(first.health(), { state: "ok" });
  failAppend = false;
  // crash: no tick ran.
  const { receptor: second } = harness(store, now);
  second.receive(original!);
  assert.deepEqual(
    second.live("gloss"),
    [],
    "the withdrawn item never reappears",
  );
  assert.deepEqual(evidence(second), { plucked: 1 });
});

test("receptor: append and checkpoint both failing fails closed (state_not_durable) until a checkpoint lands", () => {
  const store = new MemoryStore();
  let broken = false;
  const append = store.appendRuntimeJournal.bind(store);
  const checkpoint = store.checkpointRuntimeState.bind(store);
  store.appendRuntimeJournal = (name: string, value: string) => {
    if (broken) throw new Error("disk");
    append(name, value);
  };
  store.checkpointRuntimeState = (name: string, value: string) => {
    if (broken) throw new Error("disk");
    checkpoint(name, value);
  };
  const lines: string[] = [];
  const now = { t: vectors.now_ms };
  let tick: (() => void) | undefined;
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store,
    logger: new StructuredLogger((l) => lines.push(l)),
    clock: { now: () => now.t },
    timers: {
      setTimeout: (fn: () => void) => ((tick = fn), 1),
      clearTimeout: () => {},
    },
    socket: noSocket,
  });
  receptor.start();
  receptor.receive(vec("valid-item-named-stream"));
  assert.equal(receptor.live("gloss").length, 1);
  broken = true;
  receptor.receive(vec("rfc-vector-2-pluck"));
  assert.deepEqual(receptor.health(), {
    state: "failed",
    reason: "state_not_durable",
    error: "disk",
  });
  assert.deepEqual(
    (receptor.status() as { health: unknown }).health,
    receptor.health(),
  );
  assert.deepEqual(
    receptor.live("gloss"),
    [],
    "nothing surfaces while not durable",
  );
  receptor.receive(vec("rfc-vector-1-item"));
  tick!();
  tick!();
  assert.deepEqual(receptor.live("gloss"), []);
  assert.equal(
    lines.filter((l) => l.includes("canticle.state_not_durable")).length,
    1,
    "logged once per transition",
  );
  broken = false;
  tick!();
  assert.deepEqual(receptor.health(), { state: "ok" });
  assert.ok(receptor.live("gloss").length >= 1, "surfacing resumes");
  assert.equal(
    lines.filter((l) => l.includes("canticle.state_durable")).length,
    1,
  );
  // what the checkpoint wrote holds the guard raised while failed.
  const { receptor: second } = harness(store, now);
  assert.deepEqual(second.health(), { state: "ok" });
  assert.equal(store.journalLength, 0);
});

test("receptor: a startup checkpoint that fails leaves the receptor failed closed, not appending", () => {
  const store = new MemoryStore();
  const now = { t: vectors.now_ms };
  const [pluck] = vectors.sequences
    .find((s) => s.name === "pluck-before-original")!
    .datagrams_hex.map((h) => Buffer.from(h, "hex"));
  harness(store, now).receptor.receive(pluck!);
  const checkpoint = store.checkpointRuntimeState.bind(store);
  let broken = true;
  store.checkpointRuntimeState = (name: string, value: string) => {
    if (broken) throw new Error("disk");
    checkpoint(name, value);
  };
  const { receptor, tick } = harness(store, now);
  assert.equal(receptor.health().state, "failed");
  receptor.receive(vec("rfc-vector-2-pluck"));
  assert.equal(
    store.journalLength,
    1,
    "nothing appended behind an un-checkpointed journal",
  );
  broken = false;
  tick();
  assert.deepEqual(receptor.health(), { state: "ok" });
  assert.equal(store.journalLength, 0);
});

test("receptor: stop() survives a failing store; live() ignores prototype keys", () => {
  const receptor = new CanticleReceptor({
    config: config(),
    manifest,
    store: {
      runtimeState: () => undefined,
      runtimeJournal: () => [],
      appendRuntimeJournal: () => {
        throw new Error("disk full");
      },
      checkpointRuntimeState: () => {
        throw new Error("disk full");
      },
    },
    logger,
    clock,
    timers: { setTimeout: () => 1, clearTimeout: () => {} },
    socket: () => ({ on: () => {}, bind: () => {}, close: () => {} }) as never,
  });
  receptor.start();
  receptor.receive(vec("valid-item-named-stream"));
  assert.doesNotThrow(() => receptor.stop());
  for (const ear of ["__proto__", "constructor", "toString"])
    assert.deepEqual(receptor.live(ear), []);
});

// ---- binary-canticle#191 (RFC-0001 §8.2): a moved beacon mark is saved within MARK_SAVE_MS plus
// one tick, or before the next datagram once it is MARK_SAVE_BEACONS past its saved value,
// whichever comes first. Counted by bseq distance, so beacons lost on the way count too.

const HOUR = 3_600_000;
const TICK = 1_000; // the receptor's TICK_MS
const STATE = "canticle.listener_state";
const KID = kid.toString("hex");

function beacon(bseq: number, wallclock: number, periodMs = 1_000): Uint8Array {
  const m: cbor.CborMap = new Map();
  const fields: Record<number, cbor.CborValue | number> = {
    1: 1,
    2: bseq,
    3: wallclock,
    4: periodMs,
    5: "canticle-regulation/1",
    6: [],
    8: 16_000,
  };
  for (const [k, v] of Object.entries(fields))
    m.set(BigInt(k), typeof v === "number" ? BigInt(v) : v);
  const unsigned = Buffer.concat([
    Buffer.from([0x42, 0x43, 2, KIND_BEACON]),
    kid,
    cbor.encode(m),
  ]);
  const sig = sign(null, Buffer.concat([SIGN_DOMAIN, unsigned]), sk);
  return new Uint8Array(Buffer.concat([unsigned, sig]));
}

interface Durable {
  value: string | undefined;
  journal: string[];
}
const durable = (s: MemoryStore): Durable => ({
  value: s.values.get(STATE),
  journal: s.runtimeJournal(STATE),
});
function storeFrom(d: Durable): MemoryStore {
  const s = new MemoryStore();
  if (d.value !== undefined) s.values.set(STATE, d.value);
  if (d.journal.length > 0) s.journals.set(STATE, [...d.journal]);
  return s;
}

/**
 * A station beaconing every `periodMs` into a receptor, polled every `pollMs` and ticked every
 * TICK_MS, as the daemon runs it. Returns the moment with the most beacons heard since the store
 * was last written, the store as it was then, those beacons, and the writes (journal appends and
 * checkpoints) and beacons in the run.
 */
function worstCrash(periodMs: number, runMs = 40_000, pollMs = 50) {
  const store = new MemoryStore();
  const now = { t: T0 };
  const { receptor, tick } = harness(store, now);
  let writes = 0;
  let beacons = 0;
  let bseq = 0;
  let next = T0;
  let seen = 0;
  let window: Uint8Array[] = [];
  let worst = { t: T0, state: durable(store), lost: [] as Uint8Array[] };
  const check = () => {
    const w = store.appends + store.checkpoints;
    if (w !== seen) {
      writes += w - seen;
      seen = w;
      window = [];
    } else if (window.length > worst.lost.length) {
      worst = { t: now.t, state: durable(store), lost: [...window] };
    }
  };
  for (let t = T0; t < T0 + runMs; t += TICK) {
    for (let u = t; u < t + TICK; u += pollMs) {
      now.t = u;
      for (; next <= u; next += periodMs) {
        const f = beacon(++bseq, u, periodMs);
        receptor.receive(f);
        window.push(f);
        beacons += 1;
        check();
      }
    }
    now.t = t + TICK - 1;
    tick();
    check();
  }
  return { ...worst, writes, beacons };
}

/**
 * Crash at the worst moment of `worstCrash`, restart from the store as it was, and play the
 * beacons it lost plus an item sung at the crash and captured, all an hour later.
 */
function crashAndReplay(periodMs: number) {
  const { t, state, lost } = worstCrash(periodMs);
  const store = storeFrom(state);
  const { receptor } = harness(store, { t: t + HOUR });
  for (const f of [...lost, item({ seq: 10_000, issued: t })])
    receptor.receive(f);
  const { items } = (receptor.status() as { counts: { items: number } }).counts;
  receptor.stop();
  const saved = JSON.parse(store.values.get(STATE)!) as SafetyState;
  return { lost: lost.length, items, floor: saved.beacons![KID]![2] };
}

test("#191: a crash at a 500 ms beacon period cannot roll the δ̂ floor out", () => {
  // §8.3 allows 500 ms. With a mark saved only every MARK_SAVE_MS, a crash just before a save
  // loses 16 or more beacons; played back an hour later they replace every kept δ̂ sample, and a
  // captured item lands as fresh. The count bound (MARK_SAVE_BEACONS < 16) keeps an honest one.
  const r = crashAndReplay(500);
  const seen = `lost ${r.lost} beacons, δ̂ floor ${r.floor} ms`;
  assert.equal(r.items, 0, `the captured item landed (${seen})`);
  assert.ok(r.lost < OFFSET_SAMPLES, seen);
  assert.equal(r.floor, 0, seen);
});

test("#191: a crash at longer beacon periods cannot roll the δ̂ floor out", () => {
  for (const period of [1_000, 625]) {
    const r = crashAndReplay(period);
    const seen = `${period} ms: lost ${r.lost} beacons, δ̂ floor ${r.floor} ms`;
    assert.equal(r.items, 0, `the captured item landed (${seen})`);
    assert.equal(r.floor, 0, seen);
  }
});

test("#191: marks are not saved on every beacon", () => {
  // The count bound costs one save per MARK_SAVE_BEACONS of a key's mark, not one per beacon.
  for (const period of [500, 1_000]) {
    const { lost, writes, beacons } = worstCrash(period, 60_000);
    const k = MARK_SAVE_BEACONS;
    assert.ok(lost.length <= k - 1, `${period} ms: ${lost.length} unsaved`);
    assert.ok(
      writes <= Math.floor(beacons / k) + 60_000 / MARK_SAVE_MS + 2,
      `${period} ms: ${writes} writes for ${beacons} beacons`,
    );
    assert.ok(writes < beacons / 2, `${period} ms: ${writes} writes`);
  }
});

test("#191: a burst of beacons with no tick between saves the mark every K", () => {
  // The daemon hears datagrams one at a time, but nothing ticks inside a burst: the count bound
  // must hold there too, not wait for the next tick.
  const store = new MemoryStore();
  const now = { t: T0 };
  const saved: number[] = [];
  const append = store.appendRuntimeJournal.bind(store);
  const checkpoint = store.checkpointRuntimeState.bind(store);
  const markOf = (v: string) => {
    const m = (JSON.parse(v) as SafetyState).beacons?.[KID];
    if (m !== undefined) saved.push(Number(m[1]));
  };
  store.appendRuntimeJournal = (name: string, value: string) => {
    markOf(value);
    append(name, value);
  };
  store.checkpointRuntimeState = (name: string, value: string) => {
    markOf(value);
    checkpoint(name, value);
  };
  const { receptor } = harness(store, now);
  for (let n = 1; n <= 20; n += 1) {
    now.t = T0 + n;
    receptor.receive(beacon(n, T0 + n, 500));
  }
  const k = MARK_SAVE_BEACONS;
  const marks = [...saved, 20]; // what was saved, then where the mark is now
  const gaps = marks.map((b, i) => b - (i === 0 ? 0 : marks[i - 1]!));
  assert.ok(Math.max(...gaps) <= k, `saved at ${saved.join(",")}`);
  assert.ok(20 - saved.at(-1)! < k, "the rest waits for MARK_SAVE_MS, under K");
  assert.ok(saved.length < 20 / 2, "not a save per beacon");
});

test("#191: a count-bound save that fails fails closed, and the next tick recovers it", () => {
  const store = new MemoryStore();
  const now = { t: T0 };
  const checkpoint = store.checkpointRuntimeState.bind(store);
  let failing = true;
  let tries = 0;
  store.checkpointRuntimeState = (name: string, value: string) => {
    tries += 1;
    if (failing) throw new Error("disk full");
    checkpoint(name, value);
  };
  const { receptor, tick } = harness(store, now);
  for (let n = 1; n < MARK_SAVE_BEACONS; n += 1)
    receptor.receive(beacon(n, T0 + n, 500));
  assert.deepEqual(receptor.health(), { state: "ok" }, "nothing due yet");
  receptor.receive(beacon(MARK_SAVE_BEACONS, T0 + MARK_SAVE_BEACONS, 500));
  assert.equal(receptor.health().state, "failed");
  assert.equal(tries, 1);
  for (let n = MARK_SAVE_BEACONS + 1; n <= 20; n += 1)
    receptor.receive(beacon(n, T0 + n, 500));
  assert.equal(
    tries,
    1,
    "a failing store is retried by the tick, not per datagram",
  );
  failing = false;
  tick();
  assert.deepEqual(receptor.health(), { state: "ok" });
  const saved = JSON.parse(store.values.get(STATE)!) as SafetyState;
  assert.equal(saved.beacons![KID]![1], "20");
});
