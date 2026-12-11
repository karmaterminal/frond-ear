/**
 * #177 X3: context pressure for a Codex CLI session. Codex hands its PostToolUse and
 * UserPromptSubmit hooks the same `session_id` and `transcript_path` Claude Code does, and
 * takes the same `hookSpecificOutput.additionalContext` back, so `frond-ear pressure --hook`
 * runs there as written. Two things differ, and each has a control here:
 *
 * - The transcript is Codex's rollout. Its usage is an `event_msg` whose payload is a
 *   `token_count` (openai/codex protocol.rs `TokenCountEvent`): the context's size is
 *   `info.last_token_usage.total_tokens` (`TokenUsage::tokens_in_context_window`), and a
 *   null `info` is "unknown" upstream, a rate-limit-only update. A compaction is a
 *   `{"type":"compacted"}` line (history `RolloutItemWire::Compacted`).
 * - The hook names Codex's own thread id, never the shim's minted `auto-` id, and has no
 *   CLAUDE_PID. Untied, the daemon put the holder in doubt on every tool call. The report
 *   is tied the way a release is (X2): the shim's parent, the Codex process, among the
 *   hook's ancestors, on a pull ear only.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { latestReading } from "../src/pressure.ts";
import { harness, testConfig } from "./helpers.ts";

const MINTED = "auto-0b0e1d2c-3a4b-4c5d-8e6f-708192a3b4c5";
const CODEX_THREAD = "019b1c2d-3e4f-7a8b-9c0d-1e2f3a4b5c6d";
const CODEX_PID = 4242;
const SHIM_HOST_PIDS = [CODEX_PID, 4000, 1200];

function tokenCount(at: string, total: unknown, info: "ok" | "null" = "ok") {
  return JSON.stringify({
    timestamp: at,
    type: "event_msg",
    payload: {
      type: "token_count",
      info:
        info === "null"
          ? null
          : {
              total_token_usage: {
                input_tokens: 900_000,
                cached_input_tokens: 800_000,
                output_tokens: 9_000,
                reasoning_output_tokens: 3_000,
                total_tokens: 909_000,
              },
              last_token_usage: {
                input_tokens: 150_000,
                cached_input_tokens: 140_000,
                output_tokens: 2_345,
                reasoning_output_tokens: 1_000,
                total_tokens: total,
              },
              model_context_window: 272_000,
            },
      rate_limits: {
        primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1 },
      },
    },
  });
}

const META = JSON.stringify({
  timestamp: "2026-12-11T07:00:00.000Z",
  type: "session_meta",
  payload: { id: CODEX_THREAD, cwd: "/work" },
});

function compacted(at: string) {
  return JSON.stringify({
    timestamp: at,
    type: "compacted",
    payload: { message: "a summary that says token_count and usage" },
  });
}

test("reader: a Codex rollout's newest token_count gives last_token_usage.total_tokens, at its own time", () => {
  const rollout = [
    META,
    tokenCount("2026-12-11T07:01:00.000Z", 90_000),
    tokenCount("2026-12-11T07:02:00.000Z", 152_345),
    "",
  ].join("\n");
  const reading = latestReading(rollout);
  assert.equal(reading.tokens, 152_345);
  assert.equal(reading.boundary, null);
  assert.equal(reading.at, Date.parse("2026-12-11T07:02:00.000Z"));
  assert.equal(reading.unknown, undefined);
});

test("reader: a rate-limit-only token_count (info null) is no reading; the newest one with info still counts", () => {
  const rollout = [
    META,
    tokenCount("2026-12-11T07:02:00.000Z", 152_345),
    tokenCount("2026-12-11T07:03:00.000Z", 0, "null"),
  ].join("\n");
  const reading = latestReading(rollout);
  assert.equal(reading.tokens, 152_345);
  assert.equal(reading.at, Date.parse("2026-12-11T07:02:00.000Z"));
});

test("reader: a compacted line newer than every token_count is the marker, and the size is not known yet", () => {
  const at = "2026-12-11T07:04:00.000Z";
  const rollout = [
    META,
    tokenCount("2026-12-11T07:02:00.000Z", 252_345),
    compacted(at),
  ].join("\n");
  const reading = latestReading(rollout);
  assert.equal(
    reading.tokens,
    undefined,
    "the turn that compacted is not the size after it",
  );
  assert.equal(reading.boundary, at);
  assert.equal(reading.boundaryAt, Date.parse(at));
  // Then the first turn after it is the size.
  const after = latestReading(
    `${rollout}\n${tokenCount("2026-12-11T07:05:00.000Z", 31_000)}`,
  );
  assert.equal(after.tokens, 31_000);
  assert.equal(after.boundary, at);
});

test("reader: a token_count whose total is not a count is unknown, and no older row is read instead", () => {
  const rollout = [
    META,
    tokenCount("2026-12-11T07:02:00.000Z", 152_345),
    tokenCount("2026-12-11T07:03:00.000Z", "lots"),
  ].join("\n");
  const reading = latestReading(rollout);
  assert.equal(reading.tokens, undefined);
  assert.equal(reading.unknown, true);
});

const config = (target: "codex" | "claude-channel") =>
  testConfig({
    ears: {
      scribe: { target, dms: true, attachCanary: false, channels: {} },
    },
  });

async function held(target: "codex" | "claude-channel") {
  const h = harness(config(target));
  const shim = h.attach("scribe", {
    sessionId: MINTED,
    hostPids: SHIM_HOST_PIDS,
  });
  const cli = h.attach(undefined, { role: "cli" });
  let id = 7_000;
  const report = async (extra: Record<string, unknown>) => {
    const sent = ++id;
    await cli.send({
      type: "pressure",
      id: sent,
      ear: "scribe",
      sessionId: CODEX_THREAD,
      tokens: 212_345,
      band: 1,
      boundary: null,
      at: h.clock.now(),
      event: "PostToolUse",
      ...extra,
    } as never);
    const result = cli.connection.results().find((item) => item.id === sent);
    assert.ok(result, "the report answered");
    return result;
  };
  const pressure = () =>
    (
      h.daemon.status("scribe") as {
        ears: Array<{ name: string; sessionId?: string; pressure: unknown }>;
      }
    ).ears.find((entry) => entry.name === "scribe");
  const schedule = () =>
    h.call(shim, "schedule", { every: "1h", note: "the hourly sweep" });
  return { h, shim, report, pressure, schedule };
}

test("daemon: a Codex pressure report from the holder's own Codex process is kept for the holder, with no doubt", async () => {
  const { h, report, pressure, schedule } = await held("codex");
  try {
    const result = await report({ hookPids: [5150, CODEX_PID, 4000, 1200] });
    assert.equal(result.ok, true, result.text);
    const ear = pressure();
    assert.equal(ear?.sessionId, MINTED, "the holder keeps its minted id");
    assert.equal(
      (ear?.pressure as { tokens?: number } | null)?.tokens,
      212_345,
    );
    const set = await schedule();
    assert.equal(set.ok, true, `no doubt: ${set.text}`);
  } finally {
    h.dispose();
  }
});

test("daemon control: an untied Codex report (no pids, or another tree) is refused and its reading not kept", async () => {
  const { h, report, pressure } = await held("codex");
  try {
    const none = await report({});
    assert.equal(none.ok, false, none.text);
    const other = await report({ hookPids: [5150, 777, 1] });
    assert.equal(other.ok, false, other.text);
    assert.equal(pressure()?.pressure, null);
  } finally {
    h.dispose();
  }
});

test("daemon control: hookPids never tie a pushed (Claude) ear's report", async () => {
  const { h, report, pressure } = await held("claude-channel");
  try {
    const result = await report({ hookPids: [5150, CODEX_PID, 4000, 1200] });
    assert.equal(result.ok, false, result.text);
    assert.equal(pressure()?.pressure, null);
  } finally {
    h.dispose();
  }
});

test("daemon: a tied Codex report clears a doubt an untied one left", async () => {
  const { h, report, schedule } = await held("codex");
  try {
    await report({});
    const refused = await schedule();
    assert.equal(refused.ok, false, "in doubt: schedule refuses");
    const tied = await report({ hookPids: [5150, CODEX_PID] });
    assert.equal(tied.ok, true, tied.text);
    const set = await schedule();
    assert.equal(set.ok, true, set.text);
  } finally {
    h.dispose();
  }
});

test("targets: a Codex ear's pressure comes from the transcript hook and warns in hook output, with no Claude idle forecast", async () => {
  const { TARGET_CAPABILITIES, idleCompactForecast } = await import(
    "../src/targets.ts"
  );
  assert.deepEqual(TARGET_CAPABILITIES.codex.pressure, {
    from: "transcript-hook",
    warnings: "hook-output",
    idleCompactForecast: false,
  });
  assert.equal(idleCompactForecast("codex"), false);
});
