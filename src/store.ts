import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  type ExposureCounts,
  type ExposureEntry,
  type ExposureFence,
  type ExposurePhase,
  type ExposureRecord,
  type HolderIdentity,
  pendingIdOf,
} from "./canticle/exposure.ts";
import {
  type IgnoredMarker,
  markRecorded,
  type PendingReset,
  pendingResets,
  probeStore,
  setStoreAside,
  type StoreReset,
} from "./store-recovery.ts";
import {
  PROMISE_LETTER_IDS,
  PromiseStore,
  type NewPromise,
} from "./promise-store.ts";
import { WakeStore } from "./wake-store.ts";
import type {
  BatchKind,
  Clock,
  EventState,
  Mode,
  StoredEvent,
  Trust,
} from "./types.ts";
import { systemClock } from "./types.ts";

interface EventRow {
  id: number;
  message_id: string;
  ear: string;
  chat_id: string;
  guild_id: string | null;
  author_id: string;
  author_name: string;
  is_bot: number;
  trust: Trust;
  wake: number;
  priority: number;
  content: string;
  ts: string;
  reply_to: string | null;
  attachments: string;
  state: EventState;
  batch_id: number | null;
  created_at: number;
}

export interface NewEvent {
  messageId: string;
  ear: string;
  chatId: string;
  guildId: string | null;
  authorId: string;
  authorName: string;
  isBot: boolean;
  trust: Trust;
  wake: boolean;
  priority: boolean;
  content: string;
  timestamp: string;
  replyTo: string | null;
  attachments: StoredEvent["attachments"];
  state: "queued" | "context" | "stored";
}

export interface GatewayCursor {
  sessionId: string | null;
  sequence: number | null;
  resumeGatewayUrl: string | null;
}

export interface EarRecord {
  name: string;
  generation: number;
  attachedAt: number | null;
  sessionId: string | null;
  registered: boolean;
  canaryNonce: string | null;
}

export interface Batch {
  id: number;
  ear: string;
  chatId: string;
  kind: BatchKind;
  events: StoredEvent[];
}

/** A send whose outcome Discord never confirmed. */
export interface AmbiguousSend {
  nonce: string;
  chatId: string;
  preview: string;
  createdAt: number;
  /** The ear whose session made it; null for a script, or a row from before #49. */
  sessionEar: string | null;
  /** Which part of its reply it is, from 0; null for a row from before #55. */
  part: number | null;
  /** How many parts its reply has; null for a row from before #55. */
  parts: number | null;
}

/**
 * A canticle record settled for one ear (frond-ear#65): its tombstone refuses a repeat
 * until `expiresAt`, the record's local expiry plus skew (RFC-0001 §14.18.5).
 */
export interface CanticleSettled {
  ear: string;
  /** `key:epoch:stream:seq`: the record's identity, never its text. */
  identity: string;
  /**
   * `pushed` to the session, `collapsed` as a refresh of a pushed record (§7.9), or
   * `passed` over by a mute, so it is never pushed after the mute lifts.
   */
  outcome: "pushed" | "collapsed" | "passed";
  /** For a keyed record, `[key, stream, state_key]` as JSON: what a refresh re-issues. */
  refreshKey: string | null;
  /** The body's SHA-256, for a keyed record. */
  digest: string | null;
  expiresAt: number;
  /** A pushed record's station (#67), for its withdrawn note; else null. */
  station?: string | null;
  /**
   * A pushed record withdrawn while its tombstone held (#67): why (`plucked`, `revoked`,
   * `quarantined`, or for an alarm `expired`) and when. Null when it wasn't.
   */
  withdrawn?: string | null;
  withdrawnAt?: number | null;
  /** When its withdrawn note went out: null while the note is owed (or none is). */
  notedAt?: number | null;
}

/**
 * A session's compaction boundary as frond-ear knew it (#98): the latest compaction marker
 * its pressure hook read, `null` when the hook read none yet, and `undefined` when no
 * reading from that session had reached the daemon (unknown).
 */
export type CompactionBoundary = string | null | undefined;

/** How much of a record an exposure showed the session. */
export type CanticleShown = "whole" | "cut" | "none";

/** What a canticle exposure shows the session, before frond-ear knows how it went. */
export interface CanticleExposure {
  /** `immediate` or `report`: a push; `hear`: the tool's own return. */
  path: "immediate" | "report" | "hear";
  /** The ear's effective delivery mode for the record's station then. */
  mode: string;
  /** `key:epoch:stream:seq`, as dedupe has it. */
  identity: string;
  station: string;
  stream: string;
  keyId: string;
  epoch: number;
  seq: string;
  /** SHA-256 of the payload text, else the source's body digest; null when neither is known. */
  digest: string | null;
  /** `whole` payload, `cut` to fit, or `none` (a counts report, a non-text payload). */
  shown: CanticleShown;
  /** What the verified record said of itself; absent when the caller had no record. */
  lineage?: ExposureLineage;
}

/**
 * What a verified record said of itself when it was exposed (binary-canticle#161 items 2
 * and 4): its permission (scope), class, hop and lineage root, its station's principal, its
 * expiry and whether it was sung in a canticle-woken turn. A derived publication carries it
 * as each source's lineage, bound at exposure rather than read back later.
 */
export interface ExposureLineage {
  scope: string;
  class: string;
  hop: number;
  principal: string | null;
  /** `key:epoch:stream:seq` of the record's lineage root, when it named one. */
  root: string | null;
  expiresAt: number;
  wakeDerived: boolean | null;
}

/**
 * The receipt layer (binary-canticle RFC-0002 §0.5) one custody row proves by itself
 * (frond-ear#170): `durable_queued` while the store holds the record for one reader and the
 * host hasn't returned it, `host_returned` once the host said it handed it to the session (a
 * push's `offered`, `hear`'s or `held`'s return). Never past `host_returned`: the schema's
 * CHECK refuses any other value, so no code path can write `model_seen` or
 * `prince_encountered` on a payload row.
 */
export type CustodyLayer = "durable_queued" | "host_returned";

/**
 * A separate prince-encountered receipt (frond-ear#170, 🪨's rule on 2026-11-30): a tool
 * call named the exact pushed token of canticle push `batchId` (its whole batch_id), after
 * the push's return was committed. It is scoped to that token only: it says nothing of
 * whether the push or any record it carried was in that call's model input, or was read,
 * understood or used (`model_seen` stays unknown). "Later" means later in order, which is
 * all frond-ear records: the push's return (`returnedAt`, the shim's `offered`) was committed
 * before the echo's transaction read it, and the call named the token this process keyed
 * with its own secret. frond-ear keeps no Claude Code turn id, so this is not a distinct
 * later turn.
 */
export interface CanticleEncounter {
  id: number;
  ear: string;
  batchId: number;
  layer: "prince_encountered";
  scope: "token";
  /** The push's attach generation, by which its token is keyed. */
  generation: number;
  /**
   * What says the echo came after the return, in order: the return committed before the
   * echo's own transaction read it (`returnRow`, the custody row it read). Not the times.
   */
  orderedBy: "committed_return";
  returnRow: number;
  /**
   * The exposure ledger's record of the push when the receipt was written (#117), from the
   * push's pin, never from the config at the echo: `echoed` (the ledger held it and took the
   * echo, in the same transaction), `absent` (pinned `ledger`, and no retained ledger row
   * remains for it; the ledger's retention prunes offered rows, but which push a prune took
   * isn't recorded, so this asserts no cause; the receipt stands alone, since custody is the
   * authority for the push and its token, and no ledger row is brought back), `disabled`
   * (pinned `off`: the ledger never had a record of it) or `unknown` (no pin: claimed before
   * the pin was kept).
   */
  exposure: EncounterExposure;
  /** When the host returned the push (custody's offered_at, the wall clock's), and to which session. */
  returnedAt: number;
  returnSession: string | null;
  /** When the call naming the token came, which tool, from which session, under which boundary. */
  echoedAt: number;
  tool: string;
  echoSession: string | null;
  echoBoundary: CompactionBoundary;
}

/** Where the exposure ledger stood when a token receipt was written (#170, #117). */
export type EncounterExposure = "echoed" | "absent" | "disabled" | "unknown";

/**
 * Whether the exposure ledger took part in a push, pinned on its custody rows at the claim,
 * where the ledger's record is fenced or not (#170 on #117): `ledger` (fenced) or `off` (the
 * ledger was off for that push). Null for a `hear` row, and for a push claimed before the pin
 * was kept: its ledger state at the echo is then `unknown`.
 */
export type ExposurePin = "ledger" | "off";

/**
 * One exposure of a canticle record to an ear's session, as custody keeps it
 * (binary-canticle#161): claimed (deduplicated and handed to the session's connection),
 * offered (the host handed it to the session), and for `hear` a return stamp. A push's
 * echo is never written here: it is a separate token-scoped receipt (`encounter`, #170).
 * Each step carries the session and its compaction boundary then.
 */
export interface CanticleCustody extends Omit<CanticleExposure, "lineage"> {
  id: number;
  ear: string;
  /** The push's batch; null for `hear`. */
  batchId: number | null;
  /** The session holding the ear, as frond-ear knows it; null when its shim gave none. */
  sessionId: string | null;
  generation: number;
  /** This row's own receipt layer (#170): never past `host_returned`. */
  layer: CustodyLayer;
  /** Whether the exposure ledger took part in this push, pinned at its claim (#170). */
  exposurePin: ExposurePin | null;
  claimedAt: number;
  offeredAt: number | null;
  /**
   * The session holding the ear when the host confirmed it: the one it was shown to. It
   * can differ from `sessionId` when a session changed within one attach (a /clear).
   */
  offerSession: string | null;
  offerBoundary: CompactionBoundary;
  /**
   * `hear`'s (or `held`'s) return stamp, `echoKind` `hear`, at the tool's return: a
   * host_returned stamp, never an encounter (#123). A push row keeps none since #170; one
   * stamped by an older daemon (another `echoKind`) is kept as it was and read as nothing.
   */
  echoedAt: number | null;
  echoKind: string | null;
  echoBatch: number | null;
  echoSession: string | null;
  echoBoundary: CompactionBoundary;
  /** The token-scoped receipt for the push that carried this row, if one was recorded. */
  encounter: CanticleEncounter | null;
  /** Null for custody kept before frond-ear kept lineage. */
  lineage: ExposureLineage | null;
}

interface CustodyRow {
  id: number;
  ear: string;
  path: CanticleExposure["path"];
  mode: string;
  batch_id: number | null;
  session_id: string | null;
  generation: number;
  layer: CustodyLayer;
  exposure_pin: ExposurePin | null;
  identity: string;
  station: string;
  stream: string;
  key_id: string;
  epoch: number;
  seq: string;
  digest: string | null;
  shown: CanticleShown;
  claimed_at: number;
  offered_at: number | null;
  offer_session: string | null;
  offer_boundary: string | null;
  offer_boundary_known: number;
  echoed_at: number | null;
  echo_kind: string | null;
  echo_batch: number | null;
  echo_session: string | null;
  echo_boundary: string | null;
  echo_boundary_known: number;
  lineage: string | null;
}

const boundaryOf = (value: string | null, known: number): CompactionBoundary =>
  known === 1 ? value : undefined;

interface EncounterRow {
  id: number;
  ear: string;
  batch_id: number;
  layer: "prince_encountered";
  scope: "token";
  generation: number;
  ordered_by: "committed_return";
  return_row: number;
  exposure: EncounterExposure;
  returned_at: number;
  return_session: string | null;
  echoed_at: number;
  tool: string;
  echo_session: string | null;
  echo_boundary: string | null;
  echo_boundary_known: number;
}

function mapEncounter(row: EncounterRow): CanticleEncounter {
  return {
    id: row.id,
    ear: row.ear,
    batchId: row.batch_id,
    layer: row.layer,
    scope: row.scope,
    generation: row.generation,
    orderedBy: row.ordered_by,
    returnRow: row.return_row,
    exposure: row.exposure,
    returnedAt: row.returned_at,
    returnSession: row.return_session,
    echoedAt: row.echoed_at,
    tool: row.tool,
    echoSession: row.echo_session,
    echoBoundary: boundaryOf(row.echo_boundary, row.echo_boundary_known),
  };
}

function mapCustody(
  row: CustodyRow,
  encounter: CanticleEncounter | null,
): CanticleCustody {
  return {
    id: row.id,
    ear: row.ear,
    path: row.path,
    mode: row.mode,
    batchId: row.batch_id,
    sessionId: row.session_id,
    generation: row.generation,
    // A row the host never returned is below host_returned, whatever an older daemon wrote.
    layer: row.offered_at === null ? "durable_queued" : row.layer,
    exposurePin: row.exposure_pin ?? null,
    identity: row.identity,
    station: row.station,
    stream: row.stream,
    keyId: row.key_id,
    epoch: row.epoch,
    seq: row.seq,
    digest: row.digest,
    shown: row.shown,
    claimedAt: row.claimed_at,
    offeredAt: row.offered_at,
    offerSession: row.offer_session,
    offerBoundary: boundaryOf(row.offer_boundary, row.offer_boundary_known),
    echoedAt: row.echoed_at,
    echoKind: row.echo_kind,
    echoBatch: row.echo_batch,
    echoSession: row.echo_session,
    echoBoundary: boundaryOf(row.echo_boundary, row.echo_boundary_known),
    encounter,
    lineage:
      row.lineage === null
        ? null
        : (JSON.parse(row.lineage) as ExposureLineage),
  };
}

const lineageOf = (exposure: CanticleExposure): string | null =>
  exposure.lineage === undefined ? null : JSON.stringify(exposure.lineage);

/**
 * A canticle push a revert gave back (#161): its records, and the refreshes that had
 * collapsed into it (§7.9), whose tombstones went back with it.
 */
export interface CanticleReverted {
  batchId: number;
  identities: string[];
  collapsed: string[];
}

/** Since when custody is whole: set when the table is first made, moved by the prune. */
const CUSTODY_SINCE = "canticle.custody.since";

/** A session's own canticle delivery choice for a station, or "*" for all of them. */
export interface CanticleChoice {
  scope: string;
  mode: "mute" | "digest" | "immediate";
  style: "records" | "counts" | null;
  expiresAt: number | null;
}

/**
 * A session's own opt-in to be woken by one more class of record on one station:stream
 * (binary-canticle#176 decision 1): seat-local, made with `wake_grant`, never by a station.
 * `station` is a station name or a key id (lowercase). It holds only for the session that
 * made it, from `grantedAt` until `expiresAt`. `seenAt` is the latest clock reading at which
 * delivery found it holding, a high-water mark: a clock behind it went back, so how long the
 * grant has run is unknown.
 */
export interface CanticleWakeGrant {
  ear: string;
  station: string;
  stream: string;
  cls: string;
  sessionId: string;
  grantedAt: number;
  expiresAt: number;
  seenAt: number;
}

/**
 * A canticle record a letter names instead of copying it: `station:stream epoch/seq`.
 * The seq is kept as decimal digits, since a record's seq is a u64.
 */
export interface HeardRef {
  station: string;
  stream: string;
  epoch: number;
  seq: string;
}

/**
 * What an old store's letters say of the copy guard (`COPY_UNCHECKED.legacy`): they were
 * left before frond-ear recorded whether it compared them.
 */
export const LEGACY_COPY_CHECK =
  "unknown (left before frond-ear recorded copy checks)";

/**
 * A canticle record a session chose to hold across a compaction (the held state, held-item
 * v0 in p57#187's shape): the source's claims as it was heard (station, stream, epoch, seq,
 * its identity, signer key, text and expiry), what the listener adds (when it heard it, the
 * host's verdict) and the hold's own facts (who held it, when, until when, an opaque local
 * evidence ref). `text` is null once the hold has expired: the words are dropped and only
 * the reference stays, to be reported.
 */
export interface HeldItem {
  id: number;
  ear: string;
  /** The session that held it. */
  sessionId: string;
  station: string;
  stream: string;
  epoch: number;
  /** Decimal digits: a seq is a u64. */
  seq: string;
  /** The record's identity, `key:epoch:stream:seq`, as custody names it. */
  itemId: string;
  signerKeyId: string;
  text: string | null;
  /** UTF-8 bytes of the text when held; counted against the byte cap while it is live. */
  bytes: number;
  /** The source's own `expires_at` claim (ms). */
  sourceExpiresAt: number;
  /** When this listener first heard it (ms). */
  receivedAt: number;
  verificationResult: string;
  heldAt: number;
  /** When the hold ends (ms): the source's expiry, or keep_for, within the cap. */
  expiresAt: number;
  /** Opaque, local, unique: what a `retained_item` observation points at. */
  evidenceRef: string;
}

/**
 * Something an ear's own session left for a later turn of itself (#88),
 * released to it as a channel event when its seat's SessionStart hook says
 * it compacted.
 */
export interface Letter {
  id: number;
  /** The session that held the ear when it left the letter. */
  sessionId: string | null;
  reason: string;
  body: string;
  bytes: number;
  /** What the letter rested on; the receiving turn re-reads each. */
  assumed: string[];
  /** Canticle records the letter points at, by reference: never their text. */
  heard: HeardRef[];
  leftAt: number;
  expiresAt: number;
  deliveredAt: number | null;
  deliveries: number;
  nonce: string | null;
  ackedAt: number | null;
  /** The ear's release count when it was left: releases since = compactions or starts since. */
  releasesAtLeave: number;
  /**
   * Why the copy guard didn't compare all of the letter (`COPY_UNCHECKED`), shown in its
   * header; null when it did.
   */
  copyUnchecked: string | null;
  /**
   * A pull target's Codex thread the letter was left on (#233): the leaving holder's most
   * recently tied thread. Null on a pushed ear, for a holder not yet tied, and for a letter
   * left before the column existed.
   */
  thread: string | null;
}

/**
 * One room output as the egress gate recorded it (binary-canticle#161 item 3): what it
 * was and where it went (never its text), who spoke, what the policy decided, the
 * speaker's custody then (the records it had echoed, by id and digest, never payload; the
 * history flag; the compaction boundary) and how the write went.
 */
export interface EgressRecord {
  id: number;
  /** The ear whose custody was read: the speaker's, else the chat's. */
  ear: string;
  tool: "reply" | "react" | "edit_message";
  chatId: string;
  /** The message replied to, reacted to or edited; null for a plain reply. */
  target: string | null;
  /** SHA-256 of what went out (a reply's identity, an edit's text, an emoji). */
  digest: string;
  sessionId: string | null;
  /** The session holding the ear, one it superseded, or no ear's session (a CLI). */
  speaker: "holder" | "superseded" | "other";
  policy: string;
  decision: "allow" | "refuse";
  reason: string;
  history: "complete" | "incomplete" | "unknown";
  reasons: string[];
  boundary: CompactionBoundary;
  /** The records the speaker had echoed in the window, with their state then. */
  sources: Array<{ identity: string; digest: string | null; state: string }>;
  /** Where the custody window began. */
  since: number;
  decidedAt: number;
  /**
   * `refused`: nothing sent. `pending`: allowed, its call still running (a row a previous
   * process left pending is settled when frond-ear starts). `sent`: every write it made
   * was confirmed. `error`: the call ended in an error, and nothing it wrote is unknown.
   * `unconfirmed`: a write it made was never answered, so it may have gone out; for a reply
   * part, `nonce` names it, and the row becomes `sent` when Discord confirms that nonce.
   */
  outcome: "refused" | "pending" | "sent" | "error" | "unconfirmed";
  /**
   * The messages this output posted (a reply's parts, by the nonces its own call first
   * sent) or edited, as Discord confirmed them. A part an earlier row first sent is that
   * row's, even when this row's retry got Discord's answer for it.
   */
  messageIds: string[];
  /** The nonce of the reply part this output's call left unanswered; null when none. */
  nonce: string | null;
  /**
   * Parts this output re-sent under an earlier row's nonce (an identical retry), and the
   * message Discord confirmed for each: credited to that row (`egressId`, null for a send
   * from before egress rows were kept), never to this one.
   */
  resent: EgressResend[];
  settledAt: number | null;
}

/** A reply part one egress row re-sent under another's nonce, as Discord confirmed it. */
export interface EgressResend {
  egressId: number | null;
  messageId: string;
}

/** How an allowed room output's call ended, as its permit saw it. */
export interface EgressSettlement {
  outcome: "sent" | "error" | "unconfirmed";
  /** What it wrote under its own nonces (or edited), as Discord confirmed it. */
  messageIds: readonly string[];
  resent: readonly EgressResend[];
  /** For `unconfirmed`: the nonce of the reply part left unanswered, if it was one. */
  nonce: string | null;
}

interface EgressRow {
  id: number;
  ear: string;
  tool: EgressRecord["tool"];
  chat_id: string;
  target: string | null;
  digest: string;
  session_id: string | null;
  speaker: EgressRecord["speaker"];
  policy: string;
  decision: EgressRecord["decision"];
  reason: string;
  history: EgressRecord["history"];
  reasons: string;
  boundary: string | null;
  boundary_known: number;
  sources: string;
  since: number;
  decided_at: number;
  outcome: EgressRecord["outcome"];
  message_ids: string;
  nonce: string | null;
  resent: string;
  settled_at: number | null;
}

