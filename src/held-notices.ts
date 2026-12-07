/**
 * frond-ear's own notices under a session's set_attention silence (#191). The ear's contract is
 * that nothing, principals included, breaks a silence the session chose, and held messages
 * stay in inbox; a notice outside the Discord ledger (a read-back, a refused reload, a digest
 * …) obeys it the same way. One the silence covers is held here, per ear, instead of pushed:
 * inbox shows it and takes it, ear_status lists it, and nothing pushes it later, as a held
 * message is never pushed once the silence lifts. Kept in the store, so a restart keeps it.
 */
import type { StructuredLogger } from "./logger.ts";
import type { Notification } from "./render.ts";
import type { Clock } from "./types.ts";

/**
 * The notice kinds that reach the session through a silence it chose, each for its reason
 * (the server instructions and the README name them):
 * - `attach`: the attach handshake, once per attach and nobody's words. Only crossing the
 *   channel proves events reach the session, so a held one could never confirm delivery,
 *   and a silenced ear would read as unwired.
 * - `wake`, `letter`, `elective_compaction`: what the session set up for itself (its schedule
 *   or wake_on, the letter it left for after its compaction, the outcome of its
 *   request_compaction), not an arrival from anyone. It can call each off itself.
 * `detached` never comes this way: the shim writes it when the session stops holding the ear.
 * Every other kind is held, a kind added later included.
 */
export const PIERCES_SILENCE: ReadonlySet<string> = new Set([
  "attach",
  "wake",
  "letter",
  "elective_compaction",
]);

/** Held notices kept of one kind per ear; past it the oldest goes, counted. */
export const HELD_PER_KIND = 10;

/**
 * Notes that speak of "this session" and "another session" (whose letters or wakes are held from
 * it): one held for a session goes when another session takes or turns to the ear, which is told
 * its own.
 */
export const SESSION_NOTES: readonly string[] = ["letter_note", "wake_note"];

export interface HeldNotice {
  kind: string;
  /** When it was held. */
  at: number;
  content: string;
  meta: Record<string, string>;
  /** The chats it is about; none for a notice about the whole ear. */
  chats: string[];
  /** The session holding the ear when it was held, if frond-ear knew its id. */
  session: string | null;
  /** What it names, one by one, where that can be checked: a send check's send nonces. */
  refs: string[];
}

interface NoticeStore {
  runtimeState(name: string): string | undefined;
  setRuntimeState(name: string, value: string): void;
  clearRuntimeState(name: string): void;
  increment(name: string, by?: number): void;
}

const stateName = (ear: string) => `notices.held.${ear}`;

function isStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isHeldNotice(value: unknown): value is HeldNotice {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.kind === "string" &&
    Number.isSafeInteger(item.at) &&
    typeof item.content === "string" &&
    typeof item.meta === "object" &&
    item.meta !== null &&
    !Array.isArray(item.meta) &&
    Object.values(item.meta).every((field) => typeof field === "string") &&
    isStrings(item.chats) &&
    (item.session === null || typeof item.session === "string") &&
    isStrings(item.refs)
  );
}

export class HeldNotices {
  readonly #store: NoticeStore;
  readonly #clock: Clock;
  readonly #logger: StructuredLogger;
  /** Held notices older than this go, as held messages do (`limits.retentionMs`). */
  readonly #retentionMs: () => number;

  public constructor(deps: {
    store: NoticeStore;
    clock: Clock;
    logger: StructuredLogger;
    retentionMs: () => number;
  }) {
    this.#store = deps.store;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#retentionMs = deps.retentionMs;
  }

