// frond-ear#150 slice 2: signal accounting, the metadata admission cursor. Every test drives the
// real RecordClient (and its RecordConsumer) on a fake socket into a CoverageRecorder on a temp
// file, as the slice 0/1 tests do. Each names the item it pins: gloss's workorder (comment
// 7251307604) and 🌫's scope ruling and pins on it (7251324300), which win where they differ.
// Fixtures only: fake time, temp files, never a live daemon, its state directory or a socket.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  offVocabulary,
  runCoverageExport,
  runCoverageSignals,
} from "../src/canticle/coverage-cli.ts";
import {
  type CoverageBounds,
  type CoverageStep,
  type SignalBounds,
  COVERAGE_EXPORT_KIND,
  COVERAGE_EXPORT_KIND_SIGNALS,
  CoverageRecorder,
  CoverageStore,
  startTag,
} from "../src/canticle/coverage.ts";
import { identityShape } from "../src/canticle/house-cli.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { RECORD_V } from "../src/canticle/records.ts";
import type { CliRequest } from "../src/client.ts";
import { parseConfig } from "../src/config.ts";
import { StructuredLogger } from "../src/logger.ts";
import { frameFields, runScenario } from "./coverage-scenario.ts";
import { FakeClock, FakeTimers, harness } from "./helpers.ts";

type Row = Record<string, unknown>;
type Doc = Row & { rows: Row[] };
const RUN = "a1b2";
const KEY = "f6eecf2f43082a97";
const KEY2 = "0a1b2c3d4e5f6071";
const OWNER = "test-daemon";
const BASE = process.env.TMPDIR ?? tmpdir();

class FakeSock extends EventEmitter {
  setEncoding(): this {
    return this;
  }
  write(): boolean {
    return true;
  }
  destroy(): this {
    return this;
  }
  hangUp(): void {
    this.emit("close");
  }
}

const rec = (type: string, recSeq: number, extra: Row = {}): Row => ({
  v: RECORD_V,
  type,
  rec_seq: recSeq,
  run: RUN,
  ...extra,
});

interface RigOptions {
  tune?: Record<string, string[]>;
  signals?: boolean;
  signalBounds?: Partial<SignalBounds>;
  bounds?: Partial<CoverageBounds>;
  path?: string;
  clock?: FakeClock;
}

/**
 * A real record client on fake sockets and fake time, its steps into a recorder with signal
 * accounting on. `retune` is the one step not from the client: the client applies its tune at
 * its start only (a config edit needs a restart), so a mid-run policy change is a recorder
 * step put in order between the client's, renumbered so the sequence stays contiguous.
 */
