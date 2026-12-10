// @ts-check
// frond-ear for the GitHub Copilot CLI: the Copilot-side twin of the Claude Code channel
// shim (src/shim.ts). It runs as a Copilot CLI extension, inside the live interactive
// session it joins, and speaks the same ear protocol to the daemon (src/protocol.ts):
//
//   hello → welcome · event → session.send(source "system", mode "enqueue") → offered
//   tool call → call → result
//
// Plain JavaScript with no dependencies: the CLI forks extensions with its own Node and
// resolves only `@github/copilot-sdk`, so nothing here may import frond-ear's TypeScript.
// The tool schemas come from config.json, which `frond-ear copilot-extension` writes from
// the shim's own TOOLS so the two targets can't drift.
//
// Letters (#177 C1): Copilot CLI has no post-compaction hook, so nothing hook-side can
// run `frond-ear release` after a compaction. The extension tails its own session's
// events.jsonl instead, and on a `session.compaction_complete` row asks the daemon for
// the same release a Claude Code SessionStart hook sends; the letters then come back
// through this extension's own push.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const EAR_PROTOCOL_VERSION = 1;
export const EXTENSION_VERSION = "0.1.0";
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const CALL_TIMEOUT_MS = 60_000;
const RELEASE_TIMEOUT_MS = 5_000;
/** One retry of a release that never reached the daemon, this long after it failed (#201). */
const RELEASE_RETRY_MS = 2_000;
const COMPACTION_POLL_MS = 250;
/** How long a session's events.jsonl may take to appear before the watcher gives up. */
const EVENTS_FILE_GRACE_MS = 120_000;
const READ_CHUNK_BYTES = 1024 * 1024;
/** The file's first bytes, kept to tell a file cut and regrown past the offset (#201). */
const HEAD_BYTES = 256;
/** Clock slack when a re-read file's row stamps are compared with the poll before it. */
const STAMP_SKEW_MS = 2_000;
/** A context reading's bounds, as the daemon keeps them (PRESSURE_LIMITS, src/daemon.ts). */
const MAX_TOKENS = 10_000_000;
const MAX_BANDS = 32;
const MAX_BOUNDARY_CHARS = 80;
/** A session id names one directory under session-state: one path segment, nothing else. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * @typedef {{ type: "welcome"; protocol: number; attached: boolean; ear?: string;
 *   generation?: number; instructions: string; error?: string }} Welcome
 * @typedef {{ type: "event"; batchId: number | null; content: string;
 *   meta: Record<string, string> }} EarEvent
 * @typedef {{ type: "result"; id: number; ok: boolean; text: string }} CallResult
 * @typedef {Welcome | EarEvent | CallResult | { type: "detached"; reason: string }} DaemonMessage
 * @typedef {{ name: string; description: string; inputSchema: object }} ToolSpec
 * @typedef {{ textResultForLlm: string; resultType: "failure" | "timeout"; error: string }} ToolFailure
 * @typedef {{ ear: string; tools: ToolSpec[]; socket?: string;
 *   tcp?: { host: string; port: number }; tokenFile?: string; pressureBands?: unknown }} ExtensionConfig
 * @typedef {{ reading: "unknown" | "known"; reason?: string; tokens?: number | null;
 *   band?: number | null; boundary?: string | null; at?: number; source?: string;
 *   live: "session.usage_info" | "not offered" | "off";
 *   lastReport?: { ok: boolean; text: string } }} PressureStatus
 * @typedef {{ status: "off" | "waiting" | "watching" | "stopped"; reason?: string;
 *   releases: number; lastRelease?: { attemptId: string; ok: boolean | null; text: string } }} LettersStatus
 * @typedef {{ sessionId?: string;
 *   send(options: { prompt: string; source?: string; mode?: string }): Promise<unknown>;
 *   log(message: string, options?: { level?: string; ephemeral?: boolean }): Promise<unknown>;
 *   on?: (eventType: string, handler: (event: unknown) => void) => unknown }} Session
 * @typedef {(options: { tools: object[] }) => Promise<Session>} JoinSession
 * @typedef {{ write(data: string): unknown; on(event: string, listener: (...args: any[]) => void): unknown;
 *   once(event: string, listener: (...args: any[]) => void): unknown; setEncoding(enc: string): unknown;
 *   destroy(): unknown }} Duplex
 */

/**
 * Attribute values are daemon-set, but escape them anyway: the element is ours.
 * @param {unknown} value
 */
