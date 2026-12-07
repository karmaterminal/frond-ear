import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * A ledger store found corrupt when the daemon opened it, set aside whole, and replaced
 * by a fresh store (#115). Recorded in the fresh store, so ear_status keeps saying it.
 */
export interface StoreReset {
  /** When the store was set aside and the fresh one started. */
  at: number;
  /** Where the corrupt database file is kept now (never deleted). */
  keptAt: string;
  /** Every file moved, sidecars first, the database last. */
  moved: string[];
  /** What SQLite said: its error text, or quick_check's first findings. */
  error: string;
  /**
   * Set when the start that set the store aside never recorded it (its fresh store
   * failed, or the process died) and a later start recorded it from the reset marker:
   * that marker's path, and when.
   */
  recoveredFrom?: string;
  recoveredAt?: number;
}

/**
 * What a reset marker holds: when, why, and where the store went. Written beside the
 * store before anything moves, so a start whose fresh store fails still leaves a trace
 * the next start records (Deep Dive No. 2 §08). Paths, a time and SQLite's own words:
 * never ledger content.
 */
interface ResetMarker {
  frondEar: "store-reset-marker";
  version: 1;
  at: number;
  atIso: string;
  store: string;
  keptAt: string;
  moving: string[];
  error: string;
}

/** A reset marker no live store has recorded yet, and the reset it describes. */
export interface PendingReset {
  marker: string;
  reset: StoreReset;
}

/** A pending marker that is not believed, and why: reported, never acted on. */
export interface IgnoredMarker {
  marker: string;
  reason: string;
}

/**
 * SQLite's primary result codes that mean the file itself is damaged (SQLITE_CORRUPT, 11)
 * or is not a database at all (SQLITE_NOTADB, 26). Nothing else sets a store aside: BUSY
 * and LOCKED (another process holds it), CANTOPEN (permissions, a missing directory),
 * IOERR, FULL, READONLY and the rest are refused as they always were, so a healthy store
 * is never moved for a cause that would pass.
 */
const CORRUPTION_CODES = new Set([11, 26]);

/** The files SQLite keeps beside a database, which belong to it and move with it. */
const SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** quick_check found damage that no statement of opening ran into. */
export class StoreCorruptError extends Error {
  public constructor(findings: string) {
    super(`quick_check: ${findings}`);
    this.name = "StoreCorruptError";
  }
}

/** A corrupt store that could not be set aside: the daemon refuses to start. */
export class StoreSetAsideError extends Error {
  public constructor(
    path: string,
    target: string,
    corruption: string,
    cause: unknown,
    moved: string[],
  ) {
    super(
      `the ledger store ${path} is corrupt (${corruption}) and could not be moved aside to ${target}: ${errorText(cause)}; ` +
        `refusing to start, nothing was deleted. ` +
        (moved.length > 0
          ? `Already moved: ${moved.join(", ")}. `
          : "Nothing was moved. ") +
        `Move ${path} and any ${SIDECARS.map((suffix) => `${path}${suffix}`).join(", ")} aside together by hand, then start again (docs/recovery.md).`,
    );
    this.name = "StoreSetAsideError";
  }
}

/** The furthest JavaScript's Date reaches either side of the epoch: ±8.64e15 ms. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/**
 * How far past this start's own clock a marker's `at` may be and still be believed. The
 * writer stamps `at` from the clock of the start that set the store aside, so a later
 * start sees it in the past unless the clock stepped back between them: an NTP step at
 * boot is seconds, a hardware clock kept in local time is up to 14 hours. Past a day it
 * is damage, not skew, and believing it would move the custody boundary there and leave
 * custody unknown until then. A marker refused for this is not consumed: it stays
 * pending, reported, and the first start whose clock has reached it believes it.
 */
const MARKER_FUTURE_SLACK_MS = 86_400_000;

/** True when `ms` is a whole millisecond JavaScript's Date can hold. */
export function isDateTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && Math.abs(ms) <= MAX_DATE_MS;
}

/**
 * `ms` as an ISO time, or `<ms> (not a valid time)`: a stored time is shown, never
 * thrown on (🌫's review of cb3ce22: one outside the Date range made ear_status throw).
 */
