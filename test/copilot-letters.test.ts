// #177 C1: letters on Copilot CLI. Copilot has no post-compaction hook, so the extension
// tails its own session's events.jsonl and, on a `session.compaction_complete` row,
// asks the daemon to release that session's letters with source "compact", the same
// `release` a Claude Code SessionStart hook sends. These drive the real core.mjs against
// a fake Copilot session, a fake events.jsonl, and fake or real daemon sockets.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { BOT, PRINCIPAL } from "./helpers.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const POLL_MS = 15;

interface LettersStatus {
  status: "off" | "waiting" | "watching" | "stopped";
  reason?: string;
  releases: number;
  lastRelease?: { attemptId: string; ok: boolean | null; text: string };
}
interface Ext {
  stop(): void;
  settled(): Promise<void>;
  status(): { letters: LettersStatus };
}
type Start = (...args: unknown[]) => Promise<Ext>;
interface Tool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

interface Watcher {
  stop(): void;
}
type WatchCompactions = (options: {
  file: string;
  onCompacted: (attemptId: string) => void;
  onReading?: (reading: { tokens: number }) => void;
  onStop: (reason: string) => void;
  onWatching: () => void;
  pollMs?: number;
}) => Watcher;

async function core(): Promise<{
  start: Start;
  compactionCompleted: (line: string) => string | null;
  watchCompactions: WatchCompactions;
}> {
  return (await import("../copilot-extension/core.mjs")) as never;
}

async function waitFor<T>(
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
const quiet = () => new Promise((resolve) => setTimeout(resolve, POLL_MS * 12));

const row = (type: string, data: unknown, id = Math.random().toString(16)) =>
  `${JSON.stringify({ id, parentId: null, timestamp: new Date().toISOString(), type, data })}\n`;
const start = (attempt: string) =>
  row("session.compaction_start", {
    trigger: "manual",
    compactionAttemptId: attempt,
  });
const complete = (attempt: string, data: Record<string, unknown> = {}) =>
  row("session.compaction_complete", {
    trigger: "manual",
    success: true,
    outcome: "applied",
    checkpointNumber: 1,
    compactionAttemptId: attempt,
    ...data,
  });

/**
 * A fake daemon on fake sockets: the first connection is the extension's own (the test
 * drives it); every later one is a CLI client the fake answers, recording each release.
 * `cliFaults` breaks CLI connections in turn: "before" closes one at its hello, so its
 * request is never written; "after" records its release and closes with no answer.
 */
function fakeDaemon(
  options: {
    releaseOk?: boolean;
    holdWelcome?: boolean;
    cliFaults?: Array<"before" | "after">;
  } = {},
) {
  const faults = [...(options.cliFaults ?? [])];
  const releases: Array<Record<string, unknown>> = [];
  const faulted = new Map<EventEmitter, "before" | "after">();
  // The extension's own connections (hello role "shim"): the test drives those.
  const own = new Set<EventEmitter>();
  // With holdWelcome, a CLI client's welcome waits until the test lets it go.
  const heldWelcomes: Array<() => void> = [];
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
          const fault = faults.shift();
          if (fault !== undefined) faulted.set(socket, fault);
          if (fault === "before") {
            setImmediate(() => socket.emit("close"));
            return;
          }
          const welcome = () =>
            socket.line({
              type: "welcome",
              protocol: 1,
              attached: false,
              instructions: "",
            });
          if (options.holdWelcome) heldWelcomes.push(welcome);
          else setImmediate(welcome);
        } else if (message.type === "release") {
          releases.push(message);
          if (faulted.get(socket) === "after") {
            setImmediate(() => socket.emit("close"));
            return;
          }
          setImmediate(() =>
            socket.line({
              type: "result",
              id: message.id,
              ok: options.releaseOk ?? true,
              text: "letters for ear walker: 1 delivered",
            }),
          );
        }
      },
    });
    sockets.push(socket);
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
  return { connect, releases, hellos, sockets, heldWelcomes };
}

/** A Copilot home with this session's (and another session's) session-state directory. */
function copilotHome(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), "frond-ear-copilot-letters-"));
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

