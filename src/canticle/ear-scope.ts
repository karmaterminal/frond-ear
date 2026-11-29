// One ear's look at the canticle source's status, for `frond-ear status --ear <name>` (#151).
// There is one source for every ear, so its own health stays whole. What it keeps for every
// ear together, keyed by station or `station:stream` over every ear's tune, is cut to what
// this ear's applied tune takes in (🪨 on #153). The scope is an allowlist: a field this file
// doesn't know is left out, because it may be about another ear.
import { tunes } from "./tune.ts";

/**
 * The source's own state and health, which name no ear, station or stream: kept whole.
 * RecordClient (host-daemon) gives the first group, the embedded receptor the second, and a
 * refused or disabled source the last.
 */
const WHOLE = new Set([
  "source",
  "state",
  "socket",
  "lastError",
  "receiveHealth",
  "reasons",
  "lastFailure",
  "joinSnapshot",
  "joinSnapshotFrames",
  "joinSnapshotOmitted",
  "run",
  "mute",
  "breaker",
  "bind",
  "binding",
  "health",
  "onAir",
  "journal",
  "evidence",
  "reason",
]);

/**
 * Counts that add up drops over every ear's tuned shares. Beside this ear's own `omitted`
 * totals they would give the other ears' drops by subtraction. Receive health still says
 * `live_overflow_tuned` while it holds.
 */
const UNION_COUNTS = new Set(["live_overflow", "live_overflow_tuned"]);

/** The share every untuned station:stream is admitted under (records.ts). */
const UNTUNED = "untuned";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Does this ear's tune take in the live set's share `station:stream`? */
function tunedShare(patterns: readonly string[], share: string): boolean {
  const at = share.indexOf(":");
  return at > 0 && tunes(patterns, share.slice(0, at), share.slice(at + 1));
}

function pick(value: unknown, keep: (key: string) => boolean): Obj {
  return isObj(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => keep(key)))
    : {};
}

/**
 * The canticle source's status (`status`'s `canticle`) as one ear may read it:
 * - the source's own state and health (`WHOLE`), and its `counts` but `UNION_COUNTS`;
 * - `appliedTune`: only this ear's tune;
 * - `stations`: only stations this ear's tune admits (a pattern for any station, `*:`, or
 *   for that one), the rule the embedded source's `hear` already scopes them by;
 * - `liveSet`: `max`, and in `shares` and `omitted` only this ear's tuned `station:stream`
 *   and the `untuned` share. The untuned share holds what no ear tunes, and every ear's
 *   `hear` shows its drops (`untunedOmitted`), so it names no ear's stream. Left out:
 *   `size`, the sum over every share, which beside these would give the other ears' live
 *   count; and the `other` share, the tuned drops past the per-stream limit, which `hear`
 *   shows only to the ears whose streams went into it, and status can't tell which those were;
 * - anything else: left out.
 * Patterns come from the source's own `appliedTune`, the tune its shares were built from; a
 * status without one scopes every keyed field to nothing.
 */
export function canticleStatusFor(status: object, ear: string): Obj {
  const source = status as Obj;
  const applied = source.appliedTune;
  const mine =
    isObj(applied) && Object.hasOwn(applied, ear) ? applied[ear] : undefined;
  const patterns =
    Array.isArray(mine) && mine.every((p) => typeof p === "string")
      ? (mine as string[])
      : [];
  const shareKept = (share: string) =>
    share === UNTUNED || tunedShare(patterns, share);
  const out: Obj = {};
  for (const [key, value] of Object.entries(source)) {
    if (WHOLE.has(key)) out[key] = value;
    else if (key === "counts")
      out[key] = pick(value, (name) => !UNION_COUNTS.has(name));
    else if (key === "appliedTune")
      out[key] = mine === undefined ? {} : { [ear]: mine };
    else if (key === "stations")
      out[key] = pick(value, (name) =>
        patterns.some((p) => p.startsWith("*:") || p.startsWith(`${name}:`)),
      );
    else if (key === "liveSet" && isObj(value))
      out[key] = {
        ...("max" in value ? { max: value.max } : {}),
        shares: pick(value.shares, shareKept),
        omitted: pick(value.omitted, shareKept),
      };
  }
  return out;
}
