/**
 * The pressure lines' offer (#263): on an ear whose elective compaction is enabled, the
 * top two bands' line and the Stop nudge add one equal choice, choose the seam (a letter,
 * then request_compaction), never an order; with the seat's explicit auto-compact window,
 * stated in the daemon config, they also say "~N% of your auto-compact window". Without
 * compaction enabled every line reads exactly as before, and no window means no percent.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseConfig, type Config } from "../src/config.ts";
import {
  DEFAULT_BANDS,
  SEAM_OFFER,
  pressureLine,
  stopLine,
} from "../src/pressure.ts";
import { listenUnix } from "../src/server.ts";
import { CHANNEL, harness, testConfig } from "./helpers.ts";

const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

test("band line: the seam is offered only at the top two bands, only with an offer; without one the line is unchanged", () => {
  const bands = DEFAULT_BANDS; // 150k, 200k, 300k, 450k, 650k
  for (let band = 0; band < bands.length; band++) {
    const tokens = (bands[band] ?? 0) + 5_000;
    const plain = pressureLine(tokens, band, bands);
    assert.equal(pressureLine(tokens, band, bands, undefined), plain);
    assert.doesNotMatch(plain, /request_compaction|auto-compact window/u);
    const offered = pressureLine(tokens, band, bands, {});
    if (band >= bands.length - 2) {
      assert.ok(offered.includes(SEAM_OFFER), `band ${band}: offered`);
      assert.ok(
        offered.startsWith(plain.slice(0, -1)),
        "an addition, not a rewrite",
      );
      assert.match(offered, /Or choose the seam/u, "an equal choice");
      assert.doesNotMatch(
        offered,
        /auto-compact window/u,
        "no window, no percent",
      );
    } else {
      assert.equal(
        offered,
        plain,
        `band ${band}: under the top two, unchanged`,
      );
    }
  }
});

test("band line: a stated window adds the percent beside the offer, rounded, and only where the seam is offered", () => {
  const offer = { autoCompactWindowTokens: 500_000 };
  const top = pressureLine(475_000, 3, DEFAULT_BANDS, offer);
  assert.match(
    top,
    /~475k tokens \(past the 450k band; ~95% of your auto-compact window\)/u,
  );
  assert.ok(top.includes(SEAM_OFFER));
  const low = pressureLine(212_000, 1, DEFAULT_BANDS, offer);
  assert.equal(low, pressureLine(212_000, 1, DEFAULT_BANDS));
});

test("stop line: with an offer the seam joins the moves before a quiet stop; without, unchanged; the window gives a percent", () => {
  const plain = stopLine(212_000, 1, DEFAULT_BANDS);
  assert.equal(stopLine(212_000, 1, DEFAULT_BANDS, undefined), plain);
  assert.doesNotMatch(plain, /request_compaction|auto-compact window/u);
  const offered = stopLine(212_000, 1, DEFAULT_BANDS, {});
  assert.ok(offered.includes(`${SEAM_OFFER}; or just stop.`));
  for (const move of [/leave_letter/u, /schedule/u, /or just stop/u]) {
    assert.match(offered, move);
  }
  assert.doesNotMatch(offered, /auto-compact window/u);
  const windowed = stopLine(212_000, 1, DEFAULT_BANDS, {
    autoCompactWindowTokens: 400_000,
  });
  assert.match(
    windowed,
    /past the 200k band; ~53% of your auto-compact window\)/u,
  );
});

function earConfig(compaction?: Record<string, unknown>): Config {
  const base = testConfig();
  return parseConfig({
    botUserId: base.botUserId,
    principals: base.principals,
    peerAgents: base.peerAgents,
    labels: base.labels,
    mentionPatterns: base.mentionPatterns,
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" } },
        ...(compaction ? { compaction } : {}),
      },
    },
  });
}

function turn(tokens: number): string {
  return JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: tokens - 110,
        cache_creation_input_tokens: 50,
        output_tokens: 50,
      },
    },
  });
}

function run(
  argv: string[],
  stdin: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const base = { ...process.env };
    delete base.FROND_EAR_EAR;
    delete base.FROND_EAR_TCP;
    delete base.CLAUDE_PID;
    delete base.FROND_EAR_QUOTA;
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", CLI, "pressure", ...argv],
      { env: { ...base, ...env }, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

/** One hook run against a real daemon on `config`, at `tokens`, on `event`. */
async function hookLine(
  config: Config,
  tokens: number,
  event: "PostToolUse" | "Stop",
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "fe-pressure-offer-"));
  const h = harness(config);
  h.clock.value = Date.now();
  const socket = join(dir, "d.sock");
  const server = await listenUnix(h.daemon, socket);
  try {
    h.attach("scribe", { sessionId: SESSION });
    const transcript = join(dir, "s.jsonl");
    writeFileSync(transcript, `${turn(tokens)}\n`);
    const result = await run(
      ["--hook", "--ear", "scribe"],
      JSON.stringify({
        session_id: SESSION,
        transcript_path: transcript,
        hook_event_name: event,
      }),
      { XDG_STATE_HOME: join(dir, "state"), FROND_EAR_SOCKET: socket },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const printed = JSON.parse(result.stdout) as {
      reason?: string;
      hookSpecificOutput?: { additionalContext?: string };
    };
    const line =
      printed.reason ?? printed.hookSpecificOutput?.additionalContext;
    assert.ok(line, result.stdout);
    return line;
  } finally {
    server.close();
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

const ENABLED = { enabled: true, tmuxTarget: "seat:0.0" };

test("hook → real daemon: an ear with compaction enabled offers the seam at a top band and on Stop; off, the lines are unchanged", async () => {
  const on = earConfig(ENABLED);
  const off = earConfig();
  const top = await hookLine(on, 460_000, "PostToolUse");
  assert.ok(top.includes(SEAM_OFFER), top);
  assert.doesNotMatch(top, /auto-compact window/u);
  assert.equal(
    await hookLine(off, 460_000, "PostToolUse"),
    pressureLine(460_000, 3, DEFAULT_BANDS),
  );
  // A band under the top two offers nothing, enabled or not.
  assert.equal(
    await hookLine(on, 212_000, "PostToolUse"),
    pressureLine(212_000, 1, DEFAULT_BANDS),
  );
  const stopOn = await hookLine(on, 212_000, "Stop");
  assert.ok(stopOn.includes(SEAM_OFFER), stopOn);
  assert.equal(
    await hookLine(off, 212_000, "Stop"),
    stopLine(212_000, 1, DEFAULT_BANDS),
  );
});

test("hook → real daemon: a stated autoCompactWindowTokens gives the percent; it says nothing without compaction enabled", async () => {
  const windowed = await hookLine(
    earConfig({ ...ENABLED, autoCompactWindowTokens: 500_000 }),
    460_000,
    "PostToolUse",
  );
  assert.match(windowed, /~92% of your auto-compact window/u);
  assert.ok(windowed.includes(SEAM_OFFER));
  const disabled = await hookLine(
    earConfig({
      enabled: false,
      tmuxTarget: "seat:0.0",
      autoCompactWindowTokens: 500_000,
    }),
    460_000,
    "PostToolUse",
  );
  assert.equal(disabled, pressureLine(460_000, 3, DEFAULT_BANDS));
});

test("config: autoCompactWindowTokens is optional, a whole number from 100k, and shows in ear_status's compaction view", () => {
  assert.equal(
    earConfig(ENABLED).ears.scribe?.compaction.autoCompactWindowTokens,
    undefined,
  );
  assert.equal(
    earConfig({ ...ENABLED, autoCompactWindowTokens: 400_000 }).ears.scribe
      ?.compaction.autoCompactWindowTokens,
    400_000,
  );
  for (const bad of [99_999, 400_000.5, "400k", 0]) {
    assert.throws(
      () => earConfig({ ...ENABLED, autoCompactWindowTokens: bad }),
      /autoCompactWindowTokens must be a whole number of tokens from 100000/u,
      String(bad),
    );
  }
  const h = harness(
    earConfig({ ...ENABLED, autoCompactWindowTokens: 400_000 }),
  );
  try {
    const status = h.daemon.status("scribe") as {
      ears: Array<{ compaction: { autoCompactWindowTokens: number | null } }>;
    };
    assert.equal(status.ears[0]?.compaction.autoCompactWindowTokens, 400_000);
  } finally {
    h.dispose();
  }
});