async function attached(
  t: { after(fn: () => void): void },
  options: {
    home: string;
    sessionId?: string;
    releaseOk?: boolean;
    holdWelcome?: boolean;
    cliFaults?: Array<"before" | "after">;
    releaseRetryMs?: number;
    reconnectMs?: number;
    tools?: Array<{ name: string }>;
  },
) {
  const { start } = await core();
  const daemon = fakeDaemon({
    ...(options.releaseOk === undefined
      ? {}
      : { releaseOk: options.releaseOk }),
    ...(options.holdWelcome ? { holdWelcome: true } : {}),
    ...(options.cliFaults ? { cliFaults: options.cliFaults } : {}),
  });
  let tools: Tool[] = [];
  const ext = await start(
    async (o: { tools: Tool[] }) => {
      tools = o.tools;
      return {
        sessionId: options.sessionId ?? "sess-a",
        send: async () => undefined,
        log: async () => undefined,
      };
    },
    {
      ear: "walker",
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
      ...(options.releaseRetryMs === undefined
        ? {}
        : { releaseRetryMs: options.releaseRetryMs }),
    },
  );
  t.after(() => ext.stop());
  const own = await waitFor(() => daemon.sockets[0], "extension socket");
  await waitFor(() => (own.listenerCount("data") > 0 ? true : undefined), "x");
  own.line({ type: "welcome", protocol: 1, attached: true, instructions: "" });
  return { ext, daemon, own, tools: () => tools };
}

const watching = (ext: Ext) =>
  waitFor(
    () => (ext.status().letters.status === "watching" ? true : undefined),
    "watcher watching",
  );

test("copilot letters: compaction_start then compaction_complete releases exactly once, as a CLI release naming this session", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  appendFileSync(file, start("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0, "a start row only arms nothing");
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.releases[0], "release");
  await quiet();

  assert.equal(daemon.releases.length, 1);
  assert.deepEqual(
    { ...daemon.releases[0], id: undefined },
    {
      type: "release",
      ear: "walker",
      source: "compact",
      sessionId: "sess-a",
      id: undefined,
    },
  );
  assert.equal(daemon.hellos[0]?.role, "cli");
  const letters = ext.status().letters;
  assert.equal(letters.releases, 1);
  assert.equal(letters.lastRelease?.attemptId, "attempt-1");
  assert.equal(letters.lastRelease?.ok, true);
});

test("copilot letters: a failed or unapplied compaction releases nothing", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  appendFileSync(file, start("attempt-1"));
  appendFileSync(file, complete("attempt-1", { success: false }));
  appendFileSync(file, complete("attempt-2", { success: "true" }));
  appendFileSync(file, complete("attempt-3", { outcome: "skipped" }));
  appendFileSync(file, complete("attempt-4", { compactionAttemptId: "" }));
  appendFileSync(file, complete("attempt-5", { compactionAttemptId: 5 }));
  appendFileSync(file, row("session.compaction_complete", null));
  appendFileSync(file, row("session.compaction_complete", [true]));
  await quiet();
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: a replayed or duplicate compactionAttemptId releases once", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.releases[0], "release");
  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 1);

  // A new attempt is a new compaction.
  appendFileSync(file, start("attempt-2") + complete("attempt-2"));
  await waitFor(() => daemon.releases[1], "second release");
  await quiet();
  assert.equal(daemon.releases.length, 2);
});

test("copilot letters: rows already in the file when the watcher starts are history, not a compaction", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  appendFileSync(file, start("old") + complete("old"));
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  await quiet();
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: a truncated or garbage line is ignored, and a row is read only once whole", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  const whole = complete("attempt-1");
  appendFileSync(file, "not json at all\n");
  appendFileSync(file, `${whole.slice(0, whole.length - 20)}\n`); // cut, then a newline
  appendFileSync(file, "\u0000\u0000\n{}\n[]\nnull\n");
  await quiet();
  assert.equal(daemon.releases.length, 0);

  // A row still being written is not read until its newline lands.
  const next = complete("attempt-2");
  appendFileSync(file, next.slice(0, 40));
  await quiet();
  assert.equal(daemon.releases.length, 0);
  appendFileSync(file, next.slice(40));
  await waitFor(() => daemon.releases[0], "release");
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-2");
});

