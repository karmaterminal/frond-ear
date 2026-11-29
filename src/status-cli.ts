// `frond-ear status`: the daemon's status as JSON, as a CLI client of its `status` request.
// With `--ear <name>` (#151), only that ear's view: its row and the daemon-wide fields that
// aren't about another ear (Daemon.earStatus says which). A reader asking about one ear, such
// as the absence watcher, then receives nothing of the other ears'. It is a presentation
// scope, not an access boundary: the daemon has no caller identity for `status`, so anyone who
// can reach its socket can ask for any ear's view, or for all of them.
import { parseArgs } from "node:util";

import { request as daemonRequest, type CliRequest } from "./client.ts";

export interface StatusIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
  /** One exchange with the daemon; the real client by default. */
  request?: (message: CliRequest) => Promise<{ ok: boolean; text: string }>;
}

const USAGE =
  "usage: frond-ear status [--ear <name>]\n  --ear: only that ear's view; a presentation scope, not an access boundary (no caller identity)\n";

/**
 * Exit 0 with the status on stdout. Exit 1, with nothing on stdout, for an unknown or extra
 * argument (the daemon is not asked), an ear the daemon doesn't serve, or a daemon whose
 * answer isn't scoped to the ear asked for (an older one ignores `ear` and would send every
 * ear's view). Never 2: frond-ear runs inside Claude Code hooks, where 2 blocks.
 */
export async function runStatus(argv: string[], io: StatusIo): Promise<number> {
  let values: { ear?: string[] };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { ear: { type: "string", multiple: true } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    io.stderr.write(
      `frond-ear status: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
    return 1;
  }
  const ask =
    io.request ?? ((message: CliRequest) => daemonRequest(message, io.env));
  if (values.ear === undefined) {
    // The whole picture, exactly as before #151.
    const result = await ask({ type: "status" });
    io.stdout.write(`${result.text}\n`);
    return 0;
  }
  const [ear, ...more] = values.ear;
  if (ear === undefined || ear === "" || more.length > 0) {
    io.stderr.write(
      `frond-ear status: --ear takes one ear's name, once\n${USAGE}`,
    );
    return 1;
  }
  const result = await ask({ type: "status", ear });
  if (!result.ok) {
    io.stderr.write(`frond-ear status: ${result.text}\n`);
    return 1;
  }
  if (!scopedTo(result.text, ear)) {
    io.stderr.write(
      "frond-ear status: refused: the daemon did not scope its answer to --ear (a daemon older than #151 ignores it; restart it on this build); nothing was printed\n",
    );
    return 1;
  }
  io.stdout.write(`${result.text}\n`);
  return 0;
}

/** The answer names `ear` as its scope and carries that ear's row alone. */
function scopedTo(text: string, ear: string): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof doc !== "object" || doc === null) return false;
  const { ear: scope, ears } = doc as { ear?: unknown; ears?: unknown };
  return (
    scope === ear &&
    Array.isArray(ears) &&
    ears.length === 1 &&
    (ears[0] as { name?: unknown } | null)?.name === ear
  );
}