function rig(options: RigOptions = {}) {
  const tune = options.tune ?? { g: ["ops:a"] };
  const clock = options.clock ?? new FakeClock(1_790_000_000_000);
  const timers = new FakeTimers(clock);
  const mono = () => clock.now() - 1_789_999_990_000;
  const sockets: FakeSock[] = [];
  const path =
    options.path ?? join(mkdtempSync(join(BASE, "fe-s2-")), "coverage.db");
  const store = new CoverageStore(path, OWNER);
  const recorder = new CoverageRecorder({
    store,
    contract: "host-daemon/1",
    ears: Object.keys(tune),
    monotonic: mono,
    now: () => clock.now(),
    signals: options.signals ?? true,
    ...(options.signalBounds ? { signalBounds: options.signalBounds } : {}),
    ...(options.bounds ? { bounds: options.bounds } : {}),
  });
  const client = new RecordClient({
    socketPath: "/nonexistent/canticle.sock",
    tune,
    logger: new StructuredLogger(() => {}),
    clock,
    timers,
    monotonic: mono,
    connect: () => {
      const s = new FakeSock();
      sockets.push(s);
      return s as unknown as Socket;
    },
  });
  let seqOut = 0;
  const steps: CoverageStep[] = [];
  client.setCoverageHooks({
    step(s) {
      const out = { ...s, seq: ++seqOut };
      steps.push(out);
      recorder.step(out);
    },
  });
  const retune = (next: Record<string, string[]>) => {
    clock.advance(10);
    recorder.step({
      seq: ++seqOut,
      at: clock.now(),
      mono: mono(),
      cause: "tune",
      condition: client.coverageCondition(),
      breaks: [],
      admissions: [],
      tune: next,
    });
  };
  const send = (r: Row) => {
    clock.advance(10);
    sockets.at(-1)!.emit("data", `${JSON.stringify(r)}\n`);
  };
  let recSeq = 0;
  /** A live frame, in rec_seq order (or after a gap of `skip`). */
  const frame = (
    stream: string,
    seq: number | string,
    more: Parameters<typeof frameFields>[4] & {
      station?: string;
      skip?: number;
      patch?: (r: Row) => void;
    } = {},
  ) => {
    recSeq += 1 + (more.skip ?? 0);
    const r = rec(
      "frame",
      recSeq,
      frameFields(clock.now() + 10, more.station ?? "ops", stream, seq, more),
    );
    more.patch?.(r);
    send(r);
  };
  const health = () =>
    send(
      rec("health", ++recSeq, { last_datagram_at: clock.now(), reasons: [] }),
    );
  /** Connect, bootstrap at `base`, a complete join snapshot of `entries`, then a health record. */
  const joinAt = (base: number, entries: Row[] = []) => {
    clock.advance(10);
    sockets.at(-1)!.emit("connect");
    send(rec("hello", 1, { join_snapshot: true }));
    send(rec("landing_state", base, { mute: null, breaker: "closed" }));
    entries.forEach((entry, i) =>
      send(rec("snapshot", base, { snap_seq: i + 1, entry })),
    );
    send(
      rec("snapshot_end", base, {
        watermark: base,
        count: entries.length,
        truncated: false,
      }),
    );
    recSeq = base;
    health();
  };
  /** The host hangs up; the client backs off and connects again. */
  const reconnect = (base: number, entries: Row[] = []) => {
    sockets.at(-1)!.hangUp();
    timers.advance(40_000);
    joinAt(base, entries);
  };
  const page = (ear = Object.keys(tune)[0]!): Doc => {
    const rows: Row[] = [];
    let head: Doc | undefined;
    let cursor: string | undefined;
    do {
      const r = recorder.exportPage({
        ear,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (!r.ok) throw new Error(r.text);
      head ??= r.doc as Doc;
      rows.push(...(r.doc as Doc).rows);
      cursor = (r.doc.page as { next?: string }).next;
    } while (cursor !== undefined);
    return { ...head, rows };
  };
  const signals = (subject: string, ear = Object.keys(tune)[0]!) =>
    page(ear).rows.find((x) => x.kind === "subject" && x.subject === subject)
      ?.signals as Row | undefined;
  /** Each window's summary, oldest first, from the interval rows. */
  const windows = (subject: string, ear = Object.keys(tune)[0]!) =>
    page(ear)
      .rows.filter((x) => x.kind === "interval" && x.subject === subject)
      .map(
        (x): Row => ({
          ...(x.signals as Row),
          close_reason: x.close_reason,
          istate: x.state,
        }),
      );
  const read = (subject: string, after?: string, ear = Object.keys(tune)[0]!) =>
    recorder.signalsPage({
      ear,
      subject,
      ...(after !== undefined ? { after } : {}),
    });
  return {
    clock,
    timers,
    path,
    store,
    recorder,
    client,
    steps,
    sockets,
    retune,
    send,
    frame,
    health,
    join: joinAt,
    reconnect,
    page,
    signals,
    windows,
    read,
    get recSeq() {
      return recSeq;
    },
    set recSeq(n: number) {
      recSeq = n;
    },
  };
}

const ok = (r: { ok: boolean }) => {
  assert.ok(r.ok, JSON.stringify(r));
  return (r as { ok: true; doc: Row }).doc as Doc;
};
const refusal = (r: { ok: boolean }) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  return (r as { ok: false; reason: string }).reason;
};
const iso = (ms: number) => new Date(ms).toISOString();

/** Stored signal rows past their interval's durable `through` (time or rec_seq): must be none. */
function rowsPastThrough(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  const n = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM signal_rows r JOIN intervals i ON i.id = r.win
         WHERE r.observed_at > i.through_at
            OR (r.rec_seq IS NOT NULL AND r.rec_seq > i.through_rec_seq)`,
      )
      .get() as { n: number }
  ).n;
  db.close();
  return n;
}

/** A recorder reopened on `path`, as the next daemon start would be. */
function reopen(
  path: string,
  clock: FakeClock,
  signalBounds?: Partial<SignalBounds>,
) {
  return new CoverageRecorder({
    store: new CoverageStore(path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    ...(signalBounds ? { signalBounds } : {}),
    now: () => clock.now(),
  });
}

// ---- the workorder's named tests

test("overrun at the cap: identity 1,025 marks the window dedup_overrun; control: 1,024 reads evidence", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 1_024; i++) r.frame("a", i);
  const full = r.signals("ops:a")!;
  assert.equal(full.state, "evidence");
  assert.equal(full.novel, 1_024);
  assert.equal(
    (r.page().signals as Row & { accounting: Row }).accounting.identities,
    1_024,
  );
  r.frame("a", 1_025);
  const over = r.signals("ops:a")!;
  assert.equal(over.state, "unknown");
  assert.equal(over.unknown_reason, "dedup_overrun");
  const head = r.page().signals as Row & { accounting: Row; bounds: Row };
  assert.equal(head.accounting.dedup_overrun, 1);
  assert.equal(head.bounds.dedup_per_subject, 1_024);
  // The interval itself is untouched: signals unknown is not a coverage break.
  const subject = r.page().rows.find((x) => x.kind === "subject")!;
  assert.equal(subject.coverage, "evidence");
});

test("replayed item not double-counted: live, re-emitted in the same run, then in a rejoin's snapshot and live again: novel 1, repeats 2, last_novel_at unchanged", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  const firstAt = r.clock.now();
  r.frame("a", 1);
  r.reconnect(40, [frameFields(r.clock.now(), "ops", "a", 1)]);
  r.frame("a", 1);
  const [w1, w2] = r.windows("ops:a");
  assert.equal(w1!.novel, 1);
  assert.equal(w1!.repeats, 1);
  assert.equal(w1!.last_novel_at, iso(firstAt));
  assert.equal(w2!.novel, 0);
  assert.equal(w2!.repeats, 1, "the live copy in the new window");
  assert.equal(w2!.seeded, 0);
  assert.equal(w2!.last_novel_at, null, "a repeat never renews it");
  assert.equal(Number(w1!.novel) + Number(w2!.novel), 1);
  assert.equal(Number(w1!.repeats) + Number(w2!.repeats), 2);
});

test("same seq, other epoch or stream is novel", () => {
  const r = rig({ tune: { g: ["ops:a", "ops:b"] } });
  r.client.start();
  r.join(10);
  r.frame("a", 1, { epoch: 7 });
  r.frame("a", 1, { epoch: 8 });
  r.frame("b", 1, { epoch: 7 });
  r.frame("a", 1, { epoch: 7 });
  const a = r.signals("ops:a")!;
  assert.equal(a.novel, 2);
  assert.equal(a.repeats, 1);
  assert.equal(r.signals("ops:b")!.novel, 1);
});

test("late item after a gap: the gap closes the window and its own item is in neither window; after a fresh baseline a lower seq is novel and late; the old window stays closed", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 5);
  // The item on the boundary: its record follows a rec_seq gap, so the gap's break comes
  // first in the same step. It is not the old window's, and nothing opens before a baseline.
  r.frame("a", 6, { skip: 3 });
  r.health();
  assert.equal(r.signals("ops:a")!.state, "unknown");
  r.reconnect(40);
  r.frame("a", 10);
  r.frame("a", 7);
  r.frame("a", 6);
  const [w1, w2] = r.windows("ops:a");
  assert.equal(w1!.istate, "closed");
  assert.equal(w1!.close_reason, "sequence_gap");
  assert.equal(
    w1!.novel,
    1,
    "only item 5: the boundary item is not attributed",
  );
  assert.equal(w2!.novel, 2);
  assert.equal(w2!.late, 1, "item 7, below the window's high-water of 10");
  assert.equal(w2!.repeats, 1, "item 6 was observed at the boundary");
  const head = (r.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(head.unattributed, 1);
});

test("restart mid-window: a clean stop and an abrupt end after a checkpoint; no admission past the durable through in the file; an old cursor is refused", () => {
  // A clean stop: everything up to the stop is written.
  const a = rig();
  a.client.start();
  a.join(10);
  a.frame("a", 1);
  a.frame("a", 2);
  const cursor = ok(a.read("ops:a")).page as Row;
  a.client.stop();
  a.recorder.close();
  const again = new CoverageRecorder({
    store: new CoverageStore(a.path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    now: () => a.clock.now(),
  });
  const doc = ok(again.exportPage({ ear: "g" }));
  const win = doc.rows.find((x) => x.kind === "interval")!;
  assert.equal(win.close_reason, "clean_stop");
  assert.equal((win.signals as Row).novel, 2);
  assert.equal(
    refusal(
      again.signalsPage({
        ear: "g",
        subject: "ops:a",
        after: String(cursor.next),
      }),
    ),
    "cursor_generation_changed",
  );
  again.close();

  // An abrupt end after a checkpoint, with admissions after it: they are not in the file.
  const b = rig();
  b.client.start();
  b.join(10);
  b.frame("a", 1);
  b.recorder.checkpoint();
  b.frame("a", 2);
  b.frame("a", 3);
  const before = ok(b.read("ops:a")).page as Row;
  b.store.close();
  const db = new DatabaseSync(b.path, { readOnly: true });
  const through = (
    db.prepare("SELECT through_at FROM intervals").get() as {
      through_at: number;
    }
  ).through_at;
  const rows = db
    .prepare("SELECT observed_at FROM signal_rows")
    .all() as Array<{ observed_at: number }>;
  db.close();
  assert.equal(rows.length, 1);
  for (const row of rows) assert.ok(row.observed_at <= through);
  const reopened = new CoverageRecorder({
    store: new CoverageStore(b.path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    now: () => b.clock.now(),
  });
  const after = ok(reopened.exportPage({ ear: "g" }));
  const closed = after.rows.find((x) => x.kind === "interval")!;
  assert.equal(closed.close_reason, "daemon_restart");
  assert.equal((closed.signals as Row).novel, 1);
  assert.equal(
    refusal(
      reopened.signalsPage({
        ear: "g",
        subject: "ops:a",
        after: String(before.next),
      }),
    ),
    "cursor_generation_changed",
  );
  reopened.close();
});

test("#167: after a move-aside, the fresh history's boot 1 refuses a cursor from the moved file's boot 1 (cursor_generation_changed); it never reads on in the new window", () => {
  // The history that will be moved aside: boot 1, one window read once, one export view.
  const a = rig({ bounds: { pageRows: 1 } });
  a.client.start();
  a.join(10);
  a.frame("a", 1);
  a.frame("a", 2);
  const old = ok(a.read("ops:a")).page as Row;
  assert.match(String(old.next), /^s1:[0-9a-f]{8}(?:\+[0-9a-f]{8}){3}:/u);
  const oldView = String(
    (ok(a.recorder.exportPage({ ear: "g" })).page as Row).next,
  );
  assert.match(oldView, /^v1:[0-9a-f]{8}(?:\+[0-9a-f]{8}){3}:1:/u);
  a.client.stop();
  a.recorder.close();
  // The next start can't read it: restore_failed, nothing written, no boot taken.
  const db = new DatabaseSync(a.path);
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('boot', 'x')").run();
  db.close();
  const failed = reopen(a.path, a.clock);
  assert.equal(failed.boot, 0);
  failed.close();
  // The runbook's move-aside: the main file and its sidecars together, the daemon stopped.
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${a.path}${suffix}`))
      renameSync(`${a.path}${suffix}`, `${a.path}.aside${suffix}`);
  }
  // The next start: a fresh history at boot 1, on the same host run (the host daemon did not
  // restart) and the same tune, so the same subject, interval id, key, run, conn and policy.
  const b = rig({ path: a.path, clock: a.clock, bounds: { pageRows: 1 } });
  b.client.start();
  b.join(10);
  b.frame("a", 1);
  b.frame("a", 2);
  b.frame("a", 3);
  assert.equal(b.recorder.boot, 1);
  // An export cursor names a view held in one start's memory: another start's tag names none,
  // before and after this start holds a view of the same number.
  assert.equal(
    refusal(b.recorder.exportPage({ ear: "g", cursor: oldView })),
    "view_expired",
  );
  const newView = ok(b.recorder.exportPage({ ear: "g" })).cut as Row;
  assert.equal(newView.view, "v1");
  assert.equal(
    refusal(b.recorder.exportPage({ ear: "g", cursor: oldView })),
    "view_expired",
  );
  // So does the same cursor as a build before #167 printed it (no start tag).
  assert.equal(
    refusal(
      b.recorder.exportPage({
        ear: "g",
        cursor: oldView.replace(/^v1:[0-9a-f]{8}(?:\+[0-9a-f]{8}){3}:/u, "v1:"),
      }),
    ),
    "view_expired",
  );
  assert.equal(
    refusal(b.read("ops:a", String(old.next))),
    "cursor_generation_changed",
  );
  // The same cursor as a build before #167 printed it (no start tag): another start too.
  assert.equal(
    refusal(
      b.read(
        "ops:a",
        String(old.next).replace(
          /^s1:[0-9a-f]{8}(?:\+[0-9a-f]{8}){3}:/u,
          "s1:",
        ),
      ),
    ),
    "cursor_generation_changed",
  );
  // Control: a cursor this start minted reads on.
  const mine = ok(b.read("ops:a")).page as Row;
  assert.equal(ok(b.read("ops:a", String(mine.next))).rows.length, 0);
  b.client.stop();
  b.recorder.close();
});