test("copilot letters: another session's events.jsonl is never read", async (t) => {
  const { home, events } = copilotHome(t);
  events("sess-a");
  const other = events("sess-b");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  appendFileSync(other, start("attempt-1") + complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: a session id that isn't one path segment is never watched", async (t) => {
  const { home, events } = copilotHome(t);
  events("sess-a");
  const { ext } = await attached(t, { home, sessionId: "../sess-a" });
  await waitFor(
    () => (ext.status().letters.status === "off" ? true : undefined),
    "watcher off",
  );
  assert.match(ext.status().letters.reason ?? "", /session id/u);
});

test("copilot letters: the watcher stops on detach and on stop, and releases nothing after", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, own } = await attached(t, { home });
  await watching(ext);

  own.line({ type: "detached", reason: "superseded" });
  await waitFor(
    () => (ext.status().letters.status === "stopped" ? true : undefined),
    "watcher stopped",
  );
  assert.match(ext.status().letters.reason ?? "", /no longer holds/u);
  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0);

  // A later attach of this same session watches again, from the file's end.
  own.line({ type: "welcome", protocol: 1, attached: true, instructions: "" });
  await watching(ext);
  appendFileSync(file, complete("attempt-2"));
  await waitFor(() => daemon.releases[0], "release after reattach");
  assert.equal(daemon.releases[0]?.sessionId, "sess-a");

  ext.stop();
  assert.equal(ext.status().letters.status, "stopped");
  appendFileSync(file, complete("attempt-3"));
  await quiet();
  assert.equal(daemon.releases.length, 1);
});

test("copilot letters: an unreadable events.jsonl stops the watcher, and ear_status says why", async (t) => {
  const { home } = copilotHome(t);
  // A directory where the file should be: it can't be read as one.
  mkdirSync(join(home, "session-state", "sess-a", "events.jsonl"), {
    recursive: true,
  });
  const { ext, own, tools } = await attached(t, {
    home,
    tools: [{ name: "ear_status" }],
  });
  await waitFor(
    () => (ext.status().letters.status === "stopped" ? true : undefined),
    "watcher stopped",
  );
  assert.match(ext.status().letters.reason ?? "", /events\.jsonl/u);

  const call = tools()[0]!.handler({});
  const asked = await waitFor(
    () => own.written.find((m) => m.type === "call"),
    "ear_status call",
  );
  own.line({
    type: "result",
    id: asked.id,
    ok: true,
    text: JSON.stringify({ ear: "walker", registered: true }),
  });
  const shown = JSON.parse((await call) as string) as {
    ear: string;
    copilotLetters: LettersStatus;
  };
  assert.equal(shown.ear, "walker");
  assert.equal(shown.copilotLetters.status, "stopped");
  assert.match(shown.copilotLetters.reason ?? "", /events\.jsonl/u);
});

test("copilot letters: a refused release is reported, not retried", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home, releaseOk: false });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  await waitFor(
    () =>
      ext.status().letters.lastRelease?.ok === null
        ? undefined
        : ext.status().letters.lastRelease,
    "release outcome recorded",
  );
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.ok, false);
  assert.equal(ext.status().letters.releases, 0);
});

