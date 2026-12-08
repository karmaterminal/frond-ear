// A fake Copilot CLI for the extension's tests (#177 C1, C3): a session-state home with
// events.jsonl files, real-shaped rows, a fake session that can emit in-process events,
// and a fake daemon on fake sockets. The first connection is the extension's own (the
// test drives it); every later one is a CLI client the fake answers, recording each
// request by type.
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const POLL_MS = 15;

export interface LettersStatus {
  status: "off" | "waiting" | "watching" | "stopped";
  reason?: string;
  releases: number;
  lastRelease?: { attemptId: string; ok: boolean | null; text: string };
}
export interface PressureStatus {
  reading: "unknown" | "known";
  reason?: string;
  tokens?: number | null;
  band?: number | null;
  boundary?: string | null;
  at?: number;
  source?: string;
  live: "session.usage_info" | "not offered" | "off";
  lastReport?: { ok: boolean; text: string };
}
export interface Ext {
  stop(): void;
  settled(): Promise<void>;
  status(): { letters: LettersStatus; pressure: PressureStatus };
}
export type Start = (...args: unknown[]) => Promise<Ext>;
export interface Tool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}
export interface SessionEvent {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: string;
  data: unknown;
  agentId?: string;
  checkpoint?: boolean;
  ephemeral?: boolean;
}

export async function core(): Promise<{
  start: Start;
  compactionCompleted: (line: string) => string | null;
}> {
  return (await import("../copilot-extension/core.mjs")) as never;
}

export async function waitFor<T>(
  probe: () => T | undefined,
  what: string,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Long enough for several polls: what was going to be read has been read. */
export const quiet = () =>
  new Promise((resolve) => setTimeout(resolve, POLL_MS * 12));

let serial = 0;
/** An events.jsonl row (or an in-process event) as Copilot CLI writes it. */
export function event(
  type: string,
  data: unknown,
  extra: Partial<SessionEvent> & { at?: number } = {},
): SessionEvent {
  const { at, ...rest } = extra;
  serial += 1;
  return {
    id: `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`,
    parentId: null,
    timestamp: new Date(at ?? Date.now()).toISOString(),
    type,
    data,
    ...rest,
  };
}
export const line = (value: SessionEvent) => `${JSON.stringify(value)}\n`;
export const row = (
  type: string,
  data: unknown,
  extra: Partial<SessionEvent> & { at?: number } = {},
) => line(event(type, data, extra));

export const compactionStart = (
  attempt: string,
  data: Record<string, unknown> = {},
  extra: Partial<SessionEvent> & { at?: number } = {},
) =>
  row(
    "session.compaction_start",
    {
      trigger: "manual",
      tokenLimit: 922_000,
      currentTokens: 480_000,
      conversationTokens: 450_000,
      systemTokens: 20_000,
      toolDefinitionsTokens: 10_000,
      compactionAttemptId: attempt,
      ...data,
    },
    extra,
  );
export const compactionComplete = (
  attempt: string,
  data: Record<string, unknown> = {},
  extra: Partial<SessionEvent> & { at?: number } = {},
) =>
  row(
    "session.compaction_complete",
    {
      trigger: "manual",
      success: true,
      outcome: "applied",
      checkpointNumber: 1,
      preCompactionTokens: 480_000,
      postCompactionTokens: 30_000,
      tokensRemoved: 450_000,
      tokenLimit: 922_000,
      compactionAttemptId: attempt,
      ...data,
    },
    extra,
  );
/** In-process only: the SDK marks it ephemeral, never written to events.jsonl. */
export const usageInfo = (
  currentTokens: unknown,
  extra: Partial<SessionEvent> & { at?: number } = {},
) =>
  event(
    "session.usage_info",
    { currentTokens, tokenLimit: 922_000, messagesLength: 12 },
    { ephemeral: true, ...extra },
  );

export function fakeDaemon(options: { ok?: boolean } = {}) {
  const requests: Array<Record<string, unknown>> = [];
  // The extension's own connections (hello role "shim"): the test drives those.
  const own = new Set<EventEmitter>();
  const hellos: Array<Record<string, unknown>> = [];
  const sockets: Array<
    EventEmitter & {
      line(m: object): void;
      written: Array<Record<string, unknown>>;
    }
  > = [];
  const connect = () => {
    const written: Array<Record<string, unknown>> = [];
    const socket = Object.assign(new EventEmitter(), {
      written,
      setEncoding: () => undefined,
      destroy: () => undefined,
      line: (m: object) => socket.emit("data", `${JSON.stringify(m)}\n`),
      write: (text: string) => {
        const message = JSON.parse(text) as Record<string, unknown>;
        written.push(message);
        if (message.type === "hello" && message.role === "shim") {
          own.add(socket);
        }
        if (own.has(socket)) return;
        if (message.type === "hello") {
          hellos.push(message);
          setImmediate(() =>
            socket.line({
              type: "welcome",
              protocol: 1,
              attached: false,
              instructions: "",
            }),
          );
        } else {
          requests.push(message);
          setImmediate(() =>
            socket.line({
              type: "result",
              id: message.id,
              ok: options.ok ?? true,
              text: `${String(message.type)} done`,
            }),
          );
        }
      },
    });
    sockets.push(socket);
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
  const of = (type: string) =>
    requests.filter((message) => message.type === type);
  return {
    connect,
    hellos,
    sockets,
    releases: () => of("release"),
    pressures: () => of("pressure"),
  };
}

/** A Copilot home with session-state directories made on demand. */
export function copilotHome(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), "frond-ear-copilot-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const events = (sessionId: string) => {
    const dir = join(home, "session-state", sessionId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "events.jsonl");
    if (!existsSync(file)) {
      writeFileSync(file, row("session.start", { sessionId }));
    }
    return file;
  };
  return { home, events };
}

