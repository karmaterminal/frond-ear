import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { CLASS_BY_NAME } from "./canticle/ids.ts";
import { refuseUnknownKeys } from "./config-keys.ts";
import { ROOM_POLICIES, type RoomPolicy } from "./egress.ts";
import {
  parseAccountFlip,
  parseAccounts,
  type AccountConfig,
  type AccountFlipConfig,
} from "./account-flip.ts";
import { RELABEL_TEMP_NAME, SWAP_TEMP_NAME } from "./account-swap.ts";
import { parseCompaction, type CompactionConfig } from "./elective.ts";
import { parseQuotaAlert, type QuotaAlertConfig } from "./quota-alert.ts";
import type { Mode } from "./types.ts";

export interface ChannelConfig {
  mode: Mode;
  quietWindowMs?: number;
  maxDelayMs?: number;
  historyLimit?: number;
}

export interface EarConfig {
  /**
   * How the attached session hears: `claude-channel` (Claude Code channel shim) or
   * `copilot-extension` (a Copilot CLI extension, copilot-extension/). Both speak the
   * same ear protocol; the daemon treats them alike. Other targets are reserved.
   */
  target: EarTarget;
  channels: Record<string, ChannelConfig>;
  /** Whether DMs from principals and peer agents route to this ear. */
  dms: boolean;
  /** Delivery mode for DMs routed to this ear (`mentions` wakes on every DM). */
  dmMode: "mentions" | "silent";
  /** Ask Claude to ack a nonce on attach, proving the channel is registered. */
  attachCanary: boolean;
  /** The seat's own text in the channel instructions: after the trust rules, before the guidance. */
  instructions: string;
  /**
   * Absolute directories a reply's `files` must resolve under (frond-ear#99). Empty, the
   * default: this ear sends no files.
   */
  sendFileRoots: string[];
  /**
   * Elective compaction (#176): the pane frond-ear may type `/compact <focus>` into, at a
   * turn's end, when the session asks. Off by default; never a guessed pane.
   */
  compaction: CompactionConfig;
  /**
   * Quota alerts to the room: the daemon reads the seat's Claude subscription usage and posts
   * one line to `chatId` (one of this ear's channels) when the level changes. Off by default.
   */
  quotaAlert: QuotaAlertConfig;
  /**
   * The seat's stored accounts (#181), in order, the first being the one it is on now. Their
   * labels are all anyone sees; a credentialsFile path stays in the config.
   */
  accounts: AccountConfig[];
  /** Account flip (#181), dry run only: says in the quotaAlert chat which account it would move to. */
  accountFlip: AccountFlipConfig;
}

/**
 * Seat credentials frond-ear knows of, never sent as a reply's file (🌫 on #182): every ear's
 * stored accounts' `credentialsFile`, and each named seat directory's live `.credentials.json`
 * and `.claude.json`, whether or not the quota alert or the flip is on. Derived from the config
 * now, so a reload that adds an account protects its file at once. The swap's names too
 * (#181): its `backupDir` (a directory: everything under it), and the temp a target is
 * written to beside the live file before its rename.
 */
export function seatCredentialPaths(config: Config): string[] {
  const paths = new Set<string>();
  for (const ear of Object.values(config.ears)) {
    for (const account of ear.accounts) paths.add(account.credentialsFile);
    const dir = ear.quotaAlert.claudeConfigDir;
    if (dir !== null) {
      paths.add(join(dir, ".credentials.json"));
      paths.add(join(dir, ".claude.json"));
      paths.add(join(dir, SWAP_TEMP_NAME));
      paths.add(join(dir, RELABEL_TEMP_NAME));
    }
    // The quota webhook's URL is a secret too: never a reply's file.
    if (ear.quotaAlert.webhookUrlFile !== undefined) {
      paths.add(ear.quotaAlert.webhookUrlFile);
    }
    const backups = ear.accountFlip.swap.backupDir;
    if (backups !== null) paths.add(backups);
  }
  return [...paths];
}

export interface Config {
  botUserId: string;
  principals: string[];
  peerAgents: string[];
  /** Optional human labels for author IDs, shown in instructions and headers. */
  labels: Record<string, string>;
  mentionPatterns: string[];
  /** `mentionPatterns`, compiled once at load. */
  mentionMatchers: RegExp[];
  ears: Record<string, EarConfig>;
  /** The single ear that owns DMs, if any. */
  dmEar: string | undefined;
  defaults: {
    quietWindowMs: number;
    maxDelayMs: number;
    priorityQuietMs: number;
    historyLimit: number;
  };
  botLoop: WakeBudget;
  /** Per-chat budget for wakes caused by ambient (non-principal, non-peer) humans. */
  ambientWake: WakeBudget;
  limits: {
    maxMessageChars: number;
    maxNotificationChars: number;
    /** Largest attachment `fetch_attachment` will download. */
    maxAttachmentBytes: number;
    /** Total bytes of the files one reply may carry (Discord's own cap is 10 MiB). */
    maxSendFileBytes: number;
    maxPendingPerEar: number;
    retentionMs: number;
    /**
     * Messages read back per chat when a Gateway session could not be resumed (one REST page,
     * so at most 100); 0 turns the read-back off.
     */
    catchUpMessages: number;
    /** Chats read back then, the most recently active first. */
    catchUpChats: number;
    /**
     * Active schedules and watches one session may hold (#263): enough to lay down a day of
     * wakes in one turn. Promises' triggers count too.
     */
    schedulesPerSession: number;
    /** Active schedules and watches per ear, all sessions together. */
    schedulesPerEar: number;
    /** Snoozes one wake takes (#263); its wake at the cap says it can take no more. */
    maxSnoozes: number;
    /**
     * How long a Stop report waits before it arms after-turn wakes (#263 review), for the
     * pressure hook to say it continued that Stop. 0 arms at once.
     */
    afterTurnGraceMs: number;
  };
  /** Kill switch: keep ingesting, stop pushing. */
  paused: boolean;
  /** Optional binary-canticle receptor. Absent or disabled: no socket, nothing heard or pushed. */
  canticle?: CanticleConfig;
  /** `wake_on` GitHub (#111). Absent or disabled: the tool refuses and nothing is polled. */
  github?: GithubConfig;
}

export interface GithubConfig {
  /** Off by default: no watch is set or polled until an operator turns it on. */
  enabled: boolean;
  /** The one origin the daemon reads (https). Its token goes nowhere else. */
  apiBase: string;
  /** How often a watch polls (`pollSeconds`); GitHub's x-poll-interval can only lengthen it. */
  pollMs: number;
  /** HTTP attempts per ear per hour, every one counted (304s and failures included). */
  maxRequestsPerHour: number;
  /** Per ear, the owner/name repositories its sessions may watch. An ear left out: none. */
  repos: Record<string, string[]>;
}