function attr(value) {
  return String(value)
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

/**
 * The same `<channel>` element Claude Code builds from a channel notification, so the
 * daemon's instructions about its <channel> events hold verbatim.
 * The daemon already neutralises `<channel`/`</channel` inside message text.
 * @param {EarEvent} event
 */
export function renderChannel(event) {
  const attrs = Object.entries(event.meta)
    .filter(([key]) => /^[a-z_][a-z0-9_]*$/u.test(key))
    .map(([key, value]) => ` ${key}="${attr(value)}"`)
    .join("");
  return `<channel source="frond-ear"${attrs}>\n${event.content}\n</channel>`;
}

/**
 * One whole events.jsonl row (or one in-process session event) of this session's own
 * context, or null. A sub-agent's event (`agentId`) is another context, and a replay
 * checkpoint's copy (`checkpoint: true`) is history: neither is this session's news.
 * @param {unknown} row
 * @returns {Record<string, unknown> | null}
 */
function ownEvent(row) {
  if (!isRecord(row) || row.agentId !== undefined || row.checkpoint === true) {
    return null;
  }
  return typeof row.type === "string" ? row : null;
}

/**
 * @param {string} line
 * @returns {Record<string, unknown> | null}
 */
function parseRow(line) {
  try {
    return ownEvent(JSON.parse(line));
  } catch {
    return null;
  }
}

/**
 * The compaction a session event proves, as its `compactionAttemptId`, or null.
 * Copilot CLI doesn't document the file, so only the exact shape seen live counts (#177
 * spike, 1.0.107; C0 and C1, 1.0.122): a `session.compaction_complete` row whose data
 * says `success: true` and `outcome: "applied"` and carries a non-empty attempt id to
 * dedupe on. Anything else is no signal, never "compacted".
 * @param {Record<string, unknown> | null} row
 * @returns {string | null}
 */
function appliedCompaction(row) {
  if (row === null || row.type !== "session.compaction_complete") return null;
  const data = row.data;
  if (!isRecord(data) || data.success !== true || data.outcome !== "applied") {
    return null;
  }
  const attempt = data.compactionAttemptId;
  return typeof attempt === "string" && attempt !== "" && attempt.length <= 256
    ? attempt
    : null;
}

/**
 * The compaction a whole events.jsonl row proves, or null (`appliedCompaction`).
 * @param {string} line
 * @returns {string | null}
 */
export function compactionCompleted(line) {
  return appliedCompaction(parseRow(line));
}

/**
 * @typedef {{ tokens: number | null; at: number; event: string; compaction?: string }} ContextReading
 */

/**
 * The context size a session event says, or null (#177 C3). Copilot persists no
 * per-turn usage to events.jsonl (the SDK marks `session.usage_info` and
 * `assistant.usage` ephemeral), so three event types count, each by its `data` key:
 * - `session.usage_info` `currentTokens`: in process only, the live gauge;
 * - `session.compaction_start` `currentTokens`: the size the compaction starts from;
 * - an applied `session.compaction_complete` (`appliedCompaction`) `postCompactionTokens`:
 *   the size after it, and the new boundary; with no readable size it is still the
 *   boundary, with tokens null ("compacted, no reading since").
 * The time is the event's own `timestamp`. A field out of shape, or no readable time,
 * is no reading: unknown stays unknown, never 0.
 * @param {Record<string, unknown> | null} row
 * @returns {ContextReading | null}
 */
export function contextReading(row) {
  if (row === null || typeof row.timestamp !== "string") return null;
  const at = Date.parse(row.timestamp);
  if (!Number.isFinite(at)) return null;
  const type = /** @type {string} */ (row.type);
  const data = isRecord(row.data) ? row.data : undefined;
  if (data === undefined) return null;
  if (type === "session.usage_info" || type === "session.compaction_start") {
    return tokenCount(data.currentTokens)
      ? { tokens: /** @type {number} */ (data.currentTokens), at, event: type }
      : null;
  }
  const attempt = appliedCompaction(row);
  if (attempt === null) return null;
  return {
    tokens: tokenCount(data.postCompactionTokens)
      ? /** @type {number} */ (data.postCompactionTokens)
      : null,
    at,
    event: type,
    compaction: attempt,
  };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function tokenCount(value) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_TOKENS
  );
}

/**
 * The bands config.json carries (the Claude hook's DEFAULT_BANDS, written by the
 * installer), or null when they are missing or out of shape.
 * @param {unknown} value
 * @returns {number[] | null}
 */
function bandsFrom(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BANDS) {
    return null;
  }
  for (let i = 0; i < value.length; i++) {
    if (!tokenCount(value[i]) || (i > 0 && value[i] <= value[i - 1])) {
      return null;
    }
  }
  return /** @type {number[]} */ (value);
}

/**
 * The highest band index `tokens` has reached, -1 for under the first (as
 * `reachedBand`, src/pressure.ts).
 * @param {number} tokens
 * @param {readonly number[]} bands
 */
function reachedBand(tokens, bands) {
  let reached = -1;
  for (let i = 0; i < bands.length; i++) {
    if (tokens >= /** @type {number} */ (bands[i])) reached = i;
  }
  return reached;
}