test("#167 (🪨 on #168): after a move-aside, an export cursor is refused even when this start's view of that number holds identical rows", () => {
  // The same frames at the same fake times, before and after the move: the new start's v1
  // holds byte-identical rows, so the view number and the rows' digest both repeat.
  const a = rig({ bounds: { pageRows: 1 } });
  a.client.start();
  a.join(10);
  a.frame("a", 1);
  a.frame("a", 2);
  const oldView = String(
    (ok(a.recorder.exportPage({ ear: "g" })).page as Row).next,
  );
  a.store.close(); // an abrupt end: the move-aside comes next, so nothing more is written
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${a.path}${suffix}`))
      renameSync(`${a.path}${suffix}`, `${a.path}.aside${suffix}`);
  }
  const b = rig({ path: a.path, bounds: { pageRows: 1 } });
  b.client.start();
  b.join(10);
  b.frame("a", 1);
  b.frame("a", 2);
  const fresh = ok(b.recorder.exportPage({ ear: "g" }));
  assert.equal((fresh.cut as Row).view, "v1");
  assert.equal(
    String((fresh.page as Row).next).split(":")[3],
    oldView.split(":")[3],
    "fixture: the same view number and the same rows' digest",
  );
  assert.equal(
    refusal(b.recorder.exportPage({ ear: "g", cursor: oldView })),
    "view_expired",
  );
  // Control: this start's own cursor reads on.
  ok(
    b.recorder.exportPage({
      ear: "g",
      cursor: String((fresh.page as Row).next),
    }),
  );
  b.client.stop();
  b.recorder.close();
});

test("#167 (🩸 on #168): the start tag is 128 bits; a cursor whose tag differs from this start's only in its last byte is refused, and other shapes are malformed", () => {
  const r = rig({ bounds: { pageRows: 1 } });
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.frame("a", 2);
  const sig = String((ok(r.read("ops:a")).page as Row).next);
  const view = String(
    (ok(r.recorder.exportPage({ ear: "g" })).page as Row).next,
  );
  const sm = /^s1:([0-9a-f]{8}(?:\+[0-9a-f]{8}){3}):(.+)$/u.exec(sig);
  const vm = /^v1:([0-9a-f]{8}(?:\+[0-9a-f]{8}){3}):(.+)$/u.exec(view);
  assert.ok(sm !== null && vm !== null, `${sig} ${view}`);
  const tag = sm[1]!;
  assert.equal(vm[1], tag, "one tag per start, on both cursors");
  /** The tag with its last byte (two hex digits) changed. */
  const lastByte = (t: string) =>
    t.slice(0, -2) +
    ((Number.parseInt(t.slice(-2), 16) + 1) % 256)
      .toString(16)
      .padStart(2, "0");
  assert.equal(tag.replaceAll("+", "").length, 32, "16 bytes");
  assert.notEqual(lastByte(tag), tag);
  assert.equal(lastByte(tag).slice(0, -2), tag.slice(0, -2));
  // Controls: this start's own cursors read on.
  ok(r.read("ops:a", sig));
  ok(r.recorder.exportPage({ ear: "g", cursor: view }));
  assert.equal(
    refusal(r.read("ops:a", `s1:${lastByte(tag)}:${sm[2]}`)),
    "cursor_generation_changed",
  );
  assert.equal(
    refusal(
      r.recorder.exportPage({
        ear: "g",
        cursor: `v1:${lastByte(tag)}:${vm[2]}`,
      }),
    ),
    "view_expired",
  );
  // A tag of any other length, or not lowercase hex, is no cursor at all.
  for (const bad of [
    tag.slice(0, 8), // the 32-bit tag of 1d90869f's draft
    tag.slice(0, -1), // one hex digit short
    `${tag}0`, // one too many
    `${tag}+${tag.slice(0, 8)}`, // a fifth group
    tag.replaceAll("+", ""), // 32 hex digits, ungrouped
    tag.replaceAll("+", "-"),
    `A${tag.slice(1)}`, // not lowercase
    `${tag.slice(0, -1)}g`, // not hex
  ]) {
    assert.equal(
      refusal(r.read("ops:a", `s1:${bad}:${sm[2]}`)),
      "cursor_malformed",
      bad,
    );
    assert.equal(
      refusal(
        r.recorder.exportPage({ ear: "g", cursor: `v1:${bad}:${vm[2]}` }),
      ),
      "cursor_malformed",
      bad,
    );
  }
  r.client.stop();
  r.recorder.close();
});

test("#167: a start tag passes the CLI's identity pass in every cursor, even all digits or all f beside the widest numbers", () => {
  for (const fill of [0x00, 0x99, 0xff, 0x12]) {
    const tag = startTag(new Uint8Array(16).fill(fill));
    assert.match(tag, /^[0-9a-f]{8}(?:\+[0-9a-f]{8}){3}$/u);
    for (const cursor of [
      `s999999999:${tag}:999999999:999999999999999:ffffffffffff`,
      `v999999999:${tag}:999999999:ffffffffffff`,
    ])
      assert.equal(identityShape(cursor), null, cursor);
  }
  assert.throws(() => startTag(new Uint8Array(4)), RangeError);
});

test("eligibility change mid-window: tune A→B→A (policy_changed) and a rebound subject each close the window, and nothing carries", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.retune({ g: ["ops:b"] });
  r.frame("a", 2); // untuned for this ear now: not this ear's arrival
  r.retune({ g: ["ops:a"] });
  r.health();
  r.frame("a", 1);
  r.frame("a", 2);
  let [w1, w2] = r.windows("ops:a");
  assert.equal(w1!.close_reason, "policy_changed");
  assert.equal(w1!.novel, 1);
  assert.equal(w2!.novel, 1, "item 2 was never this ear's before");
  assert.equal(w2!.repeats, 1, "item 1 is known: dedup is per subject");
  const novelAt = r.clock.now();
  assert.equal(w2!.last_novel_at, iso(novelAt));
  // Another station key on the same subject: subject_rebound, and the old signer's
  // identities give the new one no standing.
  r.frame("a", 3, { key: KEY2 });
  r.health();
  r.frame("a", 1, { key: KEY2 });
  r.frame("a", 3, { key: KEY2 });
  const all = r.windows("ops:a");
  [w1, w2] = all;
  assert.equal(all.length, 3);
  assert.equal(all[1]!.close_reason, "subject_rebound");
  assert.equal(all[1]!.novel, 1, "nothing after the rebound");
  assert.equal(all[2]!.novel, 1, "item 1 under the new key is novel");
  assert.equal(all[2]!.repeats, 1, "item 3, the rebound's own, seen then");
});

test("persistence failure means unknown: RAISE(ABORT) on the cursor table → durability_failed; through stays at the last good write; nothing opens until a write works; then recovery and an immediate reopen keep the counters", () => {
  const r = rig({ signalBounds: { logPerSubject: 2, dedupPerSubject: 4 } });
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.frame("a", 2);
  r.frame("a", 3); // the ring keeps 2: one row dropped
  r.recorder.checkpoint();
  const fileThrough = () => {
    const db = new DatabaseSync(r.path, { readOnly: true });
    const v = (
      db.prepare("SELECT through_at FROM intervals ORDER BY id").get() as {
        through_at: number;
      }
    ).through_at;
    db.close();
    return v;
  };
  const good = fileThrough();
  const side = new DatabaseSync(r.path);
  side.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON signal_rows BEGIN SELECT RAISE(ABORT, 'refused'); END;",
  );
  r.frame("a", 4);
  r.recorder.checkpoint();
  assert.equal(fileThrough(), good, "the failed write carried no through");
  const failed = r.page();
  assert.equal((failed.source as Row).durable, false);
  assert.equal(r.signals("ops:a")!.state, "unknown");
  assert.equal(r.signals("ops:a")!.unknown_reason, "durability_failed");
  r.frame("a", 5);
  r.frame("a", 6);
  r.frame("a", 7); // over the dedup bound while failing
  assert.equal(
    r.windows("ops:a").filter((w) => w.istate === "open").length,
    0,
    "nothing opens while writes fail",
  );
  side.exec("DROP TRIGGER refuse;");
  side.close();
  r.recorder.checkpoint(); // the recovering write
  r.health();
  const back = r.windows("ops:a");
  assert.equal(back.at(-1)!.istate, "open");
  assert.equal(back.at(-1)!.state, "unknown", "the overrun's horizon holds");
  const head = (r.page().signals as Row & { accounting: Row }).accounting;
  // An immediate reopen after the recovery: the reader sees what it saw.
  r.store.close();
  const again = new CoverageRecorder({
    store: new CoverageStore(r.path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    signalBounds: { logPerSubject: 2, dedupPerSubject: 4 },
    now: () => r.clock.now(),
  });
  const doc = ok(again.exportPage({ ear: "g" }));
  const acc = (doc.signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.durability_failed, head.durability_failed);
  assert.equal(acc.log_dropped, head.log_dropped);
  assert.equal(acc.dedup_overrun, head.dedup_overrun);
  assert.ok(Number(acc.log_dropped) >= 1);
  assert.ok(Number(acc.dedup_overrun) >= 1);
  const first = doc.rows.find((x) => x.kind === "interval")!;
  assert.equal(first.close_reason, "durability_failed");
  assert.equal((first.signals as Row).novel, 4, "memory written back whole");
  again.close();
});

test("cursor_overrun: a since older than the ring's tail is refused, never a short list; paging, head and tail, and an empty page", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 10; i++) r.frame("a", i);
  const early = ok(r.read("ops:a"));
  assert.equal((early.rows as Row[]).length, 10);
  const earlyNext = String((early.page as Row).next);
  for (let i = 11; i <= 300; i++) r.frame("a", i);
  assert.equal(refusal(r.read("ops:a", earlyNext)), "cursor_overrun");
  assert.equal(refusal(r.read("ops:a")), "cursor_overrun");
  // `since` is the reader's own: the ring holds 45..300, so 44 reads and 43 does not.
  const fromTail = ok(r.read("ops:a", earlyNext.replace(/:10:/u, ":44:")));
  assert.equal((fromTail.rows as Row[])[0]!.adm_seq, 45);
  assert.deepEqual(fromTail.ring, { tail: 45, head: 300 });
  assert.equal(
    refusal(r.read("ops:a", earlyNext.replace(/:10:/u, ":43:"))),
    "cursor_overrun",
  );
  const acc = (r.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.cursor_overrun, 3);
  assert.equal(acc.log_dropped, 44);
});

test("cursor pages: bounded pages, since exactly, head and tail, an empty page is an answer and a closed window still reads to its end", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 200; i++) r.frame("a", i);
  const p1 = ok(r.read("ops:a"));
  assert.equal((p1.rows as Row[]).length, 128);
  assert.deepEqual(p1.ring, { tail: 1, head: 200 });
  assert.equal(p1.after, 0);
  assert.equal((p1.page as Row).more, true);
  const rows1 = p1.rows as Row[];
  assert.equal(rows1[0]!.adm_seq, 1);
  assert.deepEqual(Object.keys(rows1[0]!).sort(), [
    "adm_seq",
    "epoch",
    "expired",
    "late",
    "local_expiry_at",
    "observed_at",
    "origin",
    "rec_seq",
    "seq",
  ]);
  const p2 = ok(r.read("ops:a", String((p1.page as Row).next)));
  assert.equal((p2.rows as Row[]).length, 72);
  assert.equal((p2.rows as Row[])[0]!.adm_seq, 129);
  assert.equal((p2.page as Row).more, false);
  const tail = String((p2.page as Row).next);
  const empty = ok(r.read("ops:a", tail));
  assert.deepEqual(empty.rows, []);
  assert.equal((empty.page as Row).more, false);
  assert.equal((empty.page as Row).next, tail, "the same place: nothing newer");
  r.frame("a", 201);
  const one = ok(r.read("ops:a", tail));
  assert.equal((one.rows as Row[]).length, 1);
  // The window closes: its cursor still reads its own rows, and never the next window's.
  r.frame("a", 202);
  r.reconnect(400);
  r.frame("a", 203);
  const closed = ok(r.read("ops:a", tail));
  assert.equal((closed.window as Row).state, "closed");
  assert.deepEqual(
    (closed.rows as Row[]).map((x) => x.seq),
    ["201", "202"],
  );
  const fresh = ok(r.read("ops:a"));
  assert.notEqual((fresh.window as Row).id, (closed.window as Row).id);
  assert.deepEqual(
    (fresh.rows as Row[]).map((x) => x.seq),
    ["203"],
  );
  // Refusals: each by name.
  assert.equal(refusal(r.read("ops:a", "nonsense")), "cursor_malformed");
  assert.equal(refusal(r.read("ops:zz")), "unknown_subject");
  assert.equal(
    refusal(r.read("ops:a", tail.replace(/[0-9a-f]{12}$/u, "000000000000"))),
    "cursor_mismatch",
  );
  r.reconnect(800);
  r.client.stop();
  assert.equal(refusal(r.read("ops:a")), "no_open_window");
});

test("no payload byte reaches the store: markers in every payload field are in no byte of coverage.db, its -wal and -shm, or either export; the station name is (control)", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  const markers = {
    text: "zqbodytextmarker",
    purpose: "zqpurposemarker",
    state_key: "zqstatekeymarker",
    lineage: "zqlineagemarker",
    body_ref: "zqbodyrefmarker",
    principal: "zqprincipalmarker",
    idem: "zqidemmarker",
  };
  r.frame("a", 1, {
    patch: (x) => {
      (x.body as Row).text = markers.text;
      x.purpose = markers.purpose;
      x.state_key = markers.state_key;
      x.lineage = { root: markers.lineage, parent: markers.lineage };
      x.body_ref = {
        url: `https://h/${markers.body_ref}`,
        sha256: "00",
        size: 1,
      };
      (x.station as Row).principal = markers.principal;
      x.idem = `canticle:${markers.idem}`;
    },
  });
  r.frame("a", 2, {
    ttl: -1,
    patch: (x) => ((x.body as Row).text = markers.text),
  });
  r.recorder.checkpoint();
  const texts = [JSON.stringify(r.page()), JSON.stringify(ok(r.read("ops:a")))];
  const files = [r.path, `${r.path}-wal`, `${r.path}-shm`].filter((p) =>
    existsSync(p),
  );
  assert.ok(files.length >= 2, "the db and its WAL are on disk");
  const bytes = files.map((p) => readFileSync(p));
  for (const marker of Object.values(markers)) {
    for (const b of bytes) assert.equal(b.indexOf(marker), -1, marker);
    for (const t of texts) assert.equal(t.indexOf(marker), -1, marker);
  }
  assert.ok(
    bytes.some((b) => b.indexOf("ops") !== -1),
    "the scan finds the station name",
  );
  assert.ok(texts[0]!.includes('"ops:a"'));
  // The key stays bound through the subject: no signal table holds it.
  const db = new DatabaseSync(r.path, { readOnly: true });
  for (const t of [
    "signal_rows",
    "signal_windows",
    "signal_dedup",
    "signal_subjects",
  ]) {
    const dump = JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all());
    assert.equal(dump.includes(KEY), false, t);
  }
  db.close();
});

