// frond-ear#162: two coverage-store failure windows, each with a real SQLite file in a temp
// directory and fake time, never a live daemon, its state directory or the host socket.
// 1. 🌫's repro (review 6101452597 on #161): the start's restore fails on a real SQLite
//    refusal (a scratch trigger on the boot-counter write), and a later checkpoint must not
//    replace the unread history with empty memory, nor write anything under boot 0.
// 2. 🌿's P3 (review 6101509106 on #161): a write after a checkpoint's bound pass fails and
//    the daemon dies before recovering. The per-subject drop mark and the aggregate counters
//    on disk must agree.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  type CoverageBounds,
  type CoverageCondition,
  type CoverageStep,
  CoverageRecorder,
  CoverageStore,
} from "../src/canticle/coverage.ts";

type Row = Record<string, unknown>;
type Doc = Row & {
  rows: Row[];
  source: Row;
  accounting: Row & { breaks: Row };
};
const OWNER = "test-daemon";
const dbPath = () =>
  join(mkdtempSync(join(tmpdir(), "fe-cov162-")), "coverage.db");

/** Everything the file holds, as rows. */
function disk(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  const intervals = db
    .prepare("SELECT * FROM intervals ORDER BY id")
    .all() as Row[];
  const subjects = db
    .prepare("SELECT * FROM subjects ORDER BY id")
    .all() as Row[];
  const meta = Object.fromEntries(
    (
      db.prepare("SELECT k, v FROM meta ORDER BY k").all() as Array<{
        k: string;
        v: string;
      }>
    ).map((m) => [m.k, m.v]),
  );
  db.close();
  return {
    intervals,
    subjects,
    meta,
    boot: Number(meta.boot),
    counters: readCounters(meta.counters),
  };
}

/** The stored counters, or {} when they are missing or not JSON (a corrupt file). */
function readCounters(v: string | undefined): Record<string, number> {
  try {
    return (v === undefined ? {} : JSON.parse(v)) as Record<string, number>;
  } catch {
    return {};
  }
}

const page = (rec: CoverageRecorder, ear: string): Doc => {
  const r = rec.exportPage({ ear });
  if (!r.ok) throw new Error(r.text);
  return r.doc as Doc;
};
const intervalsOf = (doc: Doc) => doc.rows.filter((x) => x.kind === "interval");
const subjectsOf = (doc: Doc) => doc.rows.filter((x) => x.kind === "subject");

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

/** A log capture: every line the recorder logs, as the structured logger would get it. */
class Logged {
  readonly lines: Array<{ level: string; event: string; fields: object }> = [];
  log(level: string, event: string, fields: object = {}): void {
    this.lines.push({ level, event, fields });
  }
  of(event: string) {
    return this.lines.filter((l) => l.event === event);
  }
}

/** One recorder on `store`, fed ordered synthetic steps. Integer times: sizes repeat. */
function stepRig(
  bounds: Partial<CoverageBounds> = {},
  path = dbPath(),
  store: CoverageStore = new CoverageStore(path, OWNER),
  start = 1_790_000_000_000,
  logger?: Logged,
) {
  let at = start;
  let mono = 10_000;
  let seq = 0;
  const recorder = new CoverageRecorder({
    store,
    contract: "host-daemon/1",
    ears: ["g"],
    bounds,
    ...(logger ? { logger } : {}),
    now: () => at,
    monotonic: () => mono,
  });
  const step = (extra: Partial<CoverageStep> = {}) => {
    at += 1_000;
    mono += 1_000;
    recorder.step({
      seq: ++seq,
      at,
      mono,
      cause: "line",
      condition: OK,
      breaks: [],
      admissions: [],
      ...extra,
    });
  };
  const prime = (patterns = ["ops:a", "ops:b"]) => {
    step({ cause: "tune", tune: { g: patterns } });
    step({ progress: { recSeq: 1 }, baseline: true });
  };
  return { path, store, recorder, step, prime, at: () => at };
}

/** A real SQLite refusal of the restore's boot-counter write, on this scratch file only. */
const blockBoot = (path: string) => {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TRIGGER block_boot BEFORE INSERT ON meta WHEN NEW.k = 'boot' BEGIN SELECT RAISE(ABORT, 'injected boot write refusal'); END",
  );
  db.close();
};
const unblockBoot = (path: string) => {
  const db = new DatabaseSync(path);
  db.exec("DROP TRIGGER block_boot");
  db.close();
};

