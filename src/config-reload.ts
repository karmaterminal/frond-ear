// A live reload of the config file, and what a refused one leaves standing (frond-ear#189).
// The daemon reloads its config when the file changes (#89). When the loader refuses the file
// (#188's unknown key, a bad value, broken JSON, a file gone), the running config stays in
// force, and the next restart (a deploy, a reboot, a crash) would exit 1 on that same file: the
// ear would go silent, which looks just like a quiet room. So the refusal stays where a session
// and its owner look (ear_status, `frond-ear status`, doctor) until a reload is taken, and each
// attached session is told once.
import { parseConfig, readConfigDocument, type Config } from "./config.ts";
import {
  escapeUnsafe,
  UnknownConfigKeyError,
  unknownKeyHint,
} from "./config-keys.ts";
import type { StructuredLogger } from "./logger.ts";
import type { Notification } from "./render.ts";
import { timeText } from "./store-recovery.ts";

/**
 * How the loader refused a file. What one ear's view repeats of a refusal depends on it:
 * `unknown_key` words are key names and paths (#188 escapes them), `invalid` ones can quote a
 * value, and V8's `syntax` message quotes the file around the break.
 */
export type RefusalKind = "unknown_key" | "invalid" | "syntax" | "unreadable";

/** Why the loader refused a reload. */
export interface ConfigRefusal {
  kind: RefusalKind;
  /** The loader's words, control and format characters escaped, at most REASON_MAX long. */
  reason: string;
  /** For `unknown_key`: its path, the first such key the loader met (the file may hold more). */
  path?: string;
  /** What to do about it. */
  hint: string;
  /** For `syntax`: where the JSON breaks, when V8 says ("line 3 column 9"). */
  where?: string;
  /** For `unreadable`: the file system's code (ENOENT, EACCES…), when there is one. */
  code?: string;
  /** The names the refused file gives its ears (none when it isn't JSON). */
  ears: string[];
}

/** A refused reload standing: the latest refusal, and how long reloads have been refused. */
export interface StandingRefusal {
  refusal: ConfigRefusal;
  /** The latest refused reload. */
  at: number;
  /** The first reload refused since the running config was loaded. */
  since: number;
  /** Reloads refused since the running config was loaded. */
  refusals: number;
}

/** What `status` and ear_status show of a standing refusal, as `reloadRejected`. */
export interface RefusalView {
  said: string;
  kind: RefusalKind;
  at: string;
  since: string;
  refusals: number;
  runningConfigLoadedAt: string;
  path?: string;
  reason?: string;
  hint?: string;
  /** In one ear's view, why the loader's words are left out. */
  withheld?: string;
}

const REASON_MAX = 600;
const CODE = /^E[A-Z]{2,15}$/u;
const POSITION = /\bat position (\d+)(?: \(line (\d+) column (\d+)\))?/u;

const INVALID_HINT =
  "fix the field the reason names (docs/onboarding.md lists every field)";
const SYNTAX_HINT =
  "make the file valid JSON again where the reason says (a trailing comma, a missing comma or quote, and a comment are the usual causes)";
const UNREADABLE_HINT =
  "put the config file back where the daemon reads it (FROND_EAR_CONFIG), readable by the daemon: its next start reads the same path";
const WITHHELD =
  "the reason names another ear, or quotes a value that may be another ear's, so this ear's view leaves out the reason, path and hint: frond-ear status on the daemon's host, or frond-ear doctor, gives them";
/** The reason, in a sentence, when one ear's view leaves it out. */
const LEFT_OUT =
  "its reason names another ear or may quote another ear's value, so this ear's view leaves it out";

/**
 * The refusal `error` makes, thrown while reading or checking a config file. `document` is
 * what the file held as JSON, undefined when reading or parsing it failed.
 */
export function configRefusal(
  error: unknown,
  document: unknown,
): ConfigRefusal {
  const ears = declaredEars(document);
  const message = error instanceof Error ? error.message : "unknown";
  const escaped = escapeUnsafe(message);
  const reason =
    escaped.length > REASON_MAX
      ? `${escaped.slice(0, REASON_MAX - 1)}…`
      : escaped;
  if (error instanceof UnknownConfigKeyError) {
    return {
      kind: "unknown_key",
      reason,
      path: error.path,
      hint: unknownKeyHint(error),
      ears,
    };
  }
  if (document !== undefined) {
    return { kind: "invalid", reason, hint: INVALID_HINT, ears };
  }
  if (error instanceof SyntaxError) {
    const position = POSITION.exec(message);
    const where =
      position === null
        ? undefined
        : position[2] === undefined
          ? `position ${position[1]}`
          : `line ${position[2]} column ${position[3]}`;
    return {
      kind: "syntax",
      reason,
      ...(where === undefined ? {} : { where }),
      hint: SYNTAX_HINT,
      ears,
    };
  }
  const code = (error as { code?: unknown } | null)?.code;
  return {
    kind: "unreadable",
    reason,
    ...(typeof code === "string" && CODE.test(code) ? { code } : {}),
    hint: UNREADABLE_HINT,
    ears,
  };
}