test("off by default: with signals unset the export is coverage-export/0, byte-identical to main's (fdda462), and coverage.db has no signal table", () => {
  const fixture = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        "fixtures/canticle/coverage-export-0.fdda462.json",
      ),
      "utf8",
    ),
  ) as string[];
  const { pages, path } = runScenario();
  assert.equal(pages.length, fixture.length);
  pages.forEach((p, i) => assert.equal(p, fixture[i], `page ${i}`));
  const db = new DatabaseSync(path, { readOnly: true });
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
  db.close();
  assert.deepEqual(tables.sort(), ["intervals", "meta", "subjects"]);
  // And the config: unset is off, and signals needs coverage on.
  const base = {
    botUserId: "1",
    ears: { gloss: { channels: { "2": "room" } } },
    canticle: {
      enabled: true,
      source: "host-daemon",
      tune: { gloss: ["*:x"] },
    },
  };
  assert.deepEqual(
    parseConfig({
      ...base,
      canticle: { ...base.canticle, coverage: { enabled: true } },
    }).canticle!.coverage,
    { enabled: true },
  );
  assert.deepEqual(
    parseConfig({
      ...base,
      canticle: {
        ...base.canticle,
        coverage: { enabled: true, signals: true },
      },
    }).canticle!.coverage,
    { enabled: true, signals: true },
  );
  assert.throws(
    () =>
      parseConfig({
        ...base,
        canticle: { ...base.canticle, coverage: { signals: true } },
      }),
    /signals needs canticle.coverage.enabled/u,
  );
  assert.throws(
    () =>
      parseConfig({
        ...base,
        canticle: {
          ...base.canticle,
          coverage: { enabled: true, signals: "yes" },
        },
      }),
    /coverage.signals must be true or false/u,
  );
});