test("#162: a start whose restore fails writes nothing until a restore works, then keeps the stored history and continues the stored boot", () => {
  // History from two earlier starts: one interval at boot 1, closed at the second start.
  const path = dbPath();
  const first = stepRig({}, path);
  first.prime(["ops:a"]);
  first.recorder.checkpoint();
  first.store.close(); // an abrupt end
  const control = stepRig({}, path);
  assert.equal(
    control.recorder.boot,
    2,
    "control: a normal start reads boot 2",
  );
  assert.equal(control.recorder.durable, true);
  control.recorder.close();
  const stored = disk(path);
  assert.equal(stored.boot, 2);
  assert.equal(stored.intervals.length, 1);
  assert.equal(stored.intervals[0]!.reason, "daemon_restart");

  // The third start: its restore is refused by SQLite itself.
  blockBoot(path);
  const store = new CoverageStore(path, OWNER);
  const r = stepRig({}, path, store, 1_790_000_100_000);
  assert.equal(r.recorder.durable, false);
  // The source runs on while the file can't be read: a tune that adds a subject, a baseline.
  r.prime(["ops:a", "ops:b"]);
  r.step({ progress: { recSeq: 2 } });
  // Checkpoints (and a retried restore) while the refusal stands write nothing at all.
  r.recorder.checkpoint();
  r.recorder.checkpoint();
  assert.deepEqual(
    disk(path),
    stored,
    "nothing is written while the history is unread",
  );
  const failing = page(r.recorder, "g");
  assert.equal(failing.source.durable, false);
  assert.equal(failing.source.restored, false, "the export says why");
  for (const s of subjectsOf(failing)) {
    assert.equal(s.coverage, "unknown");
    assert.equal(s.unknown_reason, "restore_failed");
  }
  assert.equal(intervalsOf(failing).length, 0, "nothing opens, boot 0 or any");

  // The refusal clears: the next checkpoint restores first, and only then writes.
  unblockBoot(path);
  r.recorder.checkpoint();
  assert.equal(r.recorder.durable, true);
  assert.equal(r.recorder.boot, 3, "the boot continues from the store's");
  const recovered = disk(path);
  assert.equal(recovered.boot, 3);
  assert.deepEqual(
    recovered.intervals,
    stored.intervals,
    "the stored history survives, row for row",
  );
  const a = recovered.subjects.find((s) => s.stream === "a")!;
  const b = recovered.subjects.find((s) => s.stream === "b")!;
  assert.deepEqual(
    a,
    stored.subjects[0],
    "the stored subject is kept as it was",
  );
  assert.notEqual(b.id, a.id, "the subject tracked meanwhile has its own id");
  const doc = page(r.recorder, "g");
  assert.equal(doc.source.restored, true);
  assert.deepEqual(
    intervalsOf(doc).map((i) => (i.generation as Row).boot),
    [1],
  );
  // The next certified step opens, under the boot read from the store.
  r.step({ progress: { recSeq: 3 } });
  const opened = disk(path).intervals.filter((i) => i.closed_at === null);
  assert.equal(opened.length, 2);
  for (const i of opened) assert.equal(i.boot, 3);
  assert.ok(
    disk(path).intervals.every((i) => Number(i.boot) > 0),
    "never a row under boot 0",
  );
  r.recorder.close();
  const again = stepRig({}, path);
  assert.equal(again.recorder.boot, 4);
  assert.equal(intervalsOf(page(again.recorder, "g")).length, 3);
  again.recorder.close();
});

test("#162: a start whose restore never works writes nothing, through its clean stop too", () => {
  const path = dbPath();
  const first = stepRig({}, path);
  first.prime(["ops:a"]);
  first.recorder.close();
  const stored = disk(path);
  assert.equal(stored.intervals.length, 1);
  blockBoot(path);
  const r = stepRig({}, path);
  r.prime(["ops:a"]);
  r.recorder.checkpoint();
  r.recorder.close();
  assert.deepEqual(disk(path), stored);
});

/** The accounted bytes of two subject markers and their two freshly opened rows. */
function measured(): number {
  const p = stepRig();
  p.prime();
  const doc = page(p.recorder, "g");
  assert.equal(intervalsOf(doc).length, 2);
  p.recorder.close();
  return Number(doc.accounting.bytes);
}

/** Fails, when armed, any interval write that carries an open row: the checkpoint's own. */
class FailingOpenWrite extends CoverageStore {
  armed = false;
  override saveIntervals(
    rows: Parameters<CoverageStore["saveIntervals"]>[0],
  ): void {
    if (this.armed && rows.some((i) => i.closedAt === null))
      throw new Error("disk full");
    super.saveIntervals(rows);
  }
}

