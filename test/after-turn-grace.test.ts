/**
 * #263 review: a Stop the pressure hook continues (`{"decision":"block"}`) is no turn end,
 * so after-turn wakes don't arm on it. A Stop waits out limits.afterTurnGraceMs (2 s by
 * default) for the pressure hook's word, in either hook order. Also: a Stop arms only what
 * was asked before it in the store's order (not by wall clock); a session's own Stop arms
 * its wakes before its shim attaches again; a snooze settles only what its delivery
 * showed; the seam offer follows what request_compaction would accept.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseConfig, type Config } from "../src/config.ts";
import { listenUnix } from "../src/server.ts";
import { CHANNEL, harness, testConfig } from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const GRACE = 2_000;
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

function wakes(shim: Shim) {
  return shim.connection.events().filter((event) => event.meta.kind === "wake");
}

async function cliMessage(
  h: H,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string; compaction?: unknown }> {
  const client = h.attach(undefined, { role: "cli" });
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await client.send({ id, ear: "scribe", ...fields } as never);
  const result = client.connection.results().find((item) => item.id === id);
  assert.ok(result, `${String(fields.type)} answered`);
  return result as { ok: boolean; text: string; compaction?: unknown };
}

/** The seam hook's Stop report (compact-seam --hook). */
const seam = (h: H, sessionId = A) =>
  cliMessage(h, { type: "compact_seam", sessionId, event: "Stop" });

/** The pressure hook's report of a Stop it continued (its once-per-band nudge). */
const continued = (h: H, sessionId = A) =>
  cliMessage(h, {
    type: "pressure",
    sessionId,
    event: "Stop",
    blocksStop: true,
    tokens: 212_000,
    band: 1,
    boundary: null,
    at: h.clock.now(),
  });

async function afterTurn(h: H, shim: Shim, seconds = 0): Promise<number> {
  const set = await h.call(shim, "schedule", {
    after_turn_seconds: seconds,
    note: "after this turn",
  });
  assert.equal(set.ok, true, set.text);
  return Number(/^schedule (\d+) set/u.exec(set.text)?.[1]);
}

const armedAt = (h: H, id: number) => h.store.wakes.schedule(id)?.armedAt;

test("grace: the seam reports first, the pressure hook continues the Stop inside the grace: nothing arms, nothing is pushed mid-turn; the continued turn's own Stop arms", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 0);
    const first = await seam(h);
    assert.equal(first.ok, true, first.text);
    assert.match(first.text, /after-turn wakes arm in 2000 ms/u);
    assert.equal(armedAt(h, id), null, "waiting out the grace");
    h.timers.advance(GRACE / 2);
    await continued(h);
    h.timers.advance(10 * GRACE);
    assert.equal(armedAt(h, id), null, "a continued Stop arms nothing");
    assert.equal(
      wakes(shim).length,
      0,
      "no offset-0 wake pushed while the turn runs",
    );

    // The continued turn ends: Claude Code's Stop with stop_hook_active, which the
    // pressure hook never continues. Armed at that Stop's time, once the grace passes.
    h.timers.advance(MINUTE);
    const endAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE - 1);
    assert.equal(armedAt(h, id), null);
    h.timers.advance(1);
    assert.equal(armedAt(h, id), endAt);
    assert.equal(wakes(shim).length, 1, "due at the real turn end");
    assert.equal(wakes(shim)[0]?.meta.first_due, new Date(endAt).toISOString());
  } finally {
    h.dispose();
  }
});

test("grace: the pressure hook reports first, then the seam: that Stop is dropped at once", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    await continued(h);
    h.timers.advance(GRACE / 4);
    const report = await seam(h);
    assert.equal(report.ok, true, report.text);
    assert.match(report.text, /continued by the pressure hook/u);
    h.timers.advance(10 * GRACE);
    assert.equal(armedAt(h, id), null);
    // The continuation is used up: the next Stop arms.
    const endAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, id), endAt);
    assert.equal(h.store.wakes.schedule(id)?.nextDue, endAt + 300 * SECOND);
  } finally {
    h.dispose();
  }
});

