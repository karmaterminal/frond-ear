// #177 C3: context pressure for a Copilot CLI session. Copilot writes no per-turn usage
// to events.jsonl: the SDK marks `session.usage_info` and `assistant.usage` ephemeral
// ("not persisted to the session event log on disk"). So the extension reads two
// sources and reports each reading through the same `pressure` report the Claude hook
// sends: the compaction rows in its own events.jsonl (`session.compaction_start`
// currentTokens; `session.compaction_complete` postCompactionTokens and the boundary),
// and, when the joined session offers `session.on`, the in-process `session.usage_info`.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { DEFAULT_BANDS } from "../src/pressure.ts";
import {
  attached,
  compactionComplete,
  compactionStart,
  copilotHome,
  fakeSession,
  quiet,
  row,
  usageInfo,
  waitFor,
  watching,
  POLL_MS,
  type Ext,
  type PressureStatus,
  type Start,
  type Tool,
} from "./copilot-harness.ts";
import { BOT, PRINCIPAL } from "./helpers.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

const latest = (reports: Array<Record<string, unknown>>) => {
  const last = reports.at(-1);
  if (!last) return undefined;
  const { id: _id, ...rest } = last;
  return rest;
};

test("copilot pressure: unknown until a token reading is seen, never 0", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, fake, own, tools } = await attached(t, {
    home,
    tools: [{ name: "ear_status" }],
  });
  await watching(ext);
  await waitFor(
    () => (fake.listening("session.usage_info") ? true : undefined),
    "usage_info subscription",
  );

  // Rows that carry no context reading, and readings that don't parse.
  appendFileSync(file, row("session.start", { sessionId: "sess-a" }));
  appendFileSync(file, row("assistant.message", { outputTokens: 900 }));
  appendFileSync(file, compactionStart("x", { currentTokens: "480000" }));
  for (const bad of ["12", -1, 1.5, null, 10_000_001]) {
    fake.emit(usageInfo(bad));
  }
  fake.emit(usageInfo(200_000, { timestamp: "not a time" }));
  await quiet();

  assert.equal(daemon.pressures().length, 0);
  const status = ext.status().pressure;
  assert.equal(status.reading, "unknown");
  assert.equal(status.tokens, undefined);
  assert.equal(status.live, "session.usage_info");

  const call = tools()[0]!.handler({});
  const asked = await waitFor(
    () => own.written.find((m) => m.type === "call"),
    "ear_status call",
  );
  own.line({
    type: "result",
    id: asked.id,
    ok: true,
    text: JSON.stringify({ ear: "walker", pressure: null }),
  });
  const shown = JSON.parse((await call) as string) as {
    copilotPressure: PressureStatus;
  };
  assert.equal(shown.copilotPressure.reading, "unknown");
});

test("copilot pressure: the latest in-process usage_info is reported with its band, as the Claude hook's report", async (t) => {
  const { home, events } = copilotHome(t);
  events("sess-a");
  const { ext, daemon, fake } = await attached(t, { home });
  await watching(ext);
  const now = Date.now();
  fake.emit(usageInfo(120_000, { at: now - 2_000 }));
  fake.emit(usageInfo(210_000, { at: now - 1_000 }));
  // Older evidence arriving late never replaces newer.
  fake.emit(usageInfo(90_000, { at: now - 1_500 }));
  // A sub-agent's context is another context.
  fake.emit(usageInfo(700_000, { at: now, agentId: "sub-1" }));
  await waitFor(
    () =>
      daemon.pressures().some((r) => r.tokens === 210_000) ? true : undefined,
    "210k reported",
  );
  await quiet();

  assert.deepEqual(latest(daemon.pressures()), {
    type: "pressure",
    ear: "walker",
    sessionId: "sess-a",
    tokens: 210_000,
    band: 1,
    boundary: null,
    at: now - 1_000,
    event: "session.usage_info",
  });
  assert.ok(daemon.pressures().every((r) => r.tokens !== 90_000));
  assert.ok(daemon.pressures().every((r) => r.tokens !== 700_000));
  assert.equal(daemon.hellos.at(-1)?.role, "cli");
  const status = ext.status().pressure;
  assert.equal(status.reading, "known");
  assert.equal(status.tokens, 210_000);
  assert.equal(status.band, 1);
  assert.equal(status.source, "session.usage_info");
  assert.equal(status.lastReport?.ok, true);
});