test("no quiet anywhere, /1 too: every page and cursor page is in evidence/unknown, and a doc saying quiet is refused", () => {
  const { pages } = runScenario({ signals: true });
  for (const p of pages) {
    const doc = JSON.parse(p) as Doc;
    assert.equal(doc.kind, COVERAGE_EXPORT_KIND_SIGNALS);
    assert.equal(offVocabulary(doc), null);
    assert.equal(/quiet/iu.test(p), false);
  }
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  const cursorPage = JSON.stringify(ok(r.read("ops:a")));
  assert.equal(/quiet/iu.test(cursorPage), false);
  assert.equal(offVocabulary(JSON.parse(cursorPage)), null);
  const bad = JSON.parse(pages[0]!) as Doc;
  (bad.rows.find((x) => x.kind === "subject")!.signals as Row).state = "quiet";
  assert.notEqual(offVocabulary(bad), null);
  assert.notEqual(
    offVocabulary({ kind: "coverage-signals/1", signals: { state: "quiet" } }),
    null,
  );
});

// ---- 🌫's pins (7251324300)

test("pin 1, the boundary (🌫 3 on #165): a newcomer refused by a full tuned share is counted, never omitted, but its step certifies nothing, so it is no window's; no row is past through, after a restart too", () => {
  const r = rig({ signalBounds: { dedupPerSubject: 8_192 } });
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 4_096; i++) r.frame("a", i);
  assert.equal(r.signals("ops:a")!.novel, 4_096);
  r.frame("a", 4_097); // the live set is full of ops:a: refused, and its stream breaks
  const [w] = r.windows("ops:a");
  assert.equal(w!.close_reason, "live_overflow");
  assert.equal(w!.novel, 4_096, "the window ends at its last certified step");
  const acc = (r.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.unattributed, 1, "the refused newcomer is counted");
  assert.equal(acc.identities, 4_097, "and held, so a later copy is a repeat");
  r.client.stop();
  r.recorder.close();
  assert.equal(rowsPastThrough(r.path), 0);
  const again = reopen(r.path, r.clock, { dedupPerSubject: 8_192 });
  const doc = ok(again.exportPage({ ear: "g" }));
  const i = doc.rows.find((x) => x.kind === "interval")!;
  const sig = i.signals as Row;
  assert.equal(sig.novel, 4_096);
  assert.ok(
    String(sig.last_novel_at) <= String(i.through),
    "never past through",
  );
  again.close();
});

