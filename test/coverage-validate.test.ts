// frond-ear#164: `frond-ear coverage-validate` (from 🌿 frond-scribe's validate-coverage-copy.ts
// probe on #166), run as a real process on scratch files: it restores a read-only copy, says
// OK or REFUSED and where, never prints a value, and never writes the file it is given.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";

import {
  type CoverageCondition,
  CoverageRecorder,
  CoverageStore,
  coverageOwner,
} from "../src/canticle/coverage.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const OK_CONDITION: CoverageCondition = {
  source: "host-daemon",
  state: "connected",
  listener: "listening",
  landed: true,
  snapshot: "complete",
  health: "ok",
  reasons: [],
  muted: false,
  breaker: "closed",
  run: "MARK_run_v7",
  conn: 1,
};

// Everything this file writes is under one temp dir, removed when the file is done: each seat's
// own directory, and the validator's copies under the seat's own TMPDIR (frond-ear#167).
const ROOT = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fe-covval-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** A state directory whose daemon owns `coverage.db` there, with history: 2 subjects, 3 rows. */
function seat() {
  const dir = mkdtempSync(join(ROOT, "seat-"));
  const database = join(dir, "frond-ear.db");
  const socket = join(dir, "d.sock");
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: tmp,
    FROND_EAR_DATABASE: database,
    FROND_EAR_SOCKET: socket,
  };
  const owner = coverageOwner({ databasePath: database, endpoint: socket });
  const path = join(dir, "coverage.db");
  return { dir, env, owner, path };
}

function history(path: string, owner: string, keepOpen = false) {
  let at = 1_790_000_000_000;
  let mono = 10_000;
  let seq = 0;
  const store = new CoverageStore(path, owner);
  const rec = new CoverageRecorder({
    store,
    contract: "host-daemon/1",
    ears: ["g"],
    now: () => at,
    monotonic: () => mono,
  });
  const step = (extra: object) => {
    at += 1_000;
    mono += 1_000;
    rec.step({
      seq: ++seq,
      at,
      mono,
      cause: "line",
      condition: OK_CONDITION,
      breaks: [],
      admissions: [],
      ...extra,
    });
  };
  step({ cause: "tune", tune: { g: ["ops:a", "ops:b"] } });
  step({ progress: { recSeq: 1 }, baseline: true });
  step({ cause: "tune", tune: { g: ["ops:a", "ops:b", "ops:c"] } });
  rec.checkpoint();
  if (!keepOpen) rec.close();
  return rec;
}

const run = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, "coverage-validate", ...args], {
    env,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const edit = (path: string, sql: string) => {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
};
const sha = (path: string) =>
  existsSync(path)
    ? createHash("sha256").update(readFileSync(path)).digest("hex")
    : null;
const EMPTY = createHash("sha256").update("").digest("hex");
const copies = (env: NodeJS.ProcessEnv) =>
  readdirSync(env.TMPDIR!).filter((n) =>
    n.startsWith("frond-ear-coverage-validate-"),
  ).length;

test("coverage-validate: a good file of this daemon's: rows OK, the start would restore (the boot it would take), exit 0, the file untouched", () => {
  const s = seat();
  history(s.path, s.owner);
  stepless(s.path);
  const before = sha(s.path);
  assert.equal(sha(`${s.path}-wal`), null, "fixture: no -wal (a clean close)");
  const copiesBefore = copies(s.env);
  const r = run(s.env); // the default file: beside FROND_EAR_DATABASE
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^integrity_check: ok$/mu);
  assert.match(r.out, /^owner: this environment's daemon$/mu);
  assert.match(r.out, /^rows: OK \(subjects 3, intervals 2\)$/mu);
  assert.match(r.out, /^start: would restore \(boot 1 -> 2\)$/mu);
  assert.equal(sha(s.path), before, "the file is as it was");
  assert.ok(
    [null, EMPTY].includes(sha(`${s.path}-wal`)),
    "at most an empty -wal beside it, as any WAL reader leaves",
  );
  assert.equal(copies(s.env), copiesBefore, "its copy is removed");
  assert.doesNotMatch(r.out + r.err, /MARK_/u);
});

/** Checkpoint the WAL into the main file, so a later hand edit is the only change. */
function stepless(path: string) {
  edit(path, "PRAGMA wal_checkpoint(TRUNCATE)");
}

test("coverage-validate: a file a running daemon holds open, history still in its -wal, is copied whole and left as it was", () => {
  const s = seat();
  const rec = history(s.path, s.owner, true); // open, nothing checkpointed into the main file
  const before = [sha(s.path), sha(`${s.path}-wal`)];
  assert.ok((readFileSync(`${s.path}-wal`).length ?? 0) > 0, "fixture: a -wal");
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(
    r.out,
    /^rows: OK \(subjects 3, intervals 2\)$/mu,
    "the -wal's rows are in the copy",
  );
  assert.match(r.out, /^start: would restore \(boot 1 -> 2\)$/mu);
  assert.deepEqual([sha(s.path), sha(`${s.path}-wal`)], before);
  rec.close();
});

test("coverage-validate: one bad row is REFUSED with the table, rowid, id and column, never a value", () => {
  const s = seat();
  history(s.path, s.owner);
  edit(
    s.path,
    "UPDATE intervals SET through_at = 'MARK_value_k2' WHERE id = 2; UPDATE subjects SET station = 'MARK_station_p4', tracked_since = 'MARK_ts_q8' WHERE id = 3",
  );
  const before = sha(s.path);
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /^rows: REFUSED: subject_row_invalid$/mu);
  assert.match(
    r.out,
    /^start: would not restore: subject_row_invalid \(coverage reads restore_failed\)$/mu,
  );
  assert.match(r.out, /^ {2}subjects rowid 3 id 3: tracked_since$/mu);
  assert.match(r.out, /^ {2}intervals rowid 2 id 2: through_at$/mu);
  assert.match(r.out, /^rows outside the rules: 2$/mu);
  assert.doesNotMatch(r.out + r.err, /MARK_/u, "no stored value is printed");
  assert.equal(sha(s.path), before);
});