test("copilot pressure: a compaction_start row is a reading from events.jsonl", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home, events: false });
  await watching(ext);
  assert.equal(ext.status().pressure.live, "not offered");
  const at = Date.now() - 500;
  appendFileSync(
    file,
    compactionStart("a1", { currentTokens: 480_000 }, { at }),
  );
  await waitFor(() => latest(daemon.pressures()), "report");
  assert.deepEqual(latest(daemon.pressures()), {
    type: "pressure",
    ear: "walker",
    sessionId: "sess-a",
    tokens: 480_000,
    band: 3,
    boundary: null,
    at,
    event: "session.compaction_start",
  });
  assert.equal(ext.status().pressure.source, "events.jsonl");
});

test("copilot pressure: a compaction resets: the size after it, a new boundary, and older readings discarded", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, fake } = await attached(t, { home });
  await watching(ext);
  const t0 = Date.now() - 10_000;
  fake.emit(usageInfo(480_000, { at: t0 }));
  await waitFor(
    () => (latest(daemon.pressures())?.band === 3 ? true : undefined),
    "band 3",
  );

  appendFileSync(file, compactionStart("attempt-a", {}, { at: t0 + 1_000 }));
  appendFileSync(
    file,
    compactionComplete(
      "attempt-a",
      { postCompactionTokens: 30_000 },
      { at: t0 + 5_000 },
    ),
  );
  await waitFor(
    () => (latest(daemon.pressures())?.tokens === 30_000 ? true : undefined),
    "post-compaction reading",
  );
  assert.deepEqual(latest(daemon.pressures()), {
    type: "pressure",
    ear: "walker",
    sessionId: "sess-a",
    tokens: 30_000,
    band: null,
    boundary: "attempt-a",
    boundaryAt: t0 + 5_000,
    at: t0 + 5_000,
    event: "session.compaction_complete",
  });

  // A reading from before the compaction, arriving after it, is discarded.
  const count = daemon.pressures().length;
  fake.emit(usageInfo(470_000, { at: t0 + 4_000 }));
  await quiet();
  assert.equal(daemon.pressures().length, count);
  assert.equal(ext.status().pressure.tokens, 30_000);

  // The bands start again from the size after it.
  fake.emit(usageInfo(160_000, { at: t0 + 6_000 }));
  await waitFor(
    () => (latest(daemon.pressures())?.tokens === 160_000 ? true : undefined),
    "160k",
  );
  assert.equal(latest(daemon.pressures())?.band, 0);
  assert.equal(latest(daemon.pressures())?.boundary, "attempt-a");
  assert.equal(latest(daemon.pressures())?.boundaryAt, t0 + 5_000);
});

test("copilot pressure: an applied compaction without postCompactionTokens is a boundary with no size yet", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  appendFileSync(
    file,
    compactionComplete("attempt-b", { postCompactionTokens: undefined }),
  );
  await waitFor(() => latest(daemon.pressures()), "report");
  const report = latest(daemon.pressures())!;
  assert.equal(report.tokens, null);
  assert.equal(report.band, null);
  assert.equal(report.boundary, "attempt-b");
  // A failed compaction is no boundary and no reading.
  const count = daemon.pressures().length;
  appendFileSync(file, compactionComplete("attempt-c", { success: false }));
  await quiet();
  assert.equal(daemon.pressures().length, count);
});