test("pin 1, the boundary: an item evicted after its admission stays counted; the giver's stream breaks, the newcomer's window goes on", () => {
  const r = rig({
    tune: { g: ["ops:a", "ops:b"] },
    signalBounds: { dedupPerSubject: 8_192 },
  });
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 4_095; i++) r.frame("b", i);
  r.frame("a", 1);
  r.frame("a", 2); // the set is full: b's oldest goes, and b breaks
  const [b] = r.windows("ops:b");
  assert.equal(b!.close_reason, "live_overflow");
  assert.equal(b!.novel, 4_095, "the evicted item was counted when it came");
  const a = r.signals("ops:a")!;
  assert.equal(a.state, "evidence");
  assert.equal(a.novel, 2);
});

test("pin 2, expired on arrival: an observed arrival, never freshness", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1, { ttl: -1 });
  let s = r.signals("ops:a")!;
  assert.equal(s.state, "evidence");
  assert.equal(s.expired_on_arrival, 1);
  assert.equal(s.novel, 0);
  assert.equal(s.last_novel_at, null, "an expired arrival is never fresh");
  // The same identity live again within its horizon: a repeat, never fresh either.
  r.frame("a", 1);
  s = r.signals("ops:a")!;
  assert.equal(s.repeats, 1);
  assert.equal(s.last_novel_at, null);
  const rows = ok(r.read("ops:a")).rows as Row[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.expired, true);
});

test("pin 2, a missing or invalid local_expiry_at is not an observation: never counted as expired, and the window can't account for it", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1, { ttl: -1 });
  r.frame("a", 2, {
    patch: (x) => delete (x.times as Row).local_expiry_at,
  });
  const s = r.signals("ops:a")!;
  assert.equal(s.expired_on_arrival, 1, "not counted as an expired arrival");
  assert.equal(s.state, "unknown");
  assert.equal(s.unknown_reason, "arrival_unaccounted");
  const r2 = rig();
  r2.client.start();
  r2.join(10);
  r2.frame("a", 1, {
    patch: (x) => ((x.times as Row).local_expiry_at = "soon"),
  });
  assert.equal(r2.signals("ops:a")!.unknown_reason, "arrival_unaccounted");
  const acc = (r2.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.unaccounted, 1);
});

test("pin 2, the ear's own tune and the bound signer: an expired arrival counts only for the ear tuning it, and one under another key leaves the window unknown", () => {
  const r = rig({ tune: { g: ["ops:a"], h: ["ops:b"] } });
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.frame("a", 2, { ttl: -1 });
  assert.equal(r.signals("ops:a", "g")!.expired_on_arrival, 1);
  assert.equal(r.signals("ops:a", "h"), undefined, "h doesn't tune it");
  // Another key's expired item is never admitted, so it binds nothing: it can't be counted.
  r.frame("a", 3, { ttl: -1, key: KEY2 });
  const s = r.signals("ops:a", "g")!;
  assert.equal(s.state, "unknown");
  assert.equal(s.unknown_reason, "key_unbound");
  assert.equal(s.expired_on_arrival, 1);
});

test("pin 3, seeding: unseen snapshot → live, unseen resurfaced → live, known live → reconnect snapshot; seeds never backfill a window", () => {
  const r = rig();
  r.client.start();
  r.join(10, [frameFields(1_790_000_000_000, "ops", "a", 1)]);
  let [w1] = r.windows("ops:a");
  assert.equal(w1!.seeded, 0, "a bootstrap seed is not the new window's");
  r.frame("a", 1);
  [w1] = r.windows("ops:a");
  assert.equal(w1!.novel, 0, "a seeded identity live is a repeat");
  assert.equal(w1!.repeats, 1);
  assert.equal(w1!.last_novel_at, null);
  r.frame("a", 2, { dedup: "resurfaced" });
  r.frame("a", 2);
  [w1] = r.windows("ops:a");
  assert.equal(w1!.seeded, 1, "a resurfaced copy seeds");
  assert.equal(w1!.repeats, 2);
  assert.equal(w1!.novel, 0);
  r.frame("a", 3);
  r.reconnect(40, [frameFields(r.clock.now(), "ops", "a", 3)]);
  const [, w2] = r.windows("ops:a");
  assert.equal(w2!.seeded, 0);
  assert.equal(
    w2!.repeats,
    0,
    "the snapshot is the baseline, not the window's",
  );
  assert.equal(w2!.novel, 0);
  r.frame("a", 3);
  assert.equal(r.windows("ops:a")[1]!.repeats, 1);
  const acc = (r.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.unattributed, 2, "two snapshot copies, at two baselines");
});

test("pin 5, a bounded claim: within the horizon a replay is a repeat; past it the identity is forgotten and counts again (no exactly-once claim)", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1, { ttl: 1_000 });
  r.clock.advance(500);
  r.frame("a", 1, { ttl: 1_000 });
  r.clock.advance(1_000 + 5_000 + 10);
  r.frame("a", 1, { ttl: 1_000 });
  const s = r.signals("ops:a")!;
  assert.equal(s.repeats, 1);
  assert.equal(s.novel, 2, "forgotten past local expiry + 5 s");
  const head = r.page().signals as Row & { bounds: Row };
  assert.equal(head.bounds.tombstone_s, 5);
});

test("pin 5, overrun recovery: freeing a full set doesn't restore the window; a new interval does only once the forgotten identities' horizon has passed", () => {
  const r = rig({ signalBounds: { dedupPerSubject: 2 } });
  r.client.start();
  r.join(10);
  r.frame("a", 1, { ttl: 1_000 });
  r.frame("a", 2, { ttl: 1_000 });
  r.frame("a", 3, { ttl: 1_000 }); // not held: the window can't vouch for it again
  assert.equal(r.signals("ops:a")!.unknown_reason, "dedup_overrun");
  r.clock.advance(6_100); // every tombstone is gone, so the set has room
  r.frame("a", 4, { ttl: 60_000 });
  assert.equal(r.signals("ops:a")!.unknown_reason, "dedup_overrun");
  r.reconnect(40); // the backoff took past item 3's horizon too
  assert.equal(r.signals("ops:a")!.state, "evidence");
  // A control: an overrun whose horizon is still ahead holds into the next window.
  const q = rig({ signalBounds: { dedupPerSubject: 2 } });
  q.client.start();
  q.join(10);
  q.frame("a", 1);
  q.frame("a", 2);
  q.frame("a", 3, { ttl: 600_000 });
  q.reconnect(40);
  assert.equal(q.signals("ops:a")!.state, "unknown");
  assert.equal(q.signals("ops:a")!.unknown_reason, "dedup_overrun");
});

test("pin 5, seq without precision loss: 2^53 and 2^53+1 are two identities, in order; 2^64-1 too; 007 and 7 are one", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", "9007199254740993");
  r.frame("a", "9007199254740992");
  r.frame("a", "18446744073709551615");
  r.frame("a", "18446744073709551614");
  r.frame("a", "007");
  r.frame("a", 7);
  const s = r.signals("ops:a")!;
  assert.equal(s.novel, 5);
  assert.equal(s.repeats, 1, "007 and 7 are one seq");
  assert.equal(s.late, 3);
});

test("pin 5, late within an epoch: a new epoch starting low is not late; an older epoch's item is", () => {
  const q = rig();
  q.client.start();
  q.join(10);
  q.frame("a", 5, { epoch: 7 });
  q.frame("a", 1, { epoch: 8 }); // a new epoch starts low: not late
  q.frame("a", 2, { epoch: 8 });
  q.frame("a", 6, { epoch: 7 }); // an older epoch: late
  q.frame("a", 1, { epoch: 9 });
  const s = q.signals("ops:a")!;
  assert.equal(s.novel, 5);
  assert.equal(s.late, 1);
});