function mapEgress(row: EgressRow): EgressRecord {
  return {
    id: row.id,
    ear: row.ear,
    tool: row.tool,
    chatId: row.chat_id,
    target: row.target,
    digest: row.digest,
    sessionId: row.session_id,
    speaker: row.speaker,
    policy: row.policy,
    decision: row.decision,
    reason: row.reason,
    history: row.history,
    reasons: JSON.parse(row.reasons) as string[],
    boundary: boundaryOf(row.boundary, row.boundary_known),
    sources: JSON.parse(row.sources) as EgressRecord["sources"],
    since: row.since,
    decidedAt: row.decided_at,
    outcome: row.outcome,
    messageIds: JSON.parse(row.message_ids) as string[],
    nonce: row.nonce,
    resent: JSON.parse(row.resent) as EgressResend[],
    settledAt: row.settled_at,
  };
}

/**
 * The room_egress table (binary-canticle#161 item 3) under `name`, so a store from an
 * earlier build can be rebuilt into the same shape.
 */
const egressTable = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ear TEXT NOT NULL,
    tool TEXT NOT NULL CHECK (tool IN ('reply', 'react', 'edit_message')),
    chat_id TEXT NOT NULL,
    target TEXT,
    digest TEXT NOT NULL,
    session_id TEXT,
    speaker TEXT NOT NULL CHECK (speaker IN ('holder', 'superseded', 'other')),
    policy TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'refuse')),
    reason TEXT NOT NULL,
    history TEXT NOT NULL CHECK (history IN ('complete', 'incomplete', 'unknown')),
    reasons TEXT NOT NULL,
    boundary TEXT,
    boundary_known INTEGER NOT NULL,
    sources TEXT NOT NULL,
    since INTEGER NOT NULL,
    decided_at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN
      ('refused', 'pending', 'sent', 'error', 'unconfirmed')),
    message_ids TEXT NOT NULL DEFAULT '[]',
    nonce TEXT,
    resent TEXT NOT NULL DEFAULT '[]',
    settled_at INTEGER
  );