test("grace: a continuation heard after the grace changes nothing (the arm stands), and one older than the grace doesn't drop a later Stop", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 300);
    const stopAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, id), stopAt);
    await continued(h);
    assert.equal(
      armedAt(h, id),
      stopAt,
      "documented: a late continuation is too late",
    );
    assert.equal(h.store.wakes.schedule(id)?.nextDue, stopAt + 300 * SECOND);

    const second = await afterTurn(h, shim, 60);
    h.timers.advance(GRACE + 1); // the late continuation is now older than the grace
    const laterAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, second), laterAt);
  } finally {
    h.dispose();
  }
});

test("grace: through the real pressure hook, a Stop it nudges reports blocksStop and drops the waiting arm; its stop_hook_active Stop doesn't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fe-grace-"));
  const h = harness();
  h.clock.value = Date.now();
  const socket = join(dir, "d.sock");
  const server = await listenUnix(h.daemon, socket);
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await afterTurn(h, shim, 0);
    const transcript = join(dir, "s.jsonl");
    writeFileSync(transcript, `${turn(212_000)}\n`);
    const env = {
      XDG_STATE_HOME: join(dir, "state"),
      FROND_EAR_SOCKET: socket,
    };
    const stdin = (active: boolean) =>
      JSON.stringify({
        session_id: A,
        transcript_path: transcript,
        hook_event_name: "Stop",
        ...(active ? { stop_hook_active: true } : {}),
      });

    await seam(h);
    const nudged = await runHook(stdin(false), env);
    assert.match(
      nudged.stdout,
      /"decision":"block"/u,
      "the hook continued the turn",
    );
    h.timers.advance(10 * GRACE);
    assert.equal(armedAt(h, id), null, "the blocked Stop armed nothing");

    await seam(h);
    const quiet = await runHook(stdin(true), env);
    assert.equal(quiet.stdout, "", "stop_hook_active: never continued again");
    h.timers.advance(GRACE);
    assert.notEqual(armedAt(h, id), null, "the real turn end arms");
  } finally {
    server.close();
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A daemon on `path`'s store, its clock at `at`. */
function reopen(path: string, at: number): H {
  // The clock starts there: the daemon settles kept Stops as it is constructed.
  return harness(testConfig(), { path, now: at });
}

function pendingView(h: H): {
  count: number;
  oldestAt: number | null;
  discardedAtStart: number;
} {
  const status = h.daemon.status("scribe") as {
    ears: Array<{
      schedules: { pendingStops: ReturnType<typeof pendingView> };
    }>;
  };
  const view = status.ears[0]?.schedules.pendingStops;
  assert.ok(view);
  return view;
}

/**
 * A Stop kept in its grace, then the daemon goes (`how`), then comes back `downMs` later.
 * Returns the new daemon, the schedule, and the Stop's time.
 */
async function restartInGrace(
  how: "shutdown" | "crash",
  downMs: number,
  setup?: (h: H) => Promise<void>,
): Promise<{ h2: H; id: number; stopAt: number; cleanup: () => void }> {
  const h1 = harness();
  const path = join(h1.directory, "ear.db");
  const shim = h1.attach("scribe", { sessionId: A });
  const id = await afterTurn(h1, shim, 0);
  const stopAt = h1.clock.now();
  await seam(h1);
  assert.deepEqual(pendingView(h1), {
    count: 1,
    oldestAt: stopAt,
    discardedAtStart: 0,
  });
  h1.timers.advance(GRACE / 4);
  await setup?.(h1);
  if (how === "shutdown") {
    shim.close();
    await h1.daemon.shutdown();
  }
  // A crash: no shutdown at all; the grace timer simply never runs.
  assert.equal(armedAt(h1, id), null, "nothing armed as the daemon went");
  const downAt = h1.clock.now();
  h1.store.close();
  const h2 = reopen(path, downAt + downMs);
  return {
    h2,
    id,
    stopAt,
    cleanup: () => {
      h2.dispose();
      rmSync(h1.directory, { recursive: true, force: true });
    },
  };
}

for (const how of ["shutdown", "crash"] as const) {
  test(`restart (${how}) during a Stop's grace: never armed early; discarded at start as unknown; the next Stop arms`, async () => {
    const { h2, id, cleanup } = await restartInGrace(how, 30 * SECOND);
    try {
      assert.equal(
        armedAt(h2, id),
        null,
        "its grace ran out while down: unknown",
      );
      assert.deepEqual(pendingView(h2), {
        count: 0,
        oldestAt: null,
        discardedAtStart: 1,
      });
      h2.timers.advance(10 * GRACE);
      assert.equal(armedAt(h2, id), null);
      const shim = h2.attach("scribe", { sessionId: A });
      assert.equal(wakes(shim).length, 0, "nothing pushed");
      const nextAt = h2.clock.now();
      await seam(h2);
      h2.timers.advance(GRACE);
      assert.equal(armedAt(h2, id), nextAt, "the session's next Stop arms it");
    } finally {
      cleanup();
    }
  });
}

test("restart during a Stop's grace, then the pressure hook's continuation: the turn goes on, nothing fires", async () => {
  // The review's interleaving: seam Stop, a graceful shutdown before the pressure report,
  // then blocksStop after a fast restart. The shutdown arms nothing, the start discards
  // the kept Stop, and the late continuation finds nothing to arm.
  const { h2, id, cleanup } = await restartInGrace("shutdown", GRACE / 4);
  try {
    assert.deepEqual(pendingView(h2), {
      count: 0,
      oldestAt: null,
      discardedAtStart: 1,
    });
    await continued(h2);
    h2.timers.advance(10 * GRACE);
    assert.equal(armedAt(h2, id), null);
  } finally {
    cleanup();
  }
});

test("fast restart within the grace: the kept Stop is discarded (a continuation may have been lost while down); the next Stop arms", async () => {
  const { h2, id, cleanup } = await restartInGrace("crash", GRACE / 4);
  try {
    // GRACE/4 passed before the crash and GRACE/4 while down: half its grace was left.
    assert.deepEqual(pendingView(h2), {
      count: 0,
      oldestAt: null,
      discardedAtStart: 1,
    });
    h2.timers.advance(10 * GRACE);
    assert.equal(
      armedAt(h2, id),
      null,
      "never armed from a Stop it can't vouch for",
    );
    const nextAt = h2.clock.now();
    await seam(h2);
    h2.timers.advance(GRACE);
    assert.equal(armedAt(h2, id), nextAt, "the session's next Stop arms it");
  } finally {
    cleanup();
  }
});

test("a continuation kept before a restart still drops its Stop after it; one past its grace is discarded at start", async () => {
  for (const downMs of [GRACE / 4, 30 * SECOND]) {
    const h1 = harness();
    const path = join(h1.directory, "ear.db");
    try {
      const shim = h1.attach("scribe", { sessionId: A });
      const id = await afterTurn(h1, shim, 0);
      await continued(h1); // the pressure hook first; the seam's report not yet in
      shim.close();
      await h1.daemon.shutdown();
      const downAt = h1.clock.now();
      h1.store.close();
      const h2 = reopen(path, downAt + downMs);
      try {
        const report = await seam(h2);
        h2.timers.advance(10 * GRACE);
        if (downMs < GRACE) {
          assert.match(report.text, /continued by the pressure hook/u);
          assert.equal(
            armedAt(h2, id),
            null,
            "the kept continuation dropped it",
          );
        } else {
          // Past its grace: discarded at start, so this Stop is a new turn end.
          assert.notEqual(armedAt(h2, id), null);
        }
      } finally {
        h2.dispose();
      }
    } finally {
      rmSync(h1.directory, { recursive: true, force: true });
    }
  }
});

test("a continuation that dropped a kept Stop is durable: a restart after it arms nothing", async () => {
  const { h2, id, cleanup } = await restartInGrace(
    "crash",
    GRACE / 4,
    async (h) => {
      await continued(h);
    },
  );
  try {
    assert.equal(pendingView(h2).count, 0, "nothing kept to resume");
    h2.timers.advance(10 * GRACE);
    assert.equal(armedAt(h2, id), null);
  } finally {
    cleanup();
  }
});

test("order: a Stop arms only what was asked before it, by the store's marks, not the wall clock", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const before = await afterTurn(h, shim, 60);
    await seam(h);
    h.timers.advance(GRACE / 2);
    // A row stored during that Stop's grace: after the Stop in the store's order, so it
    // waits for the next one. (Written to the store directly: an ask through the tool is
    // the session's activity, which drops the waiting Stop altogether.)
    const now = h.clock.now();
    const during = h.store.wakes.addSchedule({
      ear: "scribe",
      setter: A,
      kind: "at",
      note: "stored during the grace",
      periodMs: null,
      firstDue: null,
      nextDue: null,
      target: null,
      cursor: null,
      createdAt: now,
      expiresAt: now + 24 * 60 * MINUTE,
      thread: null,
      afterTurnMs: 60 * SECOND,
    });
    h.timers.advance(GRACE);
    assert.notEqual(armedAt(h, before), null);
    assert.equal(armedAt(h, during), null, "asked after the Stop");

    // The wall clock steps back 10 minutes between an ask and its Stop: the Stop still
    // came after the ask, and arms it.
    h.clock.value -= 10 * MINUTE;
    const stopAt = h.clock.now();
    await seam(h);
    h.timers.advance(GRACE);
    assert.equal(armedAt(h, during), stopAt);
  } finally {
    h.dispose();
  }
});