test("#162 (🌿's P3): the checkpoint's write fails after its bound pass, then an abrupt end: the drop mark and the aggregate counters on disk agree", () => {
  const cap = measured();
  const path = dbPath();
  const store = new FailingOpenWrite(path, OWNER);
  const r = stepRig({ bytes: cap }, path, store);
  r.prime();
  // rec_seq 100 grows both open rows past the cap: the next checkpoint's bound pass closes
  // the oldest open (limit_event) and drops it, then its own write of `through` fails.
  r.step({ progress: { recSeq: 100 } });
  store.armed = true;
  r.recorder.checkpoint();
  assert.equal(r.recorder.durable, false);
  store.close(); // the daemon dies before any checkpoint recovers
  const file = disk(path);
  const marks = file.subjects.reduce((n, s) => n + Number(s.dropped), 0);
  assert.equal(marks, 1, "the bound pass's drop mark is on disk");
  assert.equal(
    file.counters.dropped_intervals ?? 0,
    marks,
    "the aggregate agrees with the per-subject marks",
  );
  assert.equal(file.counters.break_limit_event ?? 0, 1);
  assert.equal(file.counters.closed_limit_event ?? 0, 1);
  // The next start reads them back as one account.
  const again = stepRig({ bytes: cap }, path);
  const doc = page(again.recorder, "g");
  assert.equal(
    doc.accounting.dropped_intervals,
    subjectsOf(doc).reduce((n, s) => n + Number(s.dropped_intervals), 0),
  );
  assert.equal(doc.accounting.breaks.limit_event, 1);
  again.recorder.close();
});

test("#162: a key admitted while the file was unread is bound after the restore, a rebound counted, the stored rows kept", () => {
  const path = dbPath();
  const first = stepRig({}, path);
  first.step({ cause: "tune", tune: { g: ["ops:a"] } });
  first.step({
    progress: { recSeq: 1 },
    baseline: true,
    admissions: [{ station: "ops", stream: "a", key: "k0" }],
  });
  first.recorder.close();
  const stored = disk(path);
  assert.equal(stored.subjects[0]!.key, "k0");
  blockBoot(path);
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  r.step({ cause: "tune", tune: { g: ["ops:a"] } });
  r.step({
    progress: { recSeq: 1 },
    baseline: true,
    admissions: [{ station: "ops", stream: "a", key: "k1" }],
  });
  unblockBoot(path);
  r.recorder.checkpoint();
  assert.equal(r.recorder.durable, true);
  const file = disk(path);
  // The row left open is closed at its stored `through` (daemon_restart), and kept.
  assert.deepEqual(
    file.intervals.map((i) => [
      i.id,
      i.boot,
      i.through_at,
      i.closed_at,
      i.reason,
    ]),
    stored.intervals.map((i) => [
      i.id,
      1,
      i.through_at,
      i.through_at,
      "daemon_restart",
    ]),
  );
  assert.equal(file.boot, 2);
  assert.equal(file.subjects.length, 1);
  assert.equal(file.subjects[0]!.id, stored.subjects[0]!.id);
  assert.equal(file.subjects[0]!.key, "k1");
  assert.equal(file.counters.break_subject_rebound, 1);
  r.recorder.close();
});

// ---- 🌿's review of #163 (6101577330): a corrupt stored account is a restore failure, and
// the parts of the restore that had no test.

/** Set one `meta` value of a scratch file by hand, as a corruption would. */
const setMeta = (path: string, k: string, v: string) => {
  const db = new DatabaseSync(path);
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(k, v);
  db.close();
};

/** A file with history: one closed interval at boot 1, read once more at boot 2. */
function storedHistory(): { path: string; stored: ReturnType<typeof disk> } {
  const path = dbPath();
  const first = stepRig({}, path);
  first.prime(["ops:a"]);
  first.recorder.close();
  stepRig({}, path).recorder.close();
  return { path, stored: disk(path) };
}

for (const [shape, v] of [
  ["null", "null"],
  ["an array", "[1]"],
  ["a number", "7"],
  ["a string", '"x"'],
  ["a non-number count", '{"break_daemon_restart":"1"}'],
  ["unparsable JSON", "{bad"],
] as const) {
  test(`#163 P3: stored counters of ${shape} are a restore failure: nothing written, no boot taken, the export says why`, () => {
    const { path } = storedHistory();
    setMeta(path, "counters", v);
    const corrupt = disk(path);
    const r = stepRig({}, path, undefined, 1_790_000_100_000);
    assert.equal(r.recorder.durable, false);
    r.prime(["ops:a"]);
    r.recorder.checkpoint();
    r.recorder.checkpoint();
    assert.deepEqual(
      disk(path),
      corrupt,
      "the boot is not bumped, nothing is written",
    );
    const doc = page(r.recorder, "g");
    assert.equal(doc.source.restored, false);
    assert.equal(subjectsOf(doc)[0]!.unknown_reason, "restore_failed");
    r.recorder.close();
    assert.deepEqual(disk(path), corrupt);
  });
}

