// A CLI-side client of the daemon: one request/response exchange over the
// unix socket (or TCP with the shared token). Shared by `status`, `inject`,
// `send` and `doctor`.
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";

import { defaultSocketPath } from "./config.ts";
import type { DaemonMessage } from "./protocol.ts";
import { EAR_PROTOCOL_VERSION, LineConnection } from "./protocol.ts";
import type { DiscordMessage } from "./types.ts";

export function tcpTarget(
  env: NodeJS.ProcessEnv,
): { host: string; port: number } | undefined {
  const value = env.FROND_EAR_TCP;
  if (!value) {
    return undefined;
  }
  const index = value.lastIndexOf(":");
  const port = Number(value.slice(index + 1));
  if (index <= 0 || !Number.isInteger(port)) {
    throw new Error("FROND_EAR_TCP must be host:port");
  }
  return { host: value.slice(0, index), port };
}

export function tcpToken(env: NodeJS.ProcessEnv): string | undefined {
  return env.FROND_EAR_TOKEN_FILE
    ? readFileSync(env.FROND_EAR_TOKEN_FILE, "utf8").trim()
    : undefined;
}

export function connectToDaemon(env: NodeJS.ProcessEnv): () => Socket {
  const tcp = tcpTarget(env);
  return tcp
    ? () => connect(tcp.port, tcp.host)
    : () => connect(defaultSocketPath(env));
}

export type CliRequest =
  | { type: "status"; ear?: string }
  | { type: "coverage_export"; ear: string; subject?: string; cursor?: string }
  | { type: "coverage_signals"; ear: string; subject: string; after?: string }
  | { type: "inject"; message: DiscordMessage }
  | { type: "call"; tool: string; args: Record<string, unknown> }
  | { type: "release"; ear: string; source?: string; sessionId?: string }
  | {
      type: "precompact";
      ear: string;
      sessionId?: string;
      trigger?: string;
      tokens?: number;
      ceiling?: number;
    }
  | {
      type: "compact_seam";
      ear: string;
      sessionId?: string;
      event?: string;
      /** The hook's CLAUDE_PID, as on a release (#111). */
      hostPid?: number;
    }
  | {
      type: "pressure";
      ear: string;
      sessionId: string;
      tokens: number | null;
      band: number | null;
      boundary: string | null;
      at: number;
      boundaryAt?: number;
      idleFloor?: number;
      event?: string;
      unknown?: true;
      /** The hook's CLAUDE_PID, as on a release (#111). */
      hostPid?: number;
    }
  /** `frond-ear pin` (#235): `null` clears the ear's pin. */
  | { type: "pin"; ear: string; sessionId: string | null };

/**
 * A pressure answer's compaction offer (#263), kept only in its known shape: anything else
 * offers nothing, so the hook's lines read as before.
 */
function compactionOffer(
  raw: unknown,
): { compaction: { autoCompactWindowTokens?: number } } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const window = (raw as { autoCompactWindowTokens?: unknown })
    .autoCompactWindowTokens;
  if (window === undefined) {
    return { compaction: {} };
  }
  return typeof window === "number" &&
    Number.isSafeInteger(window) &&
    window > 0
    ? { compaction: { autoCompactWindowTokens: window } }
    : undefined;
}

/**
 * `request` stopped waiting. The daemon may have taken the request and still be
 * working on it.
 */
export class DaemonTimeoutError extends Error {}

/**
 * One request/response exchange with the daemon as a CLI client. With
 * `timeoutMs`, a daemon that accepts the connection but never answers (or a
 * socket nobody is listening on) fails instead of hanging.
 */
export function request(
  message: CliRequest,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): Promise<{
  ok: boolean;
  text: string;
  block?: string;
  notice?: string;
  compaction?: { autoCompactWindowTokens?: number };
}> {
  return new Promise((resolve, reject) => {
    // Read before connecting: an unreadable token file rejects here instead of
    // throwing from the socket's connect handler.
    const token = tcpTarget(env) ? tcpToken(env) : undefined;
    const socket = connectToDaemon(env)();
    let timer: NodeJS.Timeout | undefined;
    const settle = <T>(fn: (value: T) => void) => {
      return (value: T) => {
        clearTimeout(timer);
        fn(value);
      };
    };
    const done = settle(resolve);
    const fail = settle(reject);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        socket.destroy();
        fail(
          new DaemonTimeoutError(
            `the daemon did not answer within ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
    }
    const connection = new LineConnection(
      socket,
      (raw) => {
        const reply = raw as DaemonMessage;
        if (reply.type === "welcome") {
          connection.send({ ...message, id: 1 });
        } else if (reply.type === "result") {
          connection.close();
          done({
            ok: reply.ok,
            text: reply.text,
            ...(typeof reply.block === "string" ? { block: reply.block } : {}),
            ...(typeof reply.notice === "string"
              ? { notice: reply.notice }
              : {}),
            ...(compactionOffer(reply.compaction) ?? {}),
          });
        }
      },
      () => fail(new Error("daemon closed the connection")),
    );
    socket.once("connect", () => {
      connection.send({
        type: "hello",
        role: "cli",
        protocol: EAR_PROTOCOL_VERSION,
        ...(token ? { token } : {}),
      });
    });
    socket.once("error", (error) => fail(error));
  });
}