`;

/** The columns an earlier build's room_egress already had, which a rebuild copies. */
const EGRESS_V1_COLUMNS =
  "id, ear, tool, chat_id, target, digest, session_id, speaker, policy, decision, reason, " +
  "history, reasons, boundary, boundary_known, sources, since, decided_at, outcome, " +
  "message_ids, settled_at";

/**
 * One derived publication frond-ear asked a station for (binary-canticle#161 item 4), by
 * the ids and digests of its sources, never the text. `issuing`: the owner's issuer was
 * asked for a capsule (after a crash, unknown whether it issued one). `claimed`: issued,
 * the station not yet answered (after a crash, unknown). `accepted`: the station's receipt
 * is kept. `refused`: the issuer or the station said no. `unknown`: no answer came; only
 * `derived_query` for the same election may settle it, never a second publish.
 */
export interface DerivedPublication {
  id: number;
  ear: string;
  /** The session holding the ear: the author. */
  sessionId: string | null;
  electionId: string | null;
  sources: Array<{ identity: string; digest: string }>;
  /** The narrowest scope among the sources: the widest the publication may reach. */
  audience: string;
  payloadSha256: string;
  state: "issuing" | "claimed" | "accepted" | "refused" | "unknown";
  reason: string | null;
  /** The station's acceptance receipt (ids and digests, no payload). */
  acceptance: Record<string, unknown> | null;
  createdAt: number;
  settledAt: number | null;
}

interface DerivedRow {
  id: number;
  ear: string;
  session_id: string | null;
  election_id: string | null;
  sources: string;
  audience: string;
  payload_sha256: string;
  state: DerivedPublication["state"];
  reason: string | null;
  acceptance: string | null;
  created_at: number;
  settled_at: number | null;
}

/** One publication's identity: the ear, its sources as a set, and its text's digest. */
function publicationKey(
  ear: string,
  sources: readonly string[],
  payloadSha256: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([ear, [...new Set(sources)].sort(), payloadSha256]),
      "utf8",
    )
    .digest("hex");
}

function mapDerived(row: DerivedRow): DerivedPublication {
  return {
    id: row.id,
    ear: row.ear,
    sessionId: row.session_id,
    electionId: row.election_id,
    sources: JSON.parse(row.sources) as DerivedPublication["sources"],
    audience: row.audience,
    payloadSha256: row.payload_sha256,
    state: row.state,
    reason: row.reason,
    acceptance:
      row.acceptance === null
        ? null
        : (JSON.parse(row.acceptance) as Record<string, unknown>),
    createdAt: row.created_at,
    settledAt: row.settled_at,
  };
}

/** Where one Discord message sits in the reply it is part of (#55). */
export interface ReplyPart {
  /** A hash of the chat, reply_to and whole text, so identical replies share it. */
  key: string;
  /** One reply, kept across identical retries until every part is confirmed. */
  id: string;
  /** From 0. */
  part: number;
  parts: number;
}

function mapEvent(row: EventRow): StoredEvent {
  return {
    id: row.id,
    messageId: row.message_id,
    ear: row.ear,
    chatId: row.chat_id,
    guildId: row.guild_id,
    authorId: row.author_id,
    authorName: row.author_name,
    isBot: row.is_bot === 1,
    trust: row.trust,
    wake: row.wake === 1,
    priority: row.priority === 1,
    content: row.content,
    timestamp: row.ts,
    replyTo: row.reply_to,
    attachments: JSON.parse(row.attachments) as StoredEvent["attachments"],
    state: row.state,
    batchId: row.batch_id,
    createdAt: row.created_at,
  };
}

/**
 * The exposure ledger (#117, canticle/exposure.ts): one row per canticle push that carried
 * records, fenced in the push's claim and never deleted except as a confirmed (offered or
 * echoed) record past its bounds. `batch_id` is unique: batch ids are never reused. The
 * table and its index are created whether `canticle.exposure.enabled` is on or off: off,
 * they stay empty, and behaviour is as without them.
 */
const EXPOSURE_TABLE = `
      CREATE TABLE IF NOT EXISTS canticle_exposure (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pending_id TEXT NOT NULL UNIQUE,
        ear TEXT NOT NULL,
        batch_id INTEGER NOT NULL UNIQUE,
        generation INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('fenced', 'offered', 'echoed', 'unknown')),
        holder TEXT NOT NULL CHECK (holder IN ('known', 'unknown', 'in-doubt')),
        fenced_at INTEGER NOT NULL,
        offered_at INTEGER,
        offer_session TEXT,
        echoed_at INTEGER,
        echo_session TEXT,
        echo_kind TEXT,
        unknown_at INTEGER,
        unknown_reason TEXT CHECK (unknown_reason IN ('unsent', 'reverted')),
        record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS canticle_exposure_ear
        ON canticle_exposure (ear, fenced_at);`;

/**
 * Each custody row's own receipt layer (#170), capped at host_returned by its CHECK: a
 * payload row can never read `model_seen` or `prince_encountered`. A row is written
 * `durable_queued` at the claim and moved to `host_returned` at the host's return; an older
 * store gains the column with its offered rows `host_returned` and the rest `durable_queued`.
 */
const CUSTODY_LAYER_COLUMN = `layer TEXT NOT NULL DEFAULT 'durable_queued'
          CHECK (layer IN ('durable_queued', 'host_returned'))`;

/** A push's exposure-ledger pin (#170 on #117): null for `hear` and for older rows. */
const EXPOSURE_PIN_COLUMN = `exposure_pin TEXT CHECK (exposure_pin IN ('ledger', 'off'))`;

/**
 * The prince-encountered receipts (#170): one per canticle push whose exact token (its whole
 * batch_id) a tool call named after the push's return was committed, scoped to that token. Separate from custody, so an echo never changes a
 * payload row. Its CHECKs hold the layer and the scope to the only values a token echo can
 * prove; there is no model_seen column. Order, not its times, says the echo came after the
 * return: `ordered_by` names that evidence (the committed return, read inside the echo's own
 * transaction) and `return_row` the custody row whose return it read. `returned_at` and
 * `echoed_at` are the wall clock's readings as they were, and may run backwards; no CHECK
 * compares them, and nothing clamps them. `exposure` says where the exposure ledger's record
 * of the push stood, from the push's pin: echoed with it, absent (pinned to the ledger, no
 * retained row left), disabled (never in it) or unknown (no pin).
 */
const ENCOUNTER_TABLE = `
      CREATE TABLE IF NOT EXISTS canticle_encounters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        batch_id INTEGER NOT NULL,
        layer TEXT NOT NULL CHECK (layer = 'prince_encountered'),
        scope TEXT NOT NULL CHECK (scope = 'token'),
        generation INTEGER NOT NULL,
        ordered_by TEXT NOT NULL CHECK (ordered_by = 'committed_return'),
        return_row INTEGER NOT NULL,
        exposure TEXT NOT NULL
          CHECK (exposure IN ('echoed', 'absent', 'disabled', 'unknown')),
        returned_at INTEGER NOT NULL,
        return_session TEXT,
        echoed_at INTEGER NOT NULL,
        tool TEXT NOT NULL,
        echo_session TEXT,
        echo_boundary TEXT,
        echo_boundary_known INTEGER NOT NULL DEFAULT 0,
        UNIQUE (ear, batch_id)
      );`;

interface ExposureRow {
  pending_id: string;
  ear: string;
  batch_id: number;
  phase: ExposurePhase;
  holder: HolderIdentity;
  fenced_at: number;
  offered_at: number | null;
  offer_session: string | null;
  echoed_at: number | null;
  echo_session: string | null;
  echo_kind: string | null;
  unknown_at: number | null;
  unknown_reason: "unsent" | "reverted" | null;
  record: string;
}

/** One exposure ledger row as `ExposureEntry`: also how `frond-ear exposure` reads one. */
export function exposureEntry(row: ExposureRow): ExposureEntry {
  return {
    pendingId: row.pending_id,
    ear: row.ear,
    batchId: row.batch_id,
    phase: row.phase,
    fencedAt: row.fenced_at,
    holder: row.holder,
    offered:
      row.offered_at === null
        ? null
        : { at: row.offered_at, sessionId: row.offer_session },
    echoed:
      row.echoed_at === null
        ? null
        : {
            at: row.echoed_at,
            sessionId: row.echo_session,
            by: row.echo_kind ?? "",
          },
    unknown:
      row.unknown_at === null
        ? null
        : { at: row.unknown_at, reason: row.unknown_reason ?? "reverted" },
    record: JSON.parse(row.record) as ExposureRecord,
  };
}

/** The ledger's rows for `ear` fenced at or after `since`, oldest first. */
export function readExposures(
  database: DatabaseSync,
  ear: string,
  since: number,
): ExposureEntry[] {
  return (
    database
      .prepare(
        "SELECT * FROM canticle_exposure WHERE ear = ? AND fenced_at >= ? ORDER BY id",
      )
      .all(ear, since) as unknown as ExposureRow[]
  ).map(exposureEntry);
}

/**
 * An ear's held records, oldest first, from any open database: the daemon's store, or the
 * export CLI's read-only handle.
 */
export function readHeld(database: DatabaseSync, ear: string): HeldItem[] {
  return (
    database
      .prepare(
        `SELECT id, ear, session_id AS sessionId, station, stream, epoch, seq,
                item_id AS itemId, signer_key_id AS signerKeyId, content AS text, bytes,
                source_expires_at AS sourceExpiresAt, received_at AS receivedAt,
                verification_result AS verificationResult, held_at AS heldAt,
                expires_at AS expiresAt, evidence_ref AS evidenceRef
           FROM held_items WHERE ear = ? ORDER BY id`,
      )
      .all(ear) as Array<Record<string, unknown>>
  ).map((row) => ({ ...(row as unknown as HeldItem), seq: String(row.seq) }));
}

/** One set of a board row (#249): how many, the oldest one's time, and who from, by id. */
export interface BoardSet {
  count: number;
  oldestAt: number;
  authors: Array<{ id: string; name: string; count: number }>;
}

/** A chat on the board (#249): what waits, and what the ear retains as context, apart. */
export interface BoardChat {
  chatId: string;
  waiting: BoardSet;
  retained: BoardSet;
}

const PENDING_STATES = "('context', 'queued', 'stored')";
const UNSEEN_STATES = "('context', 'queued', 'stored', 'offered')";
/**
 * Events in the order Discord sent them. Message ids are snowflakes, which grow with time;
 * they are digit strings, so a longer one is newer. Admission order differs only for
 * messages read back after an outage, which arrive after newer ones heard live.
 */
const OLDEST_FIRST = "length(message_id), message_id, id";
const NEWEST_FIRST = "length(message_id) DESC, message_id DESC, id DESC";
/** The chats whose anchors the prune keeps, the most recently active. */
const MAX_ANCHORS = 1_000;

/** SQL that is true when snowflake `a` is newer than snowflake `b`. */
function newerSnowflake(a: string, b: string): string {
  return `(length(${a}) > length(${b}) OR (length(${a}) = length(${b}) AND ${a} > ${b}))`;
}

/**
 * What a coverage row is proof of (#206). `live`: every message created in the range was
 * delivered as it was created (a MESSAGE_CREATE), so a message deleted later was still
 * heard (frond-ear keeps no MESSAGE_DELETE). `readback`: the range's history as it stood
 * when read, which a deletion before the read hides: it shows what survived, never that
 * nothing was said.
 */
export type CoverageKind = "live" | "readback";

/** Coverage rows kept per ear and chat; past it the oldest closed ones go (#206). */
export const COVERAGE_KEPT = 64;

/** runtime_state key: the latest cutoff the event prune used (#206). */
const EVENTS_PRUNED_BEFORE = "events.pruned_before";

export class EventStore {
  private readonly database: DatabaseSync;
  private readonly clock: Clock;
  /** Daemon-held schedules, watches and the wakes they owe (#111). */
  public readonly wakes: WakeStore;
  /** Promises (#205): a letter and a one-shot schedule, linked, with settle checks. */
  public readonly promises: PromiseStore;
  /** Set when this open found the store corrupt and set it aside (#115). */
  public readonly reset: StoreReset | undefined;
  /**
   * Resets an earlier start set aside but never recorded (its fresh store failed, or it
   * died), recorded by this open from their markers (Deep Dive No. 2 §08).
   */
  public readonly recovered: StoreReset[];
  /** Pending reset markers this open did not believe, and why (never acted on). */
  public readonly ignoredMarkers: IgnoredMarker[];

  public constructor(path: string, clock: Clock = systemClock) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.clock = clock;
    // #115: a store file that is damaged is set aside whole, never deleted, and a fresh
    // store starts in its place. The probe is read-only, so SQLite can't fold or remove
    // its sidecars while it looks, and it throws anything that is not corruption
    // (locked, busy, unreadable) with no file moved: the daemon refuses as before.
    let reset: StoreReset | undefined;
    if (path !== ":memory:" && existsSync(path)) {
      const damage = probeStore(path);
      if (damage !== undefined) {
        reset = setStoreAside(path, damage, clock.now());
      }
    }
    this.database = new DatabaseSync(path);
    this.wakes = this.migrate();
    this.promises = new PromiseStore(
      this.database,
      <T>(work: () => T): T => this.transaction(work),
      this.wakes,
    );
    this.reset = reset;
    const markers =
      path === ":memory:"
        ? { pending: [], ignored: [] }
        : pendingResets(path, clock.now());
    this.ignoredMarkers = markers.ignored;
    this.recovered = this.recordResets(markers.pending, reset?.keptAt);
  }

  /**
   * Records every reset whose marker sits beside the store and that this store doesn't
   * hold yet: this start's own, and any an earlier start set aside but never recorded.
   * Each is recorded with custody made unknown before it, then its marker is renamed
   * recorded. Returns the earlier ones.
   */
  private recordResets(
    pending: PendingReset[],
    ownKeptAt: string | undefined,
  ): StoreReset[] {
    const recovered: StoreReset[] = [];
    const known = new Set(this.storeResets().map((reset) => reset.keptAt));
    for (const { marker, reset } of pending) {
      if (!known.has(reset.keptAt)) {
        const own = reset.keptAt === ownKeptAt;
        const row: StoreReset = own
          ? reset
          : { ...reset, recoveredFrom: marker, recoveredAt: this.clock.now() };
        this.transaction(() => {
          this.database
            .prepare(
              `INSERT INTO store_resets (reset_at, kept_at, moved, error, recovered_from, recovered_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              row.at,
              row.keptAt,
              JSON.stringify(row.moved),
              row.error,
              row.recoveredFrom ?? null,
              row.recoveredAt ?? null,
            );
          // A fresh store reads as "nothing was ever exposed"; after a reset that is
          // unknown before it.
          if (this.canticleCustodySince() < row.at) {
            this.setRuntimeState(CUSTODY_SINCE, String(row.at));
          }
        });
        known.add(row.keptAt);
        if (!own) {
          recovered.push(row);
        }
      }
      markRecorded(marker);
    }
    return recovered;
  }

  /** Opens the schema on `this.database`: every table and migration, then the wake store. */
  private migrate(): WakeStore {
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS store_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reset_at INTEGER NOT NULL,
        kept_at TEXT NOT NULL,
        moved TEXT NOT NULL,
        error TEXT NOT NULL,
        recovered_from TEXT,
        recovered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        ear TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        guild_id TEXT,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        is_bot INTEGER NOT NULL CHECK (is_bot IN (0, 1)),
        trust TEXT NOT NULL CHECK (trust IN ('principal', 'peer_agent', 'ambient')),
        wake INTEGER NOT NULL CHECK (wake IN (0, 1)),
        priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
        content TEXT NOT NULL,
        ts TEXT NOT NULL,
        reply_to TEXT,
        attachments TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL CHECK (state IN
          ('context', 'queued', 'stored', 'offered', 'seen', 'expired', 'dropped')),
        due_at INTEGER,
        batch_id INTEGER REFERENCES batches(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        given_back INTEGER NOT NULL DEFAULT 0 CHECK (given_back IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS events_chat_state ON events (ear, chat_id, state, created_at);
      CREATE INDEX IF NOT EXISTS events_due ON events (state, due_at);
      CREATE TABLE IF NOT EXISTS batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        attach_generation INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        offered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS ears (
        name TEXT PRIMARY KEY,
        generation INTEGER NOT NULL DEFAULT 0,
        attached_at INTEGER,
        session_id TEXT,
        registered INTEGER NOT NULL DEFAULT 0,
        canary_nonce TEXT
      );
      CREATE TABLE IF NOT EXISTS gateway_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        session_id TEXT,
        sequence INTEGER,
        resume_gateway_url TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thread_parents (
        thread_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_names (
        chat_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attention (
        ear TEXT NOT NULL,
        scope TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('silent', 'mentions', 'room')),
        set_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (ear, scope)
      );
      CREATE TABLE IF NOT EXISTS outbound_intents (
        nonce TEXT PRIMARY KEY,
        intent_key TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        preview TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'failed')),
        message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        session_ear TEXT,
        reply_key TEXT,
        reply_id TEXT,
        part INTEGER,
        parts INTEGER,
        egress_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS outbound_intents_key
        ON outbound_intents (intent_key, state, created_at);
      CREATE TABLE IF NOT EXISTS sent_messages (
        message_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dm_channels (
        channel_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_anchors (
        chat_id TEXT PRIMARY KEY,
        guild_id TEXT,
        message_id TEXT NOT NULL,
        catch_up_after TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_coverage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        from_id TEXT NOT NULL,
        through_id TEXT,
        source TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        epoch_id INTEGER,
        kind TEXT CHECK (kind IN ('live', 'readback'))
      );
      CREATE INDEX IF NOT EXISTS chat_coverage_chat ON chat_coverage (ear, chat_id);
      CREATE TABLE IF NOT EXISTS admission_epochs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        members TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_state (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS canticle_settled (
        ear TEXT NOT NULL,
        identity TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('pushed', 'collapsed', 'passed')),
        refresh_key TEXT,
        digest TEXT,
        settled_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (ear, identity)
      );
      CREATE INDEX IF NOT EXISTS canticle_settled_expiry
        ON canticle_settled (expires_at);
      CREATE TABLE IF NOT EXISTS canticle_attention (
        ear TEXT NOT NULL,
        scope TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('mute', 'digest', 'immediate')),
        style TEXT CHECK (style IN ('records', 'counts')),
        set_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (ear, scope)
      );
      CREATE TABLE IF NOT EXISTS canticle_wake_grants (
        ear TEXT NOT NULL,
        station TEXT NOT NULL,
        stream TEXT NOT NULL,
        class TEXT NOT NULL,
        session_id TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (ear, station, stream, class)
      );
      CREATE TABLE IF NOT EXISTS letters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        session_id TEXT,
        reason TEXT NOT NULL,
        body TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        assumed TEXT NOT NULL DEFAULT '[]',
        heard TEXT NOT NULL DEFAULT '[]',
        left_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        delivered_at INTEGER,
        deliveries INTEGER NOT NULL DEFAULT 0,
        nonce TEXT,
        acked_at INTEGER,
        releases_at_leave INTEGER NOT NULL DEFAULT 0,
        copy_unchecked TEXT,
        thread TEXT
      );
      CREATE INDEX IF NOT EXISTS letters_ear ON letters (ear, id);
      CREATE TABLE IF NOT EXISTS held_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        session_id TEXT NOT NULL,
        station TEXT NOT NULL,
        stream TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        seq TEXT NOT NULL,
        item_id TEXT NOT NULL,
        signer_key_id TEXT NOT NULL,
        content TEXT,
        bytes INTEGER NOT NULL,
        source_expires_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        verification_result TEXT NOT NULL,
        held_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        evidence_ref TEXT NOT NULL UNIQUE,
        UNIQUE (ear, station, stream, epoch, seq)
      );
      CREATE TABLE IF NOT EXISTS canticle_custody (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        path TEXT NOT NULL CHECK (path IN ('immediate', 'report', 'hear')),
        mode TEXT NOT NULL,
        batch_id INTEGER,
        session_id TEXT,
        generation INTEGER NOT NULL,
        identity TEXT NOT NULL,
        station TEXT NOT NULL,
        stream TEXT NOT NULL,
        key_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        seq TEXT NOT NULL,
        digest TEXT,
        shown TEXT NOT NULL CHECK (shown IN ('whole', 'cut', 'none')),
        claimed_at INTEGER NOT NULL,
        offered_at INTEGER,
        offer_session TEXT,
        offer_boundary TEXT,
        offer_boundary_known INTEGER NOT NULL DEFAULT 0,
        echoed_at INTEGER,
        echo_kind TEXT,
        echo_batch INTEGER,
        echo_session TEXT,
        echo_boundary TEXT,
        echo_boundary_known INTEGER NOT NULL DEFAULT 0,
        lineage TEXT,
        ${CUSTODY_LAYER_COLUMN},
        ${EXPOSURE_PIN_COLUMN}
      );
      CREATE INDEX IF NOT EXISTS canticle_custody_ear
        ON canticle_custody (ear, claimed_at);
      ${ENCOUNTER_TABLE}
      CREATE INDEX IF NOT EXISTS canticle_custody_batch
        ON canticle_custody (ear, batch_id);
      CREATE INDEX IF NOT EXISTS canticle_custody_claimed
        ON canticle_custody (claimed_at);
      CREATE INDEX IF NOT EXISTS canticle_custody_identity
        ON canticle_custody (ear, identity);
      ${EXPOSURE_TABLE}
      CREATE TABLE IF NOT EXISTS canticle_claims (
        batch_id INTEGER PRIMARY KEY,
        ear TEXT NOT NULL,
        cursor_name TEXT NOT NULL,
        cursor_before TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS canticle_reverted (
        batch_id INTEGER PRIMARY KEY,
        ear TEXT NOT NULL,
        reverted_at INTEGER NOT NULL
      );
      ${egressTable("room_egress")}
      CREATE INDEX IF NOT EXISTS room_egress_ear
        ON room_egress (ear, decided_at);
      CREATE TABLE IF NOT EXISTS derived_publications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ear TEXT NOT NULL,
        session_id TEXT,
        election_id TEXT,
        sources TEXT NOT NULL,
        audience TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        publication_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN
          ('issuing', 'claimed', 'accepted', 'refused', 'unknown')),
        reason TEXT,
        acceptance TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS derived_publications_election
        ON derived_publications (ear, election_id);
    `);
    // Custody is whole from the moment its table exists: a window that reaches back
    // before that (or before the prune's cutoff) reads as unknown, never as empty. A
    // store no session ever attached to, and that never settled a canticle record, has
    // exposed nothing, so its custody is whole from the start.
    const exposedBefore = this.database
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM ears) OR EXISTS (SELECT 1 FROM canticle_settled)
           AS used`,
      )
      .get() as { used: number };
    this.database
      .prepare(
        "INSERT INTO runtime_state (name, value) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
      )
      .run(
        CUSTODY_SINCE,
        String(exposedBefore.used === 1 ? this.clock.now() : 0),
      );
    // An event given back once was offered once, and overflows as offered (#194). A store
    // made before the mark can't say which were: its rows read as never given back.
    const eventColumns = new Set(
      (
        this.database.prepare("PRAGMA table_info(events)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (!eventColumns.has("given_back")) {
      this.database.exec(
        "ALTER TABLE events ADD COLUMN given_back INTEGER NOT NULL DEFAULT 0 CHECK (given_back IN (0, 1))",
      );
    }
    // Coverage rows from before admission epochs (#206) name no epoch: they prove nothing
    // for any author (`epochMembers(null)` is empty), so they fail closed.
    const coverageColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(chat_coverage)")
          .all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (!coverageColumns.has("epoch_id")) {
      this.database.exec(
        "ALTER TABLE chat_coverage ADD COLUMN epoch_id INTEGER",
      );
    }
    // Rows from before the kind (#206) are of no known kind: none counts as live hearing.
    if (!coverageColumns.has("kind")) {
      this.database.exec(
        "ALTER TABLE chat_coverage ADD COLUMN kind TEXT CHECK (kind IN ('live', 'readback'))",
      );
    }
    // A reset recorded from a marker says so (Deep Dive No. 2 §08); a store made before
    // that has none of those.
    const resetColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(store_resets)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    for (const [column, type] of [
      ["recovered_from", "TEXT"],
      ["recovered_at", "INTEGER"],
    ] as const) {
      if (!resetColumns.has(column)) {
        this.database.exec(
          `ALTER TABLE store_resets ADD COLUMN ${column} ${type}`,
        );
      }
    }
    // A push's tombstones name its batch (#161), so a push no session took can give its
    // claim back. Older tombstones name none and keep the claim they made.
    const settledColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(canticle_settled)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    if (!settledColumns.has("batch_id")) {
      this.database.exec(
        "ALTER TABLE canticle_settled ADD COLUMN batch_id INTEGER",
      );
    }
    // A pushed record's withdrawn note (#67) is owed and settled on its tombstone. Older
    // tombstones name no station, so a withdrawal of one is told by its station's key;
    // one never pushed owes none.
    for (const [column, type] of [
      ["station", "TEXT"],
      ["withdrawn", "TEXT"],
      ["withdrawn_at", "INTEGER"],
      ["withdrawn_noted_at", "INTEGER"],
    ] as const) {
      if (!settledColumns.has(column)) {
        this.database.exec(
          `ALTER TABLE canticle_settled ADD COLUMN ${column} ${type}`,
        );
      }
    }
    // Custody keeps each exposure's lineage (#161 item 4); older rows read as none.
    const custodyColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(canticle_custody)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    if (!custodyColumns.has("lineage")) {
      this.database.exec(
        "ALTER TABLE canticle_custody ADD COLUMN lineage TEXT",
      );
    }
    // Each row's receipt layer (#170). Older rows read as host_returned once the host
    // returned them, durable_queued before, never higher: an older daemon's push echo
    // stamped in place makes no encounter, since no receipt was kept for it.
    // Each push's exposure-ledger pin (#170): rows from before it read as no pin (unknown).
    if (!custodyColumns.has("exposure_pin")) {
      this.database.exec(
        `ALTER TABLE canticle_custody ADD COLUMN ${EXPOSURE_PIN_COLUMN}`,
      );
    }
    this.upgradeEncounters();
    if (!custodyColumns.has("layer")) {
      this.whole(() => {
        this.database.exec(
          `ALTER TABLE canticle_custody ADD COLUMN ${CUSTODY_LAYER_COLUMN}`,
        );
        this.database.exec(
          "UPDATE canticle_custody SET layer = 'host_returned' WHERE offered_at IS NOT NULL",
        );
      });
    }
    // Letters name heard canticle records by reference; older letters name none.
    const letterColumns = new Set(
      (
        this.database.prepare("PRAGMA table_info(letters)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (!letterColumns.has("heard")) {
      this.database.exec(
        "ALTER TABLE letters ADD COLUMN heard TEXT NOT NULL DEFAULT '[]'",
      );
    }
    // A letter records whether the copy guard compared it (#142). One already stored when
    // the column arrives can't say: it was left by a build that recorded nothing, so it
    // reads as unknown, never as checked.
    if (!letterColumns.has("copy_unchecked")) {
      this.transaction(() => {
        this.database.exec(
          "ALTER TABLE letters ADD COLUMN copy_unchecked TEXT",
        );
        this.database
          .prepare("UPDATE letters SET copy_unchecked = ?")
          .run(LEGACY_COPY_CHECK);
      });
    }
    // A pull target's letter records the Codex thread it was left on (#233). One already
    // stored can't say, so it stays null: unstamped, under #232's rule.
    if (!letterColumns.has("thread")) {
      this.database.exec("ALTER TABLE letters ADD COLUMN thread TEXT");
    }
    // An earlier build of the egress gate had no `unconfirmed` outcome, nonce or resent:
    // rebuild its table into this shape, keeping every row and id. A row its process left
    // pending can't be tied to a nonce (that build's intents name no egress row), so
    // whether it went out is unknown: unconfirmed.
    const egress = this.database
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'room_egress'",
      )
      .get() as { sql: string };
    if (!egress.sql.includes("'unconfirmed'")) {
      this.transaction(() => {
        this.database.exec(`
          ${egressTable("room_egress_rebuilt")}
          INSERT INTO room_egress_rebuilt (${EGRESS_V1_COLUMNS})
            SELECT ${EGRESS_V1_COLUMNS} FROM room_egress;
          DROP TABLE room_egress;
          ALTER TABLE room_egress_rebuilt RENAME TO room_egress;
          CREATE INDEX IF NOT EXISTS room_egress_ear
            ON room_egress (ear, decided_at);
        `);
        this.database
          .prepare(
            `UPDATE room_egress SET outcome = 'unconfirmed', settled_at = ?
             WHERE outcome = 'pending'`,
          )
          .run(this.clock.now());
      });
    }
    this.database.exec(`
      CREATE INDEX IF NOT EXISTS room_egress_nonce
        ON room_egress (nonce) WHERE nonce IS NOT NULL;
    `);
    // outbound_intents shipped without these columns; a database created before
    // one of them gains it here. Its older rows read as no session's (#49), no
    // reply's (#55) and no egress row's (#161).
    const intentColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(outbound_intents)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    for (const [column, type] of [
      ["session_ear", "TEXT"],
      ["reply_key", "TEXT"],
      ["reply_id", "TEXT"],
      ["part", "INTEGER"],
      ["parts", "INTEGER"],
      ["egress_id", "INTEGER"],
    ] as const) {
      if (!intentColumns.has(column)) {
        this.database.exec(
          `ALTER TABLE outbound_intents ADD COLUMN ${column} ${type}`,
        );
      }
    }
    this.database.exec(`
      CREATE INDEX IF NOT EXISTS outbound_intents_reply
        ON outbound_intents (reply_key, reply_id, part);
    `);
    // An earlier build of derived publication kept no publication key: key its rows in
    // place, so a standing publication still blocks the same one again.
    const derivedColumns = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(derived_publications)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    if (!derivedColumns.has("publication_key")) {
      this.transaction(() => {
        this.database.exec(
          "ALTER TABLE derived_publications ADD COLUMN publication_key TEXT",
        );
        const keyed = this.database.prepare(
          "UPDATE derived_publications SET publication_key = ? WHERE id = ?",
        );
        for (const row of this.database
          .prepare(
            "SELECT id, ear, sources, payload_sha256 FROM derived_publications",
          )
          .all() as Array<{
          id: number;
          ear: string;
          sources: string;
          payload_sha256: string;
        }>) {
          const sources = JSON.parse(row.sources) as Array<{
            identity: string;
          }>;
          keyed.run(
            publicationKey(
              row.ear,
              sources.map((source) => source.identity),
              row.payload_sha256,
            ),
            row.id,
          );
        }
      });
    }
    this.database.exec(`
      CREATE INDEX IF NOT EXISTS derived_publications_key
        ON derived_publications (publication_key, state);
    `);
    return new WakeStore(
      this.database,
      <T>(work: () => T): T => this.transaction(work),
    );
  }

  /** Every time a corrupt store was set aside for this one (#115), oldest first. */
  public storeResets(): StoreReset[] {
    return (
      this.database
        .prepare(
          `SELECT reset_at AS at, kept_at AS keptAt, moved, error,
                  recovered_from AS recoveredFrom, recovered_at AS recoveredAt
             FROM store_resets ORDER BY id`,
        )
        .all() as Array<{
        at: number;
        keptAt: string;
        moved: string;
        error: string;
        recoveredFrom: string | null;
        recoveredAt: number | null;
      }>
    ).map((row) => ({
      at: row.at,
      keptAt: row.keptAt,
      moved: JSON.parse(row.moved) as string[],
      error: row.error,
      ...(row.recoveredFrom === null
        ? {}
        : {
            recoveredFrom: row.recoveredFrom,
            recoveredAt: row.recoveredAt ?? row.at,
          }),
    }));
  }

  public close(): void {
    this.database.close();
  }

  /** Runs `work` in one IMMEDIATE transaction (not re-entrant). */
  public atomically<T>(work: () => T): T {
    return this.transaction(work);
  }

  /**
   * Runs `work` as one whole: in a transaction of its own, or, inside a caller's, in a
   * savepoint, so a failure part way undoes only `work` even if the caller catches it and
   * commits. Not for `transaction`'s callers to use instead: a BEGIN nested by mistake
   * should still fail loudly there. Public for a request whose every write must hold or
   * none (`wake_grant`).
   */
  public whole<T>(work: () => T): T {
    if (!this.database.isTransaction) return this.transaction(work);
    this.database.exec("SAVEPOINT whole");
    try {
      const result = work();
      this.database.exec("RELEASE whole");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK TO whole");
      this.database.exec("RELEASE whole");
      throw error;
    }
  }

  private transaction<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- counters and runtime state ------------------------------------------

  public increment(name: string, by = 1): void {
    this.database
      .prepare(
        `INSERT INTO counters (name, value) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value = value + excluded.value`,
      )
      .run(name, by);
  }

  public counters(): Record<string, number> {
    const rows = this.database
      .prepare("SELECT name, value FROM counters ORDER BY name")
      .all() as Array<{ name: string; value: number }>;
    return Object.fromEntries(rows.map((row) => [row.name, row.value]));
  }

  public runtimeState(name: string): string | undefined {
    const row = this.database
      .prepare("SELECT value FROM runtime_state WHERE name = ?")
      .get(name) as { value: string } | undefined;
    return row?.value;
  }

  public setRuntimeState(name: string, value: string): void {
    this.database
      .prepare(
        `INSERT INTO runtime_state (name, value) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
      )
      .run(name, value);
  }

  public clearRuntimeState(name: string): void {
    this.database.prepare("DELETE FROM runtime_state WHERE name = ?").run(name);
  }

  /** A runtime_state entry's write-ahead records since it was last checkpointed, oldest first. */
  public runtimeJournal(name: string): string[] {
    const rows = this.database
      .prepare("SELECT value FROM runtime_journal WHERE name = ? ORDER BY id")
      .all(name) as Array<{ value: string }>;
    return rows.map((row) => row.value);
  }

  /** One autocommit insert: as durable on return as `setRuntimeState`. */
  public appendRuntimeJournal(name: string, value: string): void {
    this.database
      .prepare("INSERT INTO runtime_journal (name, value) VALUES (?, ?)")
      .run(name, value);
  }

  /** Replace the entry and drop its journal in one transaction. */
  public checkpointRuntimeState(name: string, value: string): void {
    this.transaction(() => {
      this.setRuntimeState(name, value);
      this.database
        .prepare("DELETE FROM runtime_journal WHERE name = ?")
        .run(name);
    });
  }

  // ---- gateway cursor ------------------------------------------------------

  public gatewayState(): GatewayCursor {
    const row = this.database
      .prepare(
        "SELECT session_id, sequence, resume_gateway_url FROM gateway_state WHERE singleton = 1",
      )
      .get() as
      | {
          session_id: string | null;
          sequence: number | null;
          resume_gateway_url: string | null;
        }
      | undefined;
    return {
      sessionId: row?.session_id ?? null,
      sequence: row?.sequence ?? null,
      resumeGatewayUrl: row?.resume_gateway_url ?? null,
    };
  }

  public saveGatewayState(state: GatewayCursor): void {
    this.database
      .prepare(
        `INSERT INTO gateway_state (singleton, session_id, sequence, resume_gateway_url, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET session_id = excluded.session_id,
           sequence = excluded.sequence, resume_gateway_url = excluded.resume_gateway_url,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.sessionId,
        state.sequence,
        state.resumeGatewayUrl,
        this.clock.now(),
      );
  }

  public clearGatewaySession(): void {
    this.saveGatewayState({
      sessionId: null,
      sequence: null,
      resumeGatewayUrl: null,
    });
  }

  // ---- routing memory ------------------------------------------------------

  public setThreadParent(threadId: string, parentId: string): void {
    this.database
      .prepare(
        `INSERT INTO thread_parents (thread_id, parent_id) VALUES (?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET parent_id = excluded.parent_id`,
      )
      .run(threadId, parentId);
  }

  public threadParent(threadId: string): string | undefined {
    const row = this.database
      .prepare("SELECT parent_id FROM thread_parents WHERE thread_id = ?")
      .get(threadId) as { parent_id: string } | undefined;
    return row?.parent_id;
  }

  /**
   * A channel's or thread's name as the Gateway last sent it, for the board (#249). Stored
   * raw up to Discord's own 100-character cap; whoever shows it cleans it.
   */
  public setChatName(chatId: string, name: string, at: number): void {
    this.database
      .prepare(
        `INSERT INTO chat_names (chat_id, name, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      )
      .run(chatId, name.slice(0, 100), at);
  }

  public chatName(chatId: string): string | undefined {
    const row = this.database
      .prepare("SELECT name FROM chat_names WHERE chat_id = ?")
      .get(chatId) as { name: string } | undefined;
    return row?.name;
  }

  // ---- chat anchors: what a fresh Gateway session owes ----------------------

  /**
   * Records the newest message heard in a chat. Only ever moves forward, so reading back
   * older messages leaves it where it is.
   */
  public advanceAnchor(
    chatId: string,
    guildId: string | null,
    messageId: string,
  ): void {
    this.database
      .prepare(
        `INSERT INTO chat_anchors (chat_id, guild_id, message_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           guild_id = COALESCE(excluded.guild_id, chat_anchors.guild_id),
           message_id = excluded.message_id, updated_at = excluded.updated_at
         WHERE ${newerSnowflake("excluded.message_id", "chat_anchors.message_id")}`,
      )
      .run(chatId, guildId, messageId, this.clock.now());
  }

  /**
   * A Gateway session started afresh, so Discord replays nothing from before it: every chat
   * heard so far owes a read-back of what came after its anchor. A chat still owed one from
   * an earlier session keeps that older starting point.
   */
  public oweCatchUp(): number {
    return Number(
      this.database
        .prepare(
          `UPDATE chat_anchors SET catch_up_after = message_id
           WHERE catch_up_after IS NULL`,
        )
        .run().changes,
    );
  }

  /** Chats owed a read-back, the most recently active first. */
  public owedCatchUps(): Array<{
    chatId: string;
    guildId: string | null;
    after: string;
  }> {
    return this.database
      .prepare(
        `SELECT chat_id AS chatId, guild_id AS guildId, catch_up_after AS after
         FROM chat_anchors WHERE catch_up_after IS NOT NULL
         ORDER BY length(message_id) DESC, message_id DESC`,
      )
      .all() as Array<{
      chatId: string;
      guildId: string | null;
      after: string;
    }>;
  }

  public settleCatchUp(chatId: string): void {
    this.database
      .prepare(
        "UPDATE chat_anchors SET catch_up_after = NULL WHERE chat_id = ?",
      )
      .run(chatId);
  }

  // ---- coverage: what the ledger is proven to hold (#206) ---------------------

  /**
   * A range of a chat's message ids (inclusive, source order) proven heard for `ear`:
   * every message created in it was admitted or refused by the ledger. `source` names the
   * proof (a complete read-back, a read-back's partial page). Only proofs are written;
   * anything not covered is a hole, so a path that proves nothing fails closed.
   */
  public addCoverage(
    ear: string,
    chatId: string,
    range: {
      from: string;
      through: string;
      source: string;
      epochId: number;
      kind: CoverageKind;
    },
  ): void {
    if (BigInt(range.through) < BigInt(range.from)) {
      return;
    }
    const now = this.clock.now();
    this.whole(() => {
      this.insertCoverage(ear, chatId, range, now);
      this.capCoverage(ear, chatId);
    });
  }

  private insertCoverage(
    ear: string,
    chatId: string,
    range: {
      from: string;
      through: string | null;
      source: string;
      epochId: number;
      kind: CoverageKind;
    },
    now: number,
  ): void {
    this.database
      .prepare(
        `INSERT INTO chat_coverage (ear, chat_id, from_id, through_id, source, opened_at,
           closed_at, epoch_id, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ear,
        chatId,
        range.from,
        range.through,
        range.source,
        now,
        range.through === null ? null : now,
        range.epochId,
        range.kind,
      );
  }

  /**
   * The admission epoch for `members`, the authors whose every message frond-ear keeps
   * (#206): one durable row per distinct set, so a coverage row names the set it was
   * proven under. Members are sorted, so the same set is always the same epoch.
   */
  public admissionEpoch(members: readonly string[]): number {
    const key = JSON.stringify([...new Set(members)].sort());
    // `whole`: a split asks for its bridge's epoch inside its own transaction.
    return this.whole(() => {
      this.database
        .prepare("INSERT OR IGNORE INTO admission_epochs (members) VALUES (?)")
        .run(key);
      return (
        this.database
          .prepare("SELECT id FROM admission_epochs WHERE members = ?")
          .get(key) as { id: number }
      ).id;
    });
  }

  /** An epoch's members, or [] for an unknown one (it admits no one: fail closed). */
  public epochMembers(epochId: number | null): string[] {
    if (epochId === null) {
      return [];
    }
    const row = this.database
      .prepare("SELECT members FROM admission_epochs WHERE id = ?")
      .get(epochId) as { members: string } | undefined;
    if (!row) {
      return [];
    }
    try {
      const members = JSON.parse(row.members) as unknown;
      return Array.isArray(members)
        ? members.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  }

  /**
   * The admission set changed (#206): each open hearing row under another epoch is split at
   * `at` (a snowflake) so no row speaks for a set it wasn't heard under. The old row ends
   * `tail` ids before `at` (a message created then may be classified under the new set);
   * a bridge row covers the tail for the authors both sets admit (`bridgeEpochOf`); a new
   * open row starts at `at` under `epochId`. Authors the change didn't touch keep an
   * unbroken cover. Returns how many rows were split.
   */
  public splitHearing(
    epochId: number,
    at: string,
    tailFrom: string,
    bridgeEpochOf: (oldEpochId: number | null) => number,
  ): number {
    const now = this.clock.now();
    return this.transaction(() => {
      const rows = this.database
        .prepare(
          `SELECT id, ear, chat_id AS chatId, from_id AS "from", epoch_id AS epochId
             FROM chat_coverage WHERE through_id IS NULL`,
        )
        .all() as Array<{
        id: number;
        ear: string;
        chatId: string;
        from: string;
        epochId: number | null;
      }>;
      let split = 0;
      for (const row of rows) {
        if (row.epochId === epochId) {
          continue;
        }
        split += 1;
        const start = BigInt(row.from);
        const endOld = BigInt(tailFrom) - 1n;
        if (endOld < start) {
          this.database
            .prepare("DELETE FROM chat_coverage WHERE id = ?")
            .run(row.id);
        } else {
          this.database
            .prepare(
              "UPDATE chat_coverage SET through_id = ?, closed_at = ? WHERE id = ?",
            )
            .run(endOld.toString(), now, row.id);
        }
        const bridgeFrom = start > BigInt(tailFrom) ? start : BigInt(tailFrom);
        const bridgeThrough = BigInt(at) - 1n;
        if (bridgeThrough >= bridgeFrom) {
          this.insertCoverage(
            row.ear,
            row.chatId,
            {
              from: bridgeFrom.toString(),
              through: bridgeThrough.toString(),
              source: "live (across an admission change)",
              epochId: bridgeEpochOf(row.epochId),
              kind: "live",
            },
            now,
          );
        }
        this.insertCoverage(
          row.ear,
          row.chatId,
          {
            from: (start > BigInt(at) ? start : BigInt(at)).toString(),
            through: null,
            source: "live",
            epochId,
            kind: "live",
          },
          now,
        );
        this.capCoverage(row.ear, row.chatId);
      }
      return split;
    });
  }

  /**
   * Opens live hearing of `chatId` for `ear` from id `from`, unless it is open already.
   * An open row covers through the observation horizon until it is closed.
   */
  public openHearing(
    ear: string,
    chatId: string,
    from: string,
    epochId: number,
  ): boolean {
    return this.whole(() => {
      const open = this.database
        .prepare(
          `SELECT 1 AS open FROM chat_coverage
            WHERE ear = ? AND chat_id = ? AND through_id IS NULL`,
        )
        .get(ear, chatId);
      if (open !== undefined) {
        return false;
      }
      this.insertCoverage(
        ear,
        chatId,
        { from, through: null, source: "live", epochId, kind: "live" },
        this.clock.now(),
      );
      this.capCoverage(ear, chatId);
      return true;
    });
  }

  /** Open live-hearing rows: `{ear, chatId, from}`. */
  public openHearings(): Array<{ ear: string; chatId: string; from: string }> {
    return this.database
      .prepare(
        `SELECT ear, chat_id AS chatId, from_id AS "from" FROM chat_coverage
          WHERE through_id IS NULL ORDER BY id`,
      )
      .all() as Array<{ ear: string; chatId: string; from: string }>;
  }

  /**
   * Ends live hearing of the rows `which` picks (all when omitted) at id `through`
   * (each row's own when `through` is a function). A row that would end before it began
   * proves nothing and goes.
   */
  public closeHearing(
    through: string | ((row: { ear: string; chatId: string }) => string),
    which?: (row: { ear: string; chatId: string }) => boolean,
  ): number {
    const now = this.clock.now();
    return this.whole(() => {
      let closed = 0;
      const rows = this.database
        .prepare(
          `SELECT id, ear, chat_id AS chatId, from_id AS "from" FROM chat_coverage
            WHERE through_id IS NULL`,
        )
        .all() as Array<{
        id: number;
        ear: string;
        chatId: string;
        from: string;
      }>;
      for (const row of rows) {
        if (which && !which(row)) continue;
        const end = typeof through === "function" ? through(row) : through;
        if (BigInt(end) < BigInt(row.from)) {
          this.database
            .prepare("DELETE FROM chat_coverage WHERE id = ?")
            .run(row.id);
        } else {
          this.database
            .prepare(
              "UPDATE chat_coverage SET through_id = ?, closed_at = ? WHERE id = ?",
            )
            .run(end, now, row.id);
        }
        // Hearing ends at `end` for this chat, whatever closed rows claimed past it: a
        // bridge an admission change wrote just before the stop speaks for ids a message
        // still in flight at the stop may have held, and that message is lost.
        const later = this.database
          .prepare(
            `SELECT id, from_id AS "from", through_id AS through FROM chat_coverage
              WHERE ear = ? AND chat_id = ? AND kind = 'live' AND through_id IS NOT NULL`,
          )
          .all(row.ear, row.chatId) as Array<{
          id: number;
          from: string;
          through: string;
        }>;
        for (const claim of later) {
          if (BigInt(claim.through) <= BigInt(end)) continue;
          if (BigInt(claim.from) > BigInt(end)) {
            this.database
              .prepare("DELETE FROM chat_coverage WHERE id = ?")
              .run(claim.id);
          } else {
            this.database
              .prepare("UPDATE chat_coverage SET through_id = ? WHERE id = ?")
              .run(end, claim.id);
          }
        }
        closed += 1;
      }
      return closed;
    });
  }

  /**
   * A chat's coverage for `ear`: closed ranges, and an open one with `through` null, each
   * with the authors its admission epoch kept every message of (`admits`).
   */
  public coverage(
    ear: string,
    chatId: string,
  ): Array<{
    from: string;
    through: string | null;
    source: string;
    admits: string[];
    kind: CoverageKind | null;
  }> {
    return (
      this.database
        .prepare(
          `SELECT from_id AS "from", through_id AS through, source, epoch_id AS epochId, kind
             FROM chat_coverage WHERE ear = ? AND chat_id = ? ORDER BY id`,
        )
        .all(ear, chatId) as Array<{
        from: string;
        through: string | null;
        source: string;
        epochId: number | null;
        kind: CoverageKind | null;
      }>
    ).map(({ epochId, ...row }) => ({
      ...row,
      admits: this.epochMembers(epochId),
    }));
  }

  /** Past `COVERAGE_KEPT` rows per chat, the oldest closed ones go: less proof, never more. */
  private capCoverage(ear: string, chatId: string): void {
    this.database
      .prepare(
        `DELETE FROM chat_coverage WHERE id IN (
           SELECT id FROM chat_coverage WHERE ear = ? AND chat_id = ?
              AND through_id IS NOT NULL
            ORDER BY id DESC LIMIT -1 OFFSET ?)`,
      )
      .run(ear, chatId, COVERAGE_KEPT);
  }

  /** Forgets closed coverage that ends at or before id `before`: no promise reaches back there. */
  public pruneCoverage(before: string): number {
    const limit = BigInt(before);
    return this.transaction(() => {
      let gone = 0;
      const rows = this.database
        .prepare(
          "SELECT id, through_id AS through FROM chat_coverage WHERE through_id IS NOT NULL",
        )
        .all() as Array<{ id: number; through: string }>;
      for (const row of rows) {
        if (BigInt(row.through) <= limit) {
          this.database
            .prepare("DELETE FROM chat_coverage WHERE id = ?")
            .run(row.id);
          gone += 1;
        }
      }
      return gone;
    });
  }

  /** The latest retention cutoff the event prune has used (ms), or 0: rows before it may be gone. */
  public eventsPrunedBefore(): number {
    const value = Number(this.runtimeState(EVENTS_PRUNED_BEFORE) ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  public recordDmChannel(channelId: string, userId: string): void {
    this.database
      .prepare(
        `INSERT INTO dm_channels (channel_id, user_id) VALUES (?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET user_id = excluded.user_id`,
      )
      .run(channelId, userId);
  }

  // ---- session-chosen attention -------------------------------------------------

  /** `scope` is a chat ID, or "*" for every chat of the ear. */
  public setAttention(
    ear: string,
    scope: string,
    mode: Mode,
    expiresAt: number | null,
  ): void {
    this.database
      .prepare(
        `INSERT INTO attention (ear, scope, mode, set_at, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ear, scope) DO UPDATE SET mode = excluded.mode,
           set_at = excluded.set_at, expires_at = excluded.expires_at`,
      )
      .run(ear, scope, mode, this.clock.now(), expiresAt);
  }

  /** Clears one scope, or every override of the ear when scope is omitted. */
  public clearAttention(ear: string, scope?: string): number {
    const result =
      scope === undefined
        ? this.database.prepare("DELETE FROM attention WHERE ear = ?").run(ear)
        : this.database
            .prepare("DELETE FROM attention WHERE ear = ? AND scope = ?")
            .run(ear, scope);
    return Number(result.changes);
  }

  /** Active overrides for an ear; expired ones are removed as they are read. */
  public attentionOverrides(
    ear: string,
    now: number,
  ): Array<{
    scope: string;
    mode: Mode;
    setAt: number;
    expiresAt: number | null;
  }> {
    this.database
      .prepare(
        "DELETE FROM attention WHERE ear = ? AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .run(ear, now);
    return this.database
      .prepare(
        `SELECT scope, mode, set_at AS setAt, expires_at AS expiresAt FROM attention
           WHERE ear = ? ORDER BY scope`,
      )
      .all(ear) as Array<{
      scope: string;
      mode: Mode;
      setAt: number;
      expiresAt: number | null;
    }>;
  }

  /** The session's choice for a chat: a chat-specific override beats "*". */
  public attentionFor(
    ear: string,
    chatId: string,
    now: number,
  ): Mode | undefined {
    const overrides = this.attentionOverrides(ear, now);
    return (
      overrides.find((item) => item.scope === chatId) ??
      overrides.find((item) => item.scope === "*")
    )?.mode;
  }

  /**
   * Applies a narrowed mode to rows already waiting in a chat: silent turns
   * pending pushes into inbox-only rows; mentions demotes unaddressed queued
   * rows to context. Nothing is ever promoted by this.
   */
  public narrowPending(ear: string, chatId: string, mode: Mode): number {
    if (mode === "silent") {
      return this.silenceChat(ear, chatId);
    }
    if (mode === "mentions") {
      return Number(
        this.database
          .prepare(
            `UPDATE events SET state = 'context', due_at = NULL, updated_at = ?
             WHERE ear = ? AND chat_id = ? AND state = 'queued' AND priority = 0`,
          )
          .run(this.clock.now(), ear, chatId).changes,
      );
    }
    return 0;
  }

  // ---- canticle delivery (frond-ear#65) ---------------------------------------------

  /**
   * Every ear's settled canticle records whose tombstone still holds: pushed to the
   * session, collapsed as a refresh of one that was, or passed over by a mute. Expired
   * ones are removed first.
   */
  public canticleSettled(now: number): CanticleSettled[] {
    this.database
      .prepare("DELETE FROM canticle_settled WHERE expires_at <= ?")
      .run(now);
    return this.database
      .prepare(
        `SELECT ear, identity, outcome, refresh_key AS refreshKey, digest,
           expires_at AS expiresAt, station, withdrawn,
           withdrawn_at AS withdrawnAt, withdrawn_noted_at AS notedAt
         FROM canticle_settled`,
      )
      .all() as unknown as CanticleSettled[];
  }

  /**
   * Settles records for one ear and saves its delivery cursor, in one transaction, before
   * anything is pushed: a crash between the two loses a push, never repeats one. Settling
   * a record again only ever lengthens its tombstone, as the in-memory copy does.
   */
  public settleCanticle(
    ear: string,
    rows: ReadonlyArray<Omit<CanticleSettled, "ear">>,
    cursor?: { name: string; value: string },
  ): void {
    this.transaction(() => {
      for (const row of rows) {
        this.insertSettled(ear, [row], this.collapsedInto(ear, row));
      }
      if (cursor) {
        this.setRuntimeState(cursor.name, cursor.value);
      }
    });
  }

  /**
   * The push a refresh collapses into (§7.9), when it rides only on pushes the host hasn't
   * confirmed yet: the latest of them, so a revert that gives that push back gives the
   * refresh's tombstone back too (#161). Null for any other row, and when a confirmed push
   * (or a tombstone from before #161) stands behind the collapse.
   */
  private collapsedInto(
    ear: string,
    row: Omit<CanticleSettled, "ear">,
  ): number | null {
    if (
      row.outcome !== "collapsed" ||
      row.refreshKey === null ||
      row.digest === null
    ) {
      return null;
    }
    const seeds = this.database
      .prepare(
        `SELECT s.batch_id AS batchId,
           EXISTS (SELECT 1 FROM canticle_claims c WHERE c.batch_id = s.batch_id) AS held
         FROM canticle_settled s
         WHERE s.ear = ? AND s.refresh_key = ? AND s.digest = ? AND s.expires_at > ?`,
      )
      .all(ear, row.refreshKey, row.digest, this.clock.now()) as Array<{
      batchId: number | null;
      held: number;
    }>;
    if (
      seeds.length === 0 ||
      seeds.some((seed) => seed.batchId === null || seed.held !== 1)
    ) {
      return null;
    }
    return Math.max(...seeds.map((seed) => seed.batchId!));
  }

  private insertSettled(
    ear: string,
    rows: ReadonlyArray<Omit<CanticleSettled, "ear">>,
    batchId: number | null,
  ): void {
    // A lapsed tombstone that no prune has removed yet decides nothing: a new claim
    // replaces it whole, so its batch is this one and a release takes it back (#161).
    const lapsed = this.database.prepare(
      "DELETE FROM canticle_settled WHERE ear = ? AND identity = ? AND expires_at <= ?",
    );
    for (const row of rows) {
      lapsed.run(ear, row.identity, this.clock.now());
    }
    const insert = this.database.prepare(
      `INSERT INTO canticle_settled
         (ear, identity, outcome, refresh_key, digest, settled_at, expires_at, batch_id,
          station)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ear, identity) DO UPDATE SET
         expires_at = MAX(canticle_settled.expires_at, excluded.expires_at)`,
    );
    for (const row of rows) {
      insert.run(
        ear,
        row.identity,
        row.outcome,
        row.refreshKey,
        row.digest,
        this.clock.now(),
        row.expiresAt,
        batchId,
        row.station ?? null,
      );
    }
  }

  /**
   * A receipts table an earlier head of #172 made (its columns or CHECKs short of today's) is
   * rebuilt in place, its rows kept: order evidence `committed_return` (every one of them was
   * written only after the push's committed return), `return_row` the push's first custody
   * row (0 if none is left), and `exposure` kept only when it is `echoed` (the ledger took the
   * echo in that transaction). `absent` and `disabled` there were read off the config at the
   * echo, not a pin, so they become `unknown`, as does a row that kept none.
   */
  private upgradeEncounters(): void {
    const sql = (
      this.database
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'canticle_encounters'",
        )
        .get() as { sql: string } | undefined
    )?.sql;
    if (sql === undefined || sql.includes("'unknown'")) return;
    const old = new Set(
      (
        this.database
          .prepare("PRAGMA table_info(canticle_encounters)")
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    const returnRow = old.has("return_row")
      ? "o.return_row"
      : `COALESCE((SELECT MIN(c.id) FROM canticle_custody c
           WHERE c.ear = o.ear AND c.batch_id = o.batch_id), 0)`;
    const exposure = old.has("exposure")
      ? "CASE o.exposure WHEN 'echoed' THEN 'echoed' ELSE 'unknown' END"
      : "'unknown'";
    this.whole(() => {
      this.database.exec(
        "ALTER TABLE canticle_encounters RENAME TO canticle_encounters_before",
      );
      this.database.exec(ENCOUNTER_TABLE);
      this.database.exec(
        `INSERT INTO canticle_encounters (id, ear, batch_id, layer, scope, generation,
           ordered_by, return_row, exposure, returned_at, return_session, echoed_at, tool,
           echo_session, echo_boundary, echo_boundary_known)
         SELECT o.id, o.ear, o.batch_id, 'prince_encountered', 'token', o.generation,
           'committed_return', ${returnRow}, ${exposure}, o.returned_at, o.return_session,
           o.echoed_at, o.tool, o.echo_session, o.echo_boundary, o.echo_boundary_known
           FROM canticle_encounters_before o`,
      );
      this.database.exec("DROP TABLE canticle_encounters_before");
    });
  }

  // ---- canticle custody (binary-canticle#161) ------------------------------------

  /**
   * Opens a canticle push, in one transaction, before anything is pushed: its batch, the
   * tombstones that claim its records for dedupe, the delivery cursor (`value`; `before`
   * is kept until the host confirms the push, for a revert to give back), and one custody
   * row per record, claimed. After a crash the push stays claimed until the next attach
   * reverts it. Nothing here says the session got it: that is `offerCanticleCustody`, on
   * the host's word. Returns the batch id, which the push carries as its batch_id.
   */
  public claimCanticlePush(
    ear: string,
    session: { generation: number; sessionId: string | null },
    rows: ReadonlyArray<Omit<CanticleSettled, "ear">>,
    cursor: { name: string; value: string; before: string },
    exposures: readonly CanticleExposure[],
    fence?: (batchId: number) => ExposureFence,
  ): number {
    return this.transaction(() => {
      const now = this.clock.now();
      const batchId = Number(
        this.database
          .prepare(
            `INSERT INTO batches (ear, chat_id, kind, attach_generation, created_at)
             VALUES (?, 'canticle', 'canticle', ?, ?)`,
          )
          .run(ear, session.generation, now).lastInsertRowid,
      );
      this.insertSettled(ear, rows, batchId);
      this.setRuntimeState(cursor.name, cursor.value);
      this.database
        .prepare(
          `INSERT INTO canticle_claims (batch_id, ear, cursor_name, cursor_before)
           VALUES (?, ?, ?, ?)`,
        )
        .run(batchId, ear, cursor.name, cursor.before);
      const insert = this.database.prepare(
        `INSERT INTO canticle_custody (ear, path, mode, batch_id, session_id, generation,
           identity, station, stream, key_id, epoch, seq, digest, shown, claimed_at, lineage,
           layer, exposure_pin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'durable_queued', ?)`,
      );
      // Whether the exposure ledger takes part in this push, decided here with its fence.
      const pin: ExposurePin = fence !== undefined ? "ledger" : "off";
      for (const exposure of exposures) {
        insert.run(
          ear,
          exposure.path,
          exposure.mode,
          batchId,
          session.sessionId,
          session.generation,
          exposure.identity,
          exposure.station,
          exposure.stream,
          exposure.keyId,
          exposure.epoch,
          exposure.seq,
          exposure.digest,
          exposure.shown,
          now,
          lineageOf(exposure),
          pin,
        );
      }
      // The exposure ledger's fence (#117), in the claim: durable before the push goes out.
      if (fence !== undefined && exposures.length > 0) {
        this.fenceCanticleExposure(ear, batchId, fence(batchId));
      }
      return batchId;
    });
  }

  /**
   * A push no session's connection took gives its claim back, in one transaction: its
   * batch, custody rows and tombstones go, and the cursor is put back, so its records wait
   * for the next push as if this one had never been tried.
   */
  public releaseCanticlePush(
    ear: string,
    batchId: number,
    cursor: { name: string; value: string },
  ): void {
    this.transaction(() => {
      this.dropCanticleClaim(ear, batchId);
      this.setRuntimeState(cursor.name, cursor.value);
      this.unknownCanticleExposure(ear, batchId, "unsent");
    });
  }

  /** A canticle push's claim gone whole: custody rows, tombstones, saved cursor, batch. */
  private dropCanticleClaim(ear: string, batchId: number): void {
    this.database
      .prepare("DELETE FROM canticle_custody WHERE ear = ? AND batch_id = ?")
      .run(ear, batchId);
    this.database
      .prepare("DELETE FROM canticle_settled WHERE ear = ? AND batch_id = ?")
      .run(ear, batchId);
    this.database
      .prepare("DELETE FROM canticle_claims WHERE ear = ? AND batch_id = ?")
      .run(ear, batchId);
    this.database
      .prepare(
        "DELETE FROM batches WHERE id = ? AND ear = ? AND kind = 'canticle'",
      )
      .run(batchId, ear);
  }

  /**
   * The host handed canticle batch `batchId` to the session (the shim's `offered`): its
   * records are offered now, to the session holding the ear now, under its boundary now,
   * and no revert can give the push back. The claim's release, the exposure ledger's offer
   * (#117) and custody's are one whole: a failure part way leaves all three as they were,
   * whether this runs alone or inside a caller's transaction. Returns how many.
   */
  public offerCanticleCustody(
    ear: string,
    batchId: number,
    offer: {
      at: number;
      sessionId: string | null;
      boundary: CompactionBoundary;
    },
  ): number {
    // The daemon offers inside its own transaction (with confirmBatch), so this one nests.
    return this.whole(() => {
      this.database
        .prepare("DELETE FROM canticle_claims WHERE ear = ? AND batch_id = ?")
        .run(ear, batchId);
      this.offerCanticleExposure(ear, batchId, offer);
      return Number(
        this.database
          .prepare(
            `UPDATE canticle_custody SET offered_at = ?, offer_session = ?, offer_boundary = ?,
               offer_boundary_known = ?, layer = 'host_returned'
             WHERE ear = ? AND batch_id = ? AND offered_at IS NULL`,
          )
          .run(
            offer.at,
            offer.sessionId,
            offer.boundary ?? null,
            offer.boundary === undefined ? 0 : 1,
            ear,
            batchId,
          ).changes,
      );
    });
  }

  /** Whether `batchId` is one of this ear's canticle pushes that custody still holds. */
  public isCanticleBatch(ear: string, batchId: number): boolean {
    const push = this.canticlePush(ear, batchId);
    return push !== undefined && push !== "reverted";
  }

  /**
   * Canticle push `batchId` of this ear as custody holds it, with the attach generation it
   * went out under (its delivery token is keyed by it); `empty` for a push that carried a
   * coverage note and no record, which custody holds no row for; `reverted` when a revert
   * gave it back (its records went out again under new ids); undefined when it is no
   * canticle push of this ear that frond-ear still knows.
   */
  public canticlePush(
    ear: string,
    batchId: number,
  ): { generation: number; empty?: true } | "reverted" | undefined {
    const row = this.database
      .prepare(
        "SELECT generation FROM canticle_custody WHERE ear = ? AND batch_id = ? LIMIT 1",
      )
      .get(ear, batchId) as { generation: number } | undefined;
    if (row !== undefined) {
      return { generation: row.generation };
    }
    if (
      this.database
        .prepare(
          "SELECT 1 AS hit FROM canticle_reverted WHERE ear = ? AND batch_id = ?",
        )
        .get(ear, batchId) !== undefined
    ) {
      return "reverted";
    }
    const note = this.database
      .prepare(
        "SELECT attach_generation AS generation FROM batches WHERE id = ? AND ear = ? AND kind = 'canticle'",
      )
      .get(batchId, ear) as { generation: number } | undefined;
    return note === undefined
      ? undefined
      : { generation: note.generation, empty: true };
  }

  /**
   * The session named canticle batch `batchId`, delivery token and all, in a tool call (the
   * daemon checked the token): a separate prince-encountered receipt for that push's token is
   * recorded (#170), if the host returned the push to this same session and no receipt for it
   * is kept yet. The custody rows the push carried are never changed: their layer stays
   * host_returned, and the receipt is scoped to the token, never to a record. It settles
   * nothing earlier: the session can only vouch for the push it names (🍃 on #112). The
   * same session is the one the offer went to, by id; only an offer made while no id was
   * known falls back to the attach. A session that changed within one attach (a /clear)
   * never echoes what the one before it was shown, and a push the host never returned
   * records nothing, then or later: the return must be committed before the echo's own
   * transaction reads it, which is how frond-ear orders the echo after it (later in order,
   * not a distinct later turn: frond-ear keeps no turn id). The exposure
   * ledger's echo (#117) is in the same transaction, so the two never disagree. Returns how
   * many records the echoed push carried (0 when no receipt was recorded).
   */
  public echoCanticleCustody(
    ear: string,
    batchId: number,
    echo: {
      at: number;
      kind: string;
      sessionId: string | null;
      generation: number;
      boundary: CompactionBoundary;
    },
  ): number {
    return this.transaction(() => {
      // One decision governs both writes, by order and never by the wall clock (🌻 on
      // #172): the push's return is committed (offered_at set) and read here, inside the
      // echo's own transaction, to the same session, and no receipt for the token is kept
      // yet. The times are recorded as the clock gave them; a clock that stepped back
      // between the return and the call doesn't make the call earlier in order.
      const returned = this.database
        .prepare(
          `SELECT id, generation, offered_at, offer_session, exposure_pin FROM canticle_custody
            WHERE ear = ? AND batch_id = ? AND offered_at IS NOT NULL
              AND (offer_session = ? OR (offer_session IS NULL AND generation = ?))
            ORDER BY id LIMIT 1`,
        )
        .get(ear, batchId, echo.sessionId, echo.generation) as
        | {
            id: number;
            generation: number;
            offered_at: number;
            offer_session: string | null;
            exposure_pin: ExposurePin | null;
          }
        | undefined;
      if (
        returned === undefined ||
        this.database
          .prepare(
            "SELECT 1 AS hit FROM canticle_encounters WHERE ear = ? AND batch_id = ?",
          )
          .get(ear, batchId) !== undefined
      ) {
        return 0;
      }
      // Eligible: the ledger's echo (#117) and the receipt, both or neither while the
      // ledger holds the push's record. A record it holds that won't take the echo (another
      // phase or session than custody's) refuses both. Without a record, the push's pin says
      // where it stood, never the config now (which may have changed since): pinned
      // `ledger` with no retained row, the receipt stands alone, `absent`, asserting no cause,
      // and nothing is brought back; pinned `off`, `disabled`; no pin, `unknown`. A record
      // the ledger still holds takes the echo whatever the config says now. Never `echoed`
      // unless its echo applied here.
      const held =
        this.database
          .prepare(
            "SELECT 1 AS hit FROM canticle_exposure WHERE ear = ? AND batch_id = ?",
          )
          .get(ear, batchId) !== undefined;
      let exposure: EncounterExposure;
      if (held) {
        if (this.echoCanticleExposure(ear, batchId, echo) !== 1) return 0;
        exposure = "echoed";
      } else {
        exposure =
          returned.exposure_pin === "ledger"
            ? "absent"
            : returned.exposure_pin === "off"
              ? "disabled"
              : "unknown";
      }
      this.database
        .prepare(
          `INSERT INTO canticle_encounters (ear, batch_id, layer, scope, generation,
             ordered_by, return_row, exposure, returned_at, return_session, echoed_at, tool,
             echo_session, echo_boundary, echo_boundary_known)
           VALUES (?, ?, 'prince_encountered', 'token', ?, 'committed_return', ?, ?, ?, ?, ?,
             ?, ?, ?, ?)`,
        )
        .run(
          ear,
          batchId,
          returned.generation,
          returned.id,
          exposure,
          returned.offered_at,
          returned.offer_session,
          echo.at,
          echo.kind,
          echo.sessionId,
          echo.boundary ?? null,
          echo.boundary === undefined ? 0 : 1,
        );
      return (
        this.database
          .prepare(
            "SELECT COUNT(*) AS n FROM canticle_custody WHERE ear = ? AND batch_id = ?",
          )
          .get(ear, batchId) as { n: number }
      ).n;
    });
  }

  /**
   * `hear` (or `held`) returned these records' payloads to the session: each is an exposure
   * host_returned at the tool's return, under the session's boundary then, with the return
   * stamped as its echo (`echo_kind` `hear`). That stamp is not an encounter (#123, #170):
   * it is written by the return itself, with no tool call after it, and no call can name a
   * `hear` exposure, since it carries no token.
   */
  public recordCanticleHear(
    ear: string,
    session: { generation: number; sessionId: string | null },
    exposures: readonly CanticleExposure[],
    at: number,
    boundary: CompactionBoundary,
  ): void {
    const insert = this.database.prepare(
      `INSERT INTO canticle_custody (ear, path, mode, batch_id, session_id, generation,
         identity, station, stream, key_id, epoch, seq, digest, shown, claimed_at,
         offered_at, offer_session, offer_boundary, offer_boundary_known, echoed_at,
         echo_kind, echo_session, echo_boundary, echo_boundary_known, lineage, layer)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'hear', ?, ?, ?, ?,
         'host_returned')`,
    );
    const known = boundary === undefined ? 0 : 1;
    this.atomically(() => {
      for (const exposure of exposures) {
        insert.run(
          ear,
          exposure.path,
          exposure.mode,
          session.sessionId,
          session.generation,
          exposure.identity,
          exposure.station,
          exposure.stream,
          exposure.keyId,
          exposure.epoch,
          exposure.seq,
          exposure.digest,
          exposure.shown,
          at,
          at,
          session.sessionId,
          boundary ?? null,
          known,
          at,
          session.sessionId,
          boundary ?? null,
          known,
          lineageOf(exposure),
        );
      }
    });
  }

  // ---- the exposure ledger (#117) --------------------------------------------------

  /**
   * Fences canticle push `batchId`'s exposure record, before the push goes out (#162's
   * `begin`): written as `fenced` and returned by its pendingId. The same record fenced
   * again is the same fence (its pendingId, no second row, its phase as it is); another
   * record for a push already fenced is refused. Inside the push's claim it shares its
   * transaction; on its own it is one statement.
   */
  public fenceCanticleExposure(
    ear: string,
    batchId: number,
    fence: ExposureFence,
  ): string {
    const pendingId = pendingIdOf(ear, batchId, fence.record);
    const held = this.database
      .prepare(
        "SELECT pending_id, ear FROM canticle_exposure WHERE batch_id = ?",
      )
      .get(batchId) as { pending_id: string; ear: string } | undefined;
    if (held !== undefined) {
      if (held.pending_id === pendingId && held.ear === ear) return pendingId;
      throw new Error(
        `canticle push ${batchId} is already fenced under another exposure record`,
      );
    }
    const batch = this.database
      .prepare(
        "SELECT attach_generation AS generation FROM batches WHERE id = ? AND ear = ? AND kind = 'canticle'",
      )
      .get(batchId, ear) as { generation: number } | undefined;
    if (batch === undefined) {
      throw new Error(`no canticle push ${batchId} of ear ${ear} to fence`);
    }
    this.database
      .prepare(
        `INSERT INTO canticle_exposure (pending_id, ear, batch_id, generation, phase, holder,
           fenced_at, record)
         VALUES (?, ?, ?, ?, 'fenced', ?, ?, ?)`,
      )
      .run(
        pendingId,
        ear,
        batchId,
        batch.generation,
        fence.holder,
        this.clock.now(),
        JSON.stringify(fence.record),
      );
    return pendingId;
  }

  /** The host handed push `batchId` to the session: its fenced record is offered. */
  public offerCanticleExposure(
    ear: string,
    batchId: number,
    offer: { at: number; sessionId: string | null },
  ): number {
    return Number(
      this.database
        .prepare(
          `UPDATE canticle_exposure SET phase = 'offered', offered_at = ?, offer_session = ?
           WHERE ear = ? AND batch_id = ? AND phase = 'fenced'`,
        )
        .run(offer.at, offer.sessionId, ear, batchId).changes,
    );
  }

  /**
   * The session named push `batchId`'s whole batch_id: its offered record is echoed, its
   * offered receipt kept. Only the session it was offered to can echo it (by id; an offer
   * made while no id was known falls back to its attach, as custody does), so a foreign
   * session's echo changes nothing. Returns how many records it echoed (0 or 1).
   */
  public echoCanticleExposure(
    ear: string,
    batchId: number,
    echo: {
      at: number;
      kind: string;
      sessionId: string | null;
      generation: number;
    },
  ): number {
    return Number(
      this.database
        .prepare(
          `UPDATE canticle_exposure SET phase = 'echoed', echoed_at = ?, echo_session = ?,
             echo_kind = ?
           WHERE ear = ? AND batch_id = ? AND phase = 'offered'
             AND (offer_session = ? OR (offer_session IS NULL AND generation = ?))`,
        )
        .run(
          echo.at,
          echo.sessionId,
          echo.kind,
          ear,
          batchId,
          echo.sessionId,
          echo.generation,
        ).changes,
    );
  }

  /** A fence whose push never reached `offered` becomes unknown: never cleared. */
  private unknownCanticleExposure(
    ear: string,
    batchId: number,
    reason: "unsent" | "reverted",
  ): void {
    this.database
      .prepare(
        `UPDATE canticle_exposure SET phase = 'unknown', unknown_at = ?, unknown_reason = ?
         WHERE ear = ? AND batch_id = ? AND phase = 'fenced'`,
      )
      .run(this.clock.now(), reason, ear, batchId);
  }

  /** The ear's exposure records fenced at or after `since`, oldest first. */
  public canticleExposures(ear: string, since: number): ExposureEntry[] {
    return readExposures(this.database, ear, since);
  }

  /** The ear's exposure records by phase. */
  public canticleExposureCounts(ear: string): ExposureCounts {
    const rows = this.database
      .prepare(
        "SELECT phase, COUNT(*) AS n FROM canticle_exposure WHERE ear = ? GROUP BY phase",
      )
      .all(ear) as Array<{ phase: ExposurePhase; n: number }>;
    const counts: ExposureCounts = {
      records: 0,
      fenced: 0,
      offered: 0,
      echoed: 0,
      unknown: 0,
    };
    for (const { phase, n } of rows) {
      counts[phase] = n;
      counts.records += n;
    }
    return counts;
  }

  /**
   * Bounds the ledger (#117): offered and echoed records fenced more than `maxAgeMs` ago
   * go, then, per ear past `maxRecords`, the oldest offered or echoed ones until the bound
   * holds. A fenced or unknown record is never evicted. Every eviction is counted per ear
   * (`canticle_exposure_evicted.<ear>`). An ear whose fenced and unknown records alone are
   * still past `maxRecords` stays so, and each prune that finds it so counts it
   * (`canticle_exposure_over_bound.<ear>`). Returns how many went per ear, and how many
   * records each ear over its bound still holds.
   */
  public pruneCanticleExposure(bounds: {
    maxAgeMs: number;
    maxRecords: number;
  }): { evicted: Record<string, number>; overBound: Record<string, number> } {
    return this.transaction(() => {
      const evicted: Record<string, number> = {};
      const overBound: Record<string, number> = {};
      const cutoff = this.clock.now() - bounds.maxAgeMs;
      const ears = (
        this.database
          .prepare("SELECT DISTINCT ear FROM canticle_exposure")
          .all() as Array<{ ear: string }>
      ).map((row) => row.ear);
      for (const ear of ears) {
        let gone = Number(
          this.database
            .prepare(
              `DELETE FROM canticle_exposure WHERE ear = ? AND fenced_at < ?
               AND phase IN ('offered', 'echoed')`,
            )
            .run(ear, cutoff).changes,
        );
        const { n } = this.database
          .prepare("SELECT COUNT(*) AS n FROM canticle_exposure WHERE ear = ?")
          .get(ear) as { n: number };
        if (n > bounds.maxRecords) {
          gone += Number(
            this.database
              .prepare(
                `DELETE FROM canticle_exposure WHERE id IN (
                   SELECT id FROM canticle_exposure
                   WHERE ear = ? AND phase IN ('offered', 'echoed')
                   ORDER BY id LIMIT ?)`,
              )
              .run(ear, n - bounds.maxRecords).changes,
          );
        }
        if (gone > 0) {
          this.increment(`canticle_exposure_evicted.${ear}`, gone);
          evicted[ear] = gone;
        }
        // Whatever is left past the bound is fenced or unknown: kept, but never quietly.
        const { held } = this.database
          .prepare(
            "SELECT COUNT(*) AS held FROM canticle_exposure WHERE ear = ?",
          )
          .get(ear) as { held: number };
        if (held > bounds.maxRecords) {
          this.increment(`canticle_exposure_over_bound.${ear}`);
          overBound[ear] = held;
        }
      }
      return { evicted, overBound };
    });
  }

  /** The ear's custody rows claimed at or after `since`, oldest first. */
  public canticleCustody(ear: string, since: number): CanticleCustody[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM canticle_custody WHERE ear = ? AND claimed_at >= ? ORDER BY id",
        )
        .all(ear, since) as unknown as CustodyRow[]
    ).map(this.withEncounter(ear));
  }

  /** The ear's custody rows for these record identities, oldest first. */
  public canticleCustodyOf(
    ear: string,
    identities: readonly string[],
  ): CanticleCustody[] {
    const query = this.database.prepare(
      "SELECT * FROM canticle_custody WHERE ear = ? AND identity = ? ORDER BY id",
    );
    return [...new Set(identities)]
      .flatMap(
        (identity) => query.all(ear, identity) as unknown as CustodyRow[],
      )
      .sort((a, b) => a.id - b.id)
      .map(this.withEncounter(ear));
  }

  /**
   * Maps custody rows with the token-scoped receipt (#170) of the push each one went out
   * in, if any: read beside the row, never written into it.
   */
  private withEncounter(ear: string): (row: CustodyRow) => CanticleCustody {
    const query = this.database.prepare(
      "SELECT * FROM canticle_encounters WHERE ear = ? AND batch_id = ?",
    );
    const byBatch = new Map<number, CanticleEncounter | null>();
    return (row) => {
      if (row.batch_id === null) return mapCustody(row, null);
      let encounter = byBatch.get(row.batch_id);
      if (encounter === undefined) {
        const found = query.get(ear, row.batch_id) as unknown as
          | EncounterRow
          | undefined;
        encounter = found === undefined ? null : mapEncounter(found);
        byBatch.set(row.batch_id, encounter);
      }
      return mapCustody(row, encounter);
    };
  }

  /**
   * What custody says this session was shown whole of a canticle record, by identity: the
   * payload digests of records the host confirmed it handed to that session (a push it
   * offered) or that its own `hear` returned. A push only claimed, a record cut to fit or
   * shown as counts, and anything shown to another session are not among them.
   */
  public canticleReleasedTo(
    ear: string,
    sessionId: string,
  ): Map<string, Set<string>> {
    const rows = this.database
      .prepare(
        `SELECT identity, digest FROM canticle_custody
          WHERE ear = ? AND offered_at IS NOT NULL AND offer_session = ?
            AND shown = 'whole' AND digest IS NOT NULL`,
      )
      .all(ear, sessionId) as Array<{ identity: string; digest: string }>;
    const released = new Map<string, Set<string>>();
    for (const row of rows) {
      const digests = released.get(row.identity) ?? new Set<string>();
      digests.add(row.digest);
      released.set(row.identity, digests);
    }
    return released;
  }

  /**
   * The records shown whole to this ear's attach `generation` before frond-ear knew the
   * session's id (custody's `offer_session` null): identity → digests. They went to this
   * shim, but can't be tied to the session now holding it, so the letters' copy guard
   * doesn't compare them and says so instead.
   */
  public canticleReleasedUnnamed(
    ear: string,
    generation: number,
  ): Map<string, Set<string>> {
    const rows = this.database
      .prepare(
        `SELECT identity, digest FROM canticle_custody
          WHERE ear = ? AND offered_at IS NOT NULL AND offer_session IS NULL
            AND generation = ? AND shown = 'whole' AND digest IS NOT NULL`,
      )
      .all(ear, generation) as Array<{ identity: string; digest: string }>;
    const released = new Map<string, Set<string>>();
    for (const row of rows) {
      const digests = released.get(row.identity) ?? new Set<string>();
      digests.add(row.digest);
      released.set(row.identity, digests);
    }
    return released;
  }

  /** Custody is whole for exposures claimed at or after this time. */
  public canticleCustodySince(): number {
    return Number(this.runtimeState(CUSTODY_SINCE) ?? 0);
  }

  /**
   * A settled record heard again with a later local expiry: its tombstone lasts until
   * then. Never shortened; the outcome and refresh seed stay as they were settled.
   */
  public lengthenCanticle(
    ear: string,
    identity: string,
    expiresAt: number,
  ): void {
    this.database
      .prepare(
        `UPDATE canticle_settled SET expires_at = MAX(expires_at, ?)
         WHERE ear = ? AND identity = ?`,
      )
      .run(expiresAt, ear, identity);
  }

  /**
   * A pushed record was withdrawn while its tombstone holds (#67): its note is owed, on
   * the tombstone, which now lasts at least until `until` so the note can wait out a hold.
   * Only a pushed record's first withdrawal owes one. In the same transaction the record
   * stops seeding §7.9's refresh collapse, as does every tombstone sharing its seed (the
   * refreshes collapsed into it): the session was told it is gone, so a same-body refresh
   * is news, and the note's longer retention never holds one back (🌿 B1 on #134).
   * Returns the seed it ended (each null for an unkeyed record), or undefined when no note
   * is owed.
   */
  public oweCanticleWithdrawn(
    ear: string,
    identity: string,
    reason: string,
    at: number,
    until: number,
  ): { refreshKey: string | null; digest: string | null } | undefined {
    return this.transaction(() => {
      const row = this.database
        .prepare(
          `SELECT refresh_key AS refreshKey, digest FROM canticle_settled
           WHERE ear = ? AND identity = ? AND outcome = 'pushed'
             AND withdrawn IS NULL AND expires_at > ?`,
        )
        .get(ear, identity, this.clock.now()) as
        | { refreshKey: string | null; digest: string | null }
        | undefined;
      if (row === undefined) return undefined;
      this.database
        .prepare(
          `UPDATE canticle_settled SET withdrawn = ?, withdrawn_at = ?,
             expires_at = MAX(expires_at, ?)
           WHERE ear = ? AND identity = ?`,
        )
        .run(reason, at, until, ear, identity);
      // Its own seed and those of the refreshes that collapsed into it: one statement.
      if (row.refreshKey !== null && row.digest !== null) {
        this.database
          .prepare(
            `UPDATE canticle_settled SET refresh_key = NULL, digest = NULL
             WHERE ear = ? AND refresh_key = ? AND digest = ?`,
          )
          .run(ear, row.refreshKey, row.digest);
      }
      return { refreshKey: row.refreshKey, digest: row.digest };
    });
  }

  /**
   * Settles withdrawn notes before they go out, in one transaction with the ear's note
   * budget (`notes`): a crash between the two loses a note, never repeats one. With
   * `at` null, gives them back (the note no connection took): owed again.
   */
  public noteCanticleWithdrawn(
    ear: string,
    identities: readonly string[],
    at: number | null,
    notes: { name: string; value: string },
  ): void {
    this.transaction(() => {
      const update = this.database.prepare(
        `UPDATE canticle_settled SET withdrawn_noted_at = ?
         WHERE ear = ? AND identity = ? AND withdrawn IS NOT NULL`,
      );
      for (const identity of identities) update.run(at, ear, identity);
      this.setRuntimeState(notes.name, notes.value);
    });
  }

  /** `scope` is a station name or key id (lowercase), or "*" for every station the ear hears. */
  public setCanticleAttention(
    ear: string,
    scope: string,
    mode: "mute" | "digest" | "immediate",
    style: "records" | "counts" | null,
    expiresAt: number | null,
  ): void {
    this.database
      .prepare(
        `INSERT INTO canticle_attention (ear, scope, mode, style, set_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(ear, scope) DO UPDATE SET mode = excluded.mode, style = excluded.style,
           set_at = excluded.set_at, expires_at = excluded.expires_at`,
      )
      .run(ear, scope, mode, style, this.clock.now(), expiresAt);
  }

  /** Clears one scope, or every canticle choice of the ear when scope is omitted. */
  public clearCanticleAttention(ear: string, scope?: string): number {
    const result =
      scope === undefined
        ? this.database
            .prepare("DELETE FROM canticle_attention WHERE ear = ?")
            .run(ear)
        : this.database
            .prepare(
              "DELETE FROM canticle_attention WHERE ear = ? AND scope = ?",
            )
            .run(ear, scope);
    return Number(result.changes);
  }

  /** The ear's active canticle choices; expired ones are removed as they are read. */
  public canticleAttention(ear: string, now: number): CanticleChoice[] {
    this.database
      .prepare(
        "DELETE FROM canticle_attention WHERE ear = ? AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .run(ear, now);
    return this.database
      .prepare(
        `SELECT scope, mode, style, expires_at AS expiresAt FROM canticle_attention
           WHERE ear = ? ORDER BY scope`,
      )
      .all(ear) as unknown as CanticleChoice[];
  }

  /**
   * Makes or replaces one class's grant on one station:stream (`wake_grant`), seen first at
   * the moment it is made.
   */
  public setCanticleWakeGrant(grant: Omit<CanticleWakeGrant, "seenAt">): void {
    this.database
      .prepare(
        `INSERT INTO canticle_wake_grants
           (ear, station, stream, class, session_id, granted_at, expires_at, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ear, station, stream, class) DO UPDATE SET
           session_id = excluded.session_id, granted_at = excluded.granted_at,
           expires_at = excluded.expires_at, seen_at = excluded.seen_at`,
      )
      .run(
        grant.ear,
        grant.station,
        grant.stream,
        grant.cls,
        grant.sessionId,
        grant.grantedAt,
        grant.expiresAt,
        grant.grantedAt,
      );
  }

  /**
   * One `wake_grant` request's grants, every class it names, as one whole: a failure part
   * way leaves every row as it was, so a request that fails never leaves a class it named
   * granted or an existing grant extended (🌫 on #124). Inside a caller's transaction it is
   * a savepoint, so a caller catching the failure still commits none of it. (A revoke is one
   * DELETE, whole already.)
   */
  public setCanticleWakeGrants(
    grants: ReadonlyArray<Omit<CanticleWakeGrant, "seenAt">>,
  ): void {
    this.whole(() => {
      for (const grant of grants) this.setCanticleWakeGrant(grant);
    });
  }

  /** Moves the high-water mark of every grant the ear has up to `now` (never down). */
  public markCanticleWakeGrantsSeen(ear: string, now: number): void {
    this.database
      .prepare(
        "UPDATE canticle_wake_grants SET seen_at = ? WHERE ear = ? AND seen_at < ?",
      )
      .run(now, ear, now);
  }

  /** Every grant row the ear has, whatever its state: delivery judges each one. */
  public canticleWakeGrants(ear: string): CanticleWakeGrant[] {
    return this.database
      .prepare(
        `SELECT ear, station, stream, class AS cls, session_id AS sessionId,
           granted_at AS grantedAt, expires_at AS expiresAt, seen_at AS seenAt
         FROM canticle_wake_grants WHERE ear = ? ORDER BY station, stream, class`,
      )
      .all(ear) as unknown as CanticleWakeGrant[];
  }

  /**
   * Removes the ear's grants: those on one station:stream when given (every class, or the
   * one named), else all of them. Returns how many went.
   */
  public deleteCanticleWakeGrants(
    ear: string,
    where?: { station: string; stream: string; cls?: string },
  ): number {
    const result =
      where === undefined
        ? this.database
            .prepare("DELETE FROM canticle_wake_grants WHERE ear = ?")
            .run(ear)
        : where.cls === undefined
          ? this.database
              .prepare(
                "DELETE FROM canticle_wake_grants WHERE ear = ? AND station = ? AND stream = ?",
              )
              .run(ear, where.station, where.stream)
          : this.database
              .prepare(
                "DELETE FROM canticle_wake_grants WHERE ear = ? AND station = ? AND stream = ? AND class = ?",
              )
              .run(ear, where.station, where.stream, where.cls);
    return Number(result.changes);
  }

  // ---- room egress (binary-canticle#161 item 3) ---------------------------------------

  /**
   * The egress gate's row for one room output, written before anything is sent: `pending`
   * for an allowed one (a crash leaves it so), `refused`, settled at once, for one the
   * policy refused. Returns its id.
   */
  public openEgress(
    row: Omit<
      EgressRecord,
      "id" | "outcome" | "messageIds" | "nonce" | "resent" | "settledAt"
    >,
  ): number {
    const refused = row.decision === "refuse";
    return Number(
      this.database
        .prepare(
          `INSERT INTO room_egress (ear, tool, chat_id, target, digest, session_id, speaker,
             policy, decision, reason, history, reasons, boundary, boundary_known, sources,
             since, decided_at, outcome, settled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.ear,
          row.tool,
          row.chatId,
          row.target,
          row.digest,
          row.sessionId,
          row.speaker,
          row.policy,
          row.decision,
          row.reason,
          row.history,
          JSON.stringify(row.reasons),
          row.boundary ?? null,
          row.boundary === undefined ? 0 : 1,
          JSON.stringify(row.sources),
          row.since,
          row.decidedAt,
          refused ? "refused" : "pending",
          refused ? row.decidedAt : null,
        ).lastInsertRowid,
    );
  }

  /**
   * How an allowed room output went: once, from `pending`. Its message ids join those
   * `completeSend` already credited to it. An `unconfirmed` part whose nonce Discord has
   * meanwhile confirmed (a concurrent identical retry got the answer) settles it `sent`.
   */
  public settleEgress(id: number, settled: EgressSettlement, at: number): void {
    this.transaction(() => {
      const row = this.database
        .prepare(
          "SELECT outcome, message_ids, resent FROM room_egress WHERE id = ?",
        )
        .get(id) as
        | { outcome: string; message_ids: string; resent: string }
        | undefined;
      if (row?.outcome !== "pending") return;
      let outcome = settled.outcome;
      const resent = [
        ...(JSON.parse(row.resent) as EgressResend[]),
        ...settled.resent,
      ];
      if (outcome === "unconfirmed" && settled.nonce !== null) {
        const intent = this.sentIntent(settled.nonce);
        if (intent !== undefined) {
          outcome = "sent";
          if (intent.owner !== id) {
            resent.push({
              egressId: intent.owner,
              messageId: intent.messageId,
            });
          }
        }
      }
      const messageIds = [
        ...new Set([
          ...(JSON.parse(row.message_ids) as string[]),
          ...settled.messageIds,
        ]),
      ];
      this.database
        .prepare(
          `UPDATE room_egress SET outcome = ?, message_ids = ?, nonce = ?, resent = ?,
             settled_at = ?
           WHERE id = ?`,
        )
        .run(
          outcome,
          JSON.stringify(messageIds),
          settled.nonce,
          JSON.stringify(resent),
          at,
          id,
        );
    });
  }

  /** A send Discord confirmed: its message, and the egress row that first sent its nonce. */
  private sentIntent(
    nonce: string,
  ): { messageId: string; owner: number | null } | undefined {
    const intent = this.database
      .prepare(
        `SELECT message_id AS messageId, egress_id AS owner FROM outbound_intents
         WHERE nonce = ? AND state = 'sent'`,
      )
      .get(nonce) as { messageId: string; owner: number | null } | undefined;
    return intent;
  }

  /**
   * Inside `completeSend`: Discord confirmed `nonce` as `messageId`. The message is the
   * egress row's that first sent the nonce, and each row whose call left it unanswered
   * is `sent` now; one that only re-sent it names it as re-sent for that row.
   */
  private reconcileEgress(nonce: string, messageId: string): void {
    const owner = this.sentIntent(nonce)?.owner ?? null;
    if (owner !== null) {
      const row = this.database
        .prepare("SELECT message_ids FROM room_egress WHERE id = ?")
        .get(owner) as { message_ids: string } | undefined;
      const ids = row ? (JSON.parse(row.message_ids) as string[]) : [];
      if (row && !ids.includes(messageId)) {
        this.database
          .prepare("UPDATE room_egress SET message_ids = ? WHERE id = ?")
          .run(JSON.stringify([...ids, messageId]), owner);
      }
    }
    const waiting = this.database
      .prepare(
        "SELECT id, resent FROM room_egress WHERE nonce = ? AND outcome = 'unconfirmed'",
      )
      .all(nonce) as Array<{ id: number; resent: string }>;
    for (const row of waiting) {
      const resent = JSON.parse(row.resent) as EgressResend[];
      if (row.id !== owner) resent.push({ egressId: owner, messageId });
      this.database
        .prepare(
          `UPDATE room_egress SET outcome = 'sent', resent = ?, settled_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(resent), this.clock.now(), row.id);
    }
  }

  /**
   * At startup: a row a previous process left `pending` had its call cut off. A reply
   * whose part was still unanswered (an intent it first sent, still pending) is
   * `unconfirmed`, tied to that nonce; a reaction or an edit may have applied, so it is
   * `unconfirmed` too. A reply with nothing unanswered wrote only what its message ids
   * say: `error`. Returns how many.
   */
  public releasePendingEgress(at: number): number {
    return this.transaction(() => {
      this.database
        .prepare(
          `UPDATE room_egress SET nonce = (
             SELECT nonce FROM outbound_intents
              WHERE egress_id = room_egress.id AND state = 'pending'
              ORDER BY created_at DESC LIMIT 1)
           WHERE outcome = 'pending'`,
        )
        .run();
      return Number(
        this.database
          .prepare(
            `UPDATE room_egress SET settled_at = ?, outcome =
               CASE WHEN tool <> 'reply' OR nonce IS NOT NULL THEN 'unconfirmed' ELSE 'error' END
             WHERE outcome = 'pending'`,
          )
          .run(at).changes,
      );
    });
  }

  /** The ear's egress rows decided at or after `since`, oldest first. */
  public roomEgress(ear: string, since: number): EgressRecord[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM room_egress WHERE ear = ? AND decided_at >= ? ORDER BY id",
        )
        .all(ear, since) as unknown as EgressRow[]
    ).map(mapEgress);
  }

  /** ear_status's view of the ear's egress since `since`: decisions, and the latest refusal. */
  public roomEgressSummary(
    ear: string,
    since: number,
  ): {
    allowed: number;
    refused: number;
    lastRefusal: {
      at: number;
      tool: string;
      chatId: string;
      reason: string;
    } | null;
  } {
    const counts = this.database
      .prepare(
        `SELECT COALESCE(SUM(decision = 'allow'), 0) AS allowed,
                COALESCE(SUM(decision = 'refuse'), 0) AS refused
           FROM room_egress WHERE ear = ? AND decided_at >= ?`,
      )
      .get(ear, since) as { allowed: number; refused: number };
    const last = this.database
      .prepare(
        `SELECT decided_at, tool, chat_id, reason FROM room_egress
          WHERE ear = ? AND decided_at >= ? AND decision = 'refuse'
          ORDER BY id DESC LIMIT 1`,
      )
      .get(ear, since) as
      | { decided_at: number; tool: string; chat_id: string; reason: string }
      | undefined;
    return {
      allowed: counts.allowed,
      refused: counts.refused,
      lastRefusal: last
        ? {
            at: last.decided_at,
            tool: last.tool,
            chatId: last.chat_id,
            reason: last.reason,
          }
        : null,
    };
  }

  // ---- derived publication (binary-canticle#161 item 4) ---------------------------------

  /** A derived publication about to ask the owner's issuer: `issuing`. Returns its id. */
  public openDerived(row: {
    ear: string;
    sessionId: string | null;
    sources: DerivedPublication["sources"];
    audience: string;
    payloadSha256: string;
    createdAt: number;
  }): number {
    return Number(
      this.database
        .prepare(
          `INSERT INTO derived_publications (ear, session_id, sources, audience,
             payload_sha256, publication_key, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'issuing', ?)`,
        )
        .run(
          row.ear,
          row.sessionId,
          JSON.stringify(row.sources),
          row.audience,
          row.payloadSha256,
          publicationKey(
            row.ear,
            row.sources.map((source) => source.identity),
            row.payloadSha256,
          ),
          row.createdAt,
        ).lastInsertRowid,
    );
  }

  /**
   * Moves a derived publication on: its election once issued, its outcome once known.
   * Only from one of `from` (any state when absent), so a settle that lost a race moves
   * nothing. `reason: null` clears it; a field left out keeps its value.
   */
  public updateDerived(
    id: number,
    change: {
      state: DerivedPublication["state"];
      electionId?: string;
      reason?: string | null;
      acceptance?: Record<string, unknown>;
      settledAt?: number;
      from?: readonly DerivedPublication["state"][];
    },
  ): boolean {
    const sets = ["state = ?"];
    const values: Array<string | number | null> = [change.state];
    if (change.electionId !== undefined) {
      sets.push("election_id = ?");
      values.push(change.electionId);
    }
    if (change.reason !== undefined) {
      sets.push("reason = ?");
      values.push(change.reason);
    }
    if (change.acceptance !== undefined) {
      sets.push("acceptance = ?");
      values.push(JSON.stringify(change.acceptance));
    }
    if (change.settledAt !== undefined) {
      sets.push("settled_at = ?");
      values.push(change.settledAt);
    }
    const from = change.from ?? [];
    return (
      Number(
        this.database
          .prepare(
            `UPDATE derived_publications SET ${sets.join(", ")} WHERE id = ?${
              from.length > 0
                ? ` AND state IN (${from.map(() => "?").join(", ")})`
                : ""
            }`,
          )
          .run(...values, id, ...from).changes,
      ) > 0
    );
  }

  /**
   * At startup: a publication a previous process left `issuing` had no derived_publish
   * sent for it (the request goes out only once it is `claimed`), so it is released,
   * refused, and blocks nothing. Returns how many.
   */
  public releaseIssuingDerived(at: number): number {
    return Number(
      this.database
        .prepare(
          `UPDATE derived_publications SET state = 'refused', settled_at = ?,
             reason = 'released at startup: frond-ear stopped while the issuer was asked, before any derived_publish was sent'
           WHERE state = 'issuing'`,
        )
        .run(at).changes,
    );
  }

  /**
   * The ear's publication of this text from these sources (in any order) that still
   * stands: in flight, unknown or accepted. A refused one doesn't.
   */
  public standingDerived(
    ear: string,
    sources: readonly string[],
    payloadSha256: string,
  ): DerivedPublication | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM derived_publications WHERE publication_key = ?
           AND state IN ('issuing', 'claimed', 'unknown', 'accepted')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(publicationKey(ear, sources, payloadSha256)) as
      | DerivedRow
      | undefined;
    return row ? mapDerived(row) : undefined;
  }

  /** The ear's derived publications, oldest first. */
  public derivedPublications(ear: string): DerivedPublication[] {
    return (
      this.database
        .prepare("SELECT * FROM derived_publications WHERE ear = ? ORDER BY id")
        .all(ear) as unknown as DerivedRow[]
    ).map(mapDerived);
  }

  /** The ear's derived publication for this election, if frond-ear asked for it. */
  public derivedByElection(
    ear: string,
    electionId: string,
  ): DerivedPublication | undefined {
    const row = this.database
      .prepare(
        "SELECT * FROM derived_publications WHERE ear = ? AND election_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(ear, electionId) as DerivedRow | undefined;
    return row ? mapDerived(row) : undefined;
  }

  // ---- letters (#88) ---------------------------------------------------------------

  public leaveLetter(letter: {
    ear: string;
    sessionId: string | null;
    reason: string;
    body: string;
    bytes: number;
    assumed: string[];
    heard: HeardRef[];
    leftAt: number;
    expiresAt: number;
    releasesAtLeave: number;
    copyUnchecked: string | null;
    /** A pull target's thread it was left on (#233); omitted or null for none. */
    thread?: string | null;
  }): number {
    const result = this.database
      .prepare(
        `INSERT INTO letters (ear, session_id, reason, body, bytes, assumed, heard, left_at,
           expires_at, releases_at_leave, copy_unchecked, thread)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        letter.ear,
        letter.sessionId,
        letter.reason,
        letter.body,
        letter.bytes,
        JSON.stringify(letter.assumed),
        JSON.stringify(letter.heard),
        letter.leftAt,
        letter.expiresAt,
        letter.releasesAtLeave,
        letter.copyUnchecked,
        letter.thread ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  /** Every letter the ear holds, expired ones included, oldest first. */
  public letters(ear: string): Letter[] {
    return (
      this.database
        .prepare(
          `SELECT id, session_id AS sessionId, reason, body, bytes, assumed, heard,
                  left_at AS leftAt,
                  expires_at AS expiresAt, delivered_at AS deliveredAt, deliveries, nonce,
                  acked_at AS ackedAt, releases_at_leave AS releasesAtLeave,
                  copy_unchecked AS copyUnchecked, thread
             FROM letters WHERE ear = ? AND id NOT IN (${PROMISE_LETTER_IDS})
            ORDER BY id`,
        )
        .all(ear) as Array<Record<string, unknown>>
    ).map((row) => ({
      ...(row as unknown as Letter),
      assumed: JSON.parse(String(row.assumed)) as string[],
      heard: JSON.parse(String(row.heard)) as HeardRef[],
    }));
  }

  /** Records one delivery of the letters under `nonce`; an ack of the nonce settles them. */
  public deliverLetters(ids: number[], nonce: string, now: number): void {
    const statement = this.database.prepare(
      "UPDATE letters SET delivered_at = ?, deliveries = deliveries + 1, nonce = ? WHERE id = ? AND acked_at IS NULL",
    );
    this.atomically(() => {
      for (const id of ids) {
        statement.run(now, nonce, id);
      }
    });
  }

  /** Settles the ear's letters delivered under `nonce`. Returns how many. */
  public ackLetters(ear: string, nonce: string, now: number): number {
    const result = this.database
      .prepare(
        `UPDATE letters SET acked_at = ? WHERE ear = ? AND nonce = ? AND acked_at IS NULL
           AND id NOT IN (${PROMISE_LETTER_IDS})`,
      )
      .run(now, ear, nonce);
    return Number(result.changes);
  }

  /**
   * Hands the ear's unsettled, unexpired letters left by session `from` to session `to`
   * (#177 X2). Only for a holder proven to be the same pull-target thread under a new
   * minted id: Codex restarts its MCP server around a compaction, and the new shim mints
   * a new id. Promise letters stay where they are. Returns how many moved.
   */
  public reownLetters(
    ear: string,
    from: string,
    to: string,
    now: number,
    after: number,
    inherited: readonly number[],
  ): number[] {
    // Only unstamped letters with thread proof (#232): left strictly after `after`, when the
    // record that proves the holder's thread began (a tie on the clock is no order), or among
    // `inherited`, the letters it was handed with that proof. A letter stamped with its
    // thread moves by that stamp alone (reownThreadLetters, #233). Returns the ids moved.
    const known = inherited.filter((id) => Number.isSafeInteger(id));
    const ids = (
      this.database
        .prepare(
          `SELECT id FROM letters WHERE ear = ? AND session_id = ? AND thread IS NULL
             AND acked_at IS NULL AND expires_at > ?
             AND (left_at > ? OR id IN (${known.length > 0 ? known.join(",") : "NULL"}))
             AND id NOT IN (${PROMISE_LETTER_IDS})`,
        )
        .all(ear, from, now, after) as Array<{ id: number }>
    ).map((row) => Number(row.id));
    if (ids.length > 0) {
      this.database
        .prepare(
          `UPDATE letters SET session_id = ? WHERE id IN (${ids.join(",")})`,
        )
        .run(to);
    }
    return ids;
  }

  /**
   * Hands the ear's unsettled, unexpired letters stamped with pull thread `thread` (#233) to
   * session `to`, whichever other session left them: the stamp says which thread each
   * belongs to, whether or not its holder served other threads or is still in the record.
   * Promise letters stay where they are. Returns the ids moved.
   */
  public reownThreadLetters(
    ear: string,
    thread: string,
    to: string,
    now: number,
  ): number[] {
    const ids = (
      this.database
        .prepare(
          `SELECT id FROM letters WHERE ear = ? AND thread = ? AND session_id <> ?
             AND acked_at IS NULL AND expires_at > ?
             AND id NOT IN (${PROMISE_LETTER_IDS})`,
        )
        .all(ear, thread, to, now) as Array<{ id: number }>
    ).map((row) => Number(row.id));
    // Select, then update, with no transaction, as reownLetters does: both statements run
    // synchronously in one tick (DatabaseSync), so no other daemon work can run between them.
    if (ids.length > 0) {
      this.database
        .prepare(
          `UPDATE letters SET session_id = ? WHERE id IN (${ids.join(",")})`,
        )
        .run(to);
    }
    return ids;
  }

  /** Deletes letters by id. */
  public deleteLetters(ear: string, ids: number[]): number {
    const statement = this.database.prepare(
      `DELETE FROM letters WHERE ear = ? AND id = ? AND id NOT IN (${PROMISE_LETTER_IDS})`,
    );
    let changes = 0;
    this.atomically(() => {
      for (const id of ids) {
        changes += Number(statement.run(ear, id).changes);
      }
    });
    return changes;
  }

  // ---- promises (#205) ---------------------------------------------------------------

  /**
   * Runs `work` with this connection refusing every write (PRAGMA query_only): a promise's
   * settle checks read evidence and can't change it, whatever a check tries. Not inside a
   * transaction, and never across an await.
   */
  public readOnly<T>(work: () => T): T {
    if (this.database.isTransaction) {
      throw new Error("readOnly runs outside a transaction");
    }
    this.database.exec("PRAGMA query_only = ON");
    try {
      return work();
    } finally {
      this.database.exec("PRAGMA query_only = OFF");
    }
  }

  /**
   * One promise made: its letter, its one-shot schedule and its row, in one transaction.
   * Returns the promise's id.
   */
  public issuePromise(
    letter: Parameters<EventStore["leaveLetter"]>[0],
    schedule: Parameters<WakeStore["addSchedule"]>[0],
    promise: Omit<NewPromise, "letterId" | "scheduleId">,
  ): { id: number; letterId: number; scheduleId: number } {
    return this.transaction(() => {
      const letterId = this.leaveLetter(letter);
      const scheduleId = this.wakes.addSchedule(schedule);
      const id = this.promises.insert({ ...promise, letterId, scheduleId });
      return { id, letterId, scheduleId };
    });
  }

  /** A refused continuation's terminal receipt (bound-reached): a row, no letter, no trigger. */
  public recordBoundReached(
    promise: Omit<NewPromise, "letterId" | "scheduleId">,
  ): number {
    return this.transaction(() =>
      this.promises.insert({ ...promise, letterId: null, scheduleId: null }),
    );
  }

  /** A promise's letter half (the letters tools never show it): its reason and body. */
  public promiseLetter(
    letterId: number | null,
  ): { reason: string; body: string } | undefined {
    if (letterId === null) {
      return undefined;
    }
    return this.database
      .prepare(
        `SELECT reason, body FROM letters
          WHERE id = ? AND id IN (${PROMISE_LETTER_IDS})`,
      )
      .get(letterId) as { reason: string; body: string } | undefined;
  }

  /** Ended promises past `keepEndedMs`, and their letters. Returns the ids dropped. */
  public prunePromises(now: number, keepEndedMs: number): number[] {
    return this.transaction(() => this.promises.pruneEnded(now, keepEndedMs));
  }

  /**
   * The newest message `authorId` sent in `chatId` on `ear` whose id comes after `cursor`
   * in source order (snowflake order, never admission order), or null: a read of the ear's
   * own ledger, for a promise's settle check. A message read back late keeps its own id.
   */
  public messageAfter(
    ear: string,
    chatId: string,
    authorId: string,
    cursor: string,
  ): string | null {
    const row = this.database
      .prepare(
        `SELECT message_id AS id FROM events
          WHERE ear = $ear AND chat_id = $chat AND author_id = $author
            AND ${newerSnowflake("message_id", "$cursor")}
          ORDER BY length(message_id) DESC, message_id DESC LIMIT 1`,
      )
      .get({ $ear: ear, $chat: chatId, $author: authorId, $cursor: cursor }) as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  }

  /** A chat's anchor: the newest message id heard there (it only moves forward), or null. */
  public chatAnchor(chatId: string): string | null {
    const row = this.database
      .prepare("SELECT message_id AS id FROM chat_anchors WHERE chat_id = ?")
      .get(chatId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** Whether a chat owes a read-back after a fresh Gateway session. */
  public catchUpOwed(chatId: string): boolean {
    return (
      this.database
        .prepare(
          "SELECT 1 AS owed FROM chat_anchors WHERE chat_id = ? AND catch_up_after IS NOT NULL",
        )
        .get(chatId) !== undefined
    );
  }

  // ---- held canticle records (the held state) ----------------------------------------

  /** Stores one held record; returns its id. The ref (ear, station, stream, epoch, seq) is unique. */
  public holdItem(item: HeldItem): number {
    const result = this.database
      .prepare(
        `INSERT INTO held_items (ear, session_id, station, stream, epoch, seq, item_id,
           signer_key_id, content, bytes, source_expires_at, received_at, verification_result,
           held_at, expires_at, evidence_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.ear,
        item.sessionId,
        item.station,
        item.stream,
        item.epoch,
        item.seq,
        item.itemId,
        item.signerKeyId,
        item.text,
        item.bytes,
        item.sourceExpiresAt,
        item.receivedAt,
        item.verificationResult,
        item.heldAt,
        item.expiresAt,
        item.evidenceRef,
      );
    return Number(result.lastInsertRowid);
  }

  /** Every record the ear holds, expired tombstones included, oldest first. */
  public heldItems(ear: string): HeldItem[] {
    return readHeld(this.database, ear);
  }

  /**
   * Ends every hold of the ear past its expiry: its text is dropped (set null), its
   * reference kept to be reported, and tombstones expired before `forgetBefore` are deleted.
   */
  public expireHeld(ear: string, now: number, forgetBefore: number): void {
    this.whole(() => {
      this.database
        .prepare(
          "UPDATE held_items SET content = NULL WHERE ear = ? AND expires_at <= ? AND content IS NOT NULL",
        )
        .run(ear, now);
      this.database
        .prepare("DELETE FROM held_items WHERE ear = ? AND expires_at <= ?")
        .run(ear, forgetBefore);
    });
  }

  /** Deletes held records by id. */
  public dropHeld(ear: string, ids: readonly number[]): number {
    const statement = this.database.prepare(
      "DELETE FROM held_items WHERE ear = ? AND id = ?",
    );
    let changes = 0;
    this.whole(() => {
      for (const id of ids) {
        changes += Number(statement.run(ear, id).changes);
      }
    });
    return changes;
  }

  // ---- outbound intents (write-ahead for sends) ------------------------------------

  /**
   * The reply an outgoing reply belongs to (#55). An identical reply (same
   * `key`) whose parts were not all confirmed, and whose latest part began
   * within `reuseWindowMs`, is resumed, so a retry posts none of its confirmed
   * parts again. Otherwise the reply is new and gets `newId`. A finished reply
   * is never resumed, so a deliberate repeat of the same text still posts.
   */
  public resumeReply(
    key: string,
    parts: number,
    reuseWindowMs: number,
    newId: string,
  ): string {
    const unfinished = this.database
      .prepare(
        `SELECT reply_id AS replyId FROM outbound_intents
         WHERE reply_key = ?
         GROUP BY reply_id
         HAVING MAX(created_at) >= ?
           AND COUNT(DISTINCT CASE WHEN state = 'sent' THEN part END) < ?
         ORDER BY MAX(created_at) DESC LIMIT 1`,
      )
      .get(key, this.clock.now() - reuseWindowMs, parts) as
      | { replyId: string }
      | undefined;
    return unfinished?.replyId ?? newId;
  }

  /** The message id of this part, if Discord already confirmed it for this reply. */
  public sentPart(reply: ReplyPart): string | undefined {
    const sent = this.database
      .prepare(
        `SELECT message_id AS messageId FROM outbound_intents
         WHERE reply_key = ? AND reply_id = ? AND part = ? AND state = 'sent'
         LIMIT 1`,
      )
      .get(reply.key, reply.id, reply.part) as
      | { messageId: string }
      | undefined;
    return sent?.messageId;
  }

  /**
   * When the latest part of this reply was first tried (0 if none was). The
   * reuse window of resumeReply and beginSend runs from then, and trying the
   * part again does not move it.
   */
  public latestPartBegan(reply: ReplyPart): number {
    const row = this.database
      .prepare(
        `SELECT COALESCE(MAX(created_at), 0) AS began FROM outbound_intents
         WHERE reply_key = ? AND reply_id = ?`,
      )
      .get(reply.key, reply.id) as { began: number };
    return row.began;
  }

  /**
   * Records the intent to send one message *before* calling Discord. If an
   * earlier attempt at this part of this reply is still pending (its outcome
   * unknown: crash, timeout, lost response) and within `reuseWindowMs`, its
   * nonce is reused so Discord's enforce_nonce returns the original message
   * instead of posting a duplicate. A completed send is never reused, so a
   * deliberate repeat of the same text still posts. `sessionEar` is the ear
   * whose session is sending, or null for any other client (a `frond-ear send`
   * script): an unconfirmed send is put to that ear's sessions alone. A session
   * retrying a script's pending send makes it the session's; a script's retry
   * changes nothing. `egressId` is the egress row (#161) of the call sending it: a
   * new intent is that row's, and a reused one stays the row's that first sent it
   * (`owner`; null for an intent from before egress rows were kept).
   */
  public beginSend(
    key: string,
    chatId: string,
    preview: string,
    nonce: string,
    reuseWindowMs: number,
    sessionEar: string | null,
    reply: ReplyPart,
    egressId: number,
  ): { nonce: string; reused: boolean; owner: number | null } {
    const now = this.clock.now();
    const pending = this.database
      .prepare(
        `SELECT nonce, egress_id AS owner FROM outbound_intents
         WHERE intent_key = ? AND reply_id = ? AND state = 'pending' AND created_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(key, reply.id, now - reuseWindowMs) as
      | { nonce: string; owner: number | null }
      | undefined;
    if (pending) {
      this.database
        .prepare(
          `UPDATE outbound_intents SET updated_at = ?, session_ear = COALESCE(?, session_ear)
           WHERE nonce = ?`,
        )
        .run(now, sessionEar, pending.nonce);
      return { nonce: pending.nonce, reused: true, owner: pending.owner };
    }
    this.database
      .prepare(
        `INSERT INTO outbound_intents
           (nonce, intent_key, chat_id, preview, state, created_at, updated_at, session_ear,
            reply_key, reply_id, part, parts, egress_id)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nonce,
        key,
        chatId,
        preview.slice(0, 80),
        now,
        now,
        sessionEar,
        reply.key,
        reply.id,
        reply.part,
        reply.parts,
        egressId,
      );
    return { nonce, reused: false, owner: egressId };
  }

  /**
   * Discord confirmed the post: mark the intent sent, keep the receipt, and credit the
   * message to the egress row that first sent the nonce (#161), in one transaction.
   */
  public completeSend(nonce: string, messageId: string, chatId: string): void {
    this.transaction(() => {
      this.database
        .prepare(
          `UPDATE outbound_intents SET state = 'sent', message_id = ?, updated_at = ?
           WHERE nonce = ?`,
        )
        .run(messageId, this.clock.now(), nonce);
      this.recordSent(messageId, chatId);
      this.reconcileEgress(nonce, messageId);
    });
  }

  /** Discord definitively rejected the post (a 4xx other than 429). */
  public failSend(nonce: string): void {
    this.database
      .prepare(
        "UPDATE outbound_intents SET state = 'failed', updated_at = ? WHERE nonce = ?",
      )
      .run(this.clock.now(), nonce);
  }

  /** Sends whose outcome is unknown (pending and not in flight right now). */
  public ambiguousSends(exclude: ReadonlySet<string>): AmbiguousSend[] {
    return (
      this.database
        .prepare(
          `SELECT nonce, chat_id AS chatId, preview, created_at AS createdAt,
             session_ear AS sessionEar, part, parts
           FROM outbound_intents WHERE state = 'pending' ORDER BY created_at`,
        )
        .all() as unknown as AmbiguousSend[]
    ).filter((row) => !exclude.has(row.nonce));
  }

  /** Remembers a message frond-ear itself sent, so edits can be authorised. */
  public recordSent(messageId: string, channelId: string): void {
    this.database
      .prepare(
        `INSERT INTO sent_messages (message_id, channel_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(message_id) DO NOTHING`,
      )
      .run(messageId, channelId, this.clock.now());
  }

  public sentIn(messageId: string, channelId: string): boolean {
    return (
      this.database
        .prepare(
          "SELECT 1 AS found FROM sent_messages WHERE message_id = ? AND channel_id = ?",
        )
        .get(messageId, channelId) !== undefined
    );
  }

  /** The name an author last spoke under in one chat, by message order (#249: a DM on the board). */
  public latestAuthorName(
    chatId: string,
    authorId: string,
  ): string | undefined {
    const row = this.database
      .prepare(
        `SELECT author_name FROM events WHERE chat_id = ? AND author_id = ?
           ORDER BY ${NEWEST_FIRST} LIMIT 1`,
      )
      .get(chatId, authorId) as { author_name: string } | undefined;
    return row?.author_name;
  }

  public dmUser(channelId: string): string | undefined {
    const row = this.database
      .prepare("SELECT user_id FROM dm_channels WHERE channel_id = ?")
      .get(channelId) as { user_id: string } | undefined;
    return row?.user_id;
  }

  public isDmChannel(channelId: string): boolean {
    return (
      this.database
        .prepare("SELECT 1 AS found FROM dm_channels WHERE channel_id = ?")
        .get(channelId) !== undefined
    );
  }

  // ---- events ----------------------------------------------------------------

  public insertEvent(event: NewEvent): "inserted" | "duplicate" {
    const now = this.clock.now();
    const result = this.database
      .prepare(
        `INSERT INTO events (
          message_id, ear, chat_id, guild_id, author_id, author_name, is_bot, trust,
          wake, priority, content, ts, reply_to, attachments, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO NOTHING`,
      )
      .run(
        event.messageId,
        event.ear,
        event.chatId,
        event.guildId,
        event.authorId,
        event.authorName,
        event.isBot ? 1 : 0,
        event.trust,
        event.wake ? 1 : 0,
        event.priority ? 1 : 0,
        event.content,
        event.timestamp,
        event.replyTo,
        JSON.stringify(event.attachments),
        event.state,
        now,
        now,
      );
    return result.changes === 1 ? "inserted" : "duplicate";
  }

  /**
   * Debounce: a chat with queued events flushes at the earliest of
   * - `quietMs` after the latest wake-worthy event (extends while chatter continues),
   * - `maxDelayMs` after the oldest queued event (continuous chatter cannot starve delivery),
   * - `priorityQuietMs` after the oldest queued priority event (later room chatter
   *   cannot push a mention back).
   */
  public scheduleChat(
    ear: string,
    chatId: string,
    quietMs: number,
    maxDelayMs: number,
    priorityQuietMs: number,
  ): void {
    const now = this.clock.now();
    const bounds = this.database
      .prepare(
        `SELECT MIN(created_at) AS oldest,
           MIN(CASE WHEN priority = 1 THEN created_at END) AS oldest_priority
         FROM events WHERE ear = ? AND chat_id = ? AND state = 'queued'`,
      )
      .get(ear, chatId) as {
      oldest: number | null;
      oldest_priority: number | null;
    };
    if (bounds.oldest === null) {
      return;
    }
    let due = Math.min(bounds.oldest + maxDelayMs, now + quietMs);
    if (bounds.oldest_priority !== null) {
      due = Math.min(due, bounds.oldest_priority + priorityQuietMs);
    }
    this.database
      .prepare(
        `UPDATE events SET due_at = ? WHERE ear = ? AND chat_id = ? AND state = 'queued'`,
      )
      .run(due, ear, chatId);
  }

  /** Distinct (ear, chat) pairs that still hold undelivered events. */
  public pendingChats(): Array<{ ear: string; chatId: string }> {
    return this.database
      .prepare(
        `SELECT DISTINCT ear, chat_id AS chatId FROM events
         WHERE state IN ${PENDING_STATES} ORDER BY ear, chat_id`,
      )
      .all() as Array<{ ear: string; chatId: string }>;
  }

  /**
   * Routing for a chat was revoked (channel unbound or moved to another ear):
   * its undelivered events are dropped so the old ear can never receive them.
   */
  public revokeChat(ear: string, chatId: string): number {
    return Number(
      this.database
        .prepare(
          `UPDATE events SET state = 'dropped', due_at = NULL, updated_at = ?
           WHERE ear = ? AND chat_id = ? AND state IN ${PENDING_STATES}`,
        )
        .run(this.clock.now(), ear, chatId).changes,
    );
  }

  /** A chat became silent: pending pushes turn into stored (inbox-only) rows. */
  public silenceChat(ear: string, chatId: string): number {
    return Number(
      this.database
        .prepare(
          `UPDATE events SET state = 'stored', due_at = NULL, updated_at = ?
           WHERE ear = ? AND chat_id = ? AND state IN ('queued', 'context')`,
        )
        .run(this.clock.now(), ear, chatId).changes,
    );
  }

  public dueChats(ear: string, now: number): string[] {
    return (
      this.database
        .prepare(
          `SELECT chat_id FROM events WHERE ear = ? AND state = 'queued'
           GROUP BY chat_id HAVING MIN(due_at) <= ? ORDER BY MIN(due_at)`,
        )
        .all(ear, now) as Array<{ chat_id: string }>
    ).map((row) => row.chat_id);
  }

  public nextDue(ear: string): number | undefined {
    const row = this.database
      .prepare(
        `SELECT MIN(due_at) AS due FROM events WHERE ear = ? AND state = 'queued'`,
      )
      .get(ear) as { due: number | null };
    return row.due ?? undefined;
  }

  /** Bounded ambient history: keep only the newest `limit` context rows. */
  public expireContext(ear: string, chatId: string, limit: number): number {
    const result = this.database
      .prepare(
        `UPDATE events SET state = 'expired', updated_at = ?
         WHERE id IN (
           SELECT id FROM events WHERE ear = ? AND chat_id = ? AND state = 'context'
           ORDER BY ${NEWEST_FIRST} LIMIT -1 OFFSET ?
         )`,
      )
      .run(this.clock.now(), ear, chatId, limit);
    return Number(result.changes);
  }

  /**
   * Per-ear bound on everything not yet acted on (pending and offered).
   * Oldest context goes first, then offered rows the model already received
   * but never acted on, then silent-channel rows, then queued, so wake-worthy
   * traffic that has not been delivered is the last to be dropped. A row given
   * back was offered all the same, so it goes before any row of its kind never
   * offered (#194): waiting `queued` again (or `stored`, once a silence holds
   * it), with the offered rows; as `context`, before the rest of the context.
   */
  public capPending(ear: string, max: number): number {
    let dropped = 0;
    for (const tier of [
      "state = 'context' AND given_back = 1",
      "state = 'context'",
      "(state = 'offered' OR (given_back = 1 AND state IN ('queued', 'stored')))",
      "state = 'stored'",
      "state = 'queued'",
    ]) {
      const count = (
        this.database
          .prepare(
            `SELECT COUNT(*) AS count FROM events WHERE ear = ? AND state IN ${UNSEEN_STATES}`,
          )
          .get(ear) as { count: number }
      ).count;
      const excess = count - max;
      if (excess <= 0) {
        break;
      }
      const result = this.database
        .prepare(
          `UPDATE events SET state = 'dropped', due_at = NULL, updated_at = ?
           WHERE id IN (
             SELECT id FROM events WHERE ear = ? AND ${tier}
             ORDER BY ${OLDEST_FIRST} LIMIT ?
           )`,
        )
        .run(this.clock.now(), ear, excess);
      dropped += Number(result.changes);
    }
    return dropped;
  }

  /**
   * Queued rows without a flush time can only exist if a crash interrupted
   * admission; give them one so they are delivered rather than stranded.
   */
  public repairUnscheduled(now: number): number {
    return Number(
      this.database
        .prepare(
          "UPDATE events SET due_at = ? WHERE state = 'queued' AND due_at IS NULL",
        )
        .run(now).changes,
    );
  }

  /**
   * Moves a chat's queued events plus its buffered context into a new batch.
   * The batch is unconfirmed until `confirmBatch`; `revertUnconfirmed`
   * returns its events to their prior states if the shim disappears first.
   */
  public takeBatch(
    ear: string,
    chatId: string,
    kind: BatchKind,
    attachGeneration: number,
  ): Batch | undefined {
    return this.transaction(() => {
      const rows = this.database
        .prepare(
          `SELECT * FROM events WHERE ear = ? AND chat_id = ? AND state IN ('queued', 'context')
           ORDER BY ${OLDEST_FIRST}`,
        )
        .all(ear, chatId) as unknown as EventRow[];
      if (!rows.some((row) => row.state === "queued")) {
        return undefined;
      }
      const now = this.clock.now();
      const batchId = Number(
        this.database
          .prepare(
            `INSERT INTO batches (ear, chat_id, kind, attach_generation, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(ear, chatId, kind, attachGeneration, now).lastInsertRowid,
      );
      this.database
        .prepare(
          `UPDATE events SET state = 'offered', batch_id = ?, due_at = NULL, updated_at = ?
           WHERE ear = ? AND chat_id = ? AND state IN ('queued', 'context')`,
        )
        .run(batchId, now, ear, chatId);
      return {
        id: batchId,
        ear,
        chatId,
        kind,
        events: rows.map((row) => ({
          ...mapEvent(row),
          state: "offered" as const,
          batchId,
        })),
      };
    });
  }

  /** The highest batch id ever handed out, deleted batches included (0 for none yet). */
  public batchHighWater(): number {
    const row = this.database
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'batches'")
      .get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  public confirmBatch(
    batchId: number,
    ear: string,
    attachGeneration: number,
  ): boolean {
    const result = this.database
      .prepare(
        `UPDATE batches SET offered_at = ?
         WHERE id = ? AND ear = ? AND attach_generation = ? AND offered_at IS NULL`,
      )
      .run(this.clock.now(), batchId, ear, attachGeneration);
    return result.changes === 1;
  }

  /**
   * What became of canticle push `batchId` of this ear, for notes a restart reloads:
   * `unconfirmed` (the host never confirmed it, and no revert has given it back yet),
   * `reverted`, or undefined (confirmed, or no longer known).
   */
  public canticleOutcome(
    ear: string,
    batchId: number,
  ): "unconfirmed" | "reverted" | undefined {
    if (
      this.database
        .prepare(
          "SELECT 1 AS hit FROM canticle_reverted WHERE ear = ? AND batch_id = ?",
        )
        .get(ear, batchId) !== undefined
    ) {
      return "reverted";
    }
    return this.database
      .prepare(
        "SELECT 1 AS hit FROM batches WHERE id = ? AND ear = ? AND kind = 'canticle' AND offered_at IS NULL",
      )
      .get(batchId, ear) !== undefined
      ? "unconfirmed"
      : undefined;
  }

  /**
   * Gives back every batch of the ear the host never confirmed, in one transaction. A
   * Discord batch's offered events are queued again, marked given back, so an overflow still
   * counts them as offered (#194); those settled before the give-back (an `inbox` read marked
   * them seen, or an overflow dropped them) leave the batch as they are (#196). A canticle
   * push's claim goes whole, as a push no connection took gives it back (#161): its custody
   * rows and tombstones go, the tombstones of refreshes that collapsed into it too, so its
   * records can be pushed again while they are on air; the delivery cursor goes back to
   * before the first such push, unless a later push was confirmed since; and its id stays
   * known as a canticle push's, which names no chat. Returns how many batches it gave back
   * and, for each canticle push, its record identities and those of the refreshes collapsed
   * into it.
   */
  public revertUnconfirmed(ear: string): {
    batches: number;
    canticle: CanticleReverted[];
  } {
    return this.transaction(() => {
      const batches = this.database
        .prepare(
          "SELECT id, kind FROM batches WHERE ear = ? AND offered_at IS NULL ORDER BY id",
        )
        .all(ear) as Array<{ id: number; kind: string }>;
      const now = this.clock.now();
      const canticle: CanticleReverted[] = [];
      const pushes = batches.filter((batch) => batch.kind === "canticle");
      const first = pushes[0];
      if (first !== undefined) {
        const claim = this.database
          .prepare(
            "SELECT cursor_name, cursor_before FROM canticle_claims WHERE ear = ? AND batch_id = ?",
          )
          .get(ear, first.id) as
          | { cursor_name: string; cursor_before: string }
          | undefined;
        const later = this.database
          .prepare(
            `SELECT 1 AS hit FROM batches WHERE ear = ? AND kind = 'canticle' AND id > ?
               AND offered_at IS NOT NULL LIMIT 1`,
          )
          .get(ear, first.id);
        if (claim !== undefined && later === undefined) {
          this.setRuntimeState(claim.cursor_name, claim.cursor_before);
        }
      }
      for (const batch of batches) {
        if (batch.kind === "canticle") {
          const identities = (
            this.database
              .prepare(
                "SELECT identity FROM canticle_custody WHERE ear = ? AND batch_id = ? ORDER BY id",
              )
              .all(ear, batch.id) as Array<{ identity: string }>
          ).map((row) => row.identity);
          const collapsed = (
            this.database
              .prepare(
                `SELECT identity FROM canticle_settled
                 WHERE ear = ? AND batch_id = ? AND outcome = 'collapsed' ORDER BY identity`,
              )
              .all(ear, batch.id) as Array<{ identity: string }>
          ).map((row) => row.identity);
          this.dropCanticleClaim(ear, batch.id);
          this.unknownCanticleExposure(ear, batch.id, "reverted");
          this.database
            .prepare(
              `INSERT INTO canticle_reverted (batch_id, ear, reverted_at) VALUES (?, ?, ?)
               ON CONFLICT(batch_id) DO NOTHING`,
            )
            .run(batch.id, ear, now);
          canticle.push({ batchId: batch.id, identities, collapsed });
          continue;
        }
        this.database
          .prepare(
            `UPDATE events SET state = CASE WHEN wake = 1 THEN 'queued' ELSE 'context' END,
               due_at = CASE WHEN wake = 1 THEN ? ELSE NULL END, batch_id = NULL, updated_at = ?,
               given_back = 1
             WHERE batch_id = ? AND state = 'offered'`,
          )
          .run(now, now, batch.id);
        // What still names the batch was settled before the give-back: an `inbox` read marked
        // it seen, or an overflow dropped it. It stays so, and leaves the batch, whose delete
        // would otherwise fail on the foreign key (#196).
        this.database
          .prepare("UPDATE events SET batch_id = NULL WHERE batch_id = ?")
          .run(batch.id);
        this.database.prepare("DELETE FROM batches WHERE id = ?").run(batch.id);
      }
      return { batches: batches.length, canticle };
    });
  }

  /**
   * Events settled while their batch was still unconfirmed (an `inbox` read marked them seen,
   * or an overflow dropped them) leave that batch, as its give-back leaves them (#196). The
   * daemon runs this as it starts, so the store is whole before any attach: a crash before the
   * give-back leaves such events, and a build before #196 failed every give-back, and so every
   * attach, on them. The give-back alone would clear them too; this logs it. The batch itself
   * waits for the next attach's give-back. Returns how many events, from how many batches.
   */
  public repairUnconfirmedSettled(): { batches: number; rows: number } {
    return this.transaction(() => {
      const found = this.database
        .prepare(
          `SELECT COUNT(DISTINCT e.batch_id) AS batches, COUNT(*) AS rows FROM events e
             JOIN batches b ON b.id = e.batch_id
            WHERE b.offered_at IS NULL AND e.state <> 'offered'`,
        )
        .get() as { batches: number; rows: number };
      if (found.rows > 0) {
        this.database
          .prepare(
            `UPDATE events SET batch_id = NULL WHERE state <> 'offered'
               AND batch_id IN (SELECT id FROM batches WHERE offered_at IS NULL)`,
          )
          .run();
      }
      return { batches: found.batches, rows: found.rows };
    });
  }

  /** Offered-but-unseen events from attaches before `generation`, per chat. */
  public unseenFromEarlierAttaches(
    ear: string,
    generation: number,
  ): Array<{ chatId: string; count: number }> {
    return this.database
      .prepare(
        `SELECT e.chat_id AS chatId, COUNT(*) AS count FROM events e
           JOIN batches b ON b.id = e.batch_id
           WHERE e.ear = ? AND e.state = 'offered' AND b.attach_generation < ?
           GROUP BY e.chat_id ORDER BY e.chat_id`,
      )
      .all(ear, generation) as Array<{ chatId: string; count: number }>;
  }

  public markSeen(ear: string, chatId?: string, ids?: number[]): number {
    const now = this.clock.now();
    if (ids) {
      let changed = 0;
      for (const id of ids) {
        changed += Number(
          this.database
            .prepare(
              `UPDATE events SET state = 'seen', updated_at = ?
               WHERE id = ? AND ear = ? AND state IN ${UNSEEN_STATES}`,
            )
            .run(now, id, ear).changes,
        );
      }
      return changed;
    }
    const result =
      chatId === undefined
        ? this.database
            .prepare(
              `UPDATE events SET state = 'seen', updated_at = ? WHERE ear = ? AND state = 'offered'`,
            )
            .run(now, ear)
        : this.database
            .prepare(
              `UPDATE events SET state = 'seen', updated_at = ?
               WHERE ear = ? AND chat_id = ? AND state = 'offered'`,
            )
            .run(now, ear, chatId);
    return Number(result.changes);
  }

  /** Highest batch id the shim has confirmed for this ear (and chat). */
  public latestConfirmedBatch(ear: string, chatId?: string): number {
    const row = (
      chatId === undefined
        ? this.database
            .prepare(
              "SELECT MAX(id) AS id FROM batches WHERE ear = ? AND offered_at IS NOT NULL",
            )
            .get(ear)
        : this.database
            .prepare(
              "SELECT MAX(id) AS id FROM batches WHERE ear = ? AND chat_id = ? AND offered_at IS NOT NULL",
            )
            .get(ear, chatId)
    ) as { id: number | null };
    return row.id ?? 0;
  }

  /**
   * Marks offered events seen only up to (and including) `throughBatch`, and
   * only from confirmed batches, so a batch delivered after the model acted
   * is never acknowledged on its behalf.
   */
  public markSeenThrough(
    ear: string,
    chatId: string | undefined,
    throughBatch: number,
  ): number {
    const now = this.clock.now();
    const sql = `UPDATE events SET state = 'seen', updated_at = ?
      WHERE ear = ? AND state = 'offered' AND batch_id <= ?
        AND batch_id IN (SELECT id FROM batches WHERE offered_at IS NOT NULL)`;
    const result =
      chatId === undefined
        ? this.database.prepare(sql).run(now, ear, throughBatch)
        : this.database
            .prepare(`${sql} AND chat_id = ?`)
            .run(now, ear, throughBatch, chatId);
    return Number(result.changes);
  }

  /** Unseen events (pending or offered), newest last, for the inbox tool. */
  public unseen(
    ear: string,
    chatId: string | undefined,
    limit: number,
  ): StoredEvent[] {
    const rows = (chatId === undefined
      ? this.database
          .prepare(
            `SELECT * FROM events WHERE ear = ? AND state IN ${UNSEEN_STATES}
               ORDER BY ${NEWEST_FIRST} LIMIT ?`,
          )
          .all(ear, limit)
      : this.database
          .prepare(
            `SELECT * FROM events WHERE ear = ? AND chat_id = ? AND state IN ${UNSEEN_STATES}
               ORDER BY ${NEWEST_FIRST} LIMIT ?`,
          )
          .all(ear, chatId, limit)) as unknown as EventRow[];
    return rows.map(mapEvent).reverse();
  }

  /**
   * Per chat, for the board (#249): what waits (queued, stored or offered) and what the ear
   * retains as context, apart, each with its own count, oldest time and authors. Authors are
   * grouped by id, never by display name, and named by their newest name in message order
   * (snowflakes), so a read-back of older messages can't undo a rename (🌫 on #252). A plain read:
   * nothing is marked.
   */
  public boardByChat(ear: string): BoardChat[] {
    const rows = this.database
      .prepare(
        `SELECT chat_id, author_id, state = 'context' AS retained,
                COUNT(*) AS count, MIN(created_at) AS oldest,
                (SELECT newest.author_name FROM events AS newest
                   WHERE newest.ear = events.ear AND newest.chat_id = events.chat_id
                     AND newest.author_id = events.author_id
                   ORDER BY length(newest.message_id) DESC, newest.message_id DESC,
                            newest.id DESC LIMIT 1) AS name
           FROM events WHERE ear = ? AND state IN ${UNSEEN_STATES}
           GROUP BY chat_id, author_id, retained
           ORDER BY chat_id`,
      )
      .all(ear) as Array<{
      chat_id: string;
      author_id: string;
      retained: number;
      count: number;
      oldest: number;
      name: string;
    }>;
    const chats = new Map<string, BoardChat>();
    for (const row of rows) {
      const chat = chats.get(row.chat_id) ?? {
        chatId: row.chat_id,
        waiting: { count: 0, oldestAt: 0, authors: [] },
        retained: { count: 0, oldestAt: 0, authors: [] },
      };
      const set = Number(row.retained) === 1 ? chat.retained : chat.waiting;
      const oldest = Number(row.oldest);
      set.oldestAt = set.count === 0 ? oldest : Math.min(set.oldestAt, oldest);
      set.count += Number(row.count);
      set.authors.push({
        id: row.author_id,
        name: row.name,
        count: Number(row.count),
      });
      chats.set(row.chat_id, chat);
    }
    return [...chats.values()];
  }

  public recent(chatId: string, limit: number): StoredEvent[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM events WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(chatId, limit) as unknown as EventRow[];
    return rows.map(mapEvent).reverse();
  }

  public stateCounts(ear: string): Record<EventState, number> {
    const counts: Record<EventState, number> = {
      context: 0,
      queued: 0,
      stored: 0,
      offered: 0,
      seen: 0,
      expired: 0,
      dropped: 0,
    };
    const rows = this.database
      .prepare(
        "SELECT state, COUNT(*) AS count FROM events WHERE ear = ? GROUP BY state",
      )
      .all(ear) as Array<{ state: EventState; count: number }>;
    for (const row of rows) {
      counts[row.state] = row.count;
    }
    return counts;
  }

  public lastEventAt(ear: string): number | null {
    const row = this.database
      .prepare("SELECT MAX(created_at) AS last FROM events WHERE ear = ?")
      .get(ear) as { last: number | null };
    return row.last;
  }

  public prune(retentionMs: number): number {
    const cutoff = this.clock.now() - retentionMs;
    return this.transaction(() => {
      // Kept first: a promise's absence check reads it to know events may be gone (#206).
      if (cutoff > this.eventsPrunedBefore()) {
        this.setRuntimeState(EVENTS_PRUNED_BEFORE, String(cutoff));
      }
      const events = Number(
        this.database
          .prepare(
            `DELETE FROM events WHERE updated_at < ?
             AND state IN ('seen', 'expired', 'dropped', 'offered')`,
          )
          .run(cutoff).changes,
      );
      // Pending ones too: an unconfirmed send that no retry resolved inside the
      // reuse window stays pending, and past retention it is history (#49).
      this.database
        .prepare("DELETE FROM outbound_intents WHERE updated_at < ?")
        .run(cutoff);
      this.database
        .prepare(
          `DELETE FROM batches WHERE created_at < ?
           AND NOT EXISTS (SELECT 1 FROM events WHERE events.batch_id = batches.id)`,
        )
        .run(cutoff);
      // One row per chat ever heard, so keep only the most recently active ones. A chat
      // quiet for longer than the rest owes little after an outage, and a read-back takes
      // at most limits.catchUpChats of them anyway.
      this.database
        .prepare(
          `DELETE FROM chat_anchors WHERE chat_id NOT IN (
             SELECT chat_id FROM chat_anchors
             ORDER BY length(message_id) DESC, message_id DESC LIMIT ?
           )`,
        )
        .run(MAX_ANCHORS);
      // A canticle tombstone outlives its record by skew, or, while a withdrawn note is
      // owed, by up to an hour after the withdrawal (#67), whatever the retention.
      this.database
        .prepare("DELETE FROM canticle_settled WHERE expires_at <= ?")
        .run(this.clock.now());
      // Custody is kept for the retention window; once any of it goes, custody is whole
      // only from the cutoff, and a window reaching further back reads as unknown.
      const custody = Number(
        this.database
          .prepare("DELETE FROM canticle_custody WHERE claimed_at < ?")
          .run(cutoff).changes,
      );
      if (custody > 0 && this.canticleCustodySince() < cutoff) {
        this.setRuntimeState(CUSTODY_SINCE, String(cutoff));
      }
      // A token's encounter receipt goes with the last custody row of its push.
      this.database
        .prepare(
          `DELETE FROM canticle_encounters WHERE NOT EXISTS (
             SELECT 1 FROM canticle_custody c
              WHERE c.ear = canticle_encounters.ear AND c.batch_id = canticle_encounters.batch_id)`,
        )
        .run();
      // A push's saved cursor goes with its confirmation, release or revert; one whose
      // batch is gone otherwise has nothing left to give back to.
      this.database
        .prepare(
          "DELETE FROM canticle_claims WHERE batch_id NOT IN (SELECT id FROM batches)",
        )
        .run();
      // A reverted push's id stays a canticle id as long as its custody would have.
      this.database
        .prepare("DELETE FROM canticle_reverted WHERE reverted_at < ?")
        .run(cutoff);
      // Egress and derived-publication rows are kept as long as the custody they recorded.
      this.database
        .prepare("DELETE FROM room_egress WHERE decided_at < ?")
        .run(cutoff);
      // An unsettled derived publication is kept until it settles: it is the record that
      // its election may have published and must never be published again.
      this.database
        .prepare(
          `DELETE FROM derived_publications WHERE created_at < ?
           AND state IN ('accepted', 'refused')`,
        )
        .run(cutoff);
      return events;
    });
  }

  // ---- ears -------------------------------------------------------------------

  /**
   * Records an attach: the ear's next generation, held by `sessionId`. In the same
   * transaction, the ear's wake grants made by any other session are discarded (#176): a
   * grant is its maker's own act and never crosses another holder's hold, even one that
   * hands the ear back before delivery looks. A session with no id is another holder.
   * Returns the record and the grants discarded.
   */
  public attachEar(
    name: string,
    sessionId: string | null,
    canaryNonce: string | null,
    // False for a pull target (#177 X0): with nothing pushed, no canary is no proof either.
    confirmable = true,
  ): EarRecord & { discardedWakeGrants: CanticleWakeGrant[] } {
    return this.transaction(() => {
      const discardedWakeGrants = this.discardOtherHoldersGrants(
        name,
        sessionId,
      );
      this.database
        .prepare(
          `INSERT INTO ears (name, generation, attached_at, session_id, registered, canary_nonce)
           VALUES (?, 1, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET generation = generation + 1,
             attached_at = excluded.attached_at, session_id = excluded.session_id,
             registered = excluded.registered, canary_nonce = excluded.canary_nonce`,
        )
        .run(
          name,
          this.clock.now(),
          sessionId,
          canaryNonce === null && confirmable ? 1 : 0,
          canaryNonce,
        );
      return { ...(this.ear(name) as EarRecord), discardedWakeGrants };
    });
  }

  public ear(name: string): EarRecord | undefined {
    const row = this.database
      .prepare(
        "SELECT name, generation, attached_at, session_id, registered, canary_nonce FROM ears WHERE name = ?",
      )
      .get(name) as
      | {
          name: string;
          generation: number;
          attached_at: number | null;
          session_id: string | null;
          registered: number;
          canary_nonce: string | null;
        }
      | undefined;
    return row
      ? {
          name: row.name,
          generation: row.generation,
          attachedAt: row.attached_at,
          sessionId: row.session_id,
          registered: row.registered === 1,
          canaryNonce: row.canary_nonce,
        }
      : undefined;
  }

  /**
   * The attached client now speaks for `sessionId`. As at attach, the ear's wake grants
   * made by any other session are discarded in the same transaction; returns them.
   */
  public updateEarSession(
    name: string,
    sessionId: string,
  ): CanticleWakeGrant[] {
    return this.transaction(() => {
      const discarded = this.discardOtherHoldersGrants(name, sessionId);
      this.database
        .prepare("UPDATE ears SET session_id = ? WHERE name = ?")
        .run(sessionId, name);
      return discarded;
    });
  }

  /**
   * The session holding the ear is in doubt (#111: a hook named one frond-ear can't tie to
   * its shim). Every wake grant on the ear goes (#176): none was proved to be the doubted
   * session's own, so none crosses into the doubt or out of it. `turn`, the doubt's runtime
   * row when there is one, is kept in the same transaction. Returns the grants that went.
   */
  public doubtEar(
    ear: string,
    turn: { name: string; value: string } | undefined,
  ): CanticleWakeGrant[] {
    return this.transaction(() => {
      const gone = this.canticleWakeGrants(ear);
      if (gone.length > 0) this.deleteCanticleWakeGrants(ear);
      if (turn !== undefined) this.setRuntimeState(turn.name, turn.value);
      return gone;
    });
  }

  /** Removes the ear's wake grants not made by `sessionId` (null: all); returns them. */
  private discardOtherHoldersGrants(
    ear: string,
    sessionId: string | null,
  ): CanticleWakeGrant[] {
    const gone = this.canticleWakeGrants(ear).filter(
      (grant) => grant.sessionId !== sessionId,
    );
    if (gone.length > 0) {
      this.database
        .prepare(
          "DELETE FROM canticle_wake_grants WHERE ear = ? AND session_id IS NOT ?",
        )
        .run(ear, sessionId);
    }
    return gone;
  }

  /** Was batch `id` offered (pushed) to this ear in this attach generation? */
  public offeredTo(id: number, ear: string, generation: number): boolean {
    const row = this.database
      .prepare(
        `SELECT 1 AS hit FROM batches
         WHERE id = ? AND ear = ? AND attach_generation = ? AND offered_at IS NOT NULL`,
      )
      .get(id, ear, generation) as { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * Marks the ear registered without the canary: the session proved delivery by
   * acting on a pushed batch (#21). Returns true if this changed anything.
   */
  public registerEarByUse(name: string): boolean {
    const result = this.database
      .prepare(
        "UPDATE ears SET registered = 1, canary_nonce = NULL WHERE name = ? AND registered = 0",
      )
      .run(name);
    return result.changes === 1;
  }

  public registerEar(name: string, nonce: string): boolean {
    const result = this.database
      .prepare(
        `UPDATE ears SET registered = 1, canary_nonce = NULL
         WHERE name = ? AND canary_nonce = ?`,
      )
      .run(name, nonce);
    return result.changes === 1;
  }
}