/** A fake joined session that can emit in-process events, as the SDK's `session.on`. */
export function fakeSession(sessionId: string, withEvents = true) {
  const handlers = new Map<string, Set<(event: SessionEvent) => void>>();
  const sent: string[] = [];
  const session = {
    sessionId,
    send: async ({ prompt }: { prompt: string }) => {
      sent.push(prompt);
    },
    log: async () => undefined,
    ...(withEvents
      ? {
          on: (type: string, handler: (event: SessionEvent) => void) => {
            const set = handlers.get(type) ?? new Set();
            set.add(handler);
            handlers.set(type, set);
            return () => set.delete(handler);
          },
        }
      : {}),
  };
  const emit = (value: SessionEvent) => {
    for (const handler of handlers.get(value.type) ?? []) handler(value);
  };
  const listening = (type: string) => (handlers.get(type)?.size ?? 0) > 0;
  return { session, emit, sent, listening };
}

/** Start the real core.mjs on fake sockets, attached as `sessionId`. */
export async function attached(
  t: { after(fn: () => void): void },
  options: {
    home: string;
    sessionId?: string;
    ok?: boolean;
    tools?: Array<{ name: string }>;
    events?: boolean;
    pressureBands?: unknown;
    reconnectMs?: number;
  },
) {
  const { start } = await core();
  const daemon = fakeDaemon(options.ok === undefined ? {} : { ok: options.ok });
  const fake = fakeSession(options.sessionId ?? "sess-a", options.events);
  let tools: Tool[] = [];
  const ext = await start(
    async (o: { tools: Tool[] }) => {
      tools = o.tools;
      return fake.session;
    },
    {
      ear: "walker",
      pressureBands:
        "pressureBands" in options
          ? options.pressureBands
          : [150_000, 200_000, 300_000, 450_000, 650_000],
      tools: (options.tools ?? []).map((tool) => ({
        ...tool,
        description: tool.name,
        inputSchema: {},
      })),
    },
    {
      connect: daemon.connect,
      reconnectMs: options.reconnectMs ?? 60_000,
      copilotHome: options.home,
      compactionPollMs: POLL_MS,
    },
  );
  t.after(() => ext.stop());
  const own = await waitFor(() => daemon.sockets[0], "extension socket");
  await waitFor(
    () => (own.listenerCount("data") > 0 ? true : undefined),
    "extension listening",
  );
  own.line({ type: "welcome", protocol: 1, attached: true, instructions: "" });
  return { ext, daemon, own, fake, tools: () => tools };
}

export const watching = (ext: Ext) =>
  waitFor(
    () => (ext.status().letters.status === "watching" ? true : undefined),
    "watcher watching",
  );
