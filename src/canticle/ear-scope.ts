// One ear's look at the canticle source's status, for `frond-ear status --ear <name>` (#151).
// There is one source for every ear, so its own health stays whole. What it keeps for every
// ear together, keyed by station or `station:stream` over every ear's tune, is cut to what
// this ear's applied tune takes in (🪨 on #153). The scope is an allowlist: a field this file
// doesn't know is left out, because it may be about another ear.
import { tunes } from "./tune.ts";

/**
 * The source's own state and health, which name no ear, station or stream and count no
 * station's traffic: kept whole. RecordClient (host-daemon) gives the first group, the
 * embedded receptor the second, and a refused or disabled source the last.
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
  "run",
  "mute",
  "breaker",
  "bind",
  "binding",
  "health",
  "reason",
]);

/**
 * The `counts` kept: the source's own link, protocol and durability health. None of them
 * tallies one station's records, so none can be split by ear: a malformed or out-of-order
 * line names no station that can be trusted, and an untuned drop is no ear's record.
 * Every other count is left out, and so is any name added later: each of `datagrams`,
 * `items`, `withdrawn`, `superseded`, `expired`, `evidence`, `expired_on_arrival`,
 * `not_deliverable_*`, `snapshot_frames`, `live_overflow` and `live_overflow_tuned` adds
 * up records from every station, so it moves with another ear's traffic (🪨 on #153).
 */
const HEALTH_COUNTS = new Set([
  // embedded receptor
  "saveFailures",
  // record v1 consumer (host-daemon): lines and records it couldn't read
  "malformed_record",
  "unknown_type",
  "line_too_long",
  "depth_exceeded",
  "rec_seq_regression",
  "presence_overflow",
  // receive health reasons, each time it was raised, and a sender's `fatal`
  "records_lost",
  "joined_late",
  "run_restarted_without_bye",
  "live_overflow_untuned",
  "exit_without_bye",
  "record_version",
  "fatal",
  "malformed_bootstrap",
  "malformed_snapshot",
  // what a bootstrap or join snapshot got wrong
  "bootstrap_not_hello",
  "bootstrap_not_landing_state",
  "bootstrap_run_mismatch",
  "bootstrap_seq_order",
  "bootstrap_landing_state_fields",
  "snapshot_interrupted",
  "snapshot_unsolicited",
  "snapshot_before_bootstrap",
  "snapshot_after_end",
  "snapshot_run_mismatch",
  "snapshot_watermark_behind",
  "snapshot_watermark_changed",
  "snapshot_seq",
  "snapshot_over_cap",
  "snapshot_entry",
  "snapshot_end_mismatch",
]);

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
 * - the source's own state and health (`WHOLE`), and of its `counts` only
 *   `HEALTH_COUNTS`. Left out because each counts every station's records, so it would move
 *   with another ear's traffic: the embedded `onAir` (records on air), `journal` (guard
 *   records journaled since the last checkpoint) and `evidence` (refused datagrams by
 *   reason), and the host-daemon `joinSnapshotFrames` and `joinSnapshotOmitted` (records a
 *   join snapshot brought or left out). The state words stay: `joinSnapshot`, and
 *   `joined_late` in `reasons`;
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
      out[key] = pick(value, (name) => HEALTH_COUNTS.has(name));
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