test("#163 P3: a stored boot that is not a count is a restore failure, never a row under it", () => {
  const { path } = storedHistory();
  setMeta(path, "boot", "two");
  const corrupt = disk(path);
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  r.prime(["ops:a"]);
  r.step({ progress: { recSeq: 2 } });
  r.recorder.close();
  assert.equal(r.recorder.boot, 0);
  assert.deepEqual(disk(path), corrupt);
});

test("#163 pin: a restore that fails after reading leaves the boot as it was, across retries (one step when it works)", () => {
  const { path, stored } = storedHistory();
  const good = stored.meta.counters!;
  setMeta(path, "counters", "{bad");
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  r.recorder.checkpoint();
  r.recorder.checkpoint();
  assert.equal(disk(path).boot, 2, "three failed restores took no boot");
  setMeta(path, "counters", good);
  r.recorder.checkpoint();
  assert.equal(r.recorder.durable, true);
  assert.equal(disk(path).boot, 3, "the one that worked took one");
  r.recorder.close();
});

test("#163 pin: counts made while the file was unread are added to the file's, never put in their place", () => {
  const path = dbPath();
  const first = stepRig({}, path);
  first.prime(["ops:a"]);
  first.step({ cause: "tune", tune: { g: ["ops:a", "ops:b"] } }); // one policy change
  first.recorder.close();
  assert.equal(disk(path).counters.break_policy_changed, 1);
  blockBoot(path);
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  r.prime(["ops:a"]);
  r.step({ cause: "tune", tune: { g: ["ops:a", "ops:c"] } }); // another, while unread
  unblockBoot(path);
  r.recorder.checkpoint();
  assert.equal(r.recorder.durable, true);
  assert.equal(disk(path).counters.break_policy_changed, 2);
  r.recorder.close();
});

test("#163 pin: restores that keep failing count durability_failed once, not once per retry", () => {
  const { path, stored } = storedHistory();
  const before = stored.counters.durability_failed ?? 0;
  blockBoot(path);
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  for (let i = 0; i < 3; i++) r.recorder.checkpoint();
  unblockBoot(path);
  r.recorder.checkpoint();
  assert.equal(disk(path).counters.durability_failed, before + 1);
  r.recorder.close();
});

// ---- frond-ear#164: hardening from #163's reviews (🌿's re-approval, 🌫's approval).

/** Delete one `meta` row of a scratch file by hand. */
const dropMeta = (path: string, k: string) => {
  const db = new DatabaseSync(path);
  db.prepare("DELETE FROM meta WHERE k = ?").run(k);
  db.close();
};

/** A start on a corrupt file: it must take no boot, write nothing, and say restore_failed. */
function refusedStart(path: string) {
  const corrupt = disk(path);
  const r = stepRig({}, path, undefined, 1_790_000_100_000);
  r.prime(["ops:a"]);
  r.step({ progress: { recSeq: 2 } });
  r.recorder.checkpoint();
  const doc = page(r.recorder, "g");
  assert.equal(doc.source.restored, false);
  assert.equal(subjectsOf(doc)[0]!.unknown_reason, "restore_failed");
  assert.equal(intervalsOf(doc).length, 0);
  r.recorder.close();
  assert.equal(r.recorder.boot, 0, "no boot is taken");
  assert.deepEqual(disk(path), corrupt, "nothing is written");
}

for (const v of ["", " ", "1 ", "+2", "0x2", "2.0", "1e1", "-0"]) {
  test(`#164 (1): a stored boot of ${JSON.stringify(v)} is a restore failure, never a boot read from it`, () => {
    const { path } = storedHistory();
    setMeta(path, "boot", v);
    refusedStart(path);
  });
}

test("#164 (1): a file with rows and no stored boot is a restore failure, never boot 1 again", () => {
  const { path } = storedHistory();
  dropMeta(path, "boot");
  refusedStart(path);
});

test("#164 (1) control: a stored boot of plain digits restores, and a fresh file starts at boot 1", () => {
  const { path } = storedHistory();
  setMeta(path, "boot", "7");
  const r = stepRig({}, path);
  assert.equal(r.recorder.boot, 8);
  r.recorder.close();
  const fresh = stepRig();
  assert.equal(fresh.recorder.boot, 1);
  fresh.recorder.close();
});

// (2) A restore failure is logged once per failure episode, with a fixed reason and no file
// content: the markers below sit in the stored counters (keys, values, unparsable text), in a
// trigger's own message and in a stored row, and must never reach the log.