export interface CanticleConfig {
  enabled: boolean;
  /** Local fleet manifest (unsigned in v0; the ear never fetches one). */
  manifestPath: string;
  bindHost: string;
  port: number;
  /** Where frames reach this listener (RFC-0001 §4.3): narrower-scoped frames are refused. */
  binding: "host" | "lan" | "fleet" | "public";
  /** Per ear, the `station:stream` pairs it hears; `*` matches any station. */
  tune: Record<string, string[]>;
  /**
   * Rules that tune streams by pattern (binary-canticle#119 slice 1), read again on every
   * config reload, unlike `tune`. Each takes in what its glob `match` matches, for its
   * `ears`, delivered in its `mode`; a stream that first comes on air under one gets one
   * metadata-only "appeared" note. Empty by default.
   */
  autoTune: AutoTuneRule[];
  /**
   * Whether an `autoTune` rule may carry a standing `wake` allowance. Off by default: the
   * room hasn't decided whether a standing allowance may exist at all (binary-canticle#176
   * decision 1 holds a session's `wake_grant` to a visit, at most 24 h), so a rule with a
   * `wake` is refused unless this is true.
   */
  allowStandingWake: boolean;
  /**
   * `embedded` (default): frond-ear runs its own listener, only where it is the host's
   * one listener (RFC-0001 §14). `host-daemon`: frond-ear binds nothing and reads
   * record v1 from the host daemon's socket (§11.1, §14.18; binary-canticle#65).
   */
  source: "embedded" | "host-daemon";
  /** The host daemon's socket (default $XDG_RUNTIME_DIR/canticle/daemon.sock). */
  hostSocket: string;
  /**
   * Station key ids (16 hex digits) whose records may be pushed to a session at all
   * (frond-ear#65, 🍃's boundary). Every other station stays readable with `hear` only.
   */
  wakeKeys: string[];
  /**
   * Per key on `wakeKeys`, the classes whose records may wake a session (binary-canticle#176
   * decision 1). A bare key in the config is `["alarm"]`; an entry `{ key, classes }` names
   * its own. Necessary, never sufficient: the manifest must grant the key the class, and
   * every other gate still holds. Records of any other class are delivered without a wake.
   * Derived from `wakeKeys`, not a setting: a config that sets it is refused (#154).
   */
  wakeClasses: Record<string, string[]>;
  /** Global mute: no canticle push to any ear, whatever its delivery says. */
  muted: boolean;
  /** Per ear, what reaches its session unasked. An ear left out is `off`. */
  delivery: Record<string, CanticleEarDelivery>;
  /**
   * Whether derived publication may ever open (binary-canticle#161). Off by default, and
   * off, frond-ear never calls a station's derived op: no publish, no capability probe,
   * no `derivedQuery`. Even on, it stays closed unless every source record was heard
   * whole and echoed within the session's current compaction boundary, and the owner's
   * route and the station's capability hold (canticle/derived.ts).
   */
  derivedPublication: boolean;
  /**
   * What the egress gate does at every room output (binary-canticle#161 item 3): `observe`
   * (default) records the speaker's custody and refuses nothing; `strict-fresh` refuses
   * unless every source the session was exposed to is echoed within its current
   * compaction boundary and its history is complete.
   *
   * `strict-fresh` is a freshness-of-attention gate, not an output-content check. It
   * never reads the output; one un-acked push mutes the room for about an hour;
   * `frond-ear send` (seat-pulse's alerts) is always refused; verbatim reuse passes. No
   * seat should select strict-fresh until the frond's source-use rule is settled.
   */
  roomPolicy: RoomPolicy;
  /** The exposure ledger (#117): off by default, and off it writes nothing. */
  exposure: CanticleExposureConfig;
  /**
   * Receiver coverage intervals (#150): off by default, and off nothing is recorded or
   * written. On, the daemon keeps coverage.db beside its database, read by
   * `frond-ear coverage-export`. Read at the daemon's start only. `signals` (#150 slice 2,
   * needs `enabled`) adds signal accounting, the admission cursor: the export becomes
   * coverage-export/1, and `frond-ear coverage-signals` reads one window's cursor.
   */
  coverage?: { enabled: boolean; signals?: boolean };
}

/**
 * The exposure ledger (frond-ear#117): one `canticle-payload-exposure/1` record per canticle
 * push that carries records, fenced before the push and kept for a future issuer to read.
 * frond-ear only records: it holds no key, signs nothing and calls no issuer.
 */
export interface CanticleExposureConfig {
  enabled: boolean;
  /** Offered or echoed records older than this are evicted, counted. */
  maxAgeMs: number;
  /** Per ear; past it the oldest offered or echoed records are evicted, counted. */
  maxRecords: number;
}

const EXPOSURE_KEYS = ["enabled", "maxAgeMs", "maxRecords"];

function parseExposure(value: unknown): CanticleExposureConfig {
  if (value === undefined) {
    return { enabled: false, maxAgeMs: 7 * 24 * 3_600_000, maxRecords: 10_000 };
  }
  if (!isObject(value)) {
    throw new Error("canticle.exposure must be an object");
  }
  refuseUnknownKeys(value, "canticle.exposure", EXPOSURE_KEYS);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error("canticle.exposure.enabled must be true or false");
  }
  return {
    enabled: value.enabled === true,
    maxAgeMs: integer(
      value.maxAgeMs,
      7 * 24 * 3_600_000,
      "canticle.exposure.maxAgeMs",
      0,
    ),
    maxRecords: integer(
      value.maxRecords,
      10_000,
      "canticle.exposure.maxRecords",
      1,
    ),
  };
}

/** `off`: `hear` only. `digest`: a radio report per window. `immediate`: each new record. */
export type CanticleMode = "off" | "digest" | "immediate";

export interface CanticleEarDelivery {
  /** The ceiling for every station this ear hears; the session can only narrow it. */
  mode: CanticleMode;
  /**
   * Per-station ceilings, instead of `mode`, by station name or key id (lowercase hex).
   * A key id outlasts a manifest rename; where a station's key id and name both have an
   * entry, the narrower holds.
   */
  stations: Record<string, CanticleMode>;
  /** How often a digest report goes out, at most. */
  windowMs: number;
  /** How long immediate waits to coalesce a burst into one push. */
  debounceMs: number;
  /**
   * Immediate's freshness bound (RFC-0001 §14.10 item 9): a record heard longer ago than
   * this, or already older than this when first heard, goes into the next report instead,
   * marked late. More than `debounceMs`, and at most item 9's 120 s.
   */
  maxAgeMs: number;
  /** A report carries the records (`records`) or only counts, gaps and repeats per stream. */
  style: "records" | "counts";
  /** Records per push, at most; the rest wait for the next one. */
  maxItems: number;
  /** Records waiting per station:stream, at most; the oldest go first. */
  bufferPerStream: number;
  /**
   * Pushes per rolling hour, at most; past it, records wait. By default 60, or one per
   * window when `windowMs` is under a minute (at most 360), so a busy band's reports fit.
   */
  maxPushesPerHour: number;
  /**
   * Withdrawn notes per rolling hour, at most (#67): their own budget, apart from
   * `maxPushesPerHour`, so a burst of plucks can't hold back a real push, nor a busy band
   * a note. Past it, notes wait while their tombstones hold.
   */
  maxWithdrawnPerHour: number;
}

/** RFC-0001 §14.10: wakes are coalesced over at least 5 s. */
export const CANTICLE_MIN_COALESCE_MS = 5_000;