/** The ear names a config document gives, unchecked: what a refused file may name. */
function declaredEars(document: unknown): string[] {
  const ears = (document as { ears?: unknown } | null | undefined)?.ears;
  return typeof ears === "object" && ears !== null && !Array.isArray(ears)
    ? Object.keys(ears)
    : [];
}

/**
 * What `status` says of a standing refusal (`scope` undefined), or what one ear's view says
 * (#155): `scope.ears` are the running config's ears. An ear's view always says when, how
 * often, since when, what config is in force and what a restart would do. It repeats the
 * loader's own words only where they can't be another ear's: a key path that names no other
 * ear (of the running config or the refused file); a value the loader quotes only when no
 * other ear exists. A syntax error says only where the JSON breaks (V8 quotes the file around
 * it), and an unreadable file only its error code. Fails closed: a name found anywhere in the
 * words withholds them, even where it is only part of another word.
 */
export function refusalView(
  standing: StandingRefusal,
  loadedAt: number,
  scope?: { ear: string; ears: readonly string[] },
): RefusalView {
  const { refusal } = standing;
  const words =
    scope === undefined ? wholeWords(refusal) : earWords(refusal, scope);
  const at = timeText(standing.at);
  const since = timeText(standing.since);
  const loaded = timeText(loadedAt);
  const count =
    standing.refusals > 1
      ? `, and has refused ${standing.refusals} reloads since ${since}`
      : "";
  const fix =
    words.hint === undefined
      ? "frond-ear status on the daemon's host, or frond-ear doctor, says how"
      : words.hint;
  return {
    said: `frond-ear refused a change to its config file at ${at}${count}: ${words.reason ?? LEFT_OUT}. It is still running on the config it loaded at ${loaded}, but its next restart (a deploy, a reboot, a crash) would exit 1 on this file and the ear would go silent. Fix the file before then: ${fix}. The daemon reloads the file when it changes, and this record goes once a reload is taken.`,
    kind: refusal.kind,
    at,
    since,
    refusals: standing.refusals,
    runningConfigLoadedAt: loaded,
    ...words,
  };
}

type Words = Pick<RefusalView, "path" | "reason" | "hint" | "withheld">;

function wholeWords(refusal: ConfigRefusal): Words {
  return {
    ...(refusal.path === undefined ? {} : { path: refusal.path }),
    reason: refusal.reason,
    hint: refusal.hint,
  };
}

function earWords(
  refusal: ConfigRefusal,
  scope: { ear: string; ears: readonly string[] },
): Words {
  const others = new Set([...scope.ears, ...refusal.ears]);
  others.delete(scope.ear);
  switch (refusal.kind) {
    case "syntax":
      return {
        reason: `the file is not valid JSON${refusal.where === undefined ? "" : ` at ${refusal.where}`}`,
        hint: refusal.hint,
      };
    case "unreadable":
      return {
        reason: `the file could not be read${refusal.code === undefined ? "" : ` (${refusal.code})`}`,
        hint: refusal.hint,
      };
    case "unknown_key": {
      const whole = wholeWords(refusal);
      const text = [whole.path, whole.reason, whole.hint].join("\n");
      return [...others].some((name) => text.includes(name))
        ? { withheld: WITHHELD }
        : whole;
    }
    case "invalid":
      return others.size === 0 ? wholeWords(refusal) : { withheld: WITHHELD };
  }
}

/** What an attached session is told when a reload is refused: once per refusal. */
export function refusalNotice(view: RefusalView): Notification {
  return {
    content: `frond-ear refused a change to its config file at ${view.at}: ${view.reason ?? LEFT_OUT}. It is still running on the config it loaded at ${view.runningConfigLoadedAt}, but its next restart would exit 1 on this file and the ear would go silent. Tell whoever keeps this seat's config; ear_status (reloadRejected) gives the fix and says whether it still stands.`,
    meta: { kind: "reload_rejected" },
  };
}

/** What a reload needs of the daemon. */
export interface Reloadable {
  reloadConfig(config: Config): void;
  /** Keeps the refusal standing; returns how many sessions were told of it. */
  reloadRejected(refusal: ConfigRefusal): number;
}

/**
 * Reloads the config file at `path` into `daemon`, as the daemon's watcher does when the file
 * changes. A config that loads is taken, exactly as before #189, and a refusal standing goes
 * with it. A file the loader refuses leaves the running config in force; the daemon keeps the
 * refusal standing, and the journal says it (`config.reload_rejected`).
 */
export function reloadConfigFile(
  daemon: Reloadable,
  path: string,
  logger: StructuredLogger,
): void {
  let document: unknown;
  let config: Config;
  try {
    document = readConfigDocument(path);
    config = parseConfig(document);
  } catch (error) {
    const told = daemon.reloadRejected(configRefusal(error, document));
    logger.log("error", "config.reload_rejected", {
      reason: error instanceof Error ? error.message : "unknown",
      told,
    });
    return;
  }
  try {
    daemon.reloadConfig(config);
  } catch (error) {
    // reloadConfig puts the config in force first: it was taken, and a later step threw.
    logger.log("error", "config.reload_failed", {
      reason: error instanceof Error ? error.message : "unknown",
      taken: true,
    });
    return;
  }
  logger.log("info", "config.reloaded");
}