test("coverage-validate: cross-file faults are named (a boot the file has not reached, a subject it does not hold)", () => {
  const s = seat();
  history(s.path, s.owner);
  edit(
    s.path,
    "UPDATE intervals SET boot = 9 WHERE id = 1; UPDATE intervals SET subject = 99 WHERE id = 2",
  );
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1);
  assert.match(r.out, /^rows: REFUSED: interval_row_invalid$/mu);
  assert.match(
    r.out,
    /^ {2}intervals rowid 1 id 1: boot \(later than the stored boot\)$/mu,
  );
  assert.match(
    r.out,
    /^ {2}intervals rowid 2 id 2: subject \(not a stored subject\)$/mu,
  );
});

test("coverage-validate: stored counters that can't be read are REFUSED with their reason, no row named", () => {
  const s = seat();
  history(s.path, s.owner);
  edit(s.path, "UPDATE meta SET v = '{MARK_counters_z1' WHERE k = 'counters'");
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1);
  assert.match(r.out, /^rows: REFUSED: counters_not_json$/mu);
  assert.match(r.out, /^start: would not restore: counters_not_json/mu);
  assert.match(r.out, /^rows outside the rules: 0$/mu);
  assert.doesNotMatch(r.out, /MARK_/u);
});

test("coverage-validate: a SQLite refusal prints SQLite's fixed word, never the trigger's text", () => {
  const s = seat();
  history(s.path, s.owner);
  edit(
    s.path,
    "CREATE TRIGGER t BEFORE INSERT ON meta WHEN NEW.k = 'boot' BEGIN SELECT RAISE(ABORT, 'MARK_trigger_c3'); END",
  );
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1);
  assert.match(
    r.out,
    /^rows: REFUSED: store_error \(sqlite: constraint failed\)$/mu,
  );
  assert.doesNotMatch(r.out + r.err, /MARK_/u);
});

test("coverage-validate: a missing or non-database file can't be read (exit 2); --keep keeps the copy", () => {
  const s = seat();
  history(s.path, s.owner);
  const missing = run(s.env, "--file", join(s.dir, "nope.db"));
  assert.equal(missing.code, 2);
  assert.match(missing.out, /^CANNOT READ: no such file$/mu);
  const text = join(s.dir, "text.db");
  writeFileSync(text, "MARK_text_y5 ".repeat(500));
  const garbage = run(s.env, "--file", text);
  assert.equal(garbage.code, 2, garbage.out + garbage.err);
  assert.match(garbage.out, /^CANNOT READ: .*\(sqlite: [a-z ]+\)$/mu);
  assert.doesNotMatch(garbage.out + garbage.err, /MARK_/u);
  const kept = run(s.env, "--file", s.path, "--keep");
  const copy = /^copy: (.+)$/mu.exec(kept.out)?.[1];
  assert.ok(copy !== undefined && existsSync(copy), kept.out);
  // The kept copy is under this seat's own TMPDIR, so the file's cleanup removes it.
  const inside = relative(s.env.TMPDIR!, copy);
  assert.ok(
    inside !== "" && !inside.startsWith(`..${sep}`) && inside !== "..",
    `${copy} is not under ${s.env.TMPDIR}`,
  );
  assert.equal(copies(s.env), 1);
});

// 🕯 on #166: the verdict is a real start's, under this environment's owner, never the file's
// own; the rows are inspected apart from it.
test("coverage-validate: another daemon's file with good rows: rows OK, the start would refuse coverage, exit 1", () => {
  const s = seat();
  history(s.path, "another-daemon");
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /^owner: another daemon's$/mu);
  assert.match(r.out, /^rows: OK \(subjects 3, intervals 2\)$/mu);
  assert.match(
    r.out,
    /^start: would refuse coverage: coverage\.db belongs to another daemon \(another database or endpoint\): refusing to open it$/mu,
  );
});

test("coverage-validate: rows with no owner: rows OK, the start would refuse coverage, exit 1", () => {
  const s = seat();
  history(s.path, s.owner);
  edit(s.path, "DELETE FROM meta WHERE k = 'owner'");
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /^owner: none$/mu);
  assert.match(r.out, /^rows: OK \(subjects 3, intervals 2\)$/mu);
  assert.match(
    r.out,
    /^start: would refuse coverage: coverage\.db has rows but no owner/mu,
  );
});

test("coverage-validate: an empty file with no owner: a start claims it (would restore, boot 0 -> 1)", () => {
  const s = seat();
  new CoverageStore(s.path, "x").close();
  edit(s.path, "DELETE FROM meta");
  const r = run(s.env, "--file", s.path);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^start: would restore \(boot 0 -> 1\)$/mu);
});
