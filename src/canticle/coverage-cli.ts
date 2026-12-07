// `frond-ear coverage-export --ear <name> [--subject station:stream] [--cursor <c>]`
// (frond-ear#150 slice 1): one page of `coverage-export/0` from the running daemon's coverage
// recorder (canticle.coverage.enabled, read at its start). This command writes nothing. The
// daemon, capturing a first page's view, applies retention at its cut T, and writes the
// rows that dropped or were trimmed to coverage.db. No evidence is added or extended.
//
// - A first call (no cursor) captures one view at cut T, the time of the last coverage step
//   the daemon processed, and prints its first page of at most 128 rows. `page.next` is the
//   cursor for the next page of that same captured view. A cursor whose view has expired,
//   or whose source generation or applied tune moved since T, is refused: start again.
// - Times, reasons and counters only. No payload, key ids, paths or host run ids (a run is
//   a short tag). Every string passes house-export's identity check (`identityIn`) before
//   anything is printed, and a refused document prints nothing. house-export/0 is untouched.
// - The vocabulary is `evidence` and `unknown`. Any other coverage word in the document
//   refuses it whole: nothing here says `quiet`, and `signal_accounting: none` says that an
//   interval is not a claim that nothing arrived.
// - With `canticle.coverage.signals` on (slice 2) the daemon serves `coverage-export/1`: /0
//   plus `signal_accounting: "cursor/1"`, each subject's and interval's `signals`, and the
//   cursor's bounds and counters. It is its own kind, so a reader that knows only /0 refuses
//   it (fail closed). `signals.state` is `evidence` or `unknown` too, and the word `quiet`
//   anywhere refuses a document.
// `frond-ear coverage-signals --ear <name> --subject station:stream [--after <c>]` prints one
// page of one window's admission cursor (`coverage-signals/1`), under the same checks.

import { parseArgs } from "node:util";

import {
  DaemonTimeoutError,
  request as daemonRequest,
  type CliRequest,
} from "../client.ts";
import {
  COVERAGE_EXPORT_KIND,
  COVERAGE_EXPORT_KIND_SIGNALS,
  COVERAGE_SIGNALS_KIND,
} from "./coverage.ts";
import { identityIn } from "./house-cli.ts";

export interface CoverageIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
  request?: (message: CliRequest) => Promise<{ ok: boolean; text: string }>;
}

const USAGE =
  "usage: frond-ear coverage-export --ear <name> [--subject station:stream] [--cursor <c>]\n";
const DAEMON_TIMEOUT_MS = 10_000;
const WORDS = new Set(["evidence", "unknown"]);
const CONTRACTS = new Set(["host-daemon/1", "unproven"]);
const ACCOUNTING = new Set(["none", "cursor/1"]);

/** A coverage word outside the vocabulary anywhere in `doc`, or null. */
export function offVocabulary(doc: unknown): string | null {
  const walk = (value: unknown, at: string): string | null => {
    if (typeof value === "string") return /^quiet$/iu.test(value) ? at : null;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const found = walk(value[i], `${at}[${i}]`);
        if (found !== null) return found;
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        const place = at === "" ? key : `${at}.${key}`;
        if (
          key === "coverage" &&
          !(typeof item === "string" && WORDS.has(item))
        )
          return place;
        if (key === "vocabulary") {
          if (
            !Array.isArray(item) ||
            item.some((w) => typeof w !== "string" || !WORDS.has(w))
          )
            return place;
          continue;
        }
        // A signals block's state is in the same vocabulary (slice 2).
        if (
          key === "signals" &&
          typeof item === "object" &&
          item !== null &&
          "state" in item &&
          !(
            typeof (item as { state: unknown }).state === "string" &&
            WORDS.has((item as { state: string }).state)
          )
        )
          return `${place}.state`;
        if (typeof item === "string" && /^quiet$/iu.test(item)) return place;
        const found = walk(item, place);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(doc, "");
}

const SIGNALS_USAGE =
  "usage: frond-ear coverage-signals --ear <name> --subject station:stream [--after <c>]\n";

/** `frond-ear coverage-signals` (slice 2): one page of a window's admission cursor. */
export async function runCoverageSignals(
  argv: string[],
  io: CoverageIo,
): Promise<number> {
  let values: { ear?: string; subject?: string; after?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        subject: { type: "string" },
        after: { type: "string" },
      },
    }));
  } catch {
    io.stderr.write(SIGNALS_USAGE);
    return 2;
  }
  if (!values.ear || !values.subject) {
    io.stderr.write(SIGNALS_USAGE);
    return 2;
  }
  return await ask(
    "coverage-signals",
    {
      type: "coverage_signals",
      ear: values.ear,
      subject: values.subject,
      ...(values.after !== undefined ? { after: values.after } : {}),
    },
    [COVERAGE_SIGNALS_KIND],
    io,
  );
}

