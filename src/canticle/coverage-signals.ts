// Signal accounting, the metadata admission cursor (frond-ear#150 slice 2; gloss's workorder
// 7251307604 under 🌫's scope ruling and pins 7251324300).
//
// Slice 1 says the ear could hear a stream. This says what arrived while it could: every
// verified surface item, counted once by identity as it arrives, in a *window* bound 1:1 to an
// open interval. It never says `quiet`; that is a later slice's judgment, and it needs #122.
//
// - What an arrival is: the consumer projects it at the validated verified/surface/item boundary,
//   before its expiry and live-set decisions (records.ts `#parseFrame`), so an item that arrives
//   expired, or that the live set refuses or later evicts, is still an arrival. Only the fields
//   of `CoverageArrival` reach this module, and only some of those are kept (below).
// - Identity is (station, stream, epoch, seq) under the subject's bound key; seq is compared as a
//   BigInt, never a JS number. The dedup set is per subject, not per window, and holds each
//   identity until its local expiry plus 5 s (delivery's tombstone rule). Within that horizon
//   a copy is a `repeat`; past it the identity is forgotten, so totals are "at most once within
//   the horizon", never "exactly once". A subject's key rebinding clears its set: a new signer
//   inherits nothing from the old one.
// - An unseen identity read live and unexpired is `novel`; read live but already past its local
//   expiry it is `expired_on_arrival`, an arrival and never a fresh signal; first met in a join
//   snapshot or as a resurfaced copy it is `seeded` (current state, not history), neither novel
//   nor a repeat. A novel item below its window's high-water within the same epoch, or from an
//   older epoch than the window's newest, is also `late`; a newer epoch starting low is not.
// - `last_novel_at` is this ear's local step time of the window's newest novel arrival (late ones
//   included): never a station's issue time or a snapshot's inherited first-heard time. An
//   expired, repeated or seeded arrival never moves it.
// - Order inside a step is the event: an arrival after a break in the same step is no window's
//   (the old one closed, and a new one opens only after a fresh baseline). A live arrival in the
//   step that opens a window is that window's; a snapshot copy in it is the baseline, not the
//   window's. An arrival it can't account for (no valid local expiry, another key) in that step,
//   whatever its origin, makes the window it opens unknown: never counted as before it (🪨). Arrivals in no window are counted (`unattributed`), and still enter the dedup set,
//   so a later copy is a repeat.
// - A window is `evidence` or `unknown`. It goes unknown, and stays so until its interval ends,
//   when an identity can't be held (`dedup_overrun`: the subject's or the global set is full,
//   or the byte budget), when an item has no valid local expiry (`arrival_unaccounted`: not an
//   observation, but not accounted for either), or when an item comes under a key that isn't
//   the subject's bound one (`key_unbound`). A window that opens while an overrun's forgotten
//   identities could still be on air (before their horizon) is unknown from its start.
// - Novel and expired arrivals take the subject's next `adm_seq` and a log row: the cursor.
//   The ring keeps 256 rows per subject; a reader asking from before its tail is refused
//   (`cursor_overrun`), never given a short list.
// - Stored per row: adm_seq, window, observed_at (local step time), rec_seq, epoch, seq, origin,
//   late, expired, local_expiry_at. Per identity: epoch:seq and its horizon. No key, body, text,
//   purpose, state key, lineage, body ref, principal or idem.

import type { ArrivalOrigin, CoverageArrival } from "./coverage-arrival.ts";

export interface SignalBounds {
  /** Identities each subject's dedup set holds. */
  dedupPerSubject: number;
  /** Identities all subjects' sets hold together (delivery's MAX_SEEN). */
  dedupGlobal: number;
  /** Rows each subject's log ring keeps. */
  logPerSubject: number;
  /** Accounted bytes of log rows and identities, apart from the intervals' 4 MiB. */
  bytes: number;
  retentionMs: number;
  /** An identity is held until its local expiry plus this. */
  tombstoneMs: number;
  /** Rows per cursor page. */
  pageRows: number;
}

