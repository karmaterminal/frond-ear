// `frond-ear pin` (#235): hold an ear for one session id, as a CLI client of the daemon's `pin`
// request. While an ear is pinned, a SessionStart or pressure hook naming another session, or
// a shim saying hello for one, is refused and moves nothing: a CLI the seat's session ran
// (which inherits its CLAUDE_PID) can't take the ear. A deliberate /clear starts a new session
// id; pin the ear to it on purpose. `--clear` (or `--session ""`) lets any session take it again.
import { parseArgs } from "node:util";

import { request as daemonRequest, type CliRequest } from "./client.ts";

export interface PinIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
  /** One exchange with the daemon; the real client by default. */
  request?: (message: CliRequest) => Promise<{ ok: boolean; text: string }>;
}

const USAGE =
  "usage: frond-ear pin --ear <name> --session <id>   pin the ear to that session\n" +
  "       frond-ear pin --ear <name> --clear          any session may take it again\n";

/**
 * Exit 0 with the daemon's answer on stdout once it pinned or cleared. Exit 1, with the reason
 * on stderr, for bad arguments (the daemon is not asked), a refusal, or a daemon that can't be
 * reached (or that may have applied it before its reply was lost: the outcome is then
 * unknown, and stderr says to read status). Never 2: frond-ear runs inside Claude Code hooks, where 2 blocks.
 */
export async function runPin(argv: string[], io: PinIo): Promise<number> {
  let values: { ear?: string; session?: string; clear?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        session: { type: "string" },
        clear: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    io.stderr.write(
      `frond-ear pin: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
    return 1;
  }
  if (!values.ear) {
    io.stderr.write(`frond-ear pin: --ear names the ear\n${USAGE}`);
    return 1;
  }
  const clear = values.clear === true;
  if (clear === (values.session !== undefined)) {
    io.stderr.write(
      `frond-ear pin: give exactly one of --session <id> or --clear\n${USAGE}`,
    );
    return 1;
  }
  const ask =
    io.request ??
    ((message: CliRequest) => daemonRequest(message, io.env, 5_000));
  let result: { ok: boolean; text: string };
  try {
    result = await ask({
      type: "pin",
      ear: values.ear,
      sessionId: clear || values.session === "" ? null : values.session!,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Only a daemon that was never reached certainly pinned nothing. A timeout or a closed
    // connection can follow the daemon's write, so the outcome is unknown (#236 review).
    io.stderr.write(
      unreached(error)
        ? `frond-ear pin: nothing pinned; the daemon was not reached (${reason})\n`
        : `frond-ear pin: outcome unknown, the pin may or may not have changed (${reason}). Read \`frond-ear status --ear ${values.ear}\` before trying again or moving the seat's resume id\n`,
    );
    return 1;
  }
  if (!result.ok) {
    io.stderr.write(`frond-ear pin: ${result.text}\n`);
    return 1;
  }
  io.stdout.write(`frond-ear: ${result.text}\n`);
  return 0;
}

/** Errors raised before any request reached the daemon: nothing can have been written. */
const UNREACHED_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "EACCES",
  "ENOTDIR",
]);

function unreached(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && UNREACHED_CODES.has(code);
}