test("copilot pressure: another session's events.jsonl, sub-agent rows and replay checkpoints are never read", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const other = events("sess-b");
  const { ext, daemon } = await attached(t, { home });
  await watching(ext);
  appendFileSync(other, compactionStart("b1", { currentTokens: 400_000 }));
  appendFileSync(other, compactionComplete("b1"));
  appendFileSync(
    file,
    compactionStart("s1", { currentTokens: 400_000 }, { agentId: "sub-1" }),
  );
  appendFileSync(file, compactionComplete("s1", {}, { agentId: "sub-1" }));
  appendFileSync(file, compactionComplete("c1", {}, { checkpoint: true }));
  await quiet();
  assert.equal(daemon.pressures().length, 0);
  assert.equal(daemon.releases().length, 0, "no letters for them either");
  assert.equal(ext.status().pressure.reading, "unknown");
});

test("copilot pressure: losing the holder state stops the readings and forgets the size; a fresh attach reports anew", async (t) => {
  const { home, events } = copilotHome(t);
  events("sess-a");
  const { ext, daemon, fake, own } = await attached(t, {
    home,
    reconnectMs: 5,
  });
  await watching(ext);
  fake.emit(usageInfo(250_000));
  await waitFor(() => latest(daemon.pressures()), "first report");

  own.emit("close");
  await waitFor(
    () => (fake.listening("session.usage_info") ? undefined : (true as const)),
    "unsubscribed",
  );
  assert.equal(ext.status().pressure.reading, "unknown");
  const count = daemon.pressures().length;
  fake.emit(usageInfo(300_000));
  await quiet();
  assert.equal(daemon.pressures().length, count);

  const again = await waitFor(
    () =>
      daemon.sockets.find(
        (socket, index) =>
          index > 0 &&
          socket.written.some((m) => m.type === "hello" && m.role === "shim"),
      ),
    "reconnect hello",
  );
  again.line({
    type: "welcome",
    protocol: 1,
    attached: true,
    instructions: "",
  });
  await waitFor(
    () => (fake.listening("session.usage_info") ? true : undefined),
    "subscribed again",
  );
  fake.emit(usageInfo(310_000));
  await waitFor(
    () => (latest(daemon.pressures())?.tokens === 310_000 ? true : undefined),
    "report after reattach",
  );
});

test("copilot pressure: a reattach resets the boundary to unknown: a compaction missed while disconnected never pairs fresh tokens with the old boundary (🌿 on #200)", async (t) => {
  const { home, events } = copilotHome(t);
  const file = events("sess-a");
  const { ext, daemon, fake, own } = await attached(t, {
    home,
    reconnectMs: 5,
  });
  await watching(ext);
  const t0 = Date.now() - 20_000;
  appendFileSync(
    file,
    compactionComplete(
      "attempt-x",
      { postCompactionTokens: 30_000 },
      { at: t0 },
    ),
  );
  await waitFor(
    () =>
      latest(daemon.pressures())?.boundary === "attempt-x" ? true : undefined,
    "boundary X reported",
  );

  // Disconnected: a compaction lands that this extension never reads.
  own.emit("close");
  await waitFor(
    () => (ext.status().letters.status === "stopped" ? true : undefined),
    "stopped on connection loss",
  );
  appendFileSync(
    file,
    compactionComplete(
      "attempt-y",
      { postCompactionTokens: 20_000 },
      { at: t0 + 5_000 },
    ),
  );
  await quiet();

  // Reattached: the watcher starts from the file's end, so Y is never seen.
  const again = await waitFor(
    () =>
      daemon.sockets.find(
        (socket, index) =>
          index > 0 &&
          socket.written.some((m) => m.type === "hello" && m.role === "shim"),
      ),
    "reconnect hello",
  );
  again.line({
    type: "welcome",
    protocol: 1,
    attached: true,
    instructions: "",
  });
  await watching(ext);
  assert.equal(ext.status().pressure.boundary, undefined);
  fake.emit(usageInfo(60_000, { at: t0 + 10_000 }));
  await waitFor(
    () => (latest(daemon.pressures())?.tokens === 60_000 ? true : undefined),
    "report after reattach",
  );
  const report = latest(daemon.pressures())!;
  assert.equal(report.boundary, null, "unknown, never the stale attempt-x");
  assert.equal("boundaryAt" in report, false);

  // The next compaction row read gives a boundary again.
  appendFileSync(
    file,
    compactionComplete(
      "attempt-z",
      { postCompactionTokens: 25_000 },
      { at: t0 + 15_000 },
    ),
  );
  await waitFor(
    () =>
      latest(daemon.pressures())?.boundary === "attempt-z" ? true : undefined,
    "boundary Z reported",
  );
});