export const DEFAULT_SIGNAL_BOUNDS: SignalBounds = {
  dedupPerSubject: 1_024,
  dedupGlobal: 16_384,
  logPerSubject: 256,
  bytes: 1024 * 1024,
  retentionMs: 7 * 24 * 60 * 60 * 1_000,
  tombstoneMs: 5_000,
  pageRows: 128,
};

export type ArrivalKind = "novel" | "expired" | "repeat" | "seed";
export type SignalUnknown =
  | "dedup_overrun"
  | "arrival_unaccounted"
  | "key_unbound";
/**
 * What an arrival that found no window leaves for the end of its step: its kind (a live one),
 * or why it can't be accounted for (any origin). A window the same step opens takes either.
 */
export type Deferral =
  | { kind: ArrivalKind }
  | { refused: "arrival_unaccounted" | "key_unbound" };

/** One window: the signal accounting of one interval (its id is the interval's). */
export interface SignalWindow {
  interval: number;
  subject: number;
  /** Rows of this window have adm_seq above this. */
  admBase: number;
  state: "evidence" | "unknown";
  reason: SignalUnknown | null;
  novel: number;
  repeats: number;
  seeded: number;
  late: number;
  expired: number;
  lastNovelAt: number | null;
  admFrom: number | null;
  admThrough: number | null;
  /** The high-water: the newest epoch seen in this window, and its highest seq. */
  hiEpoch: number | null;
  hiSeq: string | null;
}

export interface SignalRow {
  subject: number;
  adm: number;
  window: number;
  /** This ear's local step time. */
  at: number;
  recSeq: number | null;
  epoch: number;
  seq: string;
  origin: ArrivalOrigin;
  late: boolean;
  expired: boolean;
  localExpiryAt: number;
}

export interface SignalSubjectMeta {
  subject: number;
  nextAdm: number;
  /** An identity it couldn't hold could be on air until then. */
  overrunUntil: number | null;
  logDropped: number;
}

export interface SignalSnapshot {
  counters: Record<string, number>;
  subjects: SignalSubjectMeta[];
  windows: SignalWindow[];
  rows: SignalRow[];
  dedup: Array<{ subject: number; id: string; until: number }>;
}

/** What one write carries: deletions first, then the rows put. */
export interface SignalDelta {
  subjectsGone: number[];
  windowsGone: number[];
  rowsGone: Array<[number, number]>;
  dedupGone: Array<[number, string]>;
  subjects: SignalSubjectMeta[];
  windows: SignalWindow[];
  rows: SignalRow[];
  dedup: Array<{ subject: number; id: string; until: number }>;
  counters: Record<string, number>;
}

interface Sub extends SignalSubjectMeta {
  /**
   * While the recorder's subject has no bound key (none admitted yet), the key of the arrivals
   * this accepted, in memory only: a second key, or a binding to another, can't be accounted.
   */
  provisional: string | null;
  dedup: Map<string, number>;
  /** No identity's horizon ends before this: purges skip till then. */
  soonest: number;
  /** Oldest first. */
  log: SignalRow[];
}

/**
 * What is not yet written, per subject. Puts (window counts, rows, identities) go only with a
 * write that also carries that subject's interval `through`, so `through` is never durable
 * ahead of an arrival it covers, and nothing durable is past it. Deletions and the subject's
 * meta go with any write: a deletion is never ahead of anything.
 */
interface Pending {
  windows: Map<number, SignalWindow>;
  rows: Map<number, SignalRow>;
  dedup: Map<string, number>;
  windowsGone: Set<number>;
  rowsGone: Set<number>;
  dedupGone: Set<string>;
  meta: boolean;
  gone: boolean;
}

export const SIGNAL_COUNTERS = [
  "unattributed",
  "unaccounted",
  "key_unbound",
  "not_tracked",
  "dedup_overrun",
  "cursor_overrun",
  "log_dropped",
  "log_retention_dropped",
  "windows_dropped",
  "restore_discarded",
] as const;