/** One `canticle.autoTune` rule (binary-canticle#119 slice 1). */
export interface AutoTuneRule {
  /** `station:stream`, globbed one segment at a time (canticle/tune.ts). */
  match: string;
  /** The ears it tunes for. */
  ears: string[];
  /** The delivery mode of what it takes in, as a `canticle.delivery` mode. */
  mode: CanticleMode;
  /**
   * A standing wake allowance: these classes may wake the ear from what the rule takes in,
   * as a `wake_grant` would, with no TTL, and at most once per `collapseMs` (at least 60 s).
   * Only with `canticle.allowStandingWake`. Never widens `wakeKeys` or any other gate.
   */
  wake?: { classes: string[]; collapseMs: number };
}

/** The shortest a standing wake allowance may collapse its wakes to. */
export const STANDING_WAKE_MIN_COLLAPSE_S = 60;

/** The most `canticle.autoTune` rules a config may hold. */
const MAX_AUTO_TUNE_RULES = 64;

/** The `canticle.autoTune` rules that name this ear, in config order. */
export function autoTuneRules(
  canticle: CanticleConfig | undefined,
  ear: string,
): AutoTuneRule[] {
  return (canticle?.autoTune ?? []).filter((rule) => rule.ears.includes(ear));
}

/**
 * The patterns this ear's `canticle.autoTune` rules add to its `canticle.tune`, whatever
 * their mode (an `off` rule tunes for `hear` only). None while canticle is off.
 */
export function autoTunePatterns(
  canticle: CanticleConfig | undefined,
  ear: string,
): string[] {
  if (canticle?.enabled !== true) return [];
  return [...new Set(autoTuneRules(canticle, ear).map((rule) => rule.match))];
}

/**
 * Why a `canticle.autoTune` match is malformed, or undefined. Each segment is a station or
 * stream name segment (a lowercase letter first, then lowercase letters, digits and -, at
 * most 31 characters) in which `*` may stand for any run of those characters; the station
 * is one segment (station names take no dots), the stream one to four.
 */
export function autoTuneMatchProblem(match: string): string | undefined {
  const parts = match.split(":");
  if (parts.length !== 2) {
    return "must be station:stream, with one :";
  }
  const [station, stream] = parts as [string, string];
  if (station.includes(".")) {
    return "has a dot in the station: station names take no dots (one segment)";
  }
  const streamSegments = stream.split(".");
  if (streamSegments.length > 4) {
    return "has more than 4 segments in the stream";
  }
  for (const seg of [station, ...streamSegments]) {
    if (seg === "") return "has an empty segment";
    if (seg.includes("**")) {
      return "has **: there is no globstar; * matches inside one segment";
    }
    if (!/^[a-z0-9*-]+$/u.test(seg)) {
      return `segment ${JSON.stringify(seg)} must be lowercase letters, digits, - and *`;
    }
    if (!/^[a-z*]/u.test(seg)) {
      return `segment ${JSON.stringify(seg)} must start with a letter (or *)`;
    }
    if (seg.replace(/\*/gu, "").length > 31) {
      return `segment ${JSON.stringify(seg)} is longer than 31 characters`;
    }
  }
  return undefined;
}

/** The most pushes an ear may get in an hour, from `immediate` and reports together. */
const CANTICLE_MAX_PUSHES_PER_HOUR = 360;

/**
 * Whether this ear has any canticle delivery other than `off` in its config: its
 * `canticle.delivery` entry, or a `canticle.autoTune` rule for it in a mode that pushes.
 */
export function canticleDelivers(
  canticle: CanticleConfig | undefined,
  ear: string,
): boolean {
  const delivery =
    canticle?.enabled && Object.hasOwn(canticle.delivery, ear)
      ? canticle.delivery[ear]
      : undefined;
  return (
    delivery !== undefined &&
    (delivery.mode !== "off" ||
      Object.values(delivery.stations).some((mode) => mode !== "off") ||
      autoTuneRules(canticle, ear).some((rule) => rule.mode !== "off"))
  );
}

export interface WakeBudget {
  maxEvents: number;
  windowMs: number;
  cooldownMs: number;
}