/** A file with history whose interval row carries a marker in its run (a valid row). */
function markedHistory(): string {
  const { path } = storedHistory();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE intervals SET run = ?").run("MARK_row_run_5c1");
  db.close();
  return path;
}

for (const [shape, corrupt, reason, sqlite] of [
  [
    "counters that are not counts",
    (p: string) =>
      setMeta(p, "counters", '{"MARK_ctr_key_7f3":"MARK_ctr_val_9q2"}'),
    "counters_not_counts",
    undefined,
  ],
  [
    "counters that are not JSON",
    (p: string) => setMeta(p, "counters", "{MARK_json_4k1"),
    "counters_not_json",
    undefined,
  ],
  [
    "a boot that is not a count",
    (p: string) => setMeta(p, "boot", "MARK_boot_2v8"),
    "boot_not_count",
    undefined,
  ],
  [
    "a SQLite refusal of the boot write",
    (p: string) => {
      const db = new DatabaseSync(p);
      db.exec(
        "CREATE TRIGGER block_boot BEFORE INSERT ON meta WHEN NEW.k = 'boot' BEGIN SELECT RAISE(ABORT, 'MARK_trigger_8d0'); END",
      );
      db.close();
    },
    "store_error",
    "constraint failed",
  ],
] as const) {
  test(`#164 (2): a restore failure (${shape}) is logged once as canticle.coverage_restore_failed, a fixed reason and no file content`, () => {
    const path = markedHistory();
    corrupt(path);
    const logged = new Logged();
    const r = stepRig({}, path, undefined, 1_790_000_100_000, logged);
    r.prime(["ops:a"]);
    for (let i = 0; i < 3; i++) r.recorder.checkpoint();
    // The markers are in the file (a control for the check below), never in the log.
    const file = new DatabaseSync(path, { readOnly: true });
    assert.match(
      JSON.stringify([
        file.prepare("SELECT * FROM meta").all(),
        file.prepare("SELECT sql FROM sqlite_master").all(),
      ]),
      /MARK_/u,
    );
    assert.match(
      JSON.stringify(file.prepare("SELECT * FROM intervals").all()),
      /MARK_row_run_5c1/u,
    );
    file.close();
    assert.doesNotMatch(
      JSON.stringify(logged.lines),
      /MARK_/u,
      "no file content in the log",
    );
    const failed = logged.of("canticle.coverage_restore_failed");
    assert.equal(failed.length, 1, "once per failure episode, not per retry");
    assert.equal(failed[0]!.level, "error");
    assert.deepEqual(
      failed[0]!.fields,
      sqlite === undefined ? { reason } : { reason, sqlite },
    );
    assert.equal(page(r.recorder, "g").source.restored, false);
    r.recorder.close();
    assert.equal(logged.of("canticle.coverage_restore_failed").length, 1);
  });
}

test("#164 (2): the episode ends when a restore works: canticle.coverage_restored once, and a start that restores logs nothing", () => {
  const { path, stored } = storedHistory();
  setMeta(path, "counters", "{MARK_json_4k1");
  const logged = new Logged();
  const r = stepRig({}, path, undefined, 1_790_000_100_000, logged);
  r.recorder.checkpoint();
  setMeta(path, "counters", stored.meta.counters!);
  r.recorder.checkpoint();
  r.recorder.checkpoint();
  assert.deepEqual(
    logged.lines.map((l) => [l.level, l.event, l.fields]),
    [
      [
        "error",
        "canticle.coverage_restore_failed",
        { reason: "counters_not_json" },
      ],
      ["info", "canticle.coverage_restored", {}],
    ],
  );
  r.recorder.close();
  const quiet = new Logged();
  stepRig({}, path, undefined, 1_790_000_200_000, quiet).recorder.close();
  assert.deepEqual(quiet.lines, [], "a start that restores logs nothing");
});

// (3) A CoverageStore constructor that throws closes its handle on every path: counted by the
// process's own open fds, with no GC between (an unclosed handle keeps its fd until then).
const openFds = () => readdirSync("/proc/self/fd").length;
const noProc = !existsSync("/proc/self/fd");