test("copilot pressure: without bands in config.json nothing is reported, and the status says why", async (t) => {
  const { home, events } = copilotHome(t);
  events("sess-a");
  const { ext, daemon, fake } = await attached(t, {
    home,
    pressureBands: undefined,
  });
  await watching(ext);
  fake.emit(usageInfo(250_000));
  await quiet();
  assert.equal(daemon.pressures().length, 0);
  assert.match(ext.status().pressure.reason ?? "", /pressureBands/u);
});

test("copilot pressure end to end: a real daemon keeps the report: ear_status.pressure shows it, with no Claude idle-compaction forecast", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-copilot-c3-"));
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
  const config = JSON.parse(
    readFileSync(join(extDir, "config.json"), "utf8"),
  ) as { pressureBands: number[] };
  // The installer writes the Claude hook's own default bands: one definition.
  assert.deepEqual(config.pressureBands, DEFAULT_BANDS);
  const { start } = (await import(
    pathToFileURL(join(extDir, "core.mjs")).href
  )) as { start: Start };
  const fake = fakeSession("copilot-session-1");
  let tools: Tool[] = [];
  ext = await start(
    async (options: { tools: Tool[] }) => {
      tools = options.tools;
      return fake.session;
    },
    config,
    { compactionPollMs: POLL_MS, copilotHome: home },
  );
  const running = ext;
  await watching(running);
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  // ear_status: the daemon's row for this ear, plus the extension's own view.
  const view = async () => {
    const shown = JSON.parse(
      (await tool("ear_status").handler({})) as string,
    ) as {
      ears: Array<{
        pressure: {
          tokens: number | null;
          band: number | null;
          boundary: string | null;
          idleCompactDueAt: number | null;
        } | null;
      }>;
      copilotPressure: PressureStatus;
    };
    return {
      pressure: shown.ears[0]?.pressure,
      copilotPressure: shown.copilotPressure,
    };
  };

  // No reading yet: the daemon keeps none, and the extension says unknown.
  const before = await view();
  assert.equal(before.pressure, null);
  assert.equal(before.copilotPressure.reading, "unknown");

  fake.emit(usageInfo(250_000));
  await waitFor(
    () => (running.status().pressure.lastReport?.ok ? true : undefined),
    "report kept",
  );
  const after = await view();
  assert.equal(after.pressure?.tokens, 250_000);
  assert.equal(after.pressure?.band, 1);
  assert.equal(after.pressure?.boundary, null);
  // Claude Code's one-hour idle compaction is no Copilot forecast.
  assert.equal(after.pressure?.idleCompactDueAt, null);

  // Copilot writes these seconds apart (4–17 s live); distinct times, as there.
  const at = Date.now();
  appendFileSync(
    file,
    compactionStart("attempt-1", {}, { at: at + 1_000 }) +
      compactionComplete(
        "attempt-1",
        { postCompactionTokens: 40_000 },
        { at: at + 5_000 },
      ),
  );
  // The daemon's own view, polled until it holds the compaction's report.
  let compacted = await view();
  const deadline = Date.now() + 10_000;
  while (compacted.pressure?.boundary !== "attempt-1") {
    assert.ok(Date.now() < deadline, "the compaction's report was never kept");
    await new Promise((resolve) => setTimeout(resolve, 20));
    compacted = await view();
  }
  assert.equal(compacted.pressure?.tokens, 40_000);
  assert.equal(compacted.pressure?.band, null);
  assert.equal(compacted.pressure?.boundary, "attempt-1");
});
