// frond-ear#170 and #123: each custody row names its RFC-0002 §0.5 receipt layer, and an echo
// is not an encounter unless a tool call names a push's whole batch_id after its return.
//
// The rule (🪨, RFC owner, 2026-11-30): a `hear`/push return is `host_returned`. A validated
// later tool echo of the exact batch id and token may record `prince_encountered`, scoped to
// that token only. Exact-item/byte `model_seen` stays unknown; the payload row is never
// promoted, and nothing implies it was read, understood or used. History and ear_status say
// so, with separate controls for the return and for the echo.
//
// "Later" means later in order, which is what frond-ear records, not a turn id it doesn't
// have: the push's return (the shim's `offered`) is committed before the echo's transaction
// reads it, and the call names the exact pushed token. That is token-only evidence, never
// model input. A return itself (the shim's `offered`, `hear`'s or `held`'s result) never
// writes an encounter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { EventStore } from "../src/store.ts";
import {
  offered,
  pressure,
  pushes,
  SESSION,
  setup,
  TUNE,
} from "./canticle-host.ts";
import { CHANNEL, FakeClock, type Harness, ROOM, SILENT } from "./helpers.ts";

const OTHER_SESSION = "22222222-bbbb-4bbb-8bbb-000000000002";

type Client = ReturnType<Harness["attach"]>;
type R = Record<string, unknown>;

interface Entry {
  item: string;
  state: string;
  path: string;
  layer?: string;
  modelSeen?: string;
  echoBy?: string | null;
  echo: string | null;
  encounter?: R | null;
}

interface View {
  history: string;
  reasons: string[];
  layers?: R;
  historyBasis?: string[];
  records: Entry[];
}

async function custody(h: Harness, client: Client): Promise<View> {
  const result = await h.call(client, "canticle_custody", {});
  assert.equal(result.ok, true, result.text);
  return JSON.parse(result.text) as View;
}

const entry = (view: View, seq: number) => {
  const found = view.records.find((item) => item.item === `7/${seq}`);
  assert.ok(found, `custody holds record ${seq}`);
  return found;
};

function summary(h: Harness): R {
  const ears = (
    h.daemon.status("scribe") as { ears: Array<{ canticleCustody?: R }> }
  ).ears;
  return ears[0]!.canticleCustody!;
}

const database = (h: Harness) =>
  (h.store as unknown as { database: DatabaseSync }).database;

/** The raw custody rows: what the store keeps, before any reading of them. */
const rawCustody = (h: Harness) =>
  database(h)
    .prepare("SELECT * FROM canticle_custody ORDER BY id")
    .all() as R[];

/** The raw encounter receipts, or none when the table isn't there. */
function rawEncounters(db: DatabaseSync): R[] {
  const table = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'canticle_encounters'",
    )
    .get();
  return table === undefined
    ? []
    : (db
        .prepare("SELECT * FROM canticle_encounters ORDER BY id")
        .all() as R[]);
}

test("(a) return: hear's return is host_returned with no encounter; so is a push the host returned and nobody echoed, and a push only claimed is below it", async () => {
  const { h, host } = setup(undefined);
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await pressure(h, "b-1");
    host.sing(1);
    h.timers.advance(1_000);
    await h.call(shim, "hear", {});
    const view = await custody(h, shim);
    const one = entry(view, 1);
    assert.equal(one.path, "hear");
    assert.equal(one.layer, "host_returned");
    assert.equal(one.echoBy, "hear-return", "hear stamps its own return");
    assert.equal(one.encounter, null, "a return is never an encounter");
    assert.equal(one.modelSeen, "unknown");
    assert.deepEqual(rawEncounters(database(h)), []);
    assert.deepEqual(
      rawCustody(h).map((row) => row.layer),
      ["host_returned"],
    );
  } finally {
    h.dispose();
  }

  const pushed = setup({ mode: "immediate" });
  try {
    const shim = pushed.h.attach("scribe", { sessionId: SESSION });
    await pressure(pushed.h, "b-1");
    pushed.host.sing(1);
    pushed.h.timers.advance(6_000);
    // Claimed: the store holds it for one reader, the host hasn't returned it.
    assert.equal(
      entry(await custody(pushed.h, shim), 1).layer,
      "durable_queued",
    );
    await shim.send({ type: "offered", batchId: pushes(shim)[0]!.batchId! });
    const one = entry(await custody(pushed.h, shim), 1);
    assert.equal(one.layer, "host_returned");
    assert.equal(one.encounter, null);
    assert.equal(one.echoBy, null);
    assert.deepEqual(rawEncounters(database(pushed.h)), []);
  } finally {
    pushed.h.dispose();
  }
});

