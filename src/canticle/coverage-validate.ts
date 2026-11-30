// `frond-ear coverage-validate [--file <coverage.db>] [--keep]` (frond-ear#164; from 🌿
// frond-scribe's validate-coverage-copy.ts probe on #166): would this coverage.db restore at the
// daemon's next start, and if not, where is it refused?
//
// It never writes the file it is given. It opens it read-only and takes a consistent copy with
// SQLite's online backup (the main file and its -wal together, as a running daemon has them;
// like any reader of a WAL database, SQLite may make an empty -wal and -shm beside a file that
// had none),
// into a fresh 0700 directory, and checks the COPY twice with the daemon's own CoverageStore:
// - `rows:` would the history read back, whoever owns the file? OK, or REFUSED with the
//   restore's fixed reason, and for a refused row its table, rowid, id and failing columns,
//   never a value.
// - `start:` what this environment's daemon would do at its start: open the file as itself
//   (its owner computed as the daemon computes it, so another daemon's file is refused, as
//   there; 🕯 on #166) and restore it. "would restore" with the boot it would take, "would
//   refuse coverage" (the daemon runs without it), or "would not restore" (restore_failed).
// The copies are removed when it is done, unless --keep.
//
// Exit 0: the start would restore. 1: it would not, even when the rows are fine. 2: the file
// can't be read at all (or usage).

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import { tcpTarget } from "../client.ts";
import { runtimeOptions } from "../config.ts";
import {
  CoverageOwnerError,
  CoverageRestoreError,
  coverageOwner,
  coverageRowFaults,
  CoverageStore,
} from "./coverage.ts";

export interface ValidateIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
}

const USAGE =
  "usage: frond-ear coverage-validate [--file <coverage.db>] [--keep]\n";
/** Printed fault rows at most; the total is always printed. */
const SHOWN = 50;

/** The owner the rows check claims its own copy with: never a daemon's. */
const INSPECT = "coverage-validate";

/** A restore's refusal, as the log gives it: the fixed reason, or SQLite's fixed word. */
const restoreWord = (error: unknown): string =>
  error instanceof CoverageRestoreError
    ? error.reason
    : `store_error (sqlite: ${sqliteWord(error)})`;

const closeQuietly = (store: CoverageStore | undefined) => {
  try {
    store?.close();
  } catch {
    // Never opened: nothing to release.
  }
};

/** SQLite's fixed text for an error's result code, never its message (which can quote a file). */
const sqliteWord = (error: unknown): string => {
  const errstr = (error as { errstr?: unknown } | null)?.errstr;
  return typeof errstr === "string" ? errstr : "error";
};