for (const [shape, make, error] of [
  [
    "a text file",
    (p: string) => writeFileSync(p, "not a database ".repeat(400)),
    /file is not a database/u,
  ],
  [
    "a meta table with the wrong columns",
    (p: string) => {
      const db = new DatabaseSync(p);
      db.exec("CREATE TABLE meta (a TEXT, b TEXT)");
      db.close();
    },
    /no such column/u,
  ],
  [
    "a SQLite header and then garbage",
    (p: string) => {
      const db = new DatabaseSync(p);
      db.exec("CREATE TABLE x (a); INSERT INTO x VALUES (1)");
      db.close();
      const bytes = Buffer.alloc(8192, 0x5a);
      Buffer.from("SQLite format 3\0").copy(bytes);
      writeFileSync(p, bytes);
    },
    /malformed|not a database/u,
  ],
  [
    "another daemon's file (the owner refusal, closed on main too)",
    (p: string) => new CoverageStore(p, "another-daemon").close(),
    /belongs to another daemon/u,
  ],
] as const) {
  test(
    `#164 (3): a CoverageStore constructor that throws on ${shape} leaves no fd open`,
    { skip: noProc && "no /proc/self/fd here" },
    () => {
      const path = dbPath();
      make(path);
      new CoverageStore(dbPath(), OWNER).close(); // warm: the module's own fds are open
      const before = openFds();
      for (let i = 0; i < 5; i++)
        assert.throws(() => new CoverageStore(path, OWNER), error);
      assert.equal(openFds(), before, "every failed open closed its handle");
    },
  );
}

test(
  "#164 (3) control: an fd count sees an open store",
  { skip: noProc && "no /proc/self/fd here" },
  () => {
    const before = openFds();
    const store = new CoverageStore(dbPath(), OWNER);
    assert.ok(openFds() > before, "the probe counts a live handle");
    store.close();
    assert.equal(openFds(), before);
    // A directory never gets a handle: nothing to close.
    const dir = dbPath();
    mkdirSync(dir);
    assert.throws(() => new CoverageStore(dir, OWNER));
    assert.equal(openFds(), before);
  },
);

// (4) Every stored row is checked before anything is applied: one row this can't read
// refuses the whole restore (an ordinary restore failure), never a half-applied history.

/** A file with five interval rows over three subjects, all closed, read once more at boot 2. */
function storedMany(): { path: string; stored: ReturnType<typeof disk> } {
  const path = dbPath();
  const first = stepRig({}, path);
  first.prime(["ops:a", "ops:b"]);
  first.step({ cause: "tune", tune: { g: ["ops:a", "ops:b", "ops:c"] } });
  first.step({ progress: { recSeq: 2 } });
  first.recorder.close();
  stepRig({}, path).recorder.close();
  const stored = disk(path);
  assert.equal(stored.intervals.length, 5, "fixture: five rows");
  assert.equal(stored.subjects.length, 3, "fixture: three subjects");
  return { path, stored };
}

/** Run one statement against a scratch file by hand. */
const edit = (path: string, sql: string) => {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
};
const THIRD = "(SELECT id FROM intervals ORDER BY id LIMIT 1 OFFSET 2)";

test("#164 (4) control: the five-row history restores whole", () => {
  const { path } = storedMany();
  const r = stepRig({}, path);
  const doc = page(r.recorder, "g");
  assert.equal(doc.source.restored, true);
  assert.equal(intervalsOf(doc).length, 5);
  r.recorder.close();
});

for (const [shape, sql, reason] of [
  [
    "an interval's through_at that is text",
    `UPDATE intervals SET through_at = 'abc' WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval's from_at that is not an integer",
    `UPDATE intervals SET from_at = 1.5 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval time past what a date can hold",
    `UPDATE intervals SET closed_at = 9000000000000000 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval's from_mono that is text",
    `UPDATE intervals SET from_mono = 'x' WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval under boot 0",
    `UPDATE intervals SET boot = 0 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval under a boot the file has not reached",
    `UPDATE intervals SET boot = 99 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval whose subject is not stored",
    `UPDATE intervals SET subject = 999 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval's trimmed flag that is not 0 or 1",
    `UPDATE intervals SET trimmed = 2 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "a closed interval with no reason",
    `UPDATE intervals SET reason = NULL WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an open interval with a reason",
    `UPDATE intervals SET closed_at = NULL WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "an interval's run that is a blob",
    `UPDATE intervals SET run = x'00ff' WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "a negative connection generation",
    `UPDATE intervals SET conn = -1 WHERE id = ${THIRD}`,
    "interval_row_invalid",
  ],
  [
    "a subject's tracked_since that is text",
    "UPDATE subjects SET tracked_since = 'garbage' WHERE id = 2",
    "subject_row_invalid",
  ],
  [
    "a subject's negative drop count",
    "UPDATE subjects SET dropped = -1 WHERE id = 2",
    "subject_row_invalid",
  ],
  [
    "a subject's dropped_through that is text",
    "UPDATE subjects SET dropped_through = 'x' WHERE id = 2",
    "subject_row_invalid",
  ],
  [
    "a subject's key that is a blob",
    "UPDATE subjects SET key = x'01' WHERE id = 2",
    "subject_row_invalid",
  ],
] as const) {
  test(`#164 (4): one bad row among good ones (${shape}) refuses the whole restore: nothing applied, restore_failed`, () => {
    const { path } = storedMany();
    edit(path, sql);
    const logged = new Logged();
    const corrupt = disk(path);
    const r = stepRig({}, path, undefined, 1_790_000_100_000, logged);
    r.prime(["ops:a"]);
    r.step({ progress: { recSeq: 3 } });
    r.recorder.checkpoint();
    const doc = page(r.recorder, "g");
    assert.equal(doc.source.restored, false);
    assert.equal(intervalsOf(doc).length, 0, "no stored row is applied");
    assert.deepEqual(
      subjectsOf(doc).map((s) => [s.subject, s.unknown_reason]),
      [["ops:a", "restore_failed"]],
      "only this start's own tune is held, no stored subject",
    );
    r.recorder.close();
    assert.equal(r.recorder.boot, 0, "no boot is taken");
    assert.deepEqual(disk(path), corrupt, "nothing is written");
    assert.deepEqual(
      logged.of("canticle.coverage_restore_failed").map((l) => l.fields),
      [{ reason }],
    );
  });
}