export type EarTarget = "claude-channel" | "copilot-extension" | "codex";
const TARGETS: ReadonlySet<string> = new Set([
  "claude-channel",
  "copilot-extension",
  "codex",
]);
const RESERVED_TARGETS = new Set(["copilot-sdk", "claude-monitor"]);
export const EAR_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
export const SNOWFLAKE = /^\d{1,25}$/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, name: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be an array of strings`);
  }
  return [...value] as string[];
}

function snowflakes(value: unknown, name: string): string[] {
  const values = stringArray(value, name);
  for (const item of values) {
    if (!SNOWFLAKE.test(item)) {
      throw new Error(`${name} entries must be Discord snowflake IDs`);
    }
  }
  return values;
}

function integer(
  value: unknown,
  fallback: number,
  name: string,
  minimum = 0,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  ) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

const TUNE =
  /^(\*|[a-z][a-z0-9-]{0,30}):[a-z][a-z0-9-]{0,30}(\.[a-z][a-z0-9-]{0,30}){0,3}$/u;

function parseCanticle(
  value: unknown,
  ears: Record<string, EarConfig>,
): CanticleConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error("canticle must be an object");
  }
  refuseUnknownKeys(value, "canticle", CANTICLE_KEYS, {
    wakeClasses: "canticle.wakeKeys[].classes",
  });
  const enabled = value.enabled === true;
  if (typeof value.manifestPath !== "string" || value.manifestPath === "") {
    if (enabled && value.source !== "host-daemon") {
      throw new Error("canticle.manifestPath is required when enabled");
    }
  }
  const bindHost = value.bindHost ?? "0.0.0.0";
  if (typeof bindHost !== "string") {
    throw new Error("canticle.bindHost must be a string");
  }
  const port = integer(value.port, 9999, "canticle.port", 1);
  if (port > 65_535) {
    throw new Error("canticle.port must be at most 65535");
  }
  const binding = value.binding ?? "lan";
  if (
    binding !== "host" &&
    binding !== "lan" &&
    binding !== "fleet" &&
    binding !== "public"
  ) {
    throw new Error("canticle.binding must be host, lan, fleet or public");
  }
  const tune = nameKeyed<string[]>();
  const tuneInput = value.tune ?? {};
  if (!isObject(tuneInput)) {
    throw new Error(
      "canticle.tune must be an object of ear -> [station:stream]",
    );
  }
  for (const [ear, pairs] of Object.entries(tuneInput)) {
    if (!Object.hasOwn(ears, ear)) {
      throw new Error(`canticle.tune.${ear}: no such ear`);
    }
    const list = stringArray(pairs, `canticle.tune.${ear}`);
    for (const pair of list) {
      if (!TUNE.test(pair)) {
        throw new Error(
          `canticle.tune.${ear}: ${JSON.stringify(pair)} must be station:stream (station may be *)`,
        );
      }
    }
    tune[ear] = list;
  }
  const source = value.source ?? "embedded";
  if (source !== "embedded" && source !== "host-daemon") {
    throw new Error("canticle.source must be embedded or host-daemon");
  }
  const hostSocket =
    value.hostSocket ??
    join(
      process.env.XDG_RUNTIME_DIR ?? join(homedir(), ".cache"),
      "canticle",
      "daemon.sock",
    );
  if (typeof hostSocket !== "string" || hostSocket === "") {
    throw new Error("canticle.hostSocket must be a path");
  }
  const wakeClasses = parseWakeKeys(value.wakeKeys);
  const wakeKeys = Object.keys(wakeClasses);
  if (value.muted !== undefined && typeof value.muted !== "boolean") {
    throw new Error("canticle.muted must be true or false");
  }
  if (
    value.derivedPublication !== undefined &&
    typeof value.derivedPublication !== "boolean"
  ) {
    throw new Error("canticle.derivedPublication must be true or false");
  }
  const roomPolicy =
    value.roomPolicy === undefined ? "observe" : value.roomPolicy;
  if (!(ROOM_POLICIES as readonly unknown[]).includes(roomPolicy)) {
    throw new Error(
      `canticle.roomPolicy must be ${ROOM_POLICIES.join(" or ")}`,
    );
  }
  const deliveryInput = value.delivery ?? {};
  if (!isObject(deliveryInput)) {
    throw new Error("canticle.delivery must be an object of ear -> delivery");
  }
  const delivery = nameKeyed<CanticleEarDelivery>();
  for (const [ear, input] of Object.entries(deliveryInput)) {
    if (!Object.hasOwn(ears, ear)) {
      throw new Error(`canticle.delivery.${ear}: no such ear`);
    }
    delivery[ear] = parseDelivery(input, `canticle.delivery.${ear}`);
  }
  if (
    value.allowStandingWake !== undefined &&
    typeof value.allowStandingWake !== "boolean"
  ) {
    throw new Error("canticle.allowStandingWake must be true or false");
  }
  const allowStandingWake = value.allowStandingWake === true;
  const autoTune = parseAutoTune(value.autoTune, ears, allowStandingWake);
  if (autoTune.length > 0 && source !== "host-daemon") {
    throw new Error(
      "canticle.autoTune needs canticle.source host-daemon: the embedded listener surfaces only the streams canticle.tune names at its start",
    );
  }
  // An ear only a rule names gets the default entry (mode off): the rule is its ceiling.
  for (const rule of autoTune) {
    for (const ear of rule.ears) {
      delivery[ear] ??= parseDelivery("off", `canticle.delivery.${ear}`);
    }
  }
  return {
    enabled,
    manifestPath:
      typeof value.manifestPath === "string" ? value.manifestPath : "",
    bindHost,
    port,
    binding,
    tune,
    autoTune,
    allowStandingWake,
    source,
    hostSocket,
    wakeKeys,
    wakeClasses,
    muted: value.muted === true,
    delivery,
    derivedPublication: value.derivedPublication === true,
    roomPolicy: roomPolicy as RoomPolicy,
    exposure: parseExposure(value.exposure),
    ...(value.coverage !== undefined
      ? { coverage: parseCoverage(value.coverage) }
      : {}),
  };
}

const AUTO_TUNE_KEYS = ["match", "ears", "mode", "wake"];

/** `canticle.autoTune`: an array of `{ match, ears, mode, wake? }` (binary-canticle#119). */
function parseAutoTune(
  value: unknown,
  ears: Record<string, EarConfig>,
  allowStandingWake: boolean,
): AutoTuneRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      "canticle.autoTune must be an array of { match, ears, mode, wake? } rules",
    );
  }
  if (value.length > MAX_AUTO_TUNE_RULES) {
    throw new Error(
      `canticle.autoTune holds at most ${MAX_AUTO_TUNE_RULES} rules`,
    );
  }
  return (value as unknown[]).map((input, i) => {
    const name = `canticle.autoTune[${i}]`;
    if (!isObject(input)) {
      throw new Error(`${name} must be an object { match, ears, mode, wake? }`);
    }
    refuseUnknownKeys(input, name, AUTO_TUNE_KEYS);
    if (typeof input.match !== "string") {
      throw new Error(`${name}.match must be a station:stream pattern`);
    }
    const problem = autoTuneMatchProblem(input.match);
    if (problem !== undefined) {
      throw new Error(
        `${name}.match ${JSON.stringify(input.match)} ${problem}`,
      );
    }
    const earList = stringArray(input.ears, `${name}.ears`);
    if (earList.length === 0) {
      throw new Error(`${name}.ears must name at least one ear`);
    }
    for (const ear of earList) {
      if (!Object.hasOwn(ears, ear)) {
        throw new Error(`${name}.ears: no such ear ${JSON.stringify(ear)}`);
      }
    }
    if (input.mode === undefined) {
      throw new Error(`${name}.mode is required (off, digest or immediate)`);
    }
    const mode = canticleMode(input.mode, `${name}.mode`);
    const rule: AutoTuneRule = {
      match: input.match,
      ears: [...new Set(earList)],
      mode,
    };
    if (input.wake !== undefined) {
      if (!allowStandingWake) {
        throw new Error(
          `${name}.wake needs canticle.allowStandingWake: true. A standing wake allowance is off by default: whether one may exist is undecided (binary-canticle#176 decision 1 holds a wake_grant to a visit, at most 24 h)`,
        );
      }
      if (mode === "off") {
        throw new Error(
          `${name}.wake needs a mode that pushes (digest or immediate)`,
        );
      }
      rule.wake = parseStandingWake(input.wake, `${name}.wake`);
    }
    return rule;
  });
}

function parseStandingWake(
  value: unknown,
  name: string,
): { classes: string[]; collapseMs: number } {
  if (!isObject(value)) {
    throw new Error(`${name} must be an object { classes?, collapseSeconds }`);
  }
  refuseUnknownKeys(value, name, ["classes", "collapseSeconds"], {
    collapseMs: `${name}.collapseSeconds`,
  });
  if (value.collapseSeconds === undefined) {
    throw new Error(
      `${name}.collapseSeconds is required (at least ${STANDING_WAKE_MIN_COLLAPSE_S})`,
    );
  }
  const collapseSeconds = integer(
    value.collapseSeconds,
    STANDING_WAKE_MIN_COLLAPSE_S,
    `${name}.collapseSeconds`,
    STANDING_WAKE_MIN_COLLAPSE_S,
  );
  if (collapseSeconds > 86_400) {
    throw new Error(`${name}.collapseSeconds must be at most 86400`);
  }
  const classes =
    value.classes === undefined
      ? [...WAKE_DEFAULT_CLASSES]
      : stringArray(value.classes, `${name}.classes`);
  if (classes.length === 0) {
    throw new Error(
      `${name}.classes must name at least one class (left out: alarm only)`,
    );
  }
  for (const cls of classes) {
    if (!CLASS_BY_NAME.has(cls)) {
      throw new Error(
        `${name}.classes: unknown class ${JSON.stringify(cls)} (one of ${[...CLASS_BY_NAME.keys()].join(", ")})`,
      );
    }
  }
  return {
    classes: [...new Set(classes)].sort(),
    collapseMs: collapseSeconds * 1_000,
  };
}

function parseCoverage(value: unknown): {
  enabled: boolean;
  signals?: boolean;
} {
  if (!isObject(value)) throw new Error("canticle.coverage must be an object");
  refuseUnknownKeys(value, "canticle.coverage", ["enabled", "signals"]);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean")
    throw new Error("canticle.coverage.enabled must be true or false");
  if (value.signals !== undefined && typeof value.signals !== "boolean")
    throw new Error("canticle.coverage.signals must be true or false");
  if (value.signals === true && value.enabled !== true)
    throw new Error(
      "canticle.coverage.signals needs canticle.coverage.enabled: signal accounting rides on the intervals",
    );
  return {
    enabled: value.enabled === true,
    ...(value.signals !== undefined ? { signals: value.signals === true } : {}),
  };
}