test("(b) echo: a call naming the push's whole batch_id after its return records a separate token-scoped prince_encountered receipt; the payload row is byte for byte unchanged", async () => {
  const { h, host } = setup({ mode: "immediate" });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await pressure(h, "b-1");
    host.sing(1);
    host.sing(2);
    h.timers.advance(6_000);
    const push = pushes(shim).at(-1)!;
    await shim.send({ type: "offered", batchId: push.batchId! });
    const returnedAt = h.clock.now();
    const before = rawCustody(h);
    assert.equal(before.length, 2, "one push carrying two records");
    h.clock.advance(1_000);
    const acked = await h.call(shim, "ack", { batch_id: push.meta.batch_id });
    assert.equal(acked.ok, true, acked.text);
    assert.deepEqual(
      rawCustody(h),
      before,
      "the echo never touches the payload rows",
    );

    const receipts = rawEncounters(database(h));
    assert.equal(
      receipts.length,
      1,
      "one receipt for the one token, not one per record",
    );
    assert.deepEqual(
      {
        batch: receipts[0]!.batch_id,
        layer: receipts[0]!.layer,
        scope: receipts[0]!.scope,
        returnedAt: receipts[0]!.returned_at,
        echoedAt: receipts[0]!.echoed_at,
        tool: receipts[0]!.tool,
        session: receipts[0]!.echo_session,
      },
      {
        batch: push.batchId,
        layer: "prince_encountered",
        scope: "token",
        returnedAt,
        echoedAt: returnedAt + 1_000,
        tool: "ack",
        session: SESSION,
      },
    );

    const view = await custody(h, shim);
    for (const seq of [1, 2]) {
      const record = entry(view, seq);
      assert.equal(
        record.layer,
        "host_returned",
        `record ${seq} stays host_returned`,
      );
      assert.equal(record.modelSeen, "unknown");
      assert.equal(record.echoBy, "token");
      assert.deepEqual(
        {
          layer: record.encounter?.layer,
          scope: record.encounter?.scope,
          batchId: record.encounter?.batchId,
        },
        { layer: "prince_encountered", scope: "token", batchId: push.batchId },
      );
    }
  } finally {
    h.dispose();
  }
});

test("(c) no encounter: not from a return, not from an echo before the return, not from an inexact id, not from another ear", async () => {
  const top = {
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: {
          [CHANNEL]: { mode: "mentions" },
          [SILENT]: { mode: "silent" },
        },
      },
      gloss: {
        target: "claude-channel",
        attachCanary: false,
        channels: { [ROOM]: { mode: "room" } },
      },
    },
  };
  const { h, host } = setup(
    { mode: "immediate" },
    { tune: { scribe: TUNE } },
    top,
  );
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await pressure(h, "b-1");

    // Same turn as the return: the return itself (the shim's offered, hear's result).
    const first = await offered(h, host, shim, 1);
    await h.call(shim, "hear", {});
    assert.deepEqual(
      rawEncounters(database(h)),
      [],
      "a return writes no encounter",
    );

    // Named before the host returned it: the call came first, so it is not after the return in order,
    // and the return that follows doesn't make it one.
    host.sing(2);
    h.timers.advance(6_000);
    const early = pushes(shim).at(-1)!;
    h.clock.advance(1_000);
    const named = await h.call(shim, "ack", { batch_id: early.meta.batch_id });
    assert.match(named.text, /^0 canticle records echoed/u);
    await shim.send({ type: "offered", batchId: early.batchId! });
    assert.deepEqual(rawEncounters(database(h)), []);
    assert.equal(entry(await custody(h, shim), 2).encounter, null);

    // Inexact: the bare id, a forged token, another push's token.
    h.clock.advance(1_000);
    const token = first.meta.batch_id!;
    const forged = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
    for (const id of [String(first.batchId), forged]) {
      const result = await h.call(shim, "ack", { batch_id: id });
      assert.match(result.text, /^0 canticle records echoed/u, id);
    }
    assert.deepEqual(rawEncounters(database(h)), []);

    // Another ear's session names scribe's push, whole token and all: nothing.
    const gloss = h.attach("gloss", { sessionId: OTHER_SESSION });
    await h.call(gloss, "ack", { batch_id: token });
    await h.call(gloss, "ack", { ear: "scribe", batch_id: token });
    assert.deepEqual(rawEncounters(database(h)), []);
    assert.equal(entry(await custody(h, shim), 1).encounter, null);

    // Control: the exact id from the session it was returned to does record one.
    const echoed = await h.call(shim, "ack", { batch_id: token });
    assert.match(echoed.text, /^1 canticle record/u);
    assert.equal(rawEncounters(database(h)).length, 1);
  } finally {
    h.dispose();
  }
});