const rowBytes = (r: SignalRow) => Buffer.byteLength(JSON.stringify(r));
const idBytes = (subject: number, id: string, until: number) =>
  Buffer.byteLength(JSON.stringify([subject, id, until]));

export class SignalLedger {
  readonly bounds: SignalBounds;
  readonly counters: Record<string, number> = {};
  readonly #subs = new Map<number, Sub>();
  readonly #windows = new Map<number, SignalWindow>();
  readonly #pending = new Map<number, Pending>();
  #identities = 0;
  #logRows = 0;
  #bytes = 0;

  constructor(bounds: SignalBounds) {
    this.bounds = bounds;
  }

  get identities(): number {
    return this.#identities;
  }
  get logRows(): number {
    return this.#logRows;
  }
  get bytes(): number {
    return this.#bytes;
  }

  count(name: string, n = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + n;
  }

  // ---- restore

  /** Forget everything but the counters (a restore replaces it with the file's). */
  clear(): void {
    this.#subs.clear();
    this.#windows.clear();
    this.#pending.clear();
    this.#identities = 0;
    this.#logRows = 0;
    this.#bytes = 0;
  }

  /**
   * Load what the store holds. `cuts` gives each retained interval's durable end (its
   * `closed_at`, which for one left open by an abrupt end is its last durable `through`); a
   * window whose interval is gone, and a row past its window's cut, are dropped and counted.
   */
  restore(
    snap: SignalSnapshot,
    subjects: ReadonlySet<number>,
    cuts: ReadonlyMap<number, number>,
    unbound: ReadonlySet<number> = new Set(),
  ): void {
    for (const [k, v] of Object.entries(snap.counters))
      this.counters[k] = (this.counters[k] ?? 0) + v;
    for (const m of snap.subjects) {
      if (!subjects.has(m.subject)) {
        this.#pend(m.subject).gone = true;
        continue;
      }
      this.#subs.set(m.subject, {
        ...m,
        provisional: null,
        dedup: new Map(),
        soonest: Infinity,
        log: [],
      });
    }
    for (const w of snap.windows) {
      if (!cuts.has(w.interval) || !this.#subs.has(w.subject)) {
        this.#pend(w.subject).windowsGone.add(w.interval);
        this.count("windows_dropped");
        continue;
      }
      this.#windows.set(w.interval, { ...w });
    }
    const rows = [...snap.rows].sort((a, b) => a.adm - b.adm);
    for (const r of rows) {
      const sub = this.#subs.get(r.subject);
      const cut = cuts.get(r.window);
      if (
        sub === undefined ||
        !this.#windows.has(r.window) ||
        cut === undefined ||
        r.at > cut
      ) {
        this.#pend(r.subject).rowsGone.add(r.adm);
        this.count("restore_discarded");
        continue;
      }
      sub.log.push(r);
      sub.nextAdm = Math.max(sub.nextAdm, r.adm + 1);
      this.#logRows += 1;
      this.#bytes += rowBytes(r);
    }
    for (const d of snap.dedup) {
      const sub = this.#subs.get(d.subject);
      if (sub === undefined) continue;
      // Held while no key was bound: which key it was is not kept, so it can't be trusted now.
      if (unbound.has(d.subject)) {
        this.#pend(d.subject).dedupGone.add(d.id);
        continue;
      }
      sub.dedup.set(d.id, d.until);
      sub.soonest = Math.min(sub.soonest, d.until);
      this.#identities += 1;
      this.#bytes += idBytes(d.subject, d.id, d.until);
    }
  }

  // ---- windows

  window(interval: number): SignalWindow | undefined {
    return this.#windows.get(interval);
  }

  openWindow(subject: number, interval: number, at: number): SignalWindow {
    const sub = this.#sub(subject);
    const overrun = sub.overrunUntil !== null && sub.overrunUntil > at;
    const w: SignalWindow = {
      interval,
      subject,
      admBase: sub.nextAdm - 1,
      state: overrun ? "unknown" : "evidence",
      reason: overrun ? "dedup_overrun" : null,
      novel: 0,
      repeats: 0,
      seeded: 0,
      late: 0,
      expired: 0,
      lastNovelAt: null,
      admFrom: null,
      admThrough: null,
      hiEpoch: null,
      hiSeq: null,
    };
    this.#windows.set(interval, w);
    this.#dirty(w);
    return w;
  }

  /** The interval went (a bound, retention): its window and rows go with it. */
  dropWindow(interval: number): void {
    const w = this.#windows.get(interval);
    if (w === undefined) return;
    this.#windows.delete(interval);
    const p = this.#pend(w.subject);
    p.windows.delete(interval);
    p.windowsGone.add(interval);
    const sub = this.#subs.get(w.subject);
    if (sub !== undefined) {
      const kept: SignalRow[] = [];
      for (const r of sub.log) {
        if (r.window === interval) {
          this.#logRows -= 1;
          this.#bytes -= rowBytes(r);
          p.rows.delete(r.adm);
        } else kept.push(r);
      }
      sub.log = kept;
    }
    this.count("windows_dropped");
  }

  /**
   * The recorder bound the subject's first key. Arrivals accepted under another key before
   * it can't be this key's: its identities go, and the open window can't vouch for them.
   */
  bind(subject: number, key: string, window: number | null): void {
    const sub = this.#subs.get(subject);
    if (sub === undefined) return;
    if (sub.provisional !== null && sub.provisional !== key) {
      this.rebound(subject);
      const w = window === null ? undefined : this.#windows.get(window);
      if (w !== undefined) this.#unknown(w, "key_unbound");
    }
    sub.provisional = null;
  }

  /** The subject's station key changed: its identities give the new signer no standing. */
  rebound(subject: number): void {
    const sub = this.#subs.get(subject);
    if (sub === undefined) return;
    sub.provisional = null;
    const p = this.#pend(subject);
    for (const [id, until] of sub.dedup) {
      p.dedup.delete(id);
      p.dedupGone.add(id);
      this.#identities -= 1;
      this.#bytes -= idBytes(subject, id, until);
    }
    sub.dedup.clear();
    sub.soonest = Infinity;
    sub.overrunUntil = null;
    p.meta = true;
  }

  /** The recorder let the subject go: everything of it goes. */
  forgetSubject(subject: number): void {
    const sub = this.#subs.get(subject);
    for (const [id, w] of this.#windows) {
      if (w.subject === subject) this.#windows.delete(id);
    }
    if (sub !== undefined) {
      this.#subs.delete(subject);
      this.#identities -= sub.dedup.size;
      for (const [id, until] of sub.dedup)
        this.#bytes -= idBytes(subject, id, until);
      for (const r of sub.log) this.#bytes -= rowBytes(r);
      this.#logRows -= sub.log.length;
    }
    this.#pending.set(subject, { ...emptyPending(), gone: true });
  }

  // ---- arrivals

  /**
   * One arrival for one subject. `window` is the subject's open window at this point of the
   * step, or null. With no window, it returns what a window this same step opens must take
   * (🪨 on #165): a live arrival's kind, or the refusal of one it can't account for, whatever
   * its origin, so an opening step's unaccounted arrival can never leave its window evidence.
   * Null when there is nothing to carry (it was counted here).
   */
  arrive(
    subject: number,
    boundKey: string | null,
    window: number | null,
    a: CoverageArrival,
    at: number,
    recSeq: number | null,
  ): Deferral | null {
    const sub = this.#sub(subject);
    this.#purge(sub, at);
    const w = window === null ? undefined : this.#windows.get(window);
    if (a.localExpiryAt === null) {
      // No valid local expiry: not an observation, and not accounted for either.
      this.count("unaccounted");
      if (w === undefined) return { refused: "arrival_unaccounted" };
      this.#unknown(w, "arrival_unaccounted");
      return null;
    }
    // No key bound yet: the first arrival's key stands in for it until one is.
    const key = boundKey ?? sub.provisional ?? a.key;
    if (boundKey === null) sub.provisional = key;
    if (a.key !== key) {
      this.count("key_unbound");
      if (w === undefined) return { refused: "key_unbound" };
      this.#unknown(w, "key_unbound");
      return null;
    }
    const id = `${a.epoch}:${a.seq}`;
    const until = Math.max(a.localExpiryAt, at) + this.bounds.tombstoneMs;
    const held = sub.dedup.get(id);
    let kind: ArrivalKind;
    if (held !== undefined) {
      kind = "repeat";
      if (until > held) this.#putId(sub, id, until, held);
    } else {
      kind = a.origin !== "live" ? "seed" : a.expired ? "expired" : "novel";
      this.#hold(sub, id, until, w);
    }
    if (w !== undefined) {
      this.#tally(w, sub, kind, a, at, recSeq);
      return null;
    }
    if (a.origin !== "live") {
      // A snapshot or resurfaced copy with no window open is the baseline, never a window's.
      this.count("unattributed");
      return null;
    }
    return { kind };
  }

  /** What an arrival this step read before it opened `window` left: its kind, or a refusal. */
  attribute(
    window: number,
    a: CoverageArrival,
    d: Deferral,
    at: number,
    recSeq: number | null,
  ): void {
    const w = this.#windows.get(window);
    const sub = w === undefined ? undefined : this.#subs.get(w.subject);
    if (w === undefined || sub === undefined) {
      this.count("unattributed");
      return;
    }
    if ("refused" in d) this.#unknown(w, d.refused);
    else this.#tally(w, sub, d.kind, a, at, recSeq);
  }

  #tally(
    w: SignalWindow,
    sub: Sub,
    kind: ArrivalKind,
    a: CoverageArrival,
    at: number,
    recSeq: number | null,
  ): void {
    if (kind === "repeat") w.repeats += 1;
    else if (kind === "seed") w.seeded += 1;
    else if (kind === "expired") {
      w.expired += 1;
      this.#log(w, sub, a, at, recSeq, false, true);
    } else {
      const late = this.#late(w, a);
      if (late) w.late += 1;
      w.novel += 1;
      w.lastNovelAt = at;
      this.#log(w, sub, a, at, recSeq, late, false);
    }
    this.#dirty(w);
  }

  /** Below the window's high-water within its epoch, or from an older epoch. */
  #late(w: SignalWindow, a: CoverageArrival): boolean {
    if (w.hiEpoch === null || a.epoch > w.hiEpoch) {
      w.hiEpoch = a.epoch;
      w.hiSeq = a.seq;
      return false;
    }
    if (a.epoch < w.hiEpoch) return true;
    if (BigInt(a.seq) < BigInt(w.hiSeq!)) return true;
    w.hiSeq = a.seq;
    return false;
  }

  #log(
    w: SignalWindow,
    sub: Sub,
    a: CoverageArrival,
    at: number,
    recSeq: number | null,
    late: boolean,
    expired: boolean,
  ): void {
    const row: SignalRow = {
      subject: sub.subject,
      adm: sub.nextAdm++,
      window: w.interval,
      at,
      recSeq,
      epoch: a.epoch,
      seq: a.seq,
      origin: a.origin,
      late,
      expired,
      localExpiryAt: a.localExpiryAt!,
    };
    w.admFrom ??= row.adm;
    w.admThrough = row.adm;
    sub.log.push(row);
    this.#logRows += 1;
    this.#bytes += rowBytes(row);
    const p = this.#pend(sub.subject);
    p.rows.set(row.adm, row);
    p.meta = true;
    while (sub.log.length > this.bounds.logPerSubject) this.#evict(sub);
    // The byte budget: the oldest rows anywhere go first.
    while (this.#bytes > this.bounds.bytes) {
      let oldest: Sub | undefined;
      for (const s of this.#subs.values()) {
        const first = s.log[0];
        if (first === undefined) continue;
        if (oldest === undefined || first.at < oldest.log[0]!.at) oldest = s;
      }
      if (oldest === undefined) break;
      this.#evict(oldest);
    }
  }

  #evict(sub: Sub, counter = "log_dropped"): void {
    const gone = sub.log.shift();
    if (gone === undefined) return;
    this.#logRows -= 1;
    this.#bytes -= rowBytes(gone);
    sub.logDropped += 1;
    this.count(counter);
    const p = this.#pend(sub.subject);
    if (!p.rows.delete(gone.adm)) p.rowsGone.add(gone.adm);
    p.meta = true;
  }

  /** Hold a new identity, or mark the overrun: the window can't vouch for it again. */
  #hold(
    sub: Sub,
    id: string,
    until: number,
    w: SignalWindow | undefined,
  ): void {
    const b = idBytes(sub.subject, id, until);
    if (
      sub.dedup.size >= this.bounds.dedupPerSubject ||
      this.#identities >= this.bounds.dedupGlobal ||
      this.#bytes + b > this.bounds.bytes
    ) {
      sub.overrunUntil = Math.max(sub.overrunUntil ?? -Infinity, until);
      this.#pend(sub.subject).meta = true;
      this.count("dedup_overrun");
      if (w !== undefined) this.#unknown(w, "dedup_overrun");
      return;
    }
    this.#putId(sub, id, until, undefined);
  }

  #putId(sub: Sub, id: string, until: number, held: number | undefined): void {
    if (held === undefined) {
      this.#identities += 1;
      this.#bytes += idBytes(sub.subject, id, until);
    } else
      this.#bytes +=
        idBytes(sub.subject, id, until) - idBytes(sub.subject, id, held);
    sub.dedup.set(id, until);
    sub.soonest = Math.min(sub.soonest, until);
    const p = this.#pend(sub.subject);
    p.dedupGone.delete(id);
    p.dedup.set(id, until);
  }

  /** Forget identities whose horizon has passed. */
  #purge(sub: Sub, at: number): void {
    if (at < sub.soonest) return;
    let soonest = Infinity;
    const p = this.#pend(sub.subject);
    for (const [id, until] of sub.dedup) {
      if (until <= at) {
        sub.dedup.delete(id);
        this.#identities -= 1;
        this.#bytes -= idBytes(sub.subject, id, until);
        p.dedup.delete(id);
        p.dedupGone.add(id);
      } else soonest = Math.min(soonest, until);
    }
    sub.soonest = soonest;
  }

  #unknown(w: SignalWindow, reason: SignalUnknown): void {
    if (w.state === "unknown") return;
    w.state = "unknown";
    w.reason = reason;
    this.#dirty(w);
  }

  /** Retention at `at`: rows older than the horizon go, and identities past theirs. */
  retain(at: number): void {
    const horizon = at - this.bounds.retentionMs;
    for (const sub of this.#subs.values()) {
      while (sub.log[0] !== undefined && sub.log[0].at < horizon)
        this.#evict(sub, "log_retention_dropped");
      this.#purge(sub, at);
    }
  }

  // ---- reading

  /** A window's retained rows, oldest first. */
  rows(interval: number): SignalRow[] {
    const w = this.#windows.get(interval);
    if (w === undefined) return [];
    return (this.#subs.get(w.subject)?.log ?? []).filter(
      (r) => r.window === interval,
    );
  }

  // ---- writing

  /**
   * What to write for `subjects` ("all": every subject with something pending): deletions and
   * meta always, puts only when `deletesOnly` is false. `commit` marks them written; call it
   * only once the write has worked.
   */
  take(
    subjects: readonly number[] | "all",
    deletesOnly: boolean,
  ): { delta: SignalDelta; commit: () => void } {
    const ids = subjects === "all" ? [...this.#pending.keys()] : subjects;
    const delta: SignalDelta = {
      subjectsGone: [],
      windowsGone: [],
      rowsGone: [],
      dedupGone: [],
      subjects: [],
      windows: [],
      rows: [],
      dedup: [],
      counters: { ...this.counters },
    };
    const taken: Array<[number, Pending]> = [];
    for (const id of new Set(ids)) {
      const p = this.#pending.get(id);
      if (p === undefined) continue;
      taken.push([id, p]);
      if (p.gone) delta.subjectsGone.push(id);
      delta.windowsGone.push(...p.windowsGone);
      for (const adm of p.rowsGone) delta.rowsGone.push([id, adm]);
      for (const d of p.dedupGone) delta.dedupGone.push([id, d]);
      const sub = this.#subs.get(id);
      if (p.meta && sub !== undefined)
        delta.subjects.push({
          subject: id,
          nextAdm: sub.nextAdm,
          overrunUntil: sub.overrunUntil,
          logDropped: sub.logDropped,
        });
      if (!deletesOnly) {
        delta.windows.push(...[...p.windows.values()].map((w) => ({ ...w })));
        delta.rows.push(...p.rows.values());
        for (const [d, until] of p.dedup)
          delta.dedup.push({ subject: id, id: d, until });
      }
    }
    const commit = () => {
      for (const [id, p] of taken) {
        p.windowsGone.clear();
        p.rowsGone.clear();
        p.dedupGone.clear();
        p.meta = false;
        p.gone = false;
        if (!deletesOnly) {
          p.windows.clear();
          p.rows.clear();
          p.dedup.clear();
        }
        if (isEmpty(p)) this.#pending.delete(id);
      }
    };
    return { delta, commit };
  }

  /** Everything memory holds, for a write that replaces the store's signal rows whole. */
  all(): SignalSnapshot {
    const subs = [...this.#subs.values()];
    return {
      counters: { ...this.counters },
      subjects: subs.map((s) => ({
        subject: s.subject,
        nextAdm: s.nextAdm,
        overrunUntil: s.overrunUntil,
        logDropped: s.logDropped,
      })),
      windows: [...this.#windows.values()].map((w) => ({ ...w })),
      rows: subs.flatMap((s) => s.log),
      dedup: subs.flatMap((s) =>
        [...s.dedup].map(([id, until]) => ({ subject: s.subject, id, until })),
      ),
    };
  }

  /** The store now holds exactly `all()`: nothing is pending. */
  written(): void {
    this.#pending.clear();
  }

  // ----

  #sub(subject: number): Sub {
    let sub = this.#subs.get(subject);
    if (sub === undefined) {
      sub = {
        subject,
        provisional: null,
        nextAdm: 1,
        overrunUntil: null,
        logDropped: 0,
        dedup: new Map(),
        soonest: Infinity,
        log: [],
      };
      this.#subs.set(subject, sub);
      this.#pend(subject).meta = true;
    }
    return sub;
  }

  #dirty(w: SignalWindow): void {
    this.#pend(w.subject).windows.set(w.interval, w);
  }

  #pend(subject: number): Pending {
    let p = this.#pending.get(subject);
    if (p === undefined) {
      p = emptyPending();
      this.#pending.set(subject, p);
    }
    return p;
  }
}

function emptyPending(): Pending {
  return {
    windows: new Map(),
    rows: new Map(),
    dedup: new Map(),
    windowsGone: new Set(),
    rowsGone: new Set(),
    dedupGone: new Set(),
    meta: false,
    gone: false,
  };
}

function isEmpty(p: Pending): boolean {
  return (
    p.windows.size === 0 &&
    p.rows.size === 0 &&
    p.dedup.size === 0 &&
    p.windowsGone.size === 0 &&
    p.rowsGone.size === 0 &&
    p.dedupGone.size === 0 &&
    !p.meta &&
    !p.gone
  );
}