export function timeText(ms: number): string {
  return isDateTime(ms)
    ? new Date(ms).toISOString()
    : `${String(ms)} (not a valid time)`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True only when `error` says the store file is damaged: a node:sqlite error whose
 * primary result code is SQLITE_CORRUPT or SQLITE_NOTADB (extended codes reduce to
 * these), or quick_check's own finding. Everything else is not corruption.
 */
export function isStoreCorruption(error: unknown): boolean {
  if (error instanceof StoreCorruptError) {
    return true;
  }
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { code, errcode } = error as { code?: unknown; errcode?: unknown };
  return (
    code === "ERR_SQLITE_ERROR" &&
    typeof errcode === "number" &&
    CORRUPTION_CODES.has(errcode & 0xff)
  );
}

/**
 * Looks at the store at `path` read-only: SQLite's quick_check over every page. Returns
 * the corruption found (an error to record), or undefined for a sound store. Throws
 * anything that is not corruption, unchanged: a locked or busy store, one it can't open.
 * Read-only on purpose: closing a read-write connection to a file SQLite can't read
 * removes its -wal and -shm (seen with node 26's SQLite on a garbage file), and closing
 * one to a sound WAL store checkpoints it. A read-only one does neither.
 */
export function probeStore(path: string): unknown {
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(path, { readOnly: true });
    const findings = (
      probe.prepare("PRAGMA quick_check").all() as Array<{
        quick_check: string;
      }>
    ).map((row) => row.quick_check);
    if (findings.length === 1 && findings[0] === "ok") {
      return undefined;
    }
    return new StoreCorruptError(findings.join("; ").slice(0, 500));
  } catch (error) {
    if (isStoreCorruption(error)) {
      return error;
    }
    throw error;
  } finally {
    try {
      probe?.close();
    } catch {
      // Never opened: nothing holds the file.
    }
  }
}

/** 2026-11-26T14:30:05.123Z → 20261126T143005.123Z: sortable, no colons. */
function stamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/gu, "");
}

/**
 * Moves the store at `path` and its sidecars aside to `<path>.corrupt-<UTC stamp>` (plus
 * the same suffixes), in the same directory, never overwriting an earlier quarantine.
 * Sidecars move first and the database last: a crash part way leaves the corrupt
 * database in place to be found again, never a fresh database beside an old WAL that
 * SQLite would replay into it. Deletes nothing. Throws StoreSetAsideError, having moved
 * what it already moved, when a rename fails. The caller must have closed every
 * connection to the store first.
 */
export function setStoreAside(
  path: string,
  corruption: unknown,
  now: number,
): StoreReset {
  const base = `${path}.corrupt-${stamp(now)}`;
  let keptAt = base;
  for (let n = 1; taken(path, keptAt); n++) {
    keptAt = `${base}-${n}`;
  }
  const error = errorText(corruption);
  const suffixes = [...SIDECARS, ""].filter(
    (suffix) => suffix === "" || existsSync(`${path}${suffix}`),
  );
  // The marker first: once anything moves, a start that fails before its fresh store
  // records the reset still leaves this for the next start to find.
  const marker = markerPath(path, keptAt);
  try {
    writeMarker(path, marker, {
      frondEar: "store-reset-marker",
      version: 1,
      at: now,
      atIso: new Date(now).toISOString(),
      store: path,
      keptAt,
      moving: suffixes.map((suffix) => `${keptAt}${suffix}`),
      error,
    });
  } catch (cause) {
    throw new StoreSetAsideError(
      path,
      `${marker} (the reset marker, written before anything moves)`,
      error,
      cause,
      [],
    );
  }
  const moved: string[] = [];
  for (const suffix of suffixes) {
    const from = `${path}${suffix}`;
    const to = `${keptAt}${suffix}`;
    try {
      renameSync(from, to);
    } catch (cause) {
      throw new StoreSetAsideError(path, to, error, cause, moved);
    }
    moved.push(to);
  }
  return { at: now, keptAt, moved, error };
}

function taken(path: string, keptAt: string): boolean {
  const marker = markerPath(path, keptAt);
  return (
    [...SIDECARS, ""].some((suffix) => existsSync(`${keptAt}${suffix}`)) ||
    existsSync(marker) ||
    existsSync(recordedPath(marker))
  );
}

const MARKER_SUFFIX = ".json";
const RECORDED_SUFFIX = ".recorded.json";

/** `<db>.corrupt-<stamp>` → `<db>.reset-<stamp>.json`, beside it. */
function markerPath(path: string, keptAt: string): string {
  return `${path}.reset-${keptAt.slice(`${path}.corrupt-`.length)}${MARKER_SUFFIX}`;
}