test("pin 6, a cursor is bound to its subject, key, boot and window: another ear or subject refuses it, and a rebound closes its window, which never takes the new key's items", () => {
  const r = rig({ tune: { g: ["ops:a", "ops:b"], h: ["ops:a"] } });
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.frame("b", 1);
  const t = String((ok(r.read("ops:a")).page as Row).next);
  assert.equal(refusal(r.read("ops:b", t)), "cursor_mismatch");
  assert.equal(refusal(r.read("ops:a", t, "h")), "cursor_mismatch");
  assert.equal(refusal(r.read("ops:a", t, "nobody")), "unknown_ear");
  ok(r.read("ops:a", t));
  r.frame("a", 2, { key: KEY2 });
  const after = ok(r.read("ops:a", t));
  assert.equal((after.window as Row).state, "closed");
  assert.equal((after.window as Row).close_reason, "subject_rebound");
  assert.deepEqual(
    after.rows,
    [],
    "the rebound's item is not the old window's",
  );
});

test("pin 8, /1 is its own kind: a /0 reader refuses it and prints nothing; the /1 reader prints it; with the additions taken out, /1 is /0 byte for byte", async () => {
  const { pages: on } = runScenario({ signals: true });
  const fixture = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        "fixtures/canticle/coverage-export-0.fdda462.json",
      ),
      "utf8",
    ),
  ) as string[];
  assert.equal(on.length, fixture.length);
  on.forEach((p, i) => {
    const one = JSON.parse(p) as Doc;
    const zero = JSON.parse(fixture[i]!) as Doc;
    // The additions, by name; and the two head words /1 changes. Nothing else differs, and
    // nothing nondeterministic needs normalizing (fake time, pinned jitter). The view's
    // digest is a hash of its rows, which carry the additions, so it and the next cursor
    // differ by construction.
    assert.equal(one.kind, "coverage-export/1");
    assert.equal(one.signal_accounting, "cursor/1");
    const strip = {
      ...one,
      kind: zero.kind,
      signal_accounting: zero.signal_accounting,
      signals: undefined,
      rows: one.rows.map(({ signals: _s, ...rest }) => rest),
      cut: { ...(one.cut as Row), digest: (zero.cut as Row).digest },
      page: {
        ...(one.page as Row),
        ...((zero.page as Row).next ? { next: (zero.page as Row).next } : {}),
      },
    };
    assert.equal(JSON.stringify(JSON.parse(JSON.stringify(strip))), fixture[i]);
  });
  const io = (text: string) => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        stdout: { write: (t: string) => out.push(t) },
        stderr: { write: (t: string) => err.push(t) },
        env: {},
        request: async (_m: CliRequest) => ({ ok: true, text }),
      },
    };
  };
  const zeroReader = io(on[0]!);
  assert.equal(
    await runCoverageExport(["--ear", "g"], zeroReader.io, [
      COVERAGE_EXPORT_KIND,
    ]),
    1,
  );
  assert.deepEqual(zeroReader.out, []);
  assert.match(zeroReader.err.join(""), /not coverage-export\/0/u);
  const oneReader = io(on[0]!);
  assert.equal(await runCoverageExport(["--ear", "g"], oneReader.io), 0);
  assert.equal(
    (JSON.parse(oneReader.out.join("")) as Doc).kind,
    "coverage-export/1",
  );
  // The cursor reader: one page, its kind checked, the identity pass applied.
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  const cursorText = JSON.stringify(ok(r.read("ops:a")));
  const reader = io(cursorText);
  assert.equal(
    await runCoverageSignals(["--ear", "g", "--subject", "ops:a"], reader.io),
    0,
  );
  assert.equal(
    (JSON.parse(reader.out.join("")) as Row).kind,
    "coverage-signals/1",
  );
  const wrong = io(on[0]!);
  assert.equal(
    await runCoverageSignals(["--ear", "g", "--subject", "ops:a"], wrong.io),
    1,
  );
  assert.deepEqual(wrong.out, []);
});

test("pin 4, order in the opening step: a live arrival in the step that opens a window is that window's, at its from", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.retune({ g: ["ops:b"] });
  r.retune({ g: ["ops:a"] });
  // No record between: this frame's step is the one that opens the new window.
  r.frame("a", 2);
  const [w1, w2] = r.windows("ops:a");
  assert.equal(w1!.novel, 1);
  assert.equal(w2!.novel, 1, "item 2 opened the window and is its own");
  const interval = r
    .page()
    .rows.filter((x) => x.kind === "interval")
    .at(-1)!;
  assert.equal(w2!.last_novel_at, interval.from, "at the window's from");
  assert.equal(
    (r.page().signals as Row & { accounting: Row }).accounting.unattributed,
    0,
  );
});

/** 🪨 on #165: join, a valid frame, A→B→A; the next frame's step is the one that opens the window. */
function openingStep(patch: Parameters<ReturnType<typeof rig>["frame"]>[2]) {
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.retune({ g: ["ops:b"] });
  r.retune({ g: ["ops:a"] });
  r.frame("a", 2, patch);
  const ws = r.windows("ops:a");
  assert.equal(ws.length, 2, "the frame's step opened the second window");
  const acc = (r.page().signals as Row & { accounting: Row }).accounting;
  return { r, w: ws[1]!, acc };
}

test("🪨 on #165, invalid expiry in the opening step: the window it opens is unknown (arrival_unaccounted), never evidence, and the arrival is not lost before it", () => {
  const { r, w, acc } = openingStep({
    patch: (x) => ((x.times as Row).local_expiry_at = "soon"),
  });
  assert.equal(w.state, "unknown");
  assert.equal(w.unknown_reason, "arrival_unaccounted");
  assert.equal(r.signals("ops:a")!.state, "unknown");
  assert.equal(acc.unaccounted, 1);
  assert.equal(acc.unattributed, 0, "the new window's, not before it");
});

test("🪨 on #165, a wrong key in the opening step: an expired item under another key binds nothing, and the window it opens is unknown (key_unbound)", () => {
  const { r, w, acc } = openingStep({ ttl: -1, key: KEY2 });
  assert.equal(w.state, "unknown");
  assert.equal(w.unknown_reason, "key_unbound");
  assert.equal(r.signals("ops:a")!.state, "unknown");
  assert.equal(acc.key_unbound, 1);
  assert.equal(acc.unattributed, 0);
});

test("🪨 on #165, the control: a valid arrival in the opening step is that window's, and it reads evidence", () => {
  const { w, acc } = openingStep({});
  assert.equal(w.state, "evidence");
  assert.equal(w.novel, 1);
  assert.equal(acc.unattributed, 0);
});

test("🪨 1 on #165, before a same-step break: an arrival tallied just before its own stream's break, in the step after the window opened, is no window's; every stored row is within through, after a restart too", () => {
  const r = rig({ signalBounds: { dedupPerSubject: 8_192 } });
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 4_096; i++) r.frame("a", i);
  // Close and reopen right before it: the window opens on a step at T, the arrival and its
  // break come in the next step, at T + 10.
  r.retune({ g: ["ops:b"] });
  r.retune({ g: ["ops:a"] });
  r.health();
  const ws = r.windows("ops:a");
  assert.equal(ws.length, 2);
  assert.equal(ws[1]!.istate, "open");
  r.frame("a", 4_097);
  const w2 = r.windows("ops:a")[1]!;
  assert.equal(w2.close_reason, "live_overflow");
  assert.equal(w2.novel, 0);
  assert.equal(w2.last_novel_at, null);
  r.recorder.checkpoint();
  assert.equal(rowsPastThrough(r.path), 0, "nothing stored past its through");
  r.store.close();
  const again = reopen(r.path, r.clock, { dedupPerSubject: 8_192 });
  for (const x of ok(again.exportPage({ ear: "g" })).rows) {
    if (x.kind !== "interval") continue;
    const sig = x.signals as Row;
    if (sig.last_novel_at !== null)
      assert.ok(String(sig.last_novel_at) <= String(x.through));
  }
  assert.equal(rowsPastThrough(r.path), 0);
  again.close();
});