test("restart: the asker's own Stop arms its wakes before its shim attaches again; another session's Stop still arms nothing of it", async () => {
  const h1 = harness();
  const path = join(h1.directory, "ear.db");
  try {
    const shim = h1.attach("scribe", { sessionId: A });
    const id = await afterTurn(h1, shim, 30);
    shim.close();
    await h1.daemon.shutdown();
    h1.store.close();

    const h2 = harness(testConfig(), { path });
    try {
      h2.clock.value = h1.clock.now() + MINUTE;
      const other = await seam(h2, "bbbbbbbb-1111-2222-3333-444444444444");
      assert.equal(
        other.ok,
        false,
        "nothing of B's unarmed: refused as before",
      );
      const stopAt = h2.clock.now();
      const report = await seam(h2, A);
      assert.equal(report.ok, true, report.text);
      assert.match(
        report.text,
        /not held by session aaaaaaaa, so no seam; after-turn wakes arm/u,
      );
      h2.timers.advance(GRACE);
      assert.equal(h2.store.wakes.schedule(id)?.armedAt, stopAt);
      h2.timers.advance(30 * SECOND);
      const again = h2.attach("scribe", { sessionId: A });
      assert.ok(
        wakes(again).some((wake) => wake.meta.schedule_id === String(id)),
        "owed, and pushed once its setter attaches",
      );
    } finally {
      h2.dispose();
    }
  } finally {
    try {
      h1.store.close();
    } catch {
      // already closed
    }
    rmSync(h1.directory, { recursive: true, force: true });
  }
});