/**
 * A compaction attempt id as a pressure boundary, which the daemon caps at 80 chars.
 * @param {string} attempt
 */
function boundaryOf(attempt) {
  return attempt.length <= MAX_BOUNDARY_CHARS
    ? attempt
    : `sha256:${createHash("sha256").update(attempt).digest("hex").slice(0, 16)}`;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a row's own stamp is at or after `floor`, allowing `STAMP_SKEW_MS` of clock
 * slack. A row without a readable stamp is not.
 * @param {unknown} row
 * @param {number} floor
 */
function stampedSince(row, floor) {
  if (!isRecord(row) || typeof row.timestamp !== "string") return false;
  const at = Date.parse(row.timestamp);
  return Number.isFinite(at) && at >= floor - STAMP_SKEW_MS;
}

/**
 * Tail one session's events.jsonl from its end, calling `onCompacted` with the attempt
 * id of each compaction a new row proves (`compactionCompleted`). Rows already in the
 * file at the first read are history (a resumed session's old compactions): read once for
 * their attempt ids only, and an id seen once is never passed on again, whatever file it
 * turns up in later (🌻 on #217).
 * Fails closed: a file that can't be read stops the watcher with the reason (a missing
 * one is waited for up to `graceMs` first, since Copilot creates it at session start),
 * and a symlink is refused (O_NOFOLLOW). A file replaced (a new inode), cut shorter, or
 * cut and regrown past the offset (its first bytes changed) is read again from its start
 * (#201), so a compaction written there is caught at this poll, not the next compaction.
 * In a re-read file only a compaction row stamped since the poll before it counts: an
 * older one is history the new file carried over, and releasing for it would hand letters
 * back before the compaction they were left for. A row with no readable stamp is not
 * counted there (a delay, never an early release).
 * Each whole row's context reading, if any (`contextReading`), goes to `onReading`,
 * after `onCompacted` for the same row.
 * @param {{ file: string; onCompacted: (attemptId: string) => void;
 *   onReading?: (reading: ContextReading) => void;
 *   onStop: (reason: string) => void; onWatching: () => void;
 *   pollMs?: number; graceMs?: number }} options
 * @returns {{ stop(): void }}
 */
export function watchCompactions(options) {
  const pollMs = options.pollMs ?? COMPACTION_POLL_MS;
  const graceMs = options.graceMs ?? EVENTS_FILE_GRACE_MS;
  const startedAt = Date.now();
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let offset = -1;
  /** @type {number | bigint | undefined} */
  let inode;
  let head = Buffer.alloc(0);
  // When the last poll that found the file unchanged began, and, while a re-read file is
  // being caught up, the stamp its rows must reach to count (#201).
  let lastPollAt = Date.now();
  /** @type {number | null} */
  let floor = null;

  /**
   * @param {import("node:fs/promises").FileHandle} handle
   * @param {number} length
   */
  const readHead = async (handle, length) => {
    const bytes = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(bytes, got, length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return bytes.subarray(0, got);
  };
  let decoder = new StringDecoder("utf8");
  let buffer = "";
  // Inside an over-long row: drop text until its newline, then read rows again.
  let skipping = false;
  // Every compaction attempt id seen in this file or any file before it, history included.
  /** @type {Set<string>} */
  const known = new Set();
  // While reading the file's first-sight rows: ids are noted, nothing is passed on.
  let history = false;

  /** @param {string} reason */
  const fail = (reason) => {
    if (stopped) return;
    stopped = true;
    options.onStop(reason);
  };

  /** @param {string} text */
  const feed = (text) => {
    buffer += text;
    let nl;
    while (!stopped && (nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      const row = parseRow(line);
      const attempt = appliedCompaction(row);
      // A compaction seen before, in this file or an earlier one, is a replay.
      const replayed = attempt !== null && known.has(attempt);
      if (attempt !== null && !replayed) {
        known.add(attempt);
        if (!history && (floor === null || stampedSince(row, floor))) {
          options.onCompacted(attempt);
        }
      }
      // History, a replayed compaction, and a re-read file's rows from before the floor
      // carry no reading either: an old boundary would stand in for one a fresh attach
      // left unknown (🕯 and 🌻 on #217).
      if (
        history ||
        replayed ||
        (floor !== null && !stampedSince(row, floor))
      ) {
        continue;
      }
      const reading = contextReading(row);
      if (reading !== null && !stopped) options.onReading?.(reading);
    }
    if (buffer.length > MAX_LINE_CHARS) {
      buffer = "";
      skipping = true;
    }
  };

  /**
   * Feed the file from `offset` up to `size`.
   * @param {import("node:fs/promises").FileHandle} handle
   * @param {number} size
   */
  const readTo = async (handle, size) => {
    const bytes = Buffer.alloc(READ_CHUNK_BYTES);
    while (!stopped && offset < size) {
      const length = Math.min(READ_CHUNK_BYTES, size - offset);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      if (bytesRead === 0) break;
      const chunk = bytes.subarray(0, bytesRead);
      // The saved prefix is built from the bytes consumed, never read back later: a
      // rewrite between the read and a re-read would pair its prefix with this offset
      // and hide what it wrote before it (🌻 on #217).
      if (offset < HEAD_BYTES) {
        head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES - offset)]);
      }
      offset += bytesRead;
      feed(decoder.write(chunk));
    }
  };

  const poll = async () => {
    const pollAt = Date.now();
    /** @type {import("node:fs/promises").FileHandle | undefined} */
    let handle;
    try {
      handle = await openFile(
        options.file,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      const stat = await handle.stat();
      if (!stat.isFile()) {
        fail("events.jsonl is not a regular file");
        return;
      }
      if (offset < 0) {
        // First sight: what is there is history, read only for its attempt ids. A row
        // still being written at the end is finished, and read as new, at the next poll.
        inode = stat.ino;
        offset = 0;
        history = true;
        try {
          await readTo(handle, stat.size);
        } finally {
          history = false;
        }
        lastPollAt = pollAt;
        if (!stopped) options.onWatching();
        return;
      }
      let restart = stat.ino !== inode || stat.size < offset;
      if (!restart && head.length > 0) {
        const now = await readHead(handle, head.length);
        restart = !now.equals(head);
      }
      if (restart) {
        // Replaced, cut, or cut and regrown: read it all, counting only rows stamped since
        // the last poll that saw the old file.
        floor = lastPollAt;
        inode = stat.ino;
        offset = 0;
        head = Buffer.alloc(0);
        decoder = new StringDecoder("utf8");
        buffer = "";
        skipping = false;
      }
      await readTo(handle, stat.size);
      // Caught up with a re-read file, on a row boundary: later rows are ordinary appends
      // again. Half a row still buffered (or an over-long one being skipped) keeps the
      // floor, or its rest would complete an old row with nothing to judge it (🕯 on #217).
      if (floor !== null && offset >= stat.size && buffer === "" && !skipping) {
        floor = null;
      }
      lastPollAt = pollAt;
    } catch (error) {
      const code = /** @type {{ code?: unknown }} */ (error).code;
      if (code === "ENOENT" && offset < 0 && Date.now() - startedAt < graceMs) {
        return; // not created yet: look again
      }
      fail(
        `cannot read events.jsonl (${typeof code === "string" ? code : error instanceof Error ? error.message : String(error)})`,
      );
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  const loop = async () => {
    if (stopped) return;
    await poll();
    if (!stopped) timer = setTimeout(loop, pollMs);
  };
  void loop();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Join the foreground Copilot session and attach it to a frond-ear ear.
 * @param {JoinSession} joinSession
 * @param {ExtensionConfig} config
 * @param {{ connect?: () => Duplex; readToken?: (path: string) => string; reconnectMs?: number;
 *   copilotHome?: string; compactionPollMs?: number; releaseRetryMs?: number }} [deps]
 */
export async function start(joinSession, config, deps = {}) {
  const reconnectMs = deps.reconnectMs ?? 2_000;
  const connectDaemon =
    deps.connect ??
    (() =>
      /** @type {Duplex} */ (
        config.tcp
          ? netConnect(config.tcp.port, config.tcp.host)
          : netConnect(/** @type {string} */ (config.socket))
      ));

  /** @type {Map<number, (result: { ok: boolean; text: string }) => void>} */
  const calls = new Map();
  let nextCallId = 1;
  /** @type {Duplex | undefined} */
  let socket;
  let connected = false;
  let closed = false;
  /** @type {string | undefined} */
  let instructions;
  // Each welcome is a fresh attach with its own instructions (a daemon restart or config
  // change can rewrite them), so the preamble is owed once per welcome, not once per
  // extension lifetime. `welcomes` counts them; `preambleFor` is the one last prefixed.
  let welcomes = 0;
  let preambleFor = 0;
  /** @type {Promise<void>} */
  let delivering = Promise.resolve();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let reconnectTimer;
  const state = { attached: false, generation: 0, delivered: 0, failed: 0 };
  /** @type {LettersStatus} */
  let letters = { status: "off", releases: 0 };
  /** @type {{ stop(): void } | undefined} */
  let watcher;
  /**
   * Attempt ids already handled, kept for the extension's lifetime: a compaction is
   * released at most once, whatever replays. A session makes few, so it isn't capped.
   * @type {Set<string>}
   */
  const released = new Set();

  /** @param {object} message */
  const send = (message) => {
    if (socket && connected) socket.write(`${JSON.stringify(message)}\n`);
  };

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} args
   * @returns {Promise<{ ok: boolean; text: string; timedOut?: boolean }>}
   */
  const call = (tool, args) => {
    if (!socket || !connected) {
      return Promise.resolve({
        ok: false,
        text: "frond-ear daemon is not reachable; is `frond-ear daemon` running?",
      });
    }
    const id = nextCallId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        calls.delete(id);
        resolve({
          ok: false,
          text: `frond-ear: ${tool} timed out`,
          timedOut: true,
        });
      }, CALL_TIMEOUT_MS);
      calls.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      send({ type: "call", id, tool, args });
    });
  };

  const tools = config.tools.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.inputSchema,
    // Success is the plain text; a failure is the SDK's ToolResultObject, so the session
    // sees a failed call rather than a success whose text happens to start with "error".
    /**
     * @param {Record<string, unknown> | undefined} args
     * @returns {Promise<string | ToolFailure>}
     */
    handler: async (args) => {
      const result = await call(spec.name, args ?? {});
      if (result.ok && spec.name === "ear_status")
        return withLetters(result.text);
      if (result.ok) return result.text;
      return {
        textResultForLlm: `error: ${result.text}`,
        resultType: result.timedOut ? "timeout" : "failure",
        error: result.text,
      };
    },
  }));

  const session = await joinSession({ tools });

  /**
   * ear_status's view, plus this extension's own letters watcher: only the session sees
   * why letters would not come back after a compaction here.
   * @param {string} text
   */
  function withLetters(text) {
    try {
      const view = JSON.parse(text);
      if (isRecord(view)) {
        return JSON.stringify(
          {
            ...view,
            copilotLetters: { ...letters },
            copilotPressure: pressureStatus(),
          },
          null,
          2,
        );
      }
    } catch {
      // not JSON: say it on a line of its own
    }
    return `${text}\ncopilotLetters: ${JSON.stringify(letters)}\ncopilotPressure: ${JSON.stringify(pressureStatus())}`;
  }

  /**
   * One request as a CLI client on its own connection, as `frond-ear release` sends it
   * from a Claude Code SessionStart hook: the daemon's own release path, unchanged.
   * `allowed` is asked again just before the request is written: a holder state lost
   * while the connection opened sends nothing.
   * @param {Record<string, unknown>} message
   * @param {() => string | null} allowed why not, or null to go ahead
   * @returns {Promise<{ ok: boolean; text: string; unsent?: boolean }>} `unsent` when
   *   the request itself was never written, so the daemon cannot have acted on it
   */
  const cliRequest = (message, allowed) =>
    new Promise((resolve) => {
      /** @type {Duplex} */
      let s;
      try {
        s = connectDaemon();
      } catch (error) {
        resolve({
          ok: false,
          text: error instanceof Error ? error.message : String(error),
          unsent: true,
        });
        return;
      }
      let buffer = "";
      let done = false;
      // Whether the request itself went out: a failure before it never reached the daemon.
      let sent = false;
      /** @param {{ ok: boolean; text: string; unsent?: boolean }} result */
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.destroy();
        resolve(result);
      };
      const timer = setTimeout(
        () =>
          finish({
            ok: false,
            text: "the daemon did not answer",
            unsent: !sent,
          }),
        RELEASE_TIMEOUT_MS,
      );
      s.setEncoding("utf8");
      s.once("connect", () => {
        let token;
        try {
          token =
            config.tokenFile && deps.readToken
              ? deps.readToken(config.tokenFile)
              : undefined;
        } catch {
          finish({ ok: false, text: "could not read the daemon token file" });
          return;
        }
        s.write(
          `${JSON.stringify({ type: "hello", role: "cli", protocol: EAR_PROTOCOL_VERSION, ...(token ? { token } : {}) })}\n`,
        );
      });
      s.on("data", (/** @type {string} */ chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim() === "") continue;
          /** @type {unknown} */
          let reply;
          try {
            reply = JSON.parse(line);
          } catch {
            finish({ ok: false, text: "the daemon sent a malformed line" });
            return;
          }
          if (!isRecord(reply)) continue;
          if (reply.type === "welcome") {
            if (typeof reply.error === "string") {
              finish({ ok: false, text: reply.error });
              return;
            }
            const refused = allowed();
            if (refused !== null) {
              finish({ ok: false, text: refused });
              return;
            }
            sent = true;
            s.write(`${JSON.stringify({ ...message, id: 1 })}\n`);
          } else if (reply.type === "result") {
            finish({ ok: reply.ok === true, text: String(reply.text ?? "") });
            return;
          }
        }
      });
      s.on("error", (/** @type {Error} */ error) =>
        finish({ ok: false, text: error.message, unsent: !sent }),
      );
      s.once("close", () =>
        finish({
          ok: false,
          text: "daemon closed the connection",
          unsent: !sent,
        }),
      );
    });

  /**
   * @param {string} attemptId
   * @param {{ stop(): void }} from the watcher that read the row
   */
  const releaseLetters = async (attemptId, from) => {
    if (released.has(attemptId)) return;
    released.add(attemptId);
    // Fails closed at send time too: only while this watcher still runs, which it does
    // only while this session holds the ear on a live connection (🌊 on #199).
    const allowed = () =>
      closed || watcher !== from || !state.attached || !connected
        ? "this session no longer holds the ear (not attached on a live daemon connection); nothing sent"
        : null;
    const refused = allowed();
    if (refused === null) {
      // Recorded before the request goes out: the daemon pushes the letters before it
      // answers, so ear_status says "requested" rather than nothing in between.
      letters = {
        ...letters,
        lastRelease: {
          attemptId,
          ok: null,
          text: "release requested; the daemon has not answered yet",
        },
      };
    }
    const request = () =>
      cliRequest(
        {
          type: "release",
          ear: config.ear,
          source: "compact",
          sessionId: session.sessionId,
        },
        allowed,
      );
    let result =
      refused !== null ? { ok: false, text: refused } : await request();
    // One retry, only when the release never reached the daemon (it can't have released
    // anything, so a retry can't release twice), and only while this session still may
    // (#201). A refusal or an answer the daemon gave is final.
    if (!result.ok && refused === null && result.unsent === true) {
      await new Promise((resolve) =>
        setTimeout(resolve, deps.releaseRetryMs ?? RELEASE_RETRY_MS),
      );
      const still = allowed();
      result = still !== null ? { ok: false, text: still } : await request();
    }
    letters = {
      ...letters,
      releases: letters.releases + (result.ok ? 1 : 0),
      lastRelease: { attemptId, ok: result.ok, text: result.text },
    };
    await log(
      `${result.ok ? "" : "letters not released after compaction: "}${result.text}`,
      result.ok ? "info" : "warning",
    );
  };

  // ---- context pressure (#177 C3) ------------------------------------------------
  // Reported through the same `pressure` report the Claude hook sends (a CLI client,
  // src/daemon.ts pressureRequest), so ear_status.pressure reads it unchanged. Readings
  // come from this session's events.jsonl and, when the session offers `on`, from its
  // in-process `session.usage_info`; only while this session holds the ear.
  const bands = bandsFrom(config.pressureBands);
  /** @type {(ContextReading & { source: string }) | undefined} */
  let reading;
  /** @type {string | null} */
  let boundary = null;
  /** @type {number | undefined} */
  let boundaryAt;
  let compactedAt = -Infinity;
  let pressureOn = false;
  /** @type {object | undefined} */
  let subscription;
  /** @type {(() => void) | undefined} */
  let unsubscribe;
  /** @type {PressureStatus["live"]} */
  let live = "off";
  /** @type {{ ok: boolean; text: string } | undefined} */
  let lastReport;
  let pressureSending = false;
  let pressureOwed = false;
  /** @type {string | undefined} */
  let reportedKey;

  /** @param {number | null} tokens */
  const bandOf = (tokens) => {
    if (tokens === null || bands === null) return null;
    const reached = reachedBand(tokens, bands);
    return reached >= 0 ? reached : null;
  };

  /** @returns {PressureStatus} */
  function pressureStatus() {
    const base = {
      live,
      ...(lastReport ? { lastReport: { ...lastReport } } : {}),
    };
    if (bands === null) {
      return {
        reading: "unknown",
        reason:
          "config.json carries no pressureBands; re-run frond-ear copilot-extension",
        ...base,
      };
    }
    if (reading === undefined) return { reading: "unknown", ...base };
    return {
      reading: "known",
      tokens: reading.tokens,
      band: bandOf(reading.tokens),
      boundary,
      at: reading.at,
      source: reading.source,
      ...base,
    };
  }

  /**
   * Keep a reading if it is the newest, and report it. Readings older than the last
   * compaction are discarded; a compaction sets the boundary and the size after it.
   * @param {ContextReading} next
   * @param {string} source
   */
  const takeReading = (next, source) => {
    if (!pressureOn || next.at < compactedAt) return;
    if (next.compaction !== undefined) {
      compactedAt = next.at;
      boundary = boundaryOf(next.compaction);
      boundaryAt = next.at;
      // A newer live reading already taken stays: it is after the compaction too.
      if (reading === undefined || next.at >= reading.at) {
        reading = { ...next, source };
      }
    } else if (reading !== undefined && next.at < reading.at) {
      return;
    } else {
      reading = { ...next, source };
    }
    reportPressure();
  };

  /** One report in flight at a time; the newest reading goes next, once. */
  const reportPressure = () => {
    pressureOwed = true;
    if (!pressureSending) void flushPressure();
  };

  const flushPressure = async () => {
    pressureSending = true;
    try {
      while (pressureOwed) {
        pressureOwed = false;
        if (reading === undefined || bands === null) break;
        if (typeof session.sessionId !== "string" || !session.sessionId) break;
        const report = {
          type: "pressure",
          ear: config.ear,
          sessionId: session.sessionId,
          tokens: reading.tokens,
          band: bandOf(reading.tokens),
          boundary,
          ...(boundaryAt !== undefined ? { boundaryAt } : {}),
          at: reading.at,
          event: reading.event,
        };
        const key = JSON.stringify(report);
        if (key === reportedKey) continue;
        // Only while this session holds the ear on a live connection, checked again
        // just before the report is written.
        const allowed = () =>
          closed || !pressureOn || !state.attached || !connected
            ? "this session no longer holds the ear; pressure not reported"
            : null;
        const refused = allowed();
        const result =
          refused !== null
            ? { ok: false, text: refused }
            : await cliRequest(report, allowed);
        lastReport = { ok: result.ok, text: result.text };
        if (result.ok) reportedKey = key;
      }
    } finally {
      pressureSending = false;
    }
  };

  /** Start reading pressure for a fresh attach. */
  const watchPressure = () => {
    if (pressureOn || closed) return;
    pressureOn = true;
    reportedKey = undefined;
    // The boundary starts unknown on every fresh attach: the reader starts at the file's
    // end, so a compaction while it was stopped is never seen, and fresh tokens must not
    // pair with the boundary before it (🌿 on #200). The next compaction row sets it.
    boundary = null;
    boundaryAt = undefined;
    live = "not offered";
    if (typeof session.on === "function") {
      const mine = {};
      subscription = mine;
      try {
        const off = session.on("session.usage_info", (event) => {
          if (subscription !== mine) return;
          const next = contextReading(ownEvent(event));
          if (next !== null) takeReading(next, "session.usage_info");
        });
        if (typeof off === "function") unsubscribe = () => void off();
        live = "session.usage_info";
      } catch {
        subscription = undefined;
      }
    }
  };

  /**
   * Stop on any loss of the holder state, and forget the size: a compaction missed
   * meanwhile could have made it wrong. The boundary goes at the next fresh attach.
   */
  const unwatchPressure = () => {
    pressureOn = false;
    subscription = undefined;
    try {
      unsubscribe?.();
    } catch {
      // the session is gone already
    }
    unsubscribe = undefined;
    live = "off";
    reading = undefined;
  };

  /** Watch this session's events.jsonl while it holds the ear (#177 C1). */
  const watchLetters = () => {
    watchPressure();
    if (watcher || closed) return;
    const sessionId = session.sessionId;
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
      letters = {
        ...letters,
        status: "off",
        reason:
          "Copilot gave no session id that names one session-state directory, so no compaction can be seen",
      };
      return;
    }
    // Where Copilot CLI keeps session-state: the extension runs in its environment.
    const home =
      deps.copilotHome ||
      process.env.COPILOT_HOME ||
      join(homedir(), ".copilot");
    letters = {
      ...letters,
      status: "waiting",
      reason: "waiting for this session's events.jsonl",
    };
    const current = watchCompactions({
      file: join(home, "session-state", sessionId, "events.jsonl"),
      ...(deps.compactionPollMs ? { pollMs: deps.compactionPollMs } : {}),
      onWatching: () => {
        if (watcher !== current) return;
        const { reason: _reason, ...rest } = letters;
        letters = { ...rest, status: "watching" };
      },
      onCompacted: (attemptId) => {
        if (watcher !== current) return;
        void releaseLetters(attemptId, current);
      },
      onReading: (reading) => {
        if (watcher !== current) return;
        takeReading(reading, "events.jsonl");
      },
      onStop: (reason) => {
        if (watcher !== current) return;
        watcher = undefined;
        letters = { ...letters, status: "stopped", reason };
        void log(
          `letters will not come back after a compaction: ${reason}`,
          "warning",
        );
      },
    });
    watcher = current;
  };

  /** @param {string} reason */
  const unwatchLetters = (reason) => {
    unwatchPressure();
    watcher?.stop();
    watcher = undefined;
    // "off" (no usable session id) says more than any later stop could.
    if (letters.status !== "off") {
      letters = { ...letters, status: "stopped", reason };
    }
  };

  /** @param {string} message @param {string} [level] */
  const log = (message, level = "info") =>
    session.log(`frond-ear: ${message}`, { level }).catch(() => undefined);

  /**
   * Events are delivered one at a time, in order. `offered` is sent only once the
   * session accepted the message: the batch of an event the session never took stays
   * unconfirmed, and the daemon gives it back when this session lets go of the ear and
   * pushes it again as attention then allows, all but what `inbox` read or an overflow
   * dropped meanwhile (#196).
   * @param {EarEvent} event
   */
  const deliver = (event) => {
    // The attach an event belongs to is the one it arrived on, not the one current when
    // its turn in the queue comes: a reconnect while a send is pending must not hand the
    // old attach's queued events the new instructions, nor offer them on the new socket.
    const owed = welcomes;
    const owedInstructions = instructions;
    const via = socket;
    delivering = delivering.then(async () => {
      const preamble =
        preambleFor < owed && owedInstructions ? `${owedInstructions}\n\n` : "";
      try {
        await session.send({
          prompt: `${preamble}${renderChannel(event)}`,
          source: "system",
          mode: "enqueue",
        });
        if (preamble !== "") preambleFor = owed;
        state.delivered += 1;
        if (event.batchId !== null && socket === via)
          send({ type: "offered", batchId: event.batchId });
      } catch (error) {
        state.failed += 1;
        await log(
          `could not deliver batch ${event.batchId ?? "-"}: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    });
  };

  /** @param {DaemonMessage} message */
  const handle = (message) => {
    switch (message.type) {
      case "welcome":
        // Only a fresh attached welcome for this ear watches; any other welcome, a
        // refused one included, stops the watcher (🌊 on #199).
        if (message.error) {
          state.attached = false;
          unwatchLetters("the daemon refused this session's attach");
          void log(message.error, "error");
          return;
        }
        instructions = message.instructions;
        welcomes += 1;
        state.attached = message.attached;
        state.generation = message.generation ?? 0;
        if (
          message.attached &&
          (message.ear === undefined || message.ear === config.ear)
        ) {
          watchLetters();
        } else {
          unwatchLetters("the daemon did not attach this session to its ear");
        }
        return;
      case "event":
        deliver(message);
        return;
      case "result":
        calls.get(message.id)?.({ ok: message.ok, text: message.text });
        calls.delete(message.id);
        return;
      case "detached":
        state.attached = false;
        // Another session's ear now: a release naming this one would only cast doubt on it.
        unwatchLetters(
          `this session no longer holds the ear (${message.reason})`,
        );
        deliver({
          type: "event",
          batchId: null,
          content: `frond-ear: this session no longer receives Discord events for its ear (${message.reason}): another session holds it now, or the config dropped it. reply still posts as the bot, but ack and inbox mark nothing and set_attention refuses. Stop replying until you know who holds the ear (ear_status shows who holds it now: sessionId, shimPid).`,
          meta: { kind: "detached", reason: message.reason },
        });
        return;
      default:
        return;
    }
  };

  const open = () => {
    if (closed) return;
    const s = connectDaemon();
    socket = s;
    let buffer = "";
    s.setEncoding("utf8");
    s.once("connect", () => {
      connected = true;
      const token =
        config.tokenFile && deps.readToken
          ? deps.readToken(config.tokenFile)
          : undefined;
      send({
        type: "hello",
        role: "shim",
        protocol: EAR_PROTOCOL_VERSION,
        ear: config.ear,
        pid: process.pid,
        client: {
          name: "frond-ear-copilot-extension",
          version: EXTENSION_VERSION,
        },
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        ...(token ? { token } : {}),
      });
    });
    s.on("data", (/** @type {string} */ chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_CHARS && !buffer.includes("\n")) {
        s.destroy();
        return;
      }
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() === "") continue;
        try {
          handle(JSON.parse(line));
        } catch {
          s.destroy(); // malformed: drop the connection, never half-parse
          return;
        }
      }
    });
    s.on("error", () => undefined);
    s.once("close", () => {
      if (socket !== s) return;
      const was = connected;
      connected = false;
      socket = undefined;
      state.attached = false;
      // Without the connection the extension can't know its session still holds the ear:
      // stop watching until a fresh attached welcome (🌊 on #199).
      unwatchLetters(
        "lost the daemon connection; watching again after a fresh attach",
      );
      for (const resolve of calls.values()) {
        resolve({ ok: false, text: "frond-ear daemon connection lost" });
      }
      calls.clear();
      if (was) void log("daemon connection lost; reconnecting", "warning");
      if (!closed) reconnectTimer = setTimeout(open, reconnectMs);
    });
  };

  open();

  return {
    status: () => ({
      ...state,
      connected,
      preambleSent: welcomes > 0 && preambleFor === welcomes,
      letters: { ...letters },
      pressure: pressureStatus(),
    }),
    stop: () => {
      closed = true;
      unwatchLetters("the extension stopped");
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.destroy();
    },
    /** Resolves once every event received so far has been handed to the session. */
    settled: () => delivering,
  };
}