/** The kinds `coverage-export` prints; a reader made before /1 knew only /0. */
export const EXPORT_KINDS: readonly string[] = [
  COVERAGE_EXPORT_KIND,
  COVERAGE_EXPORT_KIND_SIGNALS,
];

export async function runCoverageExport(
  argv: string[],
  io: CoverageIo,
  accept: readonly string[] = EXPORT_KINDS,
): Promise<number> {
  let values: { ear?: string; subject?: string; cursor?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        subject: { type: "string" },
        cursor: { type: "string" },
      },
    }));
  } catch {
    io.stderr.write(USAGE);
    return 2;
  }
  if (values.ear === undefined || values.ear === "") {
    io.stderr.write(USAGE);
    return 2;
  }
  return await ask(
    "coverage-export",
    {
      type: "coverage_export",
      ear: values.ear,
      ...(values.subject !== undefined ? { subject: values.subject } : {}),
      ...(values.cursor !== undefined ? { cursor: values.cursor } : {}),
    },
    accept,
    io,
  );
}

/** Ask the daemon, then print its document only if every check passes; otherwise nothing. */
async function ask(
  command: string,
  message: CliRequest,
  accept: readonly string[],
  io: CoverageIo,
): Promise<number> {
  const send =
    io.request ??
    ((m: CliRequest) => daemonRequest(m, io.env, DAEMON_TIMEOUT_MS));
  let result: { ok: boolean; text: string };
  try {
    result = await send(message);
  } catch (error) {
    io.stderr.write(
      `frond-ear ${command}: daemon not reached (${error instanceof DaemonTimeoutError ? "timeout" : "unreachable"}); nothing was printed\n`,
    );
    return 1;
  }
  if (!result.ok) {
    io.stderr.write(`frond-ear ${command}: ${result.text}\n`);
    return 1;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(result.text);
  } catch {
    doc = undefined;
  }
  if (
    typeof doc !== "object" ||
    doc === null ||
    !accept.includes((doc as { kind?: unknown }).kind as string)
  ) {
    io.stderr.write(
      `frond-ear ${command}: refused: the daemon's answer is not ${accept.join(" or ")}; nothing was printed\n`,
    );
    return 1;
  }
  const word = offVocabulary(doc);
  if (word !== null) {
    io.stderr.write(
      `frond-ear ${command}: refused: a coverage word outside evidence/unknown at ${word}; nothing was printed\n`,
    );
    return 1;
  }
  // The kind, the source contract and the accounting word are this format's own constants
  // (each carries a `/`): checked against their closed lists, and only then left out of the
  // identity pass.
  const {
    kind: _kind,
    signal_accounting: accounting,
    ...rest
  } = doc as Record<string, unknown>;
  if (accounting !== undefined && !ACCOUNTING.has(accounting as string)) {
    io.stderr.write(
      `frond-ear ${command}: refused: an unknown signal_accounting; nothing was printed\n`,
    );
    return 1;
  }
  const source = rest.source as Record<string, unknown> | undefined;
  if (source !== undefined) {
    if (
      typeof source !== "object" ||
      source === null ||
      !CONTRACTS.has(source.contract as string)
    ) {
      io.stderr.write(
        `frond-ear ${command}: refused: an unknown source contract; nothing was printed\n`,
      );
      return 1;
    }
    const { contract: _contract, ...others } = source;
    rest.source = others;
  }
  const found = identityIn(rest);
  if (found.length > 0) {
    io.stderr.write(
      `frond-ear ${command}: refused: identity-shaped output at ${found.map((f) => `${f.at} (${f.reason})`).join(", ")}; nothing was printed\n`,
    );
    return 1;
  }
  io.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  return 0;
}