/** A station key id: SHA-256(public key)[0:8] in hex, the `key=` of a banner (§5.1). */
export const CANTICLE_KEY_ID = /^[0-9a-f]{16}$/iu;
const KEY_ID = CANTICLE_KEY_ID;

/** What a bare `wakeKeys` key may wake for (binary-canticle#176 decision 1; RFC-0001 D1). */
export const WAKE_DEFAULT_CLASSES: readonly string[] = ["alarm"];

/**
 * `canticle.wakeKeys`: each entry a bare key id (alarm only) or `{ key, classes }`, whose
 * classes are exactly those named (alarm too only if named). A key listed twice wakes for
 * every class either entry names. Key ids are kept in lowercase; classes sorted.
 */
function parseWakeKeys(value: unknown): Record<string, string[]> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    throw new Error(
      "canticle.wakeKeys must be an array of station key ids or { key, classes } entries",
    );
  }
  const out = new Map<string, Set<string>>();
  for (const [index, entry] of (value as unknown[]).entries()) {
    let key: unknown;
    let classes: readonly unknown[];
    if (typeof entry === "string") {
      key = entry;
      classes = WAKE_DEFAULT_CLASSES;
    } else if (isObject(entry)) {
      refuseUnknownKeys(entry, `canticle.wakeKeys[${index}]`, [
        "key",
        "classes",
      ]);
      key = entry.key;
      if (!Array.isArray(entry.classes) || entry.classes.length === 0) {
        throw new Error(
          `canticle.wakeKeys: ${JSON.stringify(key)} needs classes, a non-empty array of class names (a bare key means alarm only)`,
        );
      }
      classes = entry.classes as unknown[];
    } else {
      throw new Error(
        "canticle.wakeKeys entries must be a station key id or { key, classes }",
      );
    }
    if (typeof key !== "string" || !KEY_ID.test(key)) {
      throw new Error(
        `canticle.wakeKeys: ${JSON.stringify(key)} must be a station key id (16 hex digits)`,
      );
    }
    const set = out.get(key.toLowerCase()) ?? new Set<string>();
    for (const name of classes) {
      if (typeof name !== "string" || !CLASS_BY_NAME.has(name)) {
        throw new Error(
          `canticle.wakeKeys: ${key}: unknown class ${JSON.stringify(name)} (one of ${[...CLASS_BY_NAME.keys()].join(", ")})`,
        );
      }
      set.add(name);
    }
    out.set(key.toLowerCase(), set);
  }
  return Object.fromEntries(
    [...out].map(([key, set]) => [key, [...set].sort()]),
  );
}
/** A station name a tune can name on its own (the station half of `TUNE`). */
export const CANTICLE_STATION = /^[a-z][a-z0-9-]{0,30}$/u;

function canticleMode(value: unknown, name: string): CanticleMode {
  if (value !== "off" && value !== "digest" && value !== "immediate") {
    throw new Error(`${name} must be off, digest or immediate`);
  }
  return value;
}

/** One ear's `canticle.delivery` entry; a bare string is its `mode`. */
function parseDelivery(value: unknown, name: string): CanticleEarDelivery {
  if (isObject(value)) refuseUnknownKeys(value, name, DELIVERY_KEYS);
  const input = isObject(value) ? value : { mode: value };
  const stationsInput = input.stations ?? {};
  if (!isObject(stationsInput)) {
    throw new Error(`${name}.stations must be an object of station -> mode`);
  }
  const stations = nameKeyed<CanticleMode>();
  for (const [station, mode] of Object.entries(stationsInput)) {
    if (!CANTICLE_STATION.test(station) && !KEY_ID.test(station)) {
      throw new Error(
        `${name}.stations: ${JSON.stringify(station)} must be a station name (lowercase letters, digits and -) or key id (16 hex digits)`,
      );
    }
    const scope = KEY_ID.test(station) ? station.toLowerCase() : station;
    if (Object.hasOwn(stations, scope)) {
      throw new Error(
        `${name}.stations: ${JSON.stringify(scope)} appears twice (key ids ignore case)`,
      );
    }
    stations[scope] = canticleMode(mode, `${name}.stations.${station}`);
  }
  const style = input.style ?? "records";
  if (style !== "records" && style !== "counts") {
    throw new Error(`${name}.style must be records or counts`);
  }
  const bounded = (key: string, fallback: number, min: number, max: number) => {
    const number = integer(input[key], fallback, `${name}.${key}`, min);
    if (number > max) {
      throw new Error(`${name}.${key} must be at most ${max}`);
    }
    return number;
  };
  const debounceMs = bounded(
    "debounceMs",
    CANTICLE_MIN_COALESCE_MS,
    CANTICLE_MIN_COALESCE_MS,
    60_000,
  );
  // At most RFC-0001 §14.10 item 9's bound on age at first hearing (stale_after[alarm]).
  const maxAgeMs = bounded("maxAgeMs", 30_000, 10_000, 120_000);
  if (maxAgeMs <= debounceMs) {
    throw new Error(
      `${name}.maxAgeMs must be more than debounceMs: a burst's first record waits debounceMs, so it would be too old for immediate`,
    );
  }
  const windowMs = bounded(
    "windowMs",
    60_000,
    CANTICLE_MIN_COALESCE_MS,
    3_600_000,
  );
  return {
    mode: canticleMode(input.mode ?? "off", `${name}.mode`),
    stations,
    windowMs,
    debounceMs,
    maxAgeMs,
    style,
    // RFC-0001 §14.6.5's dose by default (5 items per turn), and at most twice it; each
    // push's size is capped by limits.maxNotificationChars as well.
    maxItems: bounded("maxItems", 5, 1, 10),
    bufferPerStream: bounded("bufferPerStream", 32, 1, 256),
    // A report per window must fit the hour on a busy band, as far as the cap allows
    // (ear_status warns when it can't).
    maxPushesPerHour: bounded(
      "maxPushesPerHour",
      Math.min(
        CANTICLE_MAX_PUSHES_PER_HOUR,
        Math.max(60, Math.ceil(3_600_000 / windowMs)),
      ),
      1,
      CANTICLE_MAX_PUSHES_PER_HOUR,
    ),
    maxWithdrawnPerHour: bounded(
      "maxWithdrawnPerHour",
      30,
      1,
      CANTICLE_MAX_PUSHES_PER_HOUR,
    ),
  };
}

function parseChannel(value: unknown, name: string): ChannelConfig {
  if (isObject(value)) refuseUnknownKeys(value, name, CHANNEL_KEYS);
  const candidate = isObject(value) ? value : { mode: value };
  const mode = candidate.mode ?? "mentions";
  if (mode !== "silent" && mode !== "mentions" && mode !== "room") {
    throw new Error(`${name}.mode must be silent, mentions or room`);
  }
  const channel: ChannelConfig = { mode };
  for (const key of CHANNEL_TIMINGS) {
    if (candidate[key] !== undefined) {
      channel[key] = integer(candidate[key], 0, `${name}.${key}`);
    }
  }
  return channel;
}