function recordedPath(marker: string): string {
  return `${marker.slice(0, -MARKER_SUFFIX.length)}${RECORDED_SUFFIX}`;
}

/**
 * fsync errors that mean the file system can't sync a directory at all, as opposed to a
 * sync that failed (EIO and the rest), which refuses (🌫's review of 4723d24).
 */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Written whole, read back whole and synced, file and directory, before the first
 * rename; never overwrites. Throws if any of that fails, so nothing moves: a short write
 * (writeSync returns fewer bytes than asked, as under a file-size limit) is written on
 * from where it stopped, and one that makes no progress or reads back different throws.
 */
function writeMarker(path: string, marker: string, content: ResetMarker): void {
  const bytes = Buffer.from(`${JSON.stringify(content, null, 2)}\n`, "utf8");
  const fd = openSync(marker, "wx", 0o600);
  try {
    for (let offset = 0; offset < bytes.length; ) {
      const written = writeSync(
        fd,
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (written <= 0) {
        throw new Error(
          `the reset marker took ${offset} of ${bytes.length} bytes, then none`,
        );
      }
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const back = readFileSync(marker);
  if (!back.equals(bytes) || "reason" in readMarker(path, marker, content.at)) {
    throw new Error(
      `the reset marker reads back ${back.length} bytes, not the ${bytes.length} written`,
    );
  }
  if (process.platform === "win32") {
    return; // A directory can't be opened to sync there; the file itself is synced.
  }
  const directory = openSync(dirname(marker), "r");
  try {
    fsyncSync(directory);
  } catch (error) {
    if (
      !DIRECTORY_SYNC_UNSUPPORTED.has(
        String((error as { code?: unknown }).code),
      )
    ) {
      throw error;
    }
  } finally {
    closeSync(directory);
  }
}

/**
 * Every reset marker beside the store at `path` that no store has recorded yet, oldest
 * first. A marker is believed only when it agrees with itself and with the disk (🕯's
 * review of 4723d24): it names this store, its keptAt is the quarantine its own name
 * says, its moving list is that quarantine's database last with only the store's
 * sidecars before it, and the quarantined database itself is there. Anything else is
 * skipped: a marker cut off as it was written (before anything moved), or a set-aside
 * cut off after its sidecars moved but before the database did, whose store was then
 * found again where it was and set aside by that start.
 */
export function pendingResets(
  path: string,
  now: number,
): {
  pending: PendingReset[];
  ignored: IgnoredMarker[];
} {
  const directory = dirname(path);
  const prefix = `${basename(path)}.reset-`;
  const pending: PendingReset[] = [];
  const ignored: IgnoredMarker[] = [];
  for (const name of readdirSync(directory)) {
    if (
      !name.startsWith(prefix) ||
      !name.endsWith(MARKER_SUFFIX) ||
      name.endsWith(RECORDED_SUFFIX)
    ) {
      continue;
    }
    const marker = join(directory, name);
    const read = readMarker(path, marker, now);
    if ("reason" in read) {
      ignored.push({ marker, reason: read.reason });
      continue;
    }
    const content = read.marker;
    const { keptAt } = content;
    if (statSync(keptAt, { throwIfNoEntry: false })?.isFile() !== true) {
      ignored.push({
        marker,
        reason: `its quarantined database ${keptAt} is not there (a set-aside cut off before the database moved)`,
      });
      continue;
    }
    pending.push({
      marker,
      reset: {
        at: content.at,
        keptAt,
        moved: content.moving.filter((file) => existsSync(file)),
        error: content.error,
      },
    });
  }
  return { pending: pending.sort((a, b) => a.reset.at - b.reset.at), ignored };
}

/**
 * The marker at `marker` for the store at `path`, if it is whole, is a marker object
 * with every field of the right type, and agrees with itself; otherwise why not. Never
 * throws on what the file holds (🌫's review of fbef9c2: `null` read a property of null
 * and stopped a healthy store's start). `now` is the reading start's clock: `at` must be
 * a time the writer could have stamped (see markerTimeProblem).
 */
function readMarker(
  path: string,
  marker: string,
  now: number,
): { marker: ResetMarker } | { reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(marker, "utf8")) as unknown;
  } catch (error) {
    return { reason: `not readable as JSON (${errorText(error)})` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      reason: `not a marker object (${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed})`,
    };
  }
  const content = parsed as Record<string, unknown>;
  const types: Array<[keyof ResetMarker, string]> = [
    ["frondEar", "string"],
    ["version", "number"],
    ["at", "number"],
    ["atIso", "string"],
    ["store", "string"],
    ["keptAt", "string"],
    ["error", "string"],
  ];
  for (const [field, type] of types) {
    if (typeof content[field] !== type) {
      return { reason: `field ${field} is not a ${type}` };
    }
  }
  const moving = content.moving;
  if (
    !Array.isArray(moving) ||
    !moving.every((file): file is string => typeof file === "string")
  ) {
    return { reason: "field moving is not a list of paths" };
  }
  const name = basename(marker);
  const prefix = `${basename(path)}.reset-`;
  if (!name.startsWith(prefix) || !name.endsWith(MARKER_SUFFIX)) {
    return { reason: "not named as a marker for this store" };
  }
  const keptAt = `${path}.corrupt-${name.slice(prefix.length, -MARKER_SUFFIX.length)}`;
  const allowed = [...SIDECARS, ""].map((suffix) => `${keptAt}${suffix}`);
  if (content.frondEar !== "store-reset-marker" || content.version !== 1) {
    return { reason: "not a version 1 store-reset marker" };
  }
  const timeProblem = markerTimeProblem(
    content.at as number,
    content.atIso as string,
    name.slice(prefix.length, -MARKER_SUFFIX.length),
    now,
  );
  if (timeProblem !== undefined) {
    return { reason: timeProblem };
  }
  if (content.store !== path) {
    return { reason: "names another store" };
  }
  if (content.keptAt !== keptAt) {
    return { reason: "its keptAt is not the quarantine its name says" };
  }
  if (
    moving.length === 0 ||
    moving.at(-1) !== keptAt ||
    !moving.every(
      (file, index) =>
        allowed.includes(file) &&
        // In the order they move: each later in the list than the one before.
        (index === 0 ||
          allowed.indexOf(file) > allowed.indexOf(moving[index - 1]!)),
    )
  ) {
    return {
      reason:
        "its moving list is not its quarantine's files in move order, database last",
    };
  }
  return { marker: content as unknown as ResetMarker };
}

/**
 * Why `at` is not a time this marker's writer stamped, or undefined when it is (🌫's
 * review of cb3ce22: a finite `at` outside the Date range was recorded as a reset, moved
 * the custody boundary to it, and made every later ear_status throw). The writer takes
 * `at` from its clock, writes `atIso` as its ISO time and names the marker by its stamp,
 * so all three agree; `at` is a whole millisecond from the epoch (a running clock reads
 * no earlier) to a day past the reading start's clock (MARKER_FUTURE_SLACK_MS).
 */
function markerTimeProblem(
  at: number,
  atIso: string,
  nameStamp: string,
  now: number,
): string | undefined {
  const shown = String(at);
  if (!Number.isInteger(at)) {
    return `its at (${shown}) is not a whole millisecond`;
  }
  if (!isDateTime(at)) {
    return `its at (${shown}) is outside the times JavaScript's Date can hold`;
  }
  if (at < 0) {
    return `its at (${shown}) is before the Unix epoch`;
  }
  if (at > now + MARKER_FUTURE_SLACK_MS) {
    return `its at (${timeText(at)}) is more than a day after this start's clock (${timeText(now)}); a start whose clock has reached it will believe it`;
  }
  if (atIso !== new Date(at).toISOString()) {
    return `its atIso is not its at (${timeText(at)})`;
  }
  const own = stamp(at);
  if (
    nameStamp !== own &&
    !(
      nameStamp.startsWith(`${own}-`) &&
      /^[1-9][0-9]*$/u.test(nameStamp.slice(own.length + 1))
    )
  ) {
    return `its name's stamp is not its at (${timeText(at)})`;
  }
  return undefined;
}

/**
 * The live store holds the reset now: the marker is kept, renamed, so it is never read
 * again (clearing the record clears the report) and nothing is deleted. Best effort: a
 * marker left pending is found again and matched to the record by where the store went.
 */
export function markRecorded(marker: string): void {
  try {
    renameSync(marker, recordedPath(marker));
  } catch {
    // Matched to its record on the next start instead.
  }
}