/** A recorder with signal accounting on, on `path`. */
function sigRig(path: string, logger?: Logged) {
  let at = 1_790_000_200_000;
  return new CoverageRecorder({
    store: new CoverageStore(path, OWNER),
    contract: "host-daemon/1",
    ears: ["g"],
    signals: true,
    ...(logger ? { logger } : {}),
    now: () => (at += 1_000),
    monotonic: () => 10_000,
  });
}

test("#164 (4): stored signal counters that can't be read take no boot either, across retries", () => {
  const { path } = storedHistory();
  sigRig(path).close(); // the signal tables, at boot 3
  setMeta(path, "signal_counters", "{bad");
  const corrupt = disk(path);
  const r = sigRig(path);
  for (let i = 0; i < 3; i++) r.checkpoint();
  assert.equal(r.boot, 0);
  r.close();
  assert.deepEqual(disk(path), corrupt, "no boot taken, nothing written");
});

for (const [shape, sql] of [
  [
    "a signal subject's next_adm that is text",
    "INSERT INTO signal_subjects VALUES (1, 'x', NULL, NULL, 0)",
  ],
  [
    "a signal identity's until that is text",
    "INSERT INTO signal_dedup VALUES (1, 'id-1', 'later')",
  ],
] as const) {
  test(`#164 (4): ${shape} refuses the whole restore`, () => {
    const { path } = storedHistory();
    sigRig(path).close();
    edit(path, sql);
    const corrupt = disk(path);
    const logged = new Logged();
    const r = sigRig(path, logged);
    r.checkpoint();
    assert.equal(r.boot, 0);
    r.close();
    assert.deepEqual(disk(path), corrupt);
    assert.deepEqual(
      logged.of("canticle.coverage_restore_failed").map((l) => l.fields),
      [{ reason: "signal_row_invalid" }],
    );
  });
}

// (5) A callback passed to CoverageStore.atomic that catches and swallows a failed write can't
// commit around it: the transaction refuses to commit, nothing of it lands, and no write after
// the failure runs in autocommit. A real SQLite failure from a scratch trigger, each RAISE kind.

const subjectRow = (id: number) => ({
  id,
  ear: "g",
  station: "ops",
  stream: `s${id}`,
  key: null,
  trackedSince: 1_790_000_000_000,
  dropped: 0,
  droppedThrough: null,
});
const blockCounters = (path: string, kind: string) =>
  edit(
    path,
    `CREATE TRIGGER block_counters BEFORE INSERT ON meta WHEN NEW.k = 'counters' BEGIN SELECT RAISE(${kind}, 'injected counters refusal'); END`,
  );
const subjectIds = (path: string) => disk(path).subjects.map((s) => s.id);

for (const kind of ["ABORT", "FAIL", "ROLLBACK"]) {
  test(`#164 (5): a callback that swallows a RAISE(${kind}) can't commit around it, and nothing after it lands`, () => {
    const path = dbPath();
    const store = new CoverageStore(path, OWNER);
    blockCounters(path, kind);
    let swallowed = 0;
    assert.throws(() =>
      store.atomic(() => {
        store.saveSubject(subjectRow(1));
        try {
          store.saveCounters({ a: 1 });
        } catch {
          swallowed += 1; // a future callback that catches and goes on
        }
        store.saveSubject(subjectRow(2));
      }),
    );
    assert.equal(swallowed, 1, "the callback did swallow the failure");
    assert.deepEqual(subjectIds(path), [], "nothing of the transaction lands");
    assert.equal(disk(path).meta.counters, undefined);
    // The store is usable after: a clean write commits.
    edit(path, "DROP TRIGGER block_counters");
    store.atomic(() => {
      store.saveSubject(subjectRow(3));
      store.saveCounters({ a: 1 });
    });
    assert.deepEqual(subjectIds(path), [3]);
    store.close();
  });
}