test("snooze: an old nonce never settles a newer wake; the snooze is refused until that one is read", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const at = new Date(h.clock.now() + 5 * MINUTE).toISOString();
    const set = await h.call(shim, "schedule", { at, note: "look again" });
    const id = Number(/^schedule (\d+) set/u.exec(set.text)?.[1]);
    h.timers.advance(5 * MINUTE);
    const first = wakes(shim)[0]?.meta.nonce;
    assert.equal(
      (await h.call(shim, "schedules", { snooze: first, seconds: 60 })).ok,
      true,
    );
    h.timers.advance(MINUTE);
    const second = wakes(shim)[1];
    assert.ok(second, "generation 2 fired");
    const owedBefore = h.store.wakes.owed("scribe").map((wake) => wake.id);
    assert.equal(owedBefore.length, 1);

    const stale = await h.call(shim, "schedules", {
      snooze: first,
      seconds: 60,
    });
    assert.equal(stale.ok, false);
    assert.match(
      stale.text,
      /a newer wake of schedule \d+ is owed; read it first/u,
    );
    assert.deepEqual(
      h.store.wakes.owed("scribe").map((wake) => wake.id),
      owedBefore,
      "the newer wake is still owed",
    );
    assert.equal(h.store.wakes.schedule(id)?.snoozes, 1);

    const fresh = await h.call(shim, "schedules", {
      snooze: second.meta.nonce,
      seconds: 60,
    });
    assert.equal(fresh.ok, true, fresh.text);
    assert.equal(h.store.wakes.owed("scribe").length, 0);
  } finally {
    h.dispose();
  }
});