test("copilot letters: a lost daemon connection stops the watcher; only a fresh attached welcome starts it again (🌊 on #199)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, own } = await attached(t, { home, reconnectMs: 5 });
  await watching(ext);

  // The shim's connection drops: it no longer knows its session holds the ear.
  own.emit("close");
  await waitFor(
    () => (ext.status().letters.status === "stopped" ? true : undefined),
    "watcher stopped on connection loss",
  );
  assert.match(ext.status().letters.reason ?? "", /connection/u);
  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0, "no release while disconnected");

  // The extension reconnects and says hello, but nothing is attached yet.
  const again = await waitFor(
    () =>
      daemon.sockets.find(
        (socket, index) =>
          index > 0 &&
          socket.written.some((m) => m.type === "hello" && m.role === "shim"),
      ),
    "reconnect hello",
  );
  appendFileSync(file, complete("attempt-2"));
  await quiet();
  assert.equal(daemon.releases.length, 0, "no release before the welcome");
  assert.equal(ext.status().letters.status, "stopped");

  // A welcome that doesn't attach doesn't start it either.
  again.line({
    type: "welcome",
    protocol: 1,
    attached: false,
    instructions: "",
  });
  await quiet();
  assert.equal(ext.status().letters.status, "stopped");

  // A fresh attached welcome watches again, from the file's end: rows written while
  // detached are history, never released late.
  again.line({
    type: "welcome",
    protocol: 1,
    attached: true,
    instructions: "",
  });
  await watching(ext);
  await quiet();
  assert.equal(daemon.releases.length, 0);
  appendFileSync(file, complete("attempt-3"));
  await waitFor(() => daemon.releases[0], "release after reattach");
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-3");
});

test("copilot letters: a release in flight when the connection drops is never sent", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, own } = await attached(t, { home, holdWelcome: true });
  await watching(ext);

  appendFileSync(file, complete("attempt-1"));
  // The release's own connection said hello; its welcome is held.
  await waitFor(() => daemon.heldWelcomes[0], "release connection hello");
  own.emit("close");
  for (const welcome of daemon.heldWelcomes) welcome();
  await waitFor(
    () =>
      ext.status().letters.lastRelease?.ok === null
        ? undefined
        : ext.status().letters.lastRelease,
    "release outcome recorded",
  );
  await quiet();
  assert.equal(daemon.releases.length, 0);
  assert.equal(ext.status().letters.lastRelease?.ok, false);
  assert.match(
    ext.status().letters.lastRelease?.text ?? "",
    /no longer holds|not attached/u,
  );
});

for (const [name, welcome] of [
  ["a welcome that doesn't attach", { attached: false }],
  ["a refused welcome", { attached: false, error: "unknown ear" }],
  ["a welcome for another ear", { attached: true, ear: "someone-else" }],
] as const) {
  test(`copilot letters: ${name} on a live connection stops the watcher (🌊 on #199)`, async (t) => {
    const { home, events } = copilotHome(t);
    const file = events("sess-a");
    const { ext, daemon, own } = await attached(t, { home });
    await watching(ext);
    own.line({ type: "welcome", protocol: 1, instructions: "", ...welcome });
    await waitFor(
      () => (ext.status().letters.status === "stopped" ? true : undefined),
      "watcher stopped",
    );
    appendFileSync(file, start("attempt-1") + complete("attempt-1"));
    await quiet();
    assert.equal(daemon.releases.length, 0);
  });
}

test("copilot letters: 🌊's path: attached, disconnected, reconnected unattached, then a compaction releases nothing", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, own } = await attached(t, { home, reconnectMs: 5 });
  await watching(ext);
  own.emit("close");
  const again = await waitFor(
    () =>
      daemon.sockets.find(
        (socket, index) =>
          index > 0 &&
          socket.written.some((m) => m.type === "hello" && m.role === "shim"),
      ),
    "reconnect hello",
  );
  // Another session took the ear meanwhile: the reconnect isn't attached.
  again.line({
    type: "welcome",
    protocol: 1,
    attached: false,
    instructions: "",
  });
  await quiet();
  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0);
  assert.equal(ext.status().letters.status, "stopped");
});

test("copilot letters: ear_status shows a release in flight as requested before the daemon answers", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home, holdWelcome: true });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.heldWelcomes[0], "release connection hello");
  assert.deepEqual(ext.status().letters.lastRelease, {
    attemptId: "attempt-1",
    ok: null,
    text: "release requested; the daemon has not answered yet",
  });
  assert.equal(ext.status().letters.releases, 0);
  for (const welcome of daemon.heldWelcomes) welcome();
  await waitFor(
    () => (ext.status().letters.releases === 1 ? true : undefined),
    "release counted",
  );
  assert.equal(ext.status().letters.lastRelease?.ok, true);
});