export async function runCoverageValidate(
  argv: string[],
  io: ValidateIo,
): Promise<number> {
  let values: { file?: string; keep?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { file: { type: "string" }, keep: { type: "boolean" } },
    }));
  } catch {
    io.stderr.write(USAGE);
    return 2;
  }
  const runtime = runtimeOptions(io.env, { dryRun: false });
  const file =
    values.file ?? join(dirname(runtime.databasePath), "coverage.db");
  const out = (line: string) => io.stdout.write(`${line}\n`);
  out(`file: ${file}`);
  if (!existsSync(file)) {
    out("CANNOT READ: no such file");
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), "frond-ear-coverage-validate-"));
  const copy = join(dir, "coverage.db");
  try {
    // A consistent copy, read-only on the original: never a copy of the main file alone.
    try {
      const source = new DatabaseSync(file, { readOnly: true });
      try {
        await backup(source, copy);
      } finally {
        source.close();
      }
    } catch (error) {
      out(
        `CANNOT READ: the file could not be copied (sqlite: ${sqliteWord(error)})`,
      );
      return 2;
    }
    if (values.keep === true) out(`copy: ${copy}`);
    const db = new DatabaseSync(copy, { readOnly: true });
    let owner: string | undefined;
    let signals = false;
    try {
      const integrity = db.prepare("PRAGMA integrity_check").all() as Array<
        Record<string, unknown>
      >;
      const ok =
        integrity.length === 1 && Object.values(integrity[0]!)[0] === "ok";
      out(
        `integrity_check: ${ok ? "ok" : `not ok (${String(integrity.length)} problems)`}`,
      );
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((t) => t.name),
      );
      signals = tables.has("signal_rows");
      owner = tables.has("meta")
        ? (
            db.prepare("SELECT v FROM meta WHERE k = 'owner'").get() as
              | { v: string }
              | undefined
          )?.v
        : undefined;
    } catch (error) {
      out(
        `CANNOT READ: not a coverage database (sqlite: ${sqliteWord(error)})`,
      );
      return 2;
    } finally {
      db.close();
    }
    // This environment's daemon, as its start computes it: the start check opens the copy as
    // that daemon, so a file another daemon owns is refused here as there (🕯 on #166).
    const tcp = tcpTarget(io.env);
    const mine = coverageOwner({
      databasePath: runtime.databasePath,
      endpoint: tcp ? `${tcp.host}:${tcp.port}` : runtime.socketPath,
    });
    out(
      `owner: ${owner === undefined ? "none" : owner === mine ? "this environment's daemon" : "another daemon's"}`,
    );
    // Two copies of the one snapshot: a restore takes a boot, so each check gets its own.
    const rowsCopy = join(dir, "rows.db");
    {
      const from = new DatabaseSync(copy, { readOnly: true });
      try {
        await backup(from, rowsCopy);
      } finally {
        from.close();
      }
    }
    // 1. The rows, whoever owns the file: would its history read back?
    let rowsOk = false;
    let store: CoverageStore | undefined;
    try {
      const db = new DatabaseSync(rowsCopy);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
        );
        db.prepare(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)",
        ).run(INSPECT);
      } finally {
        db.close();
      }
      store = new CoverageStore(rowsCopy, INSPECT);
      const snap = store.restore(signals);
      rowsOk = true;
      out(
        `rows: OK (subjects ${String(snap.subjects.length)}, intervals ${String(snap.intervals.length)}${snap.signals ? `, signal rows ${String(snap.signals.rows.length)}` : ""})`,
      );
    } catch (error) {
      out(`rows: REFUSED: ${restoreWord(error)}`);
    } finally {
      closeQuietly(store);
    }
    if (!rowsOk) {
      // Where: the finder reads the copy with the restore's own rules, names and ids only.
      try {
        const read = new DatabaseSync(copy, { readOnly: true });
        try {
          const faults = coverageRowFaults(read);
          for (const f of faults.slice(0, SHOWN))
            out(
              `  ${f.table} rowid ${String(f.rowid)}${f.id !== null ? ` id ${String(f.id)}` : ""}: ${f.columns.join(", ")}`,
            );
          out(`rows outside the rules: ${String(faults.length)}`);
        } finally {
          read.close();
        }
      } catch (error) {
        out(`rows outside the rules: unknown (sqlite: ${sqliteWord(error)})`);
      }
    }
    // 2. The start: this environment's daemon opening and restoring it, as at its start.
    store = undefined;
    try {
      store = new CoverageStore(copy, mine);
    } catch (error) {
      out(
        `start: would refuse coverage: ${
          error instanceof CoverageOwnerError
            ? error.message
            : `coverage.db could not be opened (sqlite: ${sqliteWord(error)})`
        }`,
      );
      return 1;
    }
    try {
      const snap = store.restore(signals);
      out(
        `start: would restore (boot ${String(snap.boot - 1)} -> ${String(snap.boot)})`,
      );
      return 0;
    } catch (error) {
      out(
        `start: would not restore: ${restoreWord(error)} (coverage reads restore_failed)`,
      );
      return 1;
    } finally {
      closeQuietly(store);
    }
  } finally {
    if (values.keep !== true) rmSync(dir, { recursive: true, force: true });
  }
}