/** The keys each part of the config takes (#154): any other is refused, never ignored. */
const CONFIG_KEYS = [
  "botUserId",
  "principals",
  "peerAgents",
  "labels",
  "mentionPatterns",
  "ears",
  "defaults",
  "botLoop",
  "ambientWake",
  "limits",
  "paused",
  "canticle",
  "github",
];
const EAR_KEYS = [
  "target",
  "channels",
  "dms",
  "dmMode",
  "attachCanary",
  "instructions",
  "sendFileRoots",
  "compaction",
  "quotaAlert",
  "accounts",
  "accountFlip",
];
const CHANNEL_TIMINGS = [
  "quietWindowMs",
  "maxDelayMs",
  "historyLimit",
] as const;
const CHANNEL_KEYS = ["mode", ...CHANNEL_TIMINGS];
const DEFAULTS_KEYS = [
  "quietWindowMs",
  "maxDelayMs",
  "priorityQuietMs",
  "historyLimit",
];
const BUDGET_KEYS = ["maxEvents", "windowMs", "cooldownMs"];
const LIMITS_KEYS = [
  "maxMessageChars",
  "maxNotificationChars",
  "maxAttachmentBytes",
  "maxSendFileBytes",
  "maxPendingPerEar",
  "retentionMs",
  "catchUpMessages",
  "catchUpChats",
  "schedulesPerSession",
  "schedulesPerEar",
  "maxSnoozes",
  "afterTurnGraceMs",
];
const CANTICLE_KEYS = [
  "enabled",
  "manifestPath",
  "bindHost",
  "port",
  "binding",
  "tune",
  "autoTune",
  "allowStandingWake",
  "source",
  "hostSocket",
  "wakeKeys",
  "muted",
  "delivery",
  "derivedPublication",
  "roomPolicy",
  "exposure",
  "coverage",
];
const DELIVERY_KEYS = [
  "mode",
  "stations",
  "windowMs",
  "debounceMs",
  "maxAgeMs",
  "style",
  "maxItems",
  "bufferPerStream",
  "maxPushesPerHour",
  "maxWithdrawnPerHour",
];
const GITHUB_KEYS = [
  "enabled",
  "apiBase",
  "pollSeconds",
  "maxRequestsPerHour",
  "repos",
];

/**
 * Where a top-level key that is not a setting really is: a setting of one section written at
 * the top (one only that section takes), or a value the loader derives.
 */
const CONFIG_ELSEWHERE: Record<string, string> = {
  ...settingsOneLevelDown([
    ["defaults", DEFAULTS_KEYS],
    ["limits", LIMITS_KEYS],
    ["ears.<ear>", EAR_KEYS],
    ["canticle", CANTICLE_KEYS],
    ["github", GITHUB_KEYS],
  ]),
  mentionMatchers: "mentionPatterns",
  dmEar: "ears.<ear>.dms",
  wakeClasses: "canticle.wakeKeys[].classes",
};

function settingsOneLevelDown(
  sections: [string, readonly string[]][],
): Record<string, string> {
  const owners = new Map<string, string[]>();
  for (const [section, keys] of sections) {
    for (const key of keys)
      owners.set(key, [...(owners.get(key) ?? []), section]);
  }
  const out: Record<string, string> = {};
  for (const [key, [section, ...others]] of owners) {
    if (others.length === 0) out[key] = `${section}.${key}`;
  }
  return out;
}

/** A section of fixed keys: left out, `{}` (every default), else an object of only those. */
function keyedSection(
  value: unknown,
  name: string,
  keys: readonly string[],
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) {
    throw new Error(`${name} must be an object`);
  }
  refuseUnknownKeys(value, name, keys);
  return value;
}

/**
 * A map keyed by user-chosen names (ears, stations). Null-prototype, so a name that isn't a
 * key reads undefined, whatever Object.prototype has (`constructor`, `toString`; #203, #204):
 * every such map in a parsed config is built here, so a new one can't miss it.
 */
