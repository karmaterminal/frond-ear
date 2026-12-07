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
  /** For `unknown_key`: the real setting it was likely meant to be, if one is near. */
  suggestion?: string;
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
/** A run of digits as long as a Discord id: a channel's, a user's, any snowflake. */
const SNOWFLAKES = /\d{15,}/gu;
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
/** Where the fix is, when one ear's view leaves out the hint. */
const FIX_ELSEWHERE =
  "frond-ear status on the daemon's host, or frond-ear doctor, gives the reason and the fix";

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
      ...(error.suggestion === undefined
        ? {}
        : { suggestion: error.suggestion }),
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

/** The ear a view is for, and what of the running config it may name (#155). */
export interface ViewScope {
  ear: string;
  /** The running config's ears. */
  ears: readonly string[];
  /** This ear's channels in the running config. */
  channels: readonly string[];
}

/**
 * What `status` says of a standing refusal (`scope` undefined), or what one ear's view says
 * (#155). An ear's view always says when, how often, since when, what config is in force and
 * what a restart would do. It says a syntax error only where the JSON breaks (V8 quotes the
 * file around it, and a file that isn't JSON names no ears to check that against), and an
 * unreadable file only its error code. While no other ear exists (in the running config or the
 * refused file), it repeats the rest of the loader's words whole; otherwise only where they
 * can't be another ear's:
 * - an unknown key only when it is a setting misspelt or misplaced (the loader names the real
 *   one: a key near no setting could be an id or a station), its words name no other ear, and
 *   every id in them is one of this ear's own channels;
 * - a value the loader quotes never (it can be any ear's).
 * Fails closed: a name found anywhere in the words withholds them, even inside another word.
 * What stays open: another ear's own word (a station's name, say) written as a key, close
 * enough to a real setting's name for the loader to suggest it: within about a third of its
 * letters, and at the top level any second-level setting's (a station `labs` gets `labels`).
 */
export function refusalView(
  standing: StandingRefusal,
  loadedAt: number,
  scope?: ViewScope,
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
  const fix = words.hint ?? FIX_ELSEWHERE;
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

function earWords(refusal: ConfigRefusal, scope: ViewScope): Words {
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
      if (others.size === 0) {
        return whole;
      }
      const text = [whole.path, whole.reason, whole.hint].join("\n");
      const own =
        refusal.suggestion !== undefined &&
        ![...others].some((name) => text.includes(name)) &&
        (text.match(SNOWFLAKES) ?? []).every((id) =>
          scope.channels.includes(id),
        );
      return own ? whole : { withheld: WITHHELD };
    }
    case "invalid":
      return others.size === 0 ? wholeWords(refusal) : { withheld: WITHHELD };
  }
}

/**
 * What a session told of a refusal was told: its view's words, without the times. A syntax
 * error is one thing to be told, wherever the file breaks: an editor saving as it goes breaks
 * it at a new place each save, and ear_status says where it is now.
 */
export function refusalWords(view: RefusalView): string {
  return view.kind === "syntax"
    ? "syntax"
    : JSON.stringify([view.path, view.reason, view.hint, view.withheld]);
}

/** What a session is told of a standing refusal, as its ear's view says it. */
export function refusalNotice(view: RefusalView): Notification {
  const fix =
    view.hint === undefined
      ? `${FIX_ELSEWHERE}, and ear_status (reloadRejected) says whether it still stands`
      : "ear_status (reloadRejected) gives the fix and says whether it still stands";
  return {
    content: `frond-ear refused a change to its config file at ${view.at}: ${view.reason ?? LEFT_OUT}. It is still running on the config it loaded at ${view.runningConfigLoadedAt}, but its next restart would exit 1 on this file and the ear would go silent. Tell whoever keeps this seat's config; ${fix}.`,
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
    const reason = error instanceof Error ? error.message : "unknown";
    let told: number | undefined;
    try {
      told = daemon.reloadRejected(configRefusal(error, document));
    } catch {
      // Inside a timer, a throw would stop the daemon, and its restart would exit 1 on this
      // file: the very silence #189 is for. The journal line below still says the refusal.
    }
    logger.log(
      "error",
      "config.reload_rejected",
      told === undefined ? { reason, toldFailed: true } : { reason, told },
    );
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
