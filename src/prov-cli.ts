// `frond-ear prov --ear <ear> [--with-body]`: the ear's letters, schedules and wakes as a
// PROV-O JSON-LD document (src/prov.ts, docs/prov.md). It opens the database read-only and
// writes no rows (SQLite may still leave -wal/-shm sidecars), works with the daemon running
// or stopped, and has no network side. It prints letter reasons and schedule notes, and
// letter bodies with --with-body: it is for the seat's own shell, as the store file itself
// is, never a tool a station or a room can reach.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import { runtimeOptions } from "./config.ts";
import { provDocument, readProvInput } from "./prov.ts";

export interface ProvExportIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
}

const USAGE = "usage: frond-ear prov --ear <name> [--with-body]\n";

export async function runProvExport(
  argv: string[],
  io: ProvExportIo,
  now: () => number = Date.now,
): Promise<number> {
  let values: { ear?: string; "with-body"?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { ear: { type: "string" }, "with-body": { type: "boolean" } },
    }));
  } catch (error) {
    io.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
    return 1;
  }
  if (!values.ear) {
    io.stderr.write(`--ear is required\n${USAGE}`);
    return 1;
  }
  const path = runtimeOptions(io.env, { dryRun: false }).databasePath;
  if (!existsSync(path)) {
    io.stderr.write(`no frond-ear database at ${path}\n`);
    return 1;
  }
  const database = new DatabaseSync(path, { readOnly: true });
  let document;
  try {
    document = provDocument({
      ear: values.ear,
      now: now(),
      withBody: values["with-body"] === true,
      ...readProvInput(database, values.ear),
    });
  } finally {
    database.close();
  }
  io.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  return 0;
}