function nameKeyed<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function parseConfig(candidate: unknown): Config {
  if (!isObject(candidate)) {
    throw new Error("config must be a JSON object");
  }
  refuseUnknownKeys(candidate, "", CONFIG_KEYS, CONFIG_ELSEWHERE);
  if (
    typeof candidate.botUserId !== "string" ||
    !SNOWFLAKE.test(candidate.botUserId)
  ) {
    throw new Error("botUserId must be the bot's Discord user ID");
  }
  const labels: Record<string, string> = {};
  if (candidate.labels !== undefined) {
    if (!isObject(candidate.labels)) {
      throw new Error("labels must be an object of id -> label");
    }
    for (const [id, label] of Object.entries(candidate.labels)) {
      if (typeof label !== "string") {
        throw new Error("labels values must be strings");
      }
      labels[id] = label;
    }
  }
  const mentionPatterns = stringArray(
    candidate.mentionPatterns,
    "mentionPatterns",
  );
  const mentionMatchers = mentionPatterns.map((pattern) => {
    try {
      return new RegExp(pattern, "iu");
    } catch {
      throw new Error(`invalid mention pattern: ${pattern}`);
    }
  });

  const defaultsInput = keyedSection(
    candidate.defaults,
    "defaults",
    DEFAULTS_KEYS,
  );
  const defaults = {
    quietWindowMs: integer(
      defaultsInput.quietWindowMs,
      4_000,
      "defaults.quietWindowMs",
    ),
    maxDelayMs: integer(
      defaultsInput.maxDelayMs,
      30_000,
      "defaults.maxDelayMs",
    ),
    priorityQuietMs: integer(
      defaultsInput.priorityQuietMs,
      1_500,
      "defaults.priorityQuietMs",
    ),
    historyLimit: integer(
      defaultsInput.historyLimit,
      20,
      "defaults.historyLimit",
    ),
  };
  if (defaults.maxDelayMs < defaults.quietWindowMs) {
    throw new Error("defaults.maxDelayMs must be at least quietWindowMs");
  }

  if (!isObject(candidate.ears) || Object.keys(candidate.ears).length === 0) {
    throw new Error("ears must define at least one ear");
  }
  // Null prototype (🌿 on #204): every reader indexes `config.ears[ear]`, so on a plain {} an
  // unconfigured `constructor`, `toString` or `hasOwnProperty` was truthy there and read as an ear.
  const ears = nameKeyed<EarConfig>();
  const channelOwner = new Map<string, string>();
  let dmOwner: string | undefined;
  for (const [name, value] of Object.entries(candidate.ears)) {
    if (name === "__proto__") {
      // JSON.parse makes "__proto__" an own key, but `ears[name] = …` on a plain object sets the
      // prototype instead: the ear vanished with no error (#203). Refused by name instead.
      throw new Error(
        `ear name "__proto__" is reserved (a plain-object key that can't hold an ear); rename it`,
      );
    }
    if (!EAR_NAME.test(name)) {
      throw new Error(
        `ear name ${JSON.stringify(name)} must match ${EAR_NAME}`,
      );
    }
    if (!isObject(value)) {
      throw new Error(`ears.${name} must be an object`);
    }
    // A per-ear setting of another section, or a channel's, written on the ear is pointed at
    // its place (`mode` is a channel's, not `dmMode`, which spelling alone would suggest).
    refuseUnknownKeys(value, `ears.${name}`, EAR_KEYS, {
      ...Object.fromEntries(
        CHANNEL_KEYS.map((key) => [key, `ears.${name}.channels.<id>.${key}`]),
      ),
      delivery: `canticle.delivery.${name}`,
      tune: `canticle.tune.${name}`,
      repos: `github.repos.${name}`,
      wakeKeys: "canticle.wakeKeys",
      wakeClasses: "canticle.wakeKeys[].classes",
    });
    const target = value.target ?? "claude-channel";
    if (typeof target === "string" && RESERVED_TARGETS.has(target)) {
      throw new Error(
        `ears.${name}.target ${target} is reserved, not built yet`,
      );
    }
    if (typeof target !== "string" || !TARGETS.has(target)) {
      throw new Error(
        `ears.${name}.target must be claude-channel, copilot-extension or codex`,
      );
    }
    const channels: Record<string, ChannelConfig> = {};
    const channelInput = value.channels ?? {};
    if (!isObject(channelInput)) {
      throw new Error(`ears.${name}.channels must be an object`);
    }
    for (const [channelId, channelValue] of Object.entries(channelInput)) {
      if (!SNOWFLAKE.test(channelId)) {
        throw new Error(`ears.${name}.channels keys must be channel IDs`);
      }
      const owner = channelOwner.get(channelId);
      if (owner) {
        throw new Error(
          `channel ${channelId} is bound to both ${owner} and ${name}`,
        );
      }
      channelOwner.set(channelId, name);
      channels[channelId] = parseChannel(
        channelValue,
        `ears.${name}.channels.${channelId}`,
      );
    }
    const dms = value.dms === true;
    if (dms) {
      if (dmOwner) {
        throw new Error(`only one ear may own DMs (${dmOwner}, ${name})`);
      }
      dmOwner = name;
    }
    if (
      value.instructions !== undefined &&
      typeof value.instructions !== "string"
    ) {
      throw new Error(`ears.${name}.instructions must be a string`);
    }
    const dmMode = value.dmMode ?? "mentions";
    if (dmMode !== "mentions" && dmMode !== "silent") {
      throw new Error(`ears.${name}.dmMode must be mentions or silent`);
    }
    const sendFileRoots = value.sendFileRoots ?? [];
    if (
      !Array.isArray(sendFileRoots) ||
      sendFileRoots.some(
        (root) =>
          typeof root !== "string" ||
          !root.startsWith("/") ||
          // `..` could climb to `/` (frond-ear#100 review: "/tmp/.." passed).
          root.split("/").includes("..") ||
          root.replace(/\/+$/u, "") === "",
      )
    ) {
      throw new Error(
        `ears.${name}.sendFileRoots must be an array of absolute directories (not /, no ..)`,
      );
    }
    const quotaAlert = parseQuotaAlert(value.quotaAlert, name, channels);
    const accounts = parseAccounts(
      value.accounts,
      name,
      quotaAlert.claudeConfigDir,
    );
    const compaction = parseCompaction(value.compaction, name);
    ears[name] = {
      target: target as EarTarget,
      channels,
      dms,
      dmMode,
      attachCanary: value.attachCanary !== false,
      instructions: (value.instructions as string | undefined) ?? "",
      sendFileRoots: [...(sendFileRoots as string[])],
      compaction,
      quotaAlert,
      accounts,
      accountFlip: parseAccountFlip(value.accountFlip, name, {
        target,
        accounts,
        quotaAlertEnabled: quotaAlert.enabled,
        claudeConfigDir: quotaAlert.claudeConfigDir,
        tmuxTarget: compaction.tmuxTarget,
      }),
    };
  }

  const budget = (
    input: unknown,
    name: string,
    fallback: WakeBudget,
  ): WakeBudget => {
    const values = keyedSection(input, name, BUDGET_KEYS);
    return {
      maxEvents: integer(
        values.maxEvents,
        fallback.maxEvents,
        `${name}.maxEvents`,
        1,
      ),
      windowMs: integer(
        values.windowMs,
        fallback.windowMs,
        `${name}.windowMs`,
        1,
      ),
      cooldownMs: integer(
        values.cooldownMs,
        fallback.cooldownMs,
        `${name}.cooldownMs`,
      ),
    };
  };
  const limitsInput = keyedSection(candidate.limits, "limits", LIMITS_KEYS);
  // Discord returns at most 100 messages per history request, and a read-back is one request
  // per chat.
  const catchUpMessages = integer(
    limitsInput.catchUpMessages,
    50,
    "limits.catchUpMessages",
  );
  if (catchUpMessages > 100) {
    throw new Error("limits.catchUpMessages must be at most 100");
  }
  const catchUpChats = integer(
    limitsInput.catchUpChats,
    25,
    "limits.catchUpChats",
    1,
  );
  if (catchUpChats > 100) {
    throw new Error("limits.catchUpChats must be at most 100");
  }
  const schedulesPerEar = integer(
    limitsInput.schedulesPerEar,
    SCHEDULE_CAPS.perEar,
    "limits.schedulesPerEar",
    1,
  );
  // Unset, the session's cap follows a lowered ear cap rather than refusing the config.
  const schedulesPerSession = integer(
    limitsInput.schedulesPerSession,
    Math.min(SCHEDULE_CAPS.perSession, schedulesPerEar),
    "limits.schedulesPerSession",
    1,
  );
  if (
    schedulesPerSession > SCHEDULE_CAPS.max ||
    schedulesPerEar > SCHEDULE_CAPS.max
  ) {
    throw new Error(
      `limits.schedulesPerSession and limits.schedulesPerEar must be at most ${SCHEDULE_CAPS.max}`,
    );
  }
  if (schedulesPerSession > schedulesPerEar) {
    throw new Error(
      "limits.schedulesPerSession must be at most limits.schedulesPerEar",
    );
  }
  const afterTurnGraceMs = integer(
    limitsInput.afterTurnGraceMs,
    SCHEDULE_CAPS.afterTurnGraceMs,
    "limits.afterTurnGraceMs",
    0,
  );
  if (afterTurnGraceMs > 30_000) {
    throw new Error("limits.afterTurnGraceMs must be at most 30000");
  }
  const principals = snowflakes(candidate.principals, "principals");
  const peerAgents = snowflakes(candidate.peerAgents, "peerAgents");
  // After principals and peerAgents, whose own error names a malformed ID's list first. Like
  // theirs, it doesn't echo the key: one that isn't an ID may be a mangled one.
  if (Object.keys(labels).some((id) => !SNOWFLAKE.test(id))) {
    throw new Error(
      "labels keys must be Discord user IDs: a label names the author with that ID, so any other key labels nobody",
    );
  }
  return {
    botUserId: candidate.botUserId,
    principals,
    peerAgents,
    labels,
    mentionPatterns,
    mentionMatchers,
    ears,
    dmEar: dmOwner,
    defaults,
    botLoop: budget(candidate.botLoop, "botLoop", {
      maxEvents: 20,
      windowMs: 60_000,
      cooldownMs: 60_000,
    }),
    ambientWake: budget(candidate.ambientWake, "ambientWake", {
      maxEvents: 6,
      windowMs: 60_000,
      cooldownMs: 300_000,
    }),
    limits: {
      maxMessageChars: integer(
        limitsInput.maxMessageChars,
        4_000,
        "limits.maxMessageChars",
        1,
      ),
      maxNotificationChars: integer(
        limitsInput.maxNotificationChars,
        6_000,
        "limits.maxNotificationChars",
        500,
      ),
      maxAttachmentBytes: integer(
        limitsInput.maxAttachmentBytes,
        8 * 1024 * 1024,
        "limits.maxAttachmentBytes",
        1,
      ),
      maxSendFileBytes: integer(
        limitsInput.maxSendFileBytes,
        10 * 1024 * 1024,
        "limits.maxSendFileBytes",
        1,
      ),
      maxPendingPerEar: integer(
        limitsInput.maxPendingPerEar,
        500,
        "limits.maxPendingPerEar",
        1,
      ),
      retentionMs: integer(
        limitsInput.retentionMs,
        14 * 24 * 60 * 60 * 1_000,
        "limits.retentionMs",
        1,
      ),
      catchUpMessages,
      catchUpChats,
      schedulesPerSession,
      schedulesPerEar,
      // At least 1: a wake that could never be snoozed would offer, and cap, nothing.
      maxSnoozes: integer(
        limitsInput.maxSnoozes,
        SCHEDULE_CAPS.snoozes,
        "limits.maxSnoozes",
        1,
      ),
      afterTurnGraceMs,
    },
    paused: candidate.paused === true,
    ...canticleField(parseCanticle(candidate.canticle, ears)),
    ...githubField(parseGithub(candidate.github, ears)),
  };
}