const outcome = (ext: Ext) =>
  waitFor(
    () =>
      ext.status().letters.lastRelease?.ok === null
        ? undefined
        : ext.status().letters.lastRelease,
    "release outcome recorded",
  );

// #201: each of these delayed a letter to the next compaction; none lost one.
test("copilot letters: a replaced events.jsonl is read from its start, so a compaction already in it is released at this poll (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  const before = statSync(file).ino;

  // Replaced by rename between two polls, with the compaction row already in it.
  const next = `${file}.next`;
  writeFileSync(
    next,
    row("session.start", { sessionId: "sess-a" }) +
      start("attempt-1") +
      complete("attempt-1"),
  );
  renameSync(next, file);
  assert.notEqual(statSync(file).ino, before, "a new inode");

  await waitFor(() => daemon.releases[0], "release from the new file");
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-1");
});

test("copilot letters: a replaced file's older compaction rows are history; only one stamped since the last poll releases (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 4));

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const stamped = (text: string, at: string) =>
    `${JSON.stringify({ ...(JSON.parse(text) as object), timestamp: at })}\n`;
  const unstamped = (text: string) => {
    const { timestamp: _, ...rest } = JSON.parse(text) as Record<
      string,
      unknown
    >;
    return `${JSON.stringify(rest)}\n`;
  };
  const next = `${file}.next`;
  writeFileSync(
    next,
    row("session.start", { sessionId: "sess-a" }) +
      stamped(complete("old-1"), hourAgo) +
      unstamped(complete("old-2")) +
      complete("attempt-1"),
  );
  renameSync(next, file);

  await waitFor(() => daemon.releases[0], "release for the new row");
  await quiet();
  assert.equal(daemon.releases.length, 1, "history rows release nothing");
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-1");
});

test("copilot letters: a recent compaction already in the file at start, copied into a replacement inside the slack, releases nothing (🌻 on #217)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const recent = complete("attempt-0");
  appendFileSync(file, recent);
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);

  // The same rows, freshly stamped history, on a new inode at once: well inside 2 s.
  const next = `${file}.next`;
  writeFileSync(next, readFileSync(file));
  renameSync(next, file);
  await quiet();
  assert.equal(daemon.releases.length, 0, "no new compaction, no release");

  // A real one after it still releases.
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.releases[0], "release for the new compaction");
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-1");
});

/** watchCompactions on `file`, collecting what it passes on. */
async function watched(t: { after(fn: () => void): void }, file: string) {
  const { watchCompactions } = await core();
  const compacted: string[] = [];
  const readings: Array<{ tokens: number }> = [];
  let ready = false;
  const watcher = watchCompactions({
    file,
    pollMs: POLL_MS,
    onCompacted: (attempt) => compacted.push(attempt),
    onReading: (reading) => readings.push(reading),
    onStop: () => undefined,
    onWatching: () => {
      ready = true;
    },
  });
  t.after(() => watcher.stop());
  await waitFor(() => (ready ? true : undefined), "watching");
  return { compacted, readings };
}

test("copilot letters: a replaced file's old rows give no pressure reading either; rows after the catch-up are ordinary again (🕯 on #217)", async (t) => {
  const { events } = copilotHome(t);
  const file = events("sess-a");
  const { compacted, readings } = await watched(t, file);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 4));

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const old = JSON.parse(
    complete("old", { postCompactionTokens: 1234 }),
  ) as object;
  const next = `${file}.next`;
  writeFileSync(
    next,
    row("session.start", { sessionId: "sess-a" }) +
      `${JSON.stringify({ ...old, timestamp: hourAgo })}\n`,
  );
  renameSync(next, file);
  await quiet();
  assert.deepEqual(compacted, [], "no release for history");
  assert.equal(readings.length, 0, "no reading from history");

  appendFileSync(file, complete("new", { postCompactionTokens: 4321 }));
  await waitFor(() => compacted[0], "the new compaction");
  // Caught up: the floor is gone, so an appended row is judged as before, stamp or not.
  const { timestamp: _, ...plain } = JSON.parse(complete("plain")) as Record<
    string,
    unknown
  >;
  appendFileSync(file, `${JSON.stringify(plain)}\n`);
  await waitFor(() => compacted[1], "the unstamped append");
  await quiet();
  assert.deepEqual(compacted, ["new", "plain"]);
  assert.deepEqual(
    readings.map((reading) => reading.tokens),
    [4321],
  );
});

