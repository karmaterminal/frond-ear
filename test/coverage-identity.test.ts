// frond-ear#150, before coverage is enabled anywhere (🌿 on #152): coverage.db belongs to one
// daemon, and a hard byte cap holds even when only open rows remain (🌫's named limit).
// Fixtures only: temp files, never a live daemon or its state directory.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import * as coverage from "../src/canticle/coverage.ts";
import {
  type CoverageCondition,
  CoverageRecorder,
  CoverageStore,
} from "../src/canticle/coverage.ts";

const OK: CoverageCondition = {
  source: "host-daemon",
  state: "connected",
  listener: "listening",
  landed: true,
  snapshot: "complete",
  health: "ok",
  reasons: [],
  muted: false,
  breaker: "closed",
  run: "run-a",
  conn: 1,
};
type Row = Record<string, unknown>;
const stateDir = () => mkdtempSync(join(tmpdir(), "fe-covid-"));

test("two daemons, one state directory: the second refuses the first's coverage.db; the first reopens its own", () => {
  const path = join(stateDir(), "coverage.db");
  const first = new CoverageStore(path, "daemon-a");
  first.restore();
  first.close();
  assert.throws(
    () => new CoverageStore(path, "daemon-b"),
    /belongs to another daemon/u,
  );
  const again = new CoverageStore(path, "daemon-a");
  assert.equal(again.restore().boot, 2);
  again.close();
});

test("a coverage.db with rows but no owner (written before owners) is refused, not claimed; an empty one is claimed", () => {
  const dir = stateDir();
  const legacy = join(dir, "legacy.db");
  const db = new DatabaseSync(legacy);
  db.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO meta (k, v) VALUES ('boot', '3');`);
  db.close();
  assert.throws(() => new CoverageStore(legacy, "daemon-a"), /no owner/u);
  const fresh = join(dir, "fresh.db");
  new CoverageStore(fresh, "daemon-a").close();
  assert.throws(() => new CoverageStore(fresh, "daemon-b"));
});

test("a daemon's coverage identity is its database and its endpoint: two daemons sharing a state directory differ", () => {
  const owner = (coverage as unknown as Record<string, unknown>)
    .coverageOwner as (d: { databasePath: string; endpoint: string }) => string;
  assert.equal(typeof owner, "function");
  const a = owner({
    databasePath: "/s/frond-ear/a.db",
    endpoint: "/run/a.sock",
  });
  const b = owner({
    databasePath: "/s/frond-ear/b.db",
    endpoint: "/run/b.sock",
  });
  const sameDbOtherSocket = owner({
    databasePath: "/s/frond-ear/a.db",
    endpoint: "/run/b.sock",
  });
  assert.notEqual(a, b);
  assert.notEqual(a, sameDbOtherSocket);
  assert.equal(
    owner({ databasePath: "/s/frond-ear/./a.db", endpoint: "/run/a.sock" }),
    a,
    "the same daemon, however its path is spelt",
  );
});

test("the hard byte cap holds when only open rows remain: a checkpoint that grows them past it closes and drops the oldest, counted", () => {
  const T0 = 1_790_000_000_000;
  const make = (bytes: number) => {
    const rec = new CoverageRecorder({
      store: new CoverageStore(join(stateDir(), "coverage.db"), "daemon-a"),
      contract: "host-daemon/1",
      ears: ["gloss"],
      bounds: { bytes },
      monotonic: () => mono,
    });
    let seq = 0;
    let at = T0;
    let mono = 10_000; // integer ms: row sizes are the same in every rig
    const step = (extra: Row = {}) => {
      at += 1_000;
      mono += 1_000;
      rec.step({
        seq: ++seq,
        at,
        mono,
        cause: "line",
        condition: OK,
        breaks: [],
        admissions: [],
        ...extra,
      } as never);
    };
    return { rec, step };
  };
  const bytesOf = (rec: CoverageRecorder) => {
    const r = rec.exportPage({ ear: "gloss" });
    assert.ok(r.ok);
    return r.ok
      ? (r.doc as Row & { accounting: Row; rows: Row[] })
      : undefined!;
  };
  // Measure: markers plus two freshly opened rows.
  const probe = make(4 * 1024 * 1024);
  probe.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  probe.step({ progress: { recSeq: 1 }, baseline: true });
  const cap = Number(bytesOf(probe.rec).accounting.bytes);
  // At exactly that cap, the open rows grow (longer rec_seq) and a checkpoint re-accounts them.
  const r = make(cap);
  r.step({ cause: "tune", tune: { gloss: ["ops:a", "ops:b"] } });
  r.step({ progress: { recSeq: 1 }, baseline: true });
  assert.equal(Number(bytesOf(r.rec).accounting.bytes), cap);
  r.step({ progress: { recSeq: 123_456_789_012 } });
  r.rec.checkpoint();
  const doc = bytesOf(r.rec);
  assert.ok(
    Number(doc.accounting.bytes) <= cap,
    `${String(doc.accounting.bytes)} > ${cap}`,
  );
  const intervals = doc.rows.filter((x) => x.kind === "interval");
  assert.ok(intervals.length < 2, "something gave way");
  const dropped = doc.rows
    .filter((x) => x.kind === "subject")
    .reduce((n, x) => n + Number(x.dropped_intervals), 0);
  assert.ok(dropped >= 1, "and it is counted against its subject");
});