test("#164 (5): a callback that swallows a failure as its last act can't commit what came before it", () => {
  const path = dbPath();
  const store = new CoverageStore(path, OWNER);
  blockCounters(path, "ABORT");
  assert.throws(
    () =>
      store.atomic(() => {
        store.saveSubject(subjectRow(1));
        try {
          store.saveCounters({ a: 1 });
        } catch {
          // swallowed, and nothing written after it
        }
      }),
    /refusing to commit/u,
  );
  assert.deepEqual(subjectIds(path), []);
  store.close();
});

test("#164 (5): a callback that swallows a failed nested write (a savepoint) can't commit the rest", () => {
  const path = dbPath();
  const store = new CoverageStore(path, OWNER);
  edit(
    path,
    "CREATE TRIGGER block_rows BEFORE INSERT ON intervals BEGIN SELECT RAISE(ABORT, 'injected row refusal'); END",
  );
  const row = {
    id: 1,
    subject: 1,
    boot: 1,
    run: "r",
    conn: 1,
    policy: 0,
    key: null,
    fromAt: 1_790_000_000_000,
    fromMono: 1,
    trimmed: false,
    throughAt: 1_790_000_000_000,
    throughMono: 1,
    throughRecSeq: 1,
    closedAt: null,
    reason: null,
    bytes: 0,
    dirty: false,
  };
  assert.throws(() =>
    store.atomic(() => {
      store.saveSubject(subjectRow(1));
      try {
        store.saveIntervals([row]);
      } catch {
        // swallowed
      }
      store.saveCounters({ a: 1 });
    }),
  );
  assert.deepEqual(subjectIds(path), []);
  assert.equal(disk(path).meta.counters, undefined);
  store.close();
});

test("#164 (5) control: a callback that lets the failure through rolls back as before, and a clean one commits", () => {
  const path = dbPath();
  const store = new CoverageStore(path, OWNER);
  store.atomic(() => store.saveSubject(subjectRow(1)));
  blockCounters(path, "ABORT");
  assert.throws(
    () =>
      store.atomic(() => {
        store.saveSubject(subjectRow(2));
        store.saveCounters({ a: 1 });
      }),
    /injected counters refusal/u,
  );
  assert.deepEqual(subjectIds(path), [1]);
  store.close();
});

// 🌿's nits 1 and 4 on #166: pins that the later fixes masked or left open.

/** A file with stored subjects and no interval rows: fix 4's boot check can't stand in. */
function subjectsOnly(): string {
  const { path } = storedHistory();
  edit(path, "DELETE FROM intervals");
  return path;
}

for (const v of ["", "-0", " "]) {
  test(`#166 nit 1: a stored boot of ${JSON.stringify(v)} with subjects and no intervals is a restore failure`, () => {
    const path = subjectsOnly();
    setMeta(path, "boot", v);
    refusedStart(path);
  });
}

test("#166 nit 1: subjects stored with no boot and no intervals is a restore failure", () => {
  const path = subjectsOnly();
  dropMeta(path, "boot");
  refusedStart(path);
});

for (const [what, table, call] of [
  [
    "deleteSubject",
    "subjects",
    (store: CoverageStore) => store.deleteSubject(1),
  ],
  [
    "deleteIntervals",
    "intervals",
    (store: CoverageStore) => store.deleteIntervals([1]),
  ],
] as const) {
  test(`#166 nit 4: a callback that swallows a failed ${what} can't commit the rest`, () => {
    const path = dbPath();
    const store = new CoverageStore(path, OWNER);
    store.atomic(() => {
      store.saveSubject(subjectRow(1));
      store.saveIntervals([
        {
          id: 1,
          subject: 1,
          boot: 1,
          run: "r",
          conn: 1,
          policy: 0,
          key: null,
          fromAt: 1_790_000_000_000,
          fromMono: 1,
          trimmed: false,
          throughAt: 1_790_000_000_000,
          throughMono: 1,
          throughRecSeq: 1,
          closedAt: null,
          reason: null,
          bytes: 0,
          dirty: false,
        },
      ]);
    });
    edit(
      path,
      `CREATE TRIGGER block_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'injected delete refusal'); END`,
    );
    assert.throws(() =>
      store.atomic(() => {
        store.saveSubject(subjectRow(2));
        try {
          call(store);
        } catch {
          // swallowed
        }
      }),
    );
    assert.deepEqual(subjectIds(path), [1], "nothing of the transaction lands");
    store.close();
  });
}