test("(d) persistence: receipts and layers survive a reopen; rows from before #170 load as host_returned at most, with no encounter", () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-layers-"));
  try {
    const path = join(directory, "ear.db");
    const clock = new FakeClock(5_000_000);
    let store = new EventStore(path, clock);
    const exposure = {
      path: "immediate" as const,
      mode: "immediate",
      identity: "k:7:s:1",
      station: "ops",
      stream: "s",
      keyId: "k",
      epoch: 7,
      seq: "1",
      digest: null,
      shown: "whole" as const,
    };
    const batch = store.claimCanticlePush(
      "scribe",
      { generation: 1, sessionId: SESSION },
      [],
      { name: "cursor.test", value: "1", before: "0" },
      [exposure],
    );
    store.offerCanticleCustody("scribe", batch, {
      at: clock.now(),
      sessionId: SESSION,
      boundary: "b-1",
    });
    clock.advance(1_000);
    store.echoCanticleCustody("scribe", batch, {
      at: clock.now(),
      kind: "ack",
      sessionId: SESSION,
      generation: 1,
      boundary: "b-1",
      exposureEnabled: false,
    });
    store.close();
    store = new EventStore(path, clock);
    const [row] = store.canticleCustody("scribe", 0) as unknown as R[];
    assert.equal(row!.layer, "host_returned");
    assert.equal((row!.encounter as R | null)?.scope, "token");
    assert.equal((row!.encounter as R | null)?.layer, "prince_encountered");
    store.close();

    // A store from before #170: no layer column, no receipts table, and a push row the old
    // daemon stamped echoed in place.
    const old = join(directory, "old.db");
    new EventStore(old, clock).close();
    let db = new DatabaseSync(old);
    db.exec("DROP TABLE IF EXISTS canticle_encounters");
    const columns = (
      db.prepare("PRAGMA table_info(canticle_custody)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (columns.includes("layer")) {
      db.exec("ALTER TABLE canticle_custody DROP COLUMN layer");
    }
    const insert = db.prepare(
      `INSERT INTO canticle_custody (ear, path, mode, batch_id, session_id, generation,
         identity, station, stream, key_id, epoch, seq, shown, claimed_at, offered_at,
         offer_session, echoed_at, echo_kind, echo_batch, echo_session)
       VALUES ('scribe', ?, 'immediate', ?, ?, 1, ?, 'ops', 's', 'k', 7, ?, 'whole', 1, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "immediate",
      1,
      SESSION,
      "k:7:s:1",
      "1",
      2,
      SESSION,
      3,
      "ack",
      1,
      SESSION,
    );
    insert.run(
      "hear",
      null,
      SESSION,
      "k:7:s:2",
      "2",
      2,
      SESSION,
      2,
      "hear",
      null,
      SESSION,
    );
    insert.run(
      "immediate",
      2,
      SESSION,
      "k:7:s:3",
      "3",
      null,
      null,
      null,
      null,
      null,
      null,
    );
    db.close();
    const upgraded = new EventStore(old, clock);
    const rows = upgraded.canticleCustody("scribe", 0) as unknown as R[];
    assert.deepEqual(
      rows.map((item) => [item.identity, item.layer, item.encounter]),
      [
        ["k:7:s:1", "host_returned", null],
        ["k:7:s:2", "host_returned", null],
        ["k:7:s:3", "durable_queued", null],
      ],
    );
    upgraded.close();
    db = new DatabaseSync(old);
    assert.deepEqual(rawEncounters(db), [], "the upgrade makes no encounter");
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("(e) model_seen: nothing reports it known, and the store can't hold a layer past host_returned on a payload row", async () => {
  const { h, host } = setup({ mode: "immediate" });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await pressure(h, "b-1");
    const push = await offered(h, host, shim, 1);
    h.clock.advance(1_000);
    const outputs = [
      (await h.call(shim, "ack", { batch_id: push.meta.batch_id })).text,
    ];
    host.sing(2);
    h.timers.advance(6_000);
    await h.call(shim, "hear", {});
    outputs.push((await h.call(shim, "canticle_custody", {})).text);
    outputs.push(JSON.stringify(h.daemon.status("scribe")));
    outputs.push((await h.call(shim, "ear_status", {})).text);
    const all = outputs.join("\n");
    const seen = [...all.matchAll(/"modelSeen":\s*"?([a-z_]+)/gu)].map(
      (m) => m[1],
    );
    assert.ok(seen.length > 0, "model_seen is named, as unknown");
    assert.deepEqual([...new Set(seen)], ["unknown"]);
    assert.doesNotMatch(all, /"layer":\s*"model_seen"/u);
    assert.doesNotMatch(all, /model_seen(?:Known|At)/u);

    const db = database(h);
    for (const table of ["canticle_custody", "canticle_encounters"]) {
      const names = (
        db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
      assert.ok(names.length > 0, `${table} exists`);
      assert.ok(
        !names.some((name) => /model/u.test(name)),
        `${table} keeps no model_seen column`,
      );
    }
    for (const layer of ["model_seen", "prince_encountered"]) {
      assert.throws(
        () => db.prepare("UPDATE canticle_custody SET layer = ?").run(layer),
        /CHECK constraint failed/u,
        `a payload row can't read ${layer}`,
      );
    }
    assert.throws(
      () =>
        db.prepare("UPDATE canticle_encounters SET layer = 'model_seen'").run(),
      /CHECK constraint failed/u,
    );
    assert.throws(
      () => db.prepare("UPDATE canticle_encounters SET scope = 'item'").run(),
      /CHECK constraint failed/u,
    );
  } finally {
    h.dispose();
  }
});

