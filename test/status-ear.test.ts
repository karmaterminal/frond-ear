// `frond-ear status --ear <name>` (#151): a reader asking about one ear gets that ear's row
// and the daemon-wide fields that aren't about any other ear, and nothing of another ear's.
// An unknown ear, an unknown argument or a daemon that can't scope its answer refuses, with
// nothing on stdout. Without --ear the output is the daemon's status reply, byte for byte.
import assert from "node:assert/strict";
import test from "node:test";

import type { CliRequest } from "../src/client.ts";
import { runStatus, type StatusIo } from "../src/status-cli.ts";
import {
  AMBIENT,
  BOT,
  CHANNEL,
  harness,
  message,
  PEER_BOT,
  ROOM,
  testConfig,
  type Harness,
} from "./helpers.ts";

const ALPHA_TUNE = ["ops:ops.fleet"];
const BRAVO_TUNE = ["bravo-station:bravo-stream"];
const BRAVO_PREVIEW = "bravo's unconfirmed reply";

/** The canticle source's status, with an applied tune for each ear (as RecordClient's). */
function canticleStatus(): object {
  return {
    source: "host-daemon",
    state: "connected",
    receiveHealth: "healthy",
    reasons: [],
    stations: { ops: "present" },
    appliedTune: { alpha: [...ALPHA_TUNE], bravo: [...BRAVO_TUNE] },
  };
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
async function twoEars(): Promise<Fixture> {
  const h = harness(
    testConfig({
      ears: {
        alpha: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
        bravo: { attachCanary: false, channels: { [ROOM]: "mentions" } },
      },
      botLoop: { maxEvents: 1, windowMs: 60_000, cooldownMs: 60_000 },
      ambientWake: { maxEvents: 1, windowMs: 60_000, cooldownMs: 300_000 },
    }),
    { canticleStatus },
  );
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
  canticle: { appliedTune: Record<string, string[]> };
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
      "bravo",
      ROOM,
      ...BRAVO_TUNE,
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
    // Daemon-wide: one pause, one Gateway link, one canticle source for every ear.
    assert.equal(doc.paused, full.paused);
    assert.deepEqual(doc.gateway, full.gateway);
    assert.deepEqual(doc.canticle, {
      ...(full.canticle as object),
      appliedTune: { alpha: ALPHA_TUNE },
    });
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
    const other = io(() =>
      f.request({ type: "status", ear: "bravo" } as never),
    );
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

test("status: ear_status keeps its own view (status(ear)), unchanged by --ear", async () => {
  const f = await twoEars();
  try {
    const shim = f.h.attach("alpha");
    const result = await f.h.call(shim, "ear_status", {});
    assert.equal(
      result.text,
      JSON.stringify(f.h.daemon.status("alpha"), null, 2),
    );
  } finally {
    f.dispose();
  }
});
