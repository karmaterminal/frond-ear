// Unknown config keys (frond-ear#154). Every object in the config takes a fixed set of keys, and
// any other is refused at load, never ignored: a key the loader doesn't read does nothing, so the
// setting someone believes they made would silently not be in force (🍃's repro on #137, a
// `canticle.wakeClasses` that left its keys alarm-only). No imports: config.ts and the section
// parsers it calls (quota-alert, account-flip, elective) all use it.

/** A config key that is not a setting. `doctor` says what to do about it. */
export class UnknownConfigKeyError extends Error {
  /** The key's full path, as the message gives it. */
  public readonly path: string;
  /** The real setting it was likely meant to be, if one is near. */
  public readonly suggestion: string | undefined;

  public constructor(
    path: string,
    suggestion: string | undefined,
    takes: string,
  ) {
    super(
      `${path}: unknown key, not a setting${suggestion === undefined ? "" : `; did you mean ${suggestion}?`} (${takes})`,
    );
    this.name = "UnknownConfigKeyError";
    this.path = path;
    this.suggestion = suggestion;
  }
}

const NAME = /^[A-Za-z0-9_$][A-Za-z0-9_$-]*$/u;
const MAX_SHOWN = 64;

/**
 * `section`'s `key` as a path. A key that isn't a plain name is quoted, so a newline or control
 * character is never written raw into a log; one past 64 characters is cut.
 */
export function keyPath(section: string, key: string): string {
  const shown = key.length > MAX_SHOWN ? `${key.slice(0, MAX_SHOWN)}…` : key;
  if (!NAME.test(shown)) return `${section}[${JSON.stringify(shown)}]`;
  return section === "" ? shown : `${section}.${shown}`;
}

/** Optimal string alignment distance, ignoring case: a transposed pair counts as one edit. */
function distance(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  const d = Array.from({ length: x.length + 1 }, (_, i) =>
    Array.from({ length: y.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  );
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[x.length]![y.length]!;
}

/** The key of `keys` spelled nearest `key`, if it is near enough to be the one meant. */
function nearest(key: string, keys: readonly string[]): string | undefined {
  if (key.length > MAX_SHOWN) return undefined;
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of keys) {
    const edits = distance(key, candidate);
    const allowed = Math.max(
      1,
      Math.floor(Math.max(key.length, candidate.length) / 3),
    );
    if (edits <= allowed && edits < bestDistance) {
      best = candidate;
      bestDistance = edits;
    }
  }
  return best;
}

/**
 * Refuses the first key of `value` that `section` doesn't take, naming its path and, where there
 * is one, the setting it was likely meant to be: `elsewhere` names where a key that is derived,
 * or belongs to another section, really is set; otherwise a key of this section spelled nearly
 * the same. `section` is the object's own path, `""` for the top level.
 */
export function refuseUnknownKeys(
  value: Record<string, unknown>,
  section: string,
  keys: readonly string[],
  elsewhere: Readonly<Record<string, string>> = {},
): void {
  for (const key of Object.keys(value)) {
    if (keys.includes(key)) continue;
    throw new UnknownConfigKeyError(
      keyPath(section, key),
      suggestion(key, section, keys, elsewhere),
      `${section === "" ? "the config" : section} takes ${keys.join(", ")}`,
    );
  }
}

function suggestion(
  key: string,
  section: string,
  keys: readonly string[],
  elsewhere: Readonly<Record<string, string>>,
): string | undefined {
  if (Object.hasOwn(elsewhere, key)) return elsewhere[key];
  const near = nearest(key, keys);
  return near === undefined ? undefined : keyPath(section, near);
}