test("(f) history and ear_status name the layers, the token-only scope and the later-in-order evidence", async () => {
  const { h, host } = setup({ mode: "immediate" });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await pressure(h, "b-1");
    const push = await offered(h, host, shim, 1);
    h.clock.advance(1_000);
    await h.call(shim, "ack", { batch_id: push.meta.batch_id });
    host.sing(2);
    h.timers.advance(6_000);
    const second = pushes(shim).at(-1)!;
    await shim.send({ type: "offered", batchId: second.batchId! });
    await h.call(shim, "hear", {});

    const expected = {
      durableQueued: 0,
      hostReturned: 2,
      princeEncountered: {
        tokens: 1,
        scope: "token",
        exposure: { echoed: 0, absent: 0, disabled: 1 },
      },
      modelSeen: "unknown",
    };
    const view = await custody(h, shim);
    assert.equal(view.history, "complete");
    assert.deepEqual(view.layers, expected);
    const basis = (view.historyBasis ?? []).join("\n");
    assert.match(basis, /host_returned/u);
    assert.match(
      basis,
      /1 push token named by a tool call after the push's return was committed \(later in order, not a distinct later turn\)/u,
    );
    assert.match(basis, /that token only/u);
    assert.match(basis, /1 record echoed only at hear's return/u);
    assert.match(basis, /model_seen is unknown/u);

    const status = summary(h);
    assert.deepEqual(status.layers, expected);
    assert.deepEqual(status.historyBasis, view.historyBasis);
  } finally {
    h.dispose();
  }
});