test("🌫 1 on #165, a retention trim writes through with its signals: a trim on export can't make through durable past an arrival whose row and count aren't in the same write", () => {
  const r = rig({ bounds: { retentionMs: 1_000 } });
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  r.recorder.checkpoint();
  r.clock.advance(1_500);
  r.health();
  r.frame("a", 2);
  const atTwo = r.clock.now();
  // An export before the next checkpoint: its retention pass trims the open interval's start.
  const before = r.page();
  assert.equal(
    before.rows.find((x) => x.kind === "interval")!.from_trimmed as boolean,
    true,
  );
  r.store.close(); // an abrupt end
  const db = new DatabaseSync(r.path, { readOnly: true });
  const through = (
    db.prepare("SELECT through_at FROM intervals").get() as {
      through_at: number;
    }
  ).through_at;
  db.close();
  assert.equal(rowsPastThrough(r.path), 0);
  const again = reopen(r.path, r.clock);
  const win = ok(again.exportPage({ ear: "g" })).rows.find(
    (x) => x.kind === "interval",
  )!;
  // Whatever through the file holds, the count is the count of what it covers.
  assert.equal(
    (win.signals as Row).novel,
    through >= atTwo ? 2 : 1,
    "the count agrees with the durable through",
  );
  assert.equal(
    through >= atTwo,
    true,
    "the trim did write through past item 2",
  );
  again.close();
});

test("🌫 2 on #165, the opening-step hold through three real frames across a key rebound: an expired item under the old key, or one with no local expiry, in the step that opens the new window, makes it unknown; a valid expired one is evidence", () => {
  const arm = (third: Parameters<ReturnType<typeof rig>["frame"]>[2]) => {
    const r = rig();
    r.client.start();
    r.join(10);
    r.frame("a", 1); // key A binds
    r.frame("a", 2, { key: KEY2 }); // key B: subject_rebound closes A's window
    r.frame("a", 3, third); // its step opens the new window
    const ws = r.windows("ops:a");
    assert.equal(ws.length, 2);
    assert.equal(ws[0]!.close_reason, "subject_rebound");
    return ws[1]!;
  };
  const oldKey = arm({ ttl: -1 });
  assert.equal(oldKey.state, "unknown");
  assert.equal(oldKey.unknown_reason, "key_unbound");
  const noExpiry = arm({
    key: KEY2,
    patch: (x) => delete (x.times as Row).local_expiry_at,
  });
  assert.equal(noExpiry.state, "unknown");
  assert.equal(noExpiry.unknown_reason, "arrival_unaccounted");
  const control = arm({ ttl: -1, key: KEY2 });
  assert.equal(control.state, "evidence");
  assert.equal(control.expired_on_arrival, 1);
});

test("🪨 2 on #165, a restart under tighter signal limits trims to them before anything is read or written, and the subject reads unknown (limits_reduced) until the forgotten identities' horizon", () => {
  const r = rig({ signalBounds: { dedupPerSubject: 4, logPerSubject: 4 } });
  r.client.start();
  r.join(10);
  for (let i = 1; i <= 4; i++) r.frame("a", i);
  r.client.stop();
  r.recorder.close();
  // The same file, at half the limits.
  const half = rig({
    path: r.path,
    clock: r.clock,
    signalBounds: { dedupPerSubject: 2, logPerSubject: 2 },
  });
  const acc = (half.page().signals as Row & { accounting: Row }).accounting;
  assert.equal(acc.identities, 2);
  assert.equal(acc.log_rows, 2);
  assert.ok(Number(acc.limits_reduced) >= 4, "2 identities and 2 rows let go");
  const db = new DatabaseSync(r.path, { readOnly: true });
  const count = (t: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  assert.equal(count("signal_dedup"), 2, "the file holds the limits too");
  assert.equal(count("signal_rows"), 2);
  db.close();
  half.client.start();
  half.join(10);
  assert.equal(half.signals("ops:a")!.state, "unknown");
  assert.equal(half.signals("ops:a")!.unknown_reason, "limits_reduced");
  // A byte limit too: under it after the restart, whatever it held before.
  const tiny = rig({
    path: r.path,
    clock: r.clock,
    signalBounds: { bytes: 100 },
  });
  const t = (tiny.page().signals as Row & { accounting: Row }).accounting;
  assert.ok(Number(t.bytes) <= 100, `bytes ${t.bytes}`);
});

test("pin 3, a discarded join snapshot seeds nothing: its entries count only when it is applied", () => {
  const r = rig();
  r.client.start();
  r.join(10);
  r.sockets.at(-1)!.hangUp();
  r.timers.advance(40_000);
  r.clock.advance(10);
  r.sockets.at(-1)!.emit("connect");
  r.send(rec("hello", 1, { join_snapshot: true }));
  r.send(rec("landing_state", 40, { mute: null, breaker: "closed" }));
  r.send(
    rec("snapshot", 40, {
      snap_seq: 1,
      entry: frameFields(r.clock.now(), "ops", "a", 9),
    }),
  );
  // A live record between snapshot entries: the snapshot is not what the daemon cut.
  r.send(rec("health", 41, { last_datagram_at: r.clock.now(), reasons: [] }));
  r.reconnect(60);
  r.frame("a", 9);
  const s = r.signals("ops:a")!;
  assert.equal(s.novel, 1, "never seeded by the discarded snapshot");
  assert.equal(s.repeats, 0);
});

test("daemon: coverage_signals is answered from the recorder when signals are on, and refused plainly when they are off", async () => {
  const off = harness();
  const cli = off.attach(undefined, { role: "cli" });
  await cli.send({
    type: "coverage_signals",
    id: 1,
    ear: "g",
    subject: "ops:a",
  });
  const refused = cli.connection.results().find((x) => x.id === 1)!;
  assert.equal(refused.ok, false);
  assert.match(refused.text, /signal accounting is not enabled/u);
  off.dispose();
  const r = rig();
  r.client.start();
  r.join(10);
  r.frame("a", 1);
  const on = harness(undefined, {
    canticleSignals: (request) => {
      const x = r.recorder.signalsPage(request);
      return x.ok
        ? { ok: true, text: JSON.stringify(x.doc) }
        : { ok: false, text: x.text };
    },
  });
  const c = on.attach(undefined, { role: "cli" });
  await c.send({ type: "coverage_signals", id: 2, ear: "g", subject: "ops:a" });
  const answer = c.connection.results().find((x) => x.id === 2)!;
  assert.equal(answer.ok, true);
  const doc = JSON.parse(answer.text) as Doc;
  assert.equal(doc.kind, "coverage-signals/1");
  assert.equal(doc.rows.length, 1);
  await c.send({
    type: "coverage_signals",
    id: 3,
    ear: "g",
    subject: "ops:a",
    after: "junk",
  });
  assert.match(
    c.connection.results().find((x) => x.id === 3)!.text,
    /cursor_malformed/u,
  );
  // A recorder with signals off refuses the cursor by name.
  const plain = rig({ signals: false });
  assert.equal(
    refusal(plain.recorder.signalsPage({ ear: "g", subject: "ops:a" })),
    "signals_off",
  );
  on.dispose();
});
