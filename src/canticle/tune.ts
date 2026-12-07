// The one `canticle.tune` matcher. `hear`, the guide, delivery and the record v1 live set's
// shares all read a record through it, so "tuned here" means the same thing everywhere.
//
// A pattern is `station:stream`. In `canticle.tune` the station may be `*` and the stream is
// exact. A `canticle.autoTune` rule (binary-canticle#119 slice 1) may put `*` in any segment,
// globbed one segment at a time: the station is one segment, the stream up to four joined
// by dots, and the record must have as many stream segments as the pattern. A `*` matches
// any run of characters inside its own segment and never reaches over a `:` or a `.`:
// `mirari:wake.*` takes in `mirari:wake.cael`, never `mirari:wake` or
// `mirari:wake.cael.prior`. There is no globstar.

type Matcher = (station: string, stream: string) => boolean;

/** Compiled patterns, by text: a config holds a few dozen at most. */
const compiled = new Map<string, Matcher>();
const MAX_COMPILED = 4_096;

/** One segment's glob, as a test of one whole segment. */
function segment(glob: string): (value: string) => boolean {
  if (glob === "*") return () => true;
  if (!glob.includes("*")) return (value) => value === glob;
  const source = glob
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[^.:]*");
  const re = new RegExp(`^${source}$`, "u");
  return (value) => re.test(value);
}

function compile(pattern: string): Matcher {
  const at = pattern.indexOf(":");
  if (at < 0) return () => false;
  const station = pattern.slice(0, at);
  const stream = pattern.slice(at + 1);
  if (!stream.includes("*") && (station === "*" || !station.includes("*"))) {
    // canticle.tune's own shape: the station by name or `*`, the stream exact.
    return (s, r) => (station === "*" || station === s) && r === stream;
  }
  const first = segment(station);
  const rest = stream.split(".").map(segment);
  return (s, r) => {
    if (s.includes(":") || !first(s)) return false;
    const parts = r.split(".");
    return (
      parts.length === rest.length && rest.every((test, i) => test(parts[i]!))
    );
  };
}

/** Whether one pattern takes in a record on `station:stream`. */
export function globTunes(
  pattern: string,
  station: string,
  stream: string,
): boolean {
  let matcher = compiled.get(pattern);
  if (matcher === undefined) {
    matcher = compile(pattern);
    if (compiled.size < MAX_COMPILED) compiled.set(pattern, matcher);
  }
  return matcher(station, stream);
}

/** Does a `station:stream` tune (`*` for any station, or a glob segment) take in this record's stream? */
export function tunes(
  patterns: readonly string[],
  station: string,
  stream: string,
): boolean {
  return patterns.some((p) => globTunes(p, station, stream));
}