/** Schedule caps (#263): defaults that let a seat lay down ~40 wakes in one turn, and a ceiling. */
export const SCHEDULE_CAPS = {
  perSession: 48,
  perEar: 96,
  max: 1_000,
  /** Snoozes per wake (limits.maxSnoozes). */
  snoozes: 5,
  /** A Stop's wait for the pressure hook's continuation (limits.afterTurnGraceMs). */
  afterTurnGraceMs: 2_000,
} as const;

const GITHUB_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;

function parseGithub(
  value: unknown,
  ears: Record<string, EarConfig>,
): GithubConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error("github must be an object");
  }
  refuseUnknownKeys(value, "github", GITHUB_KEYS, {
    pollMs: "github.pollSeconds",
  });
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error("github.enabled must be true or false");
  }
  const apiBase =
    value.apiBase === undefined ? "https://api.github.com" : value.apiBase;
  let origin: URL;
  try {
    origin = new URL(String(apiBase));
  } catch {
    throw new Error("github.apiBase must be an https URL");
  }
  if (origin.protocol !== "https:" || origin.username || origin.password) {
    throw new Error("github.apiBase must be an https URL with no credentials");
  }
  const pollSeconds = integer(value.pollSeconds, 120, "github.pollSeconds", 60);
  const maxRequestsPerHour = integer(
    value.maxRequestsPerHour,
    120,
    "github.maxRequestsPerHour",
    1,
  );
  const repos = nameKeyed<string[]>();
  if (value.repos !== undefined) {
    if (!isObject(value.repos)) {
      throw new Error("github.repos must be an object of ear -> [owner/name]");
    }
    for (const [ear, list] of Object.entries(value.repos)) {
      if (!ears[ear]) {
        throw new Error(`github.repos.${ear}: no such ear`);
      }
      const names = stringArray(list, `github.repos.${ear}`);
      for (const name of names) {
        if (!GITHUB_REPO.test(name)) {
          throw new Error(
            `github.repos.${ear}: ${JSON.stringify(name)} must be owner/name`,
          );
        }
      }
      repos[ear] = names;
    }
  }
  return {
    enabled: value.enabled === true,
    apiBase: String(apiBase).replace(/\/+$/u, ""),
    pollMs: pollSeconds * 1_000,
    maxRequestsPerHour,
    repos,
  };
}

function githubField(github: GithubConfig | undefined): {
  github?: GithubConfig;
} {
  return github ? { github } : {};
}

function canticleField(canticle: CanticleConfig | undefined): {
  canticle?: CanticleConfig;
} {
  return canticle ? { canticle } : {};
}

/** A config file read and parsed as JSON, not yet checked: what `parseConfig` is given. */
export function readConfigDocument(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export function loadConfigFile(path: string): Config {
  return parseConfig(readConfigDocument(path));
}

export interface RuntimeOptions {
  configPath: string;
  databasePath: string;
  /** Where `fetch_attachment` saves files, one subdirectory per ear. */
  attachmentsPath: string;
  socketPath: string;
  gatewayUrl: string;
  apiBase: string;
  dryRun: boolean;
  allowInject: boolean;
}

export function defaultSocketPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.FROND_EAR_SOCKET) {
    return env.FROND_EAR_SOCKET;
  }
  const base = env.XDG_RUNTIME_DIR
    ? join(env.XDG_RUNTIME_DIR, "frond-ear")
    : join(homedir(), ".frond-ear");
  return join(base, "daemon.sock");
}

/**
 * The config path the daemon loads: FROND_EAR_CONFIG, else `frond-ear.json` relative to its
 * working directory. No fallback to ~/.config/frond-ear. `doctor` resolves through this too,
 * so the two cannot drift.
 */
export function daemonConfigPath(env: NodeJS.ProcessEnv): string {
  return env.FROND_EAR_CONFIG ?? "frond-ear.json";
}

export function runtimeOptions(
  env: NodeJS.ProcessEnv,
  flags: { dryRun: boolean },
): RuntimeOptions {
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const dryRun = flags.dryRun || env.FROND_EAR_DRY_RUN === "1";
  return {
    configPath: daemonConfigPath(env),
    databasePath:
      env.FROND_EAR_DATABASE ?? join(stateHome, "frond-ear", "frond-ear.db"),
    attachmentsPath:
      env.FROND_EAR_ATTACHMENTS ?? join(stateHome, "frond-ear", "attachments"),
    socketPath: defaultSocketPath(env),
    gatewayUrl: env.DISCORD_GATEWAY_URL ?? "wss://gateway.discord.gg",
    apiBase: env.DISCORD_API_BASE ?? "https://discord.com/api/v10",
    dryRun,
    allowInject: dryRun || env.FROND_EAR_ALLOW_INJECT === "1",
  };
}

/**
 * The daemon's read-only GitHub token for `wake_on` (#111), from FROND_EAR_GITHUB_TOKEN_FILE
 * only: a file only its owner can read (0600 or tighter). Unset: watches read unauthenticated.
 * The token stays in the daemon; it is never logged, shown in status or passed to a shim.
 */
export function readGithubToken(env: NodeJS.ProcessEnv): string | undefined {
  const file = env.FROND_EAR_GITHUB_TOKEN_FILE;
  if (!file) {
    return undefined;
  }
  const mode = statSync(file).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `FROND_EAR_GITHUB_TOKEN_FILE must be readable by its owner only (mode 0600), not ${mode.toString(8).padStart(4, "0")}`,
    );
  }
  const token = readFileSync(file, "utf8").trim();
  if (!token) {
    throw new Error("FROND_EAR_GITHUB_TOKEN_FILE is empty");
  }
  return token;
}

/** Reads the bot token from DISCORD_BOT_TOKEN_FILE or DISCORD_BOT_TOKEN. */
export function readBotToken(env: NodeJS.ProcessEnv): string {
  const file = env.DISCORD_BOT_TOKEN_FILE;
  const token = file
    ? readFileSync(file, "utf8").trim()
    : (env.DISCORD_BOT_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "set DISCORD_BOT_TOKEN_FILE or DISCORD_BOT_TOKEN (or run with --dry-run)",
    );
  }
  return token;
}