test("copilot letters: a recent first-sight compaction copied to a new inode inside the slack gives neither a release nor a reading (🌻 on #217)", async (t) => {
  const { events } = copilotHome(t);
  const file = events("sess-a");
  appendFileSync(file, complete("pre-attach", { postCompactionTokens: 1234 }));
  const { compacted, readings } = await watched(t, file);

  const next = `${file}.next`;
  writeFileSync(next, readFileSync(file));
  renameSync(next, file);
  await quiet();
  assert.equal(compacted.length, 0, "no release");
  assert.equal(readings.length, 0, "no reading");

  appendFileSync(file, complete("fresh", { postCompactionTokens: 4321 }));
  await waitFor(() => compacted[0], "the fresh compaction");
  await quiet();
  assert.deepEqual(compacted, ["fresh"]);
  assert.deepEqual(
    readings.map((reading) => reading.tokens),
    [4321],
  );
});

test("copilot letters: a re-read that ends mid-row keeps its floor, so the old row's rest completes nothing (🕯 on #217)", async (t) => {
  const { events } = copilotHome(t);
  const file = events("sess-a");
  const { compacted, readings } = await watched(t, file);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 4));

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const old = `${JSON.stringify({
    ...(JSON.parse(
      complete("old-partial", { postCompactionTokens: 1234 }),
    ) as object),
    timestamp: hourAgo,
  })}\n`;
  const half = Math.floor(old.length / 2);
  const next = `${file}.next`;
  writeFileSync(
    next,
    row("session.start", { sessionId: "sess-a" }) + old.slice(0, half),
  );
  renameSync(next, file);
  await quiet();
  appendFileSync(file, old.slice(half));
  await quiet();
  assert.equal(compacted.length, 0, "the old row completes no release");
  assert.equal(readings.length, 0, "nor a reading");

  appendFileSync(file, complete("fresh"));
  await waitFor(() => compacted[0], "a fresh compaction after it");
  assert.deepEqual(compacted, ["fresh"]);
});

test("copilot letters: a same-inode rewrite right after a read can't pair its new prefix with the old offset (🌻 on #217)", async (t) => {
  const { events } = copilotHome(t);
  const file = events("sess-a");
  writeFileSync(file, '{"type":"a"}\n');
  const { compacted } = await watched(t, file);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 4));

  // Just after the poll reads the appended bytes (from offset 13), rewrite the same inode
  // with a compaction wholly before the new offset and padding past it.
  const probe = await openFile(file, "r");
  const proto = Object.getPrototypeOf(probe) as {
    read: (...args: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const read = proto.read;
  let injected = false;
  proto.read = async function (this: unknown, ...args: unknown[]) {
    const result = await read.apply(this, args);
    if (!injected && args[3] === 13) {
      injected = true;
      const fresh =
        complete("attempt-1") + row("session.info", { pad: "r".repeat(300) });
      const fd = openSync(file, "r+");
      try {
        writeSync(fd, fresh, 0);
      } finally {
        closeSync(fd);
      }
    }
    return result;
  };
  t.after(() => {
    proto.read = read;
  });
  appendFileSync(
    file,
    `${JSON.stringify({ type: "b", pad: "p".repeat(60) })}\n`,
  );
  await waitFor(() => (injected ? true : undefined), "the rewrite");
  proto.read = read;
  await waitFor(() => compacted[0], "the rewrite's compaction");
  assert.deepEqual(compacted, ["attempt-1"]);
});

test("copilot letters: a file cut and regrown past the offset between two polls is read from its start (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  appendFileSync(file, row("session.info", { pad: "h".repeat(400) }));
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  const { ino, size } = statSync(file);

  // One write over the same inode, longer than before: the size only grew, the head changed.
  const fresh =
    start("attempt-1") +
    complete("attempt-1") +
    row("session.info", { pad: "r".repeat(size) });
  const fd = openSync(file, "r+");
  try {
    writeSync(fd, fresh, 0);
  } finally {
    closeSync(fd);
  }
  assert.equal(statSync(file).ino, ino, "the same inode");
  assert.ok(statSync(file).size > size, "regrown past the old offset");

  await waitFor(() => daemon.releases[0], "release from the regrown file");
  await quiet();
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.lastRelease?.attemptId, "attempt-1");
});

