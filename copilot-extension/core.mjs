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
const COMPACTION_POLL_MS = 250;
/** How long a session's events.jsonl may take to appear before the watcher gives up. */
const EVENTS_FILE_GRACE_MS = 120_000;
const READ_CHUNK_BYTES = 1024 * 1024;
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
 *   tcp?: { host: string; port: number }; tokenFile?: string }} ExtensionConfig
 * @typedef {{ status: "off" | "waiting" | "watching" | "stopped"; reason?: string;
 *   releases: number; lastRelease?: { attemptId: string; ok: boolean | null; text: string } }} LettersStatus
 * @typedef {{ sessionId?: string;
 *   send(options: { prompt: string; source?: string; mode?: string }): Promise<unknown>;
 *   log(message: string, options?: { level?: string; ephemeral?: boolean }): Promise<unknown> }} Session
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
 * The compaction a whole events.jsonl row proves, as its `compactionAttemptId`, or null.
 * Copilot CLI doesn't document the file, so only the exact shape seen live counts (#177
 * spike, 1.0.107; C0, 1.0.122): a `session.compaction_complete` row whose data says
 * `success: true` and `outcome: "applied"` and carries a non-empty attempt id to dedupe
 * on. Anything else, a row that doesn't parse included, is no signal, never "compacted".
 * @param {string} line
 * @returns {string | null}
 */
export function compactionCompleted(line) {
  /** @type {unknown} */
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(row) || row.type !== "session.compaction_complete") return null;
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
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Tail one session's events.jsonl from its end, calling `onCompacted` with the attempt
 * id of each compaction a new row proves (`compactionCompleted`). Rows already in the
 * file at the first read are history (a resumed session's old compactions), never read.
 * Fails closed: a file that can't be read stops the watcher with the reason (a missing
 * one is waited for up to `graceMs` first, since Copilot creates it at session start); a
 * file replaced or cut shorter is tailed again from its new end, so its rows are missed
 * rather than read twice.
 * @param {{ file: string; onCompacted: (attemptId: string) => void;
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
  let decoder = new StringDecoder("utf8");
  let buffer = "";
  // Inside an over-long row: drop text until its newline, then read rows again.
  let skipping = false;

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
      const attempt = compactionCompleted(line);
      if (attempt !== null) options.onCompacted(attempt);
    }
    if (buffer.length > MAX_LINE_CHARS) {
      buffer = "";
      skipping = true;
    }
  };

  const poll = async () => {
    /** @type {import("node:fs/promises").FileHandle | undefined} */
    let handle;
    try {
      handle = await openFile(options.file, "r");
      const stat = await handle.stat();
      if (!stat.isFile()) {
        fail("events.jsonl is not a regular file");
        return;
      }
      if (offset < 0 || stat.ino !== inode || stat.size < offset) {
        // First sight, or the file was replaced or cut: start again from its end.
        const first = offset < 0;
        inode = stat.ino;
        offset = stat.size;
        decoder = new StringDecoder("utf8");
        buffer = "";
        skipping = false;
        if (first) options.onWatching();
        return;
      }
      const bytes = Buffer.alloc(READ_CHUNK_BYTES);
      while (!stopped && offset < stat.size) {
        const length = Math.min(READ_CHUNK_BYTES, stat.size - offset);
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        feed(decoder.write(bytes.subarray(0, bytesRead)));
      }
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
 *   copilotHome?: string; compactionPollMs?: number }} [deps]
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
          { ...view, copilotLetters: { ...letters } },
          null,
          2,
        );
      }
    } catch {
      // not JSON: say it on a line of its own
    }
    return `${text}\ncopilotLetters: ${JSON.stringify(letters)}`;
  }

  /**
   * One request as a CLI client on its own connection, as `frond-ear release` sends it
   * from a Claude Code SessionStart hook: the daemon's own release path, unchanged.
   * `allowed` is asked again just before the request is written: a holder state lost
   * while the connection opened sends nothing.
   * @param {Record<string, unknown>} message
   * @param {() => string | null} allowed why not, or null to go ahead
   * @returns {Promise<{ ok: boolean; text: string }>}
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
        });
        return;
      }
      let buffer = "";
      let done = false;
      /** @param {{ ok: boolean; text: string }} result */
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.destroy();
        resolve(result);
      };
      const timer = setTimeout(
        () => finish({ ok: false, text: "the daemon did not answer" }),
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
            s.write(`${JSON.stringify({ ...message, id: 1 })}\n`);
          } else if (reply.type === "result") {
            finish({ ok: reply.ok === true, text: String(reply.text ?? "") });
            return;
          }
        }
      });
      s.on("error", (/** @type {Error} */ error) =>
        finish({ ok: false, text: error.message }),
      );
      s.once("close", () =>
        finish({ ok: false, text: "daemon closed the connection" }),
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
    const result =
      refused !== null
        ? { ok: false, text: refused }
        : await cliRequest(
            {
              type: "release",
              ear: config.ear,
              source: "compact",
              sessionId: session.sessionId,
            },
            allowed,
          );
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

  /** Watch this session's events.jsonl while it holds the ear (#177 C1). */
  const watchLetters = () => {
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
