import type { Socket } from "node:net";

export const EAR_PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

/** Messages from a shim or CLI client to the daemon. */
export type ClientMessage =
  | {
      type: "hello";
      role: "shim" | "cli" | "tap";
      protocol: number;
      ear?: string;
      pid?: number;
      sessionId?: string;
      /**
       * The shim's parent process and its ancestors, nearest first (#111): the Claude Code
       * process that spawned it is among them, so a SessionStart hook naming that process
       * (its CLAUDE_PID) can be tied to this shim across a /clear.
       */
      hostPids?: number[];
      client?: { name: string; version: string };
      token?: string;
    }
  | { type: "offered"; batchId: number }
  | { type: "call"; id: number; tool: string; args: Record<string, unknown> }
  /** `ear` (#151): only that ear's view; an ear the daemon doesn't serve refuses. */
  | { type: "status"; id: number; ear?: string }
  /** `frond-ear coverage-export` (#150): one read-only page of coverage-export/0. */
  | {
      type: "coverage_export";
      id: number;
      ear: string;
      subject?: string;
      cursor?: string;
    }
  /** `frond-ear coverage-signals` (#150 slice 2): one page of a window's admission cursor. */
  | {
      type: "coverage_signals";
      id: number;
      ear: string;
      subject: string;
      after?: string;
    }
  | { type: "inject"; id: number; message: unknown }
  | { type: "session"; sessionId: string; source?: string }
  /** A seat's SessionStart hook: release the ear's letters (#88). */
  | {
      type: "release";
      id: number;
      ear: string;
      source?: string;
      sessionId?: string;
      /** The hook's CLAUDE_PID: the Claude Code process whose session it names (#111). */
      hostPid?: number;
      /**
       * The hook's own ancestor pids, nearest first, sent when there is no CLAUDE_PID (#177
       * X2). A pull target's hook (Codex) names its own thread id, not the shim's minted one:
       * the daemon ties it to the holder only when the shim's parent is among these.
       */
      hookPids?: number[];
    }
  /**
   * A seat's PreCompact hook: the letters to carry into the summary (#102), and
   * whether the session's compaction hold (#107) blocks this compaction. `trigger`
   * is the hook's own ("auto" or "manual"); `tokens` the transcript's latest context
   * reading; `ceiling` the seat's lower ceiling, if it set one.
   */
  | {
      type: "precompact";
      id: number;
      ear: string;
      sessionId?: string;
      trigger?: string;
      tokens?: number;
      ceiling?: number;
    }
  /**
   * A seat's Stop hook (`frond-ear compact-seam --hook`, #176): this session's turn
   * ended, the seam an armed elective compaction waits for, and the turn end this
   * session's after-turn wakes are armed by (#263), whether or not compaction is enabled.
   * `event` is the hook's own hook_event_name; only "Stop" is a seam.
   */
  | {
      type: "compact_seam";
      id: number;
      ear: string;
      sessionId?: string;
      event?: string;
      /**
       * The hook's CLAUDE_PID, as on a release (#111): an account swap's seam (#181) stops
       * only that process, and only if it is among the holder shim's host pids.
       */
      hostPid?: number;
    }
  /**
   * A seat's pressure hook: its latest context reading, for ear_status (#98).
   * `tokens` is null right after a compaction with no usage since; `band` the
   * highest band reached (null under the first); `boundary` the latest compaction
   * marker the hook read; `at` when that evidence was written (epoch ms);
   * `idleFloor` the seat's CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, when set.
   */
  | {
      type: "pressure";
      id: number;
      ear: string;
      sessionId: string;
      tokens: number | null;
      band: number | null;
      boundary: string | null;
      at: number;
      /** The boundary marker's own time, when known (#108). */
      boundaryAt?: number;
      idleFloor?: number;
      /** The hook event that read it; only PostToolUse and UserPromptSubmit can show a notice (#107). */
      event?: string;
      /** tokens is null because the newest usage was invalid, not because a compaction ran (#109). */
      unknown?: true;
      /** The hook's CLAUDE_PID, as on a release (#111). */
      hostPid?: number;
      /** With no CLAUDE_PID (a Codex hook), the hook's ancestor pids, as on a release (#177 X3). */
      hookPids?: number[];
      /**
       * On a Stop: this hook continued the turn (`{"decision":"block"}`), so it hasn't ended
       * and after-turn wakes don't arm on this Stop (#263 review).
       */
      blocksStop?: true;
      /**
       * The hook fired inside a subagent (Claude Code's agent_id in its input): its tool use
       * is not the session's own activity, and never puts a Stop's wakes back (#263).
       */
      subagent?: true;
    }
  /**
   * `frond-ear pin` (#235): hold the ear for one session id, or (`null`) for any again. While
   * pinned, a hook or a hello naming another session is refused and moves nothing.
   */
  | { type: "pin"; id: number; ear: string; sessionId: string | null };

/** Messages from the daemon to a client. */
export type DaemonMessage =
  | {
      type: "welcome";
      protocol: number;
      attached: boolean;
      ear?: string;
      generation?: number;
      instructions: string;
      // The ear's target (#177 X0): the shim lists and serves only that target's tools.
      target?: string;
      error?: string;
    }
  | {
      type: "event";
      batchId: number | null;
      content: string;
      meta: Record<string, string>;
    }
  | {
      type: "result";
      id: number;
      ok: boolean;
      text: string;
      /** precompact only (#107): why the session's hold blocks this compaction. */
      block?: string;
      /** pressure only (#107): a one-time line for the session, e.g. its hold ended. */
      notice?: string;
      /**
       * pressure only (#263): present when the ear's elective compaction is enabled and free,
       * so the hook's top-band and Stop lines may offer request_compaction; with the seat's
       * explicit auto-compact window when its operator stated one.
       */
      compaction?: { autoCompactWindowTokens?: number };
    }
  | { type: "detached"; reason: string };

export interface Connection {
  /**
   * Whether the connection took the message: false when it can no longer carry one. True
   * is no delivery receipt; only the peer's answer (a shim's `offered`) is.
   */
  send(message: DaemonMessage | ClientMessage): boolean;
  close(): void;
}

/**
 * Newline-delimited JSON over a stream socket. Oversized or malformed lines
 * close the connection rather than being partially parsed.
 */
export class LineConnection implements Connection {
  private readonly socket: Socket;
  private buffer = "";
  private closed = false;

  public constructor(
    socket: Socket,
    onMessage: (message: unknown) => void,
    onClose: () => void,
  ) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) {
        this.close();
        return;
      }
      let newline = this.buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            this.close();
            return;
          }
          onMessage(parsed);
        }
        newline = this.buffer.indexOf("\n");
      }
    });
    socket.on("close", () => {
      this.closed = true;
      onClose();
    });
    socket.on("error", () => {
      this.close();
    });
  }

  /**
   * False, writing nothing, once the socket can't carry a write: closed, destroyed (its
   * close event may still be to come), or ended by the peer. No peer half-closes this
   * protocol, so an end read means the peer is gone, though the socket would still
   * take the write. A write that fails after this returns surfaces as the close.
   */
  public send(message: DaemonMessage | ClientMessage): boolean {
    const socket = this.socket;
    if (
      this.closed ||
      socket.destroyed ||
      !socket.writable ||
      socket.readableEnded
    ) {
      return false;
    }
    socket.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.socket.destroy();
    }
  }
}