test("copilot letters: a file that only grows is never re-read from its start (#201 control)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.releases[0], "first release");
  // Rows past the first 256 bytes, then another compaction: the head check reads the
  // same bytes each time, so nothing before the offset is read again.
  for (let i = 0; i < 5; i += 1) {
    appendFileSync(file, row("session.info", { pad: "g".repeat(300) }));
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 2));
  }
  appendFileSync(file, complete("attempt-2"));
  await waitFor(() => daemon.releases[1], "second release");
  await quiet();
  assert.equal(daemon.releases.length, 2);
  assert.equal(ext.status().letters.releases, 2);
});

test("copilot letters: a release that never reached the daemon is retried once, and lands (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, {
    home,
    cliFaults: ["before"],
    releaseRetryMs: 20,
  });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  assert.equal((await outcome(ext))?.ok, true);
  await quiet();
  assert.equal(daemon.hellos.length, 2, "one failed connection, one retry");
  assert.equal(daemon.releases.length, 1, "the request went out once");
  assert.equal(ext.status().letters.releases, 1);
});

test("copilot letters: a release the daemon may have acted on is never retried (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, {
    home,
    cliFaults: ["after"],
    releaseRetryMs: 20,
  });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  assert.equal((await outcome(ext))?.ok, false);
  await quiet();
  assert.equal(daemon.hellos.length, 1);
  assert.equal(daemon.releases.length, 1);
  assert.equal(ext.status().letters.releases, 0);
});

test("copilot letters: the retry is one, not a loop (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, {
    home,
    cliFaults: ["before", "before", "before"],
    releaseRetryMs: 20,
  });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  assert.equal((await outcome(ext))?.ok, false);
  await quiet();
  assert.equal(daemon.hellos.length, 2);
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: a retry due after this session lost the ear sends nothing (#201)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, own } = await attached(t, {
    home,
    cliFaults: ["before"],
    releaseRetryMs: 300,
  });
  await watching(ext);
  appendFileSync(file, complete("attempt-1"));
  await waitFor(() => daemon.hellos[0], "first attempt");
  own.line({ type: "detached", reason: "superseded" });
  const last = await outcome(ext);
  assert.equal(last?.ok, false);
  assert.match(last?.text ?? "", /no longer holds/u);
  await quiet();
  assert.equal(daemon.hellos.length, 1, "no second connection");
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: an events.jsonl that is a symlink is refused, and ear_status says why (#201)", async (t) => {
  const { home } = copilotHome(t);
  const dir = join(home, "session-state", "sess-a");
  mkdirSync(dir, { recursive: true });
  const elsewhere = join(home, "elsewhere.jsonl");
  writeFileSync(elsewhere, row("session.start", { sessionId: "sess-a" }));
  symlinkSync(elsewhere, join(dir, "events.jsonl"));
  const { ext, daemon } = await attached(t, { home });
  await waitFor(
    () => (ext.status().letters.status === "stopped" ? true : undefined),
    "watcher stopped",
  );
  assert.match(ext.status().letters.reason ?? "", /ELOOP/u);
  appendFileSync(elsewhere, complete("attempt-1"));
  await quiet();
  assert.equal(daemon.releases.length, 0);
});

test("copilot letters: only a whole applied compaction_complete row names a compaction", async () => {
  const { compactionCompleted } = await core();
  assert.equal(compactionCompleted(complete("a").trim()), "a");
  assert.equal(compactionCompleted(complete("a", { success: false })), null);
  assert.equal(compactionCompleted(start("a")), null);
  assert.equal(compactionCompleted("{"), null);
  assert.equal(compactionCompleted(""), null);
  assert.equal(
    compactionCompleted(
      JSON.stringify({
        type: "session.compaction_complete",
        data: { success: true, outcome: "applied" },
      }),
    ),
    null,
    "no compactionAttemptId: nothing to dedupe on, so no signal",
  );
});

