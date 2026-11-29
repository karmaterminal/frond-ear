// `frond-ear coverage-validate [--file <coverage.db>] [--keep]` (frond-ear#164; from 🌿
// frond-scribe's validate-coverage-copy.ts probe on #166): would this coverage.db restore at the
// daemon's next start, and if not, where is it refused?
//
// It never writes the file it is given. It opens it read-only and takes a consistent copy with
// SQLite's online backup (the main file and its -wal together, as a running daemon has them;
// like any reader of a WAL database, SQLite may make an empty -wal and -shm beside a file that
// had none),
// into a fresh 0700 directory, and restores the COPY with the daemon's own CoverageStore, as a
// start would. It prints OK with the boot the start would take, or REFUSED with the restore's
// fixed reason; for a refused row it names the table, the rowid, the id and the failing
// columns, never a value. The copy is removed when it is done, unless --keep.
//
// Exit 0: it restores. 1: refused. 2: the file can't be read at all (or usage).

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
    // Whose it is: the daemon started with this environment refuses another daemon's file.
    const tcp = tcpTarget(io.env);
    const mine = coverageOwner({
      databasePath: runtime.databasePath,
      endpoint: tcp ? `${tcp.host}:${tcp.port}` : runtime.socketPath,
    });
    out(
      `owner: ${owner === undefined ? "none" : owner === mine ? "this environment's daemon" : "not this environment's daemon (a daemon started with this environment refuses the file)"}`,
    );
    let store: CoverageStore | undefined;
    try {
      store = new CoverageStore(copy, owner ?? mine);
      const snap = store.restore(signals);
      out(
        `OK: restores; boot ${String(snap.boot - 1)} -> ${String(snap.boot)}; subjects ${String(snap.subjects.length)}, intervals ${String(snap.intervals.length)}${snap.signals ? `, signal rows ${String(snap.signals.rows.length)}` : ""}`,
      );
      return 0;
    } catch (error) {
      out(
        `REFUSED: ${
          error instanceof CoverageRestoreError
            ? error.reason
            : error instanceof CoverageOwnerError
              ? "owner (the file has rows and no owner)"
              : `store_error (sqlite: ${sqliteWord(error)})`
        }`,
      );
    } finally {
      try {
        store?.close();
      } catch {
        // Never opened: nothing to release.
      }
    }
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
    return 1;
  } finally {
    if (values.keep !== true) rmSync(dir, { recursive: true, force: true });
  }
}