test("snooze counts against the caps: a full session can't snooze one back to active", async () => {
  const h = harness(
    testConfig({ limits: { schedulesPerSession: 1, schedulesPerEar: 1 } }),
  );
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const at = (ms: number) => new Date(h.clock.now() + ms).toISOString();
    await h.call(shim, "schedule", { at: at(MINUTE), note: "first" });
    h.timers.advance(MINUTE);
    const nonce = wakes(shim)[0]?.meta.nonce;
    assert.equal(
      (await h.call(shim, "schedule", { at: at(MINUTE), note: "second" })).ok,
      true,
    );
    const refused = await h.call(shim, "schedules", {
      snooze: nonce,
      seconds: 60,
    });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /limit per session is 1/u);
  } finally {
    h.dispose();
  }
});

test("valid_from and valid_until name their own key when malformed", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    for (const key of ["valid_from", "valid_until"]) {
      const refused = await h.call(shim, "schedule", {
        at: new Date(h.clock.now() + MINUTE).toISOString(),
        note: "n",
        [key]: "tomorrow",
      });
      assert.equal(refused.ok, false);
      assert.match(
        refused.text,
        new RegExp(`^${key} must be an ISO 8601 time`, "u"),
      );
    }
  } finally {
    h.dispose();
  }
});

test("offer: never while request_compaction would refuse (a standing hold, the cooldown, a swap)", async () => {
  const h = harness(compactionConfig());
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const report = () =>
      cliMessage(h, {
        type: "pressure",
        sessionId: A,
        event: "PostToolUse",
        tokens: 460_000,
        band: 3,
        boundary: null,
        at: h.clock.now(),
      });
    const open = await report();
    assert.equal(open.ok, true, open.text);
    assert.deepEqual(open.compaction, {}, "offered");

    const hold = await h.call(shim, "hold_compaction", {
      reason: "waiting on CI",
    });
    assert.equal(hold.ok, true, hold.text);
    h.timers.advance(1);
    assert.equal((await report()).compaction, undefined, "a standing hold");
    await h.call(shim, "hold_compaction", { release: true });
    h.timers.advance(1);
    assert.deepEqual((await report()).compaction, {});

    const elective = (
      h.daemon as unknown as {
        elective: { cooldownUntil: Map<string, number> };
      }
    ).elective;
    elective.cooldownUntil.set("scribe", h.clock.now() + 10 * MINUTE);
    h.timers.advance(1);
    assert.equal((await report()).compaction, undefined, "the cooldown");
    elective.cooldownUntil.delete("scribe");

    const swap = (
      h.daemon as unknown as {
        accountSwap: { active: (ear: string) => boolean };
      }
    ).accountSwap;
    const real = swap.active.bind(swap);
    swap.active = () => true;
    h.timers.advance(1);
    assert.equal((await report()).compaction, undefined, "an account swap");
    swap.active = real;
  } finally {
    h.dispose();
  }
});

function compactionConfig(): Config {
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
        compaction: { enabled: true, tmuxTarget: "seat:0.0" },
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

function runHook(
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
      [
        "--disable-warning=ExperimentalWarning",
        CLI,
        "pressure",
        "--hook",
        "--ear",
        "scribe",
      ],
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