test("copilot letters end to end: a real daemon releases a left letter as a kind=letter push after the compaction row", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-copilot-c1-"));
  const socket = join(directory, "run", "daemon.sock");
  const configPath = join(directory, "frond-ear.json");
  const home = join(directory, "copilot-home");
  const sessionDir = join(home, "session-state", "copilot-session-1");
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, "events.jsonl");
  writeFileSync(file, row("session.start", {}));
  writeFileSync(
    configPath,
    JSON.stringify({
      botUserId: BOT,
      principals: [PRINCIPAL],
      ears: { walker: { target: "copilot-extension", channels: {} } },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FROND_EAR_CONFIG: configPath,
    FROND_EAR_DATABASE: join(directory, "state", "ear.db"),
    FROND_EAR_SOCKET: socket,
    FROND_EAR_BOT_USER_ID: BOT,
    COPILOT_HOME: home,
  };
  delete env.DISCORD_BOT_TOKEN;
  delete env.DISCORD_BOT_TOKEN_FILE;
  delete env.FROND_EAR_TCP;
  const daemon: ChildProcess = spawn(
    process.execPath,
    [CLI, "daemon", "--dry-run"],
    { env, stdio: ["ignore", "ignore", "inherit"] },
  );
  let ext: Ext | undefined;
  t.after(async () => {
    ext?.stop();
    daemon.kill("SIGTERM");
    await new Promise((resolve) => daemon.once("close", resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  await waitFor(() => (existsSync(socket) ? true : undefined), "daemon socket");

  const installed = await new Promise<number | null>((resolve) => {
    const child = spawn(
      process.execPath,
      [CLI, "copilot-extension", "--ear", "walker"],
      { env, stdio: "ignore" },
    );
    child.on("close", resolve);
  });
  assert.equal(installed, 0);
  const extDir = join(home, "extensions", "frond-ear");
  const config = JSON.parse(readFileSync(join(extDir, "config.json"), "utf8"));
  const { start: startExtension } = (await import(
    pathToFileURL(join(extDir, "core.mjs")).href
  )) as { start: Start };
  const sent: string[] = [];
  let tools: Tool[] = [];
  ext = await startExtension(
    async (options: { tools: Tool[] }) => {
      tools = options.tools;
      return {
        sessionId: "copilot-session-1",
        send: async ({ prompt }: { prompt: string }) => {
          sent.push(prompt);
        },
        log: async () => undefined,
      };
    },
    config,
    // Copilot hands its extension its own environment; this process is the stand-in.
    { compactionPollMs: POLL_MS, copilotHome: home },
  );
  const running = ext;
  await watching(running);
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  const left = await tool("leave_letter").handler({
    reason: "c1 test",
    body: "the fruit words are apple and quince",
  });
  assert.equal(typeof left, "string", JSON.stringify(left));
  // The leave result says how it comes back on this target, from the capability table.
  assert.match(
    left as string,
    /compaction_complete row in this session's events\.jsonl/u,
  );

  appendFileSync(file, start("attempt-1") + complete("attempt-1"));
  const letter = await waitFor(
    () => sent.find((prompt) => prompt.includes('kind="letter"')),
    "letter push",
  );
  assert.match(letter, /source="compact"/u);
  assert.match(letter, /apple and quince/u);
  // The daemon pushes the letter on the extension's own connection before it answers
  // the release on the CLI one, so the push is no completion point for the counter:
  // wait for the release's own result (CI raced this on Node 22, #199).
  await waitFor(
    () => (running.status().letters.releases === 1 ? true : undefined),
    "release result counted",
  );
  await running.settled();
  assert.equal(running.status().letters.lastRelease?.ok, true);

  const status = JSON.parse(
    (await tool("ear_status").handler({})) as string,
  ) as { copilotLetters: LettersStatus };
  assert.equal(status.copilotLetters.status, "watching");
  assert.equal(status.copilotLetters.releases, 1);
});