  /**
   * Holds `notification` for `ear`'s session (`session`, when its id is known), about `chats`
   * (none: the whole ear), naming `refs`.
   */
  public hold(
    ear: string,
    notification: Notification,
    chats: readonly string[],
    session: string | null,
    refs: readonly string[] = [],
  ): void {
    const kind = notification.meta.kind ?? "";
    const kept = [
      ...this.#read(ear),
      {
        kind,
        at: this.#clock.now(),
        content: notification.content,
        meta: { ...notification.meta },
        chats: [...chats],
        session,
        refs: [...refs],
      },
    ];
    const ofKind = kept.filter((item) => item.kind === kind);
    const over = ofKind.length - HELD_PER_KIND;
    const dropped = new Set(ofKind.slice(0, Math.max(0, over)));
    if (dropped.size > 0) {
      this.#store.increment(`notices_held_dropped.${ear}`, dropped.size);
      this.#logger.log("warn", "ear.notice_held_dropped", {
        ear,
        kind,
        dropped: dropped.size,
      });
    }
    this.#write(
      ear,
      kept.filter((item) => !dropped.has(item)),
    );
  }

  /**
   * What is held for `ear`, oldest first: every notice, or with `chatId`, those about that chat.
   * Changes nothing held, so ear_status stays read-only (a saved list it can't read is dropped).
   */
  public list(ear: string, chatId?: string): HeldNotice[] {
    return this.#read(ear).filter((item) => matches(item, chatId));
  }

  /** As `list`, and those are no longer held: the holder's inbox read them. */
  public take(ear: string, chatId?: string): HeldNotice[] {
    const all = this.#read(ear);
    const taken = all.filter((item) => matches(item, chatId));
    if (taken.length > 0) {
      this.#write(
        ear,
        all.filter((item) => !matches(item, chatId)),
      );
    }
    return taken;
  }

  /**
   * Drops what is held of `kinds` (only those `which` picks, when given): a fresh telling says
   * all a held one did, or what one said no longer holds.
   */
  public drop(
    ear: string,
    kinds: readonly string[],
    which: (item: HeldNotice) => boolean = () => true,
  ): void {
    const all = this.#read(ear);
    const left = all.filter(
      (item) => !kinds.includes(item.kind) || !which(item),
    );
    if (left.length < all.length) this.#write(ear, left);
  }

  /** The ear's held notices within retention; a saved list that can't be read is dropped, counted. */
  #read(ear: string): HeldNotice[] {
    const saved = this.#store.runtimeState(stateName(ear));
    if (saved === undefined) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(saved);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(parsed) || !parsed.every(isHeldNotice)) {
      this.#store.clearRuntimeState(stateName(ear));
      this.#store.increment(`notices_held_unreadable.${ear}`);
      this.#logger.log("warn", "ear.notices_held_unreadable", { ear });
      return [];
    }
    const since = this.#clock.now() - this.#retentionMs();
    return parsed.filter((item) => item.at > since);
  }

  #write(ear: string, notices: HeldNotice[]): void {
    if (notices.length === 0) {
      this.#store.clearRuntimeState(stateName(ear));
    } else {
      this.#store.setRuntimeState(stateName(ear), JSON.stringify(notices));
    }
  }
}

function matches(item: HeldNotice, chatId: string | undefined): boolean {
  return chatId === undefined || item.chats.includes(chatId);
}

/**
 * Held notices as inbox shows them, oldest first: frond-ear's own words, each under a header
 * frond-ear writes (when it was held, its kind, the chats it is about, and the session it was
 * held for, whom a note's "this session" means).
 */
export function renderHeldNotices(
  notices: readonly HeldNotice[],
  time: (ms: number) => string,
): string {
  const lead = `frond-ear notices your set_attention silence held (${notices.length}, oldest first; never pushed later):`;
  return [
    lead,
    ...notices.map((item) => {
      const about =
        item.chats.length > 0 ? ` · about chat ${item.chats.join(", ")}` : "";
      const whom =
        item.session === null
          ? ""
          : ` · held for session ${item.session.slice(0, 8)}`;
      return `[${time(item.at)}] kind="${item.kind}"${about}${whom}\n${item.content}`;
    }),
  ].join("\n\n");
}
