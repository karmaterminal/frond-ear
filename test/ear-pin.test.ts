/**
 * The ear's pin (#235). A CLI the seat's session runs (Copilot, Codex, a lane script)
 * inherits the session's CLAUDE_PID, so its SessionStart hook passed as the seat's own
 * /clear (#111) and turned the holder to the stray session: promises orphaned, wake grants
 * dropped, an elective compaction or an account swap disturbed, a no-holder arm overwritten.
 * A pinned ear takes no session but its pin, by hook or by hello; an unpinned ear turns the
 * holder on a hook from its own Claude process only for a clear or resume source.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { AccountSwapDriver } from "../src/account-swap.ts";
import { DaemonTimeoutError } from "../src/client.ts";
import { parseConfig } from "../src/config.ts";
import { ELECTIVE_LIMITS, type TmuxRunner } from "../src/elective.ts";
import { LETTER_HINT } from "../src/letters.ts";
import type { DaemonMessage } from "../src/protocol.ts";
import { runPin } from "../src/pin-cli.ts";
import { listenUnix } from "../src/server.ts";
import { CHANNEL, PRINCIPAL, ROOM, harness, testConfig } from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const STRAY = "cccccccc-1111-2222-3333-444444444444";
const D = "dddddddd-1111-2222-3333-444444444444";
/** The seat's Claude Code process: the holding shim's parent, and every hook's CLAUDE_PID. */
const HOST = 4242;
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

const PINNED_TO_A = (session: string) =>
  `ear scribe is pinned to aaaaaaaa; session ${session} not taken; to move the pin on purpose: frond-ear pin --ear scribe --session <id>`;

const PINNED_TO_B = (session: string) =>
  `ear scribe is pinned to bbbbbbbb; session ${session} not taken; to move the pin on purpose: frond-ear pin --ear scribe --session <id>`;

let nextId = 40_000;

/** One CLI request, as `frond-ear release --hook`, `pressure --hook` or `pin` send it. */
async function cli(
  h: H,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  const client = h.attach(undefined, { role: "cli" });
  const id = ++nextId;
  await client.send({ id, ear: "scribe", ...fields } as never);
  const result = client.connection.results().find((item) => item.id === id);
  assert.ok(result, `${String(fields.type)} answered`);
  return result;
}

const release = (
  h: H,
  fields: { sessionId: string; source?: string; hostPid?: number },
) => cli(h, { type: "release", ...fields });

const pressure = (h: H, fields: { sessionId: string; hostPid?: number }) =>
  cli(h, {
    type: "pressure",
    tokens: 1_000,
    band: null,
    boundary: null,
    at: h.clock.now(),
    event: "PostToolUse",
    ...fields,
  });

const pin = (h: H, sessionId: string | null) =>
  cli(h, { type: "pin", sessionId });

function row(h: H): Record<string, unknown> & {
  schedules: Record<string, unknown>;
} {
  const status = h.daemon.status("scribe") as {
    ears: Array<
      Record<string, unknown> & { schedules: Record<string, unknown> }
    >;
  };
  const ear = status.ears[0];
  assert.ok(ear);
  return ear;
}

function welcome(
  shim: Shim,
): Extract<DaemonMessage, { type: "welcome" }> | undefined {
  return shim.connection.received.find(
    (item): item is Extract<DaemonMessage, { type: "welcome" }> =>
      item.type === "welcome",
  );
}

function detached(shim: Shim): number {
  return shim.connection.received.filter((item) => item.type === "detached")
    .length;
}

function logged(h: H, event: string): Array<Record<string, unknown>> {
  return h.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === event);
}

const PROMISE = {
  idem_key: "pin-1",
  reason: "a promise the stray must not orphan",
  body: "look again at the room",
  assumed: [
    {
      claim: "figs answers in the room",
      evidence: "the room",
      settle: {
        check: "room_message",
        chat_id: ROOM,
        author_id: PRINCIPAL,
        expect: "present",
      },
    },
  ],
  in_seconds: 600,
};

function promiseState(h: H, id: number): unknown {
  const db = new DatabaseSync(join(h.directory, "ear.db"), { readOnly: true });
  try {
    return (
      db.prepare("SELECT state FROM promises WHERE id = ?").get(id) as {
        state: unknown;
      }
    ).state;
  } finally {
    db.close();
  }
}

/** A holder on A with a live promise and a wake grant, pinned to A. */
async function pinnedHolder(h: H): Promise<{ shim: Shim; promise: number }> {
  const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
  const pinned = await pin(h, A);
  assert.equal(pinned.ok, true, pinned.text);
  const made = await h.call(shim, "promise", PROMISE);
  assert.equal(made.ok, true, made.text);
  const promise = Number(/^promise (\d+) made/u.exec(made.text)?.[1]);
  h.store.setCanticleWakeGrant({
    ear: "scribe",
    station: "s1",
    stream: "alerts",
    cls: "notice",
    sessionId: A,
    grantedAt: h.clock.now(),
    expiresAt: h.clock.now() + 3_600_000,
  });
  return { shim, promise };
}

function assertUntouched(h: H, shim: Shim, promise: number): void {
  assert.equal(row(h).sessionId, A, "the holder is still A");
  assert.equal(row(h).schedules.holderIdentity, "known", "no doubt");
  assert.equal(promiseState(h, promise), "pending", "A's promise is live");
  assert.equal(
    h.store.canticleWakeGrants("scribe").length,
    1,
    "A's wake grant stands",
  );
  assert.equal(
    h.store.runtimeState("session.turn.scribe"),
    undefined,
    "no turn kept",
  );
  assert.equal(detached(shim), 0);
}

// ---- case 1 --------------------------------------------------------------------------

test("pin: a stray session with the holder's CLAUDE_PID is refused via release and via pressure; holder, promise and grant unchanged", async () => {
  const h = harness();
  try {
    const { shim, promise } = await pinnedHolder(h);
    assert.equal(row(h).pin, "aaaaaaaa");

    // Copilot's SessionStart says source "new"; a /clear says "clear". Neither is the pin.
    for (const source of ["new", "clear"]) {
      const stray = await release(h, {
        sessionId: STRAY,
        source,
        hostPid: HOST,
      });
      assert.equal(stray.ok, false);
      assert.equal(stray.text, PINNED_TO_A("cccccccc"));
      assertUntouched(h, shim, promise);
    }

    const read = await pressure(h, { sessionId: STRAY, hostPid: HOST });
    assert.equal(read.ok, false);
    assert.equal(read.text, PINNED_TO_A("cccccccc"));
    assertUntouched(h, shim, promise);

    // An untied stray hook (no CLAUDE_PID) puts the pinned holder in no doubt either.
    const untied = await pressure(h, { sessionId: STRAY });
    assert.equal(untied.ok, false);
    assertUntouched(h, shim, promise);

    const refusals = logged(h, "ear.pin_refused");
    assert.deepEqual(
      refusals.map((entry) => [entry.via, entry.source]),
      [
        ["release", "new"],
        ["release", "clear"],
        ["pressure", "PostToolUse"],
        ["pressure", "PostToolUse"],
      ],
    );
    assert.equal(refusals[0]?.level, "warn");
    assert.equal(refusals[0]?.pin, "aaaaaaaa");
    assert.equal(refusals[0]?.sessionId, "cccccccc");
    assert.ok(
      !refusals.some((entry) =>
        [STRAY, A].some((id) => JSON.stringify(entry).includes(id)),
      ),
      "short ids only",
    );
  } finally {
    h.dispose();
  }
});

// ---- case 2 --------------------------------------------------------------------------

test("pin: a stray release with no holder overwrites no arm", async () => {
  const h = harness();
  try {
    assert.equal((await pin(h, A)).ok, true);
    const own = await release(h, { sessionId: A, source: "startup" });
    assert.equal(own.ok, true, own.text);
    const armed = h.store.runtimeState("letters.armed.scribe");
    assert.ok(armed, "the pinned session's start arms its letters");

    const stray = await release(h, {
      sessionId: STRAY,
      source: "new",
      hostPid: HOST,
    });
    assert.equal(stray.ok, false);
    assert.equal(stray.text, PINNED_TO_A("cccccccc"));
    assert.equal(
      h.store.runtimeState("letters.armed.scribe"),
      armed,
      "the arm is A's still",
    );
  } finally {
    h.dispose();
  }
});

// ---- case 3 --------------------------------------------------------------------------

const IDLE_BOX = [
  "⏺ Done.",
  "",
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────────────────────╯",
  "  ? for shortcuts",
].join("\n");

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("pin: a stray release during an elective compaction leaves it fired, and the pinned session's compact proves it", async () => {
  const tmux: TmuxRunner = async (argv) => {
    if (argv.includes("display-message")) {
      return { code: 0, stdout: `%7 ${HOST}\n` };
    }
    if (argv.includes("capture-pane")) {
      return { code: 0, stdout: IDLE_BOX };
    }
    return { code: 0, stdout: "" };
  };
  const base = testConfig();
  const config = parseConfig({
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
        compaction: { enabled: true, tmuxTarget: "seat-scribe" },
      },
    },
  });
  const h = harness(config, { tmux });
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    await h.call(shim, "leave_letter", { reason: "seam", body: "threads" });
    const asked = await h.call(shim, "request_compaction", {
      reason: "a clean seam",
      focus: "keep the PR thread",
    });
    assert.equal(asked.ok, true, asked.text);
    const stop = await cli(h, {
      type: "compact_seam",
      sessionId: A,
      event: "Stop",
    });
    assert.equal(stop.ok, true, stop.text);
    h.timers.advance(ELECTIVE_LIMITS.settleMs);
    await settle();
    h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
    await settle();
    const compaction = () =>
      row(h).compaction as {
        state: string;
        last: { state: string; why: string } | null;
      };
    assert.equal(compaction().state, "fired");

    const stray = await release(h, {
      sessionId: STRAY,
      source: "startup",
      hostPid: HOST,
    });
    assert.equal(stray.ok, false);
    assert.equal(compaction().state, "fired", "the stray failed nothing");
    assert.equal(compaction().last, null);

    const own = await release(h, { sessionId: A, source: "compact" });
    assert.equal(own.ok, true, own.text);
    assert.equal(compaction().last?.state, "done");
  } finally {
    h.dispose();
  }
});

/** An account swap that only records what it is told (the real one is exercised elsewhere). */
class SwapSpy {
  public readonly starts: unknown[][] = [];
  public async arm(): Promise<string> {
    return "not armed: a spy";
  }
  public async seam(): Promise<string> {
    return "none";
  }
  public async resume(): Promise<string> {
    return "none";
  }
  public async rollback(): Promise<string> {
    return "none";
  }
  public async recover(): Promise<string> {
    return "none";
  }
  public async expire(): Promise<string> {
    return "none";
  }
  public sessionStart(...args: unknown[]): void {
    this.starts.push(args);
  }
  public liveTrusted(): boolean {
    return true;
  }
  public active(): boolean {
    return false;
  }
  public view(): object {
    return {};
  }
}

test("pin: a stray release never reaches an account swap's resume wait; the pinned session's does", async () => {
  const spy = new SwapSpy();
  const h = harness(testConfig(), {
    accountSwap: () => spy as unknown as AccountSwapDriver,
  });
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    await release(h, { sessionId: STRAY, source: "new", hostPid: HOST });
    assert.deepEqual(spy.starts, [], "the swap heard no stray start");
    await release(h, { sessionId: A, source: "resume", hostPid: HOST + 1 });
    assert.deepEqual(spy.starts, [["scribe", A, HOST + 1]]);
  } finally {
    h.dispose();
  }
});

test("unpinned: a startup release from the holder's own Claude reaches neither the elective's proof nor the swap's resume wait (#238 item 2)", async () => {
  const tmux: TmuxRunner = async (argv) => {
    if (argv.includes("display-message")) {
      return { code: 0, stdout: `%7 ${HOST}\n` };
    }
    if (argv.includes("capture-pane")) {
      return { code: 0, stdout: IDLE_BOX };
    }
    return { code: 0, stdout: "" };
  };
  const base = testConfig();
  const config = parseConfig({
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
        compaction: { enabled: true, tmuxTarget: "seat-scribe" },
      },
    },
  });
  const spy = new SwapSpy();
  const h = harness(config, {
    tmux,
    accountSwap: () => spy as unknown as AccountSwapDriver,
  });
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal(row(h).pin, null, "unpinned");
    await h.call(shim, "leave_letter", { reason: "seam", body: "threads" });
    const asked = await h.call(shim, "request_compaction", {
      reason: "a clean seam",
      focus: "keep the PR thread",
    });
    assert.equal(asked.ok, true, asked.text);
    const stop = await cli(h, {
      type: "compact_seam",
      sessionId: A,
      event: "Stop",
    });
    assert.equal(stop.ok, true, stop.text);
    h.timers.advance(ELECTIVE_LIMITS.settleMs);
    await settle();
    h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
    await settle();
    const compaction = () =>
      row(h).compaction as {
        state: string;
        last: { state: string; why: string } | null;
      };
    assert.equal(compaction().state, "fired");

    // A CLI the session ran inherits CLAUDE_PID: its startup is not a turn, and now it
    // disturbs nothing before it is refused.
    const stray = await release(h, {
      sessionId: STRAY,
      source: "startup",
      hostPid: HOST,
    });
    assert.equal(stray.ok, false);
    assert.match(stray.text, /only for a \/clear or a \/resume/u);
    assert.equal(compaction().state, "fired", "the stray failed nothing");
    assert.equal(compaction().last, null);
    assert.deepEqual(spy.starts, [], "the swap heard no stray start");
    assert.equal(row(h).sessionId, A);
    assert.equal(logged(h, "ear.turn_refused_source").length, 1);

    const own = await release(h, { sessionId: A, source: "compact" });
    assert.equal(own.ok, true, own.text);
    assert.equal(compaction().last?.state, "done");
    assert.deepEqual(spy.starts, [["scribe", A, 0]]);
  } finally {
    h.dispose();
  }
});

test("unpinned control: a start from another Claude process, or the holder's own /clear, still reaches the swap's resume wait (#238 item 2)", async () => {
  const spy = new SwapSpy();
  const h = harness(testConfig(), {
    accountSwap: () => spy as unknown as AccountSwapDriver,
  });
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    // Another process's start is what abandons a resume wait (#181 §4): kept.
    const other = await release(h, {
      sessionId: STRAY,
      source: "startup",
      hostPid: HOST + 7,
    });
    assert.equal(other.ok, false);
    assert.deepEqual(spy.starts, [["scribe", STRAY, HOST + 7]]);
    // The holder's own /clear is a turn: heard, and the holder turns.
    const cleared = await release(h, {
      sessionId: B,
      source: "clear",
      hostPid: HOST,
    });
    assert.equal(cleared.ok, true, cleared.text);
    assert.deepEqual(spy.starts.at(-1), ["scribe", B, HOST]);
    assert.equal(row(h).sessionId, B);
  } finally {
    h.dispose();
  }
});

// ---- case 4 --------------------------------------------------------------------------

test("pin: the pinned session passes: its compact delivers letters, a --resume in a new process attaches, a shim restart through a kept turn is taken", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    const left = await h.call(shim, "leave_letter", {
      reason: "the seam",
      body: "threads in flight",
    });
    assert.equal(left.ok, true, left.text);
    const compacted = await release(h, { sessionId: A, source: "compact" });
    assert.equal(compacted.ok, true, compacted.text);
    assert.equal(
      shim.connection.events().filter((event) => event.meta.kind === "letter")
        .length,
      1,
      "the letter came back",
    );

    // `claude --resume A`: a new Claude process, a new shim, the same session id.
    shim.close();
    const resumed = h.attach("scribe", { sessionId: A, hostPids: [5151] });
    assert.equal(welcome(resumed)?.attached, true);
    const hook = await release(h, {
      sessionId: A,
      source: "resume",
      hostPid: 5151,
    });
    assert.equal(hook.ok, true, hook.text);

    // A deliberate /clear to B, pinned on purpose, then the same shim reconnects with
    // its spawn-time id A: the kept turn says B, which is the pin.
    assert.equal((await pin(h, B)).ok, true);
    const cleared = await release(h, {
      sessionId: B,
      source: "clear",
      hostPid: 5151,
    });
    assert.equal(cleared.ok, true, cleared.text);
    assert.equal(row(h).sessionId, B);
    resumed.close();
    const restarted = h.attach("scribe", { sessionId: A, hostPids: [5151] });
    assert.equal(welcome(restarted)?.attached, true, welcome(restarted)?.error);
    assert.equal(row(h).sessionId, B);
    assert.equal(row(h).attached, true);
  } finally {
    h.dispose();
  }
});

// ---- case 5 --------------------------------------------------------------------------

test("pin: a /clear under a pin is refused; once pinned to the new id, the same release turns the holder", async () => {
  const h = harness();
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    const clear = { sessionId: B, source: "clear", hostPid: HOST };
    const refused = await release(h, clear);
    assert.equal(refused.ok, false);
    assert.equal(refused.text, PINNED_TO_A("bbbbbbbb"));
    assert.equal(row(h).sessionId, A);

    const moved = await pin(h, B);
    assert.equal(moved.ok, true, moved.text);
    assert.match(moved.text, /pinned to bbbbbbbb \(was aaaaaaaa\)/u);
    assert.equal(row(h).pin, "bbbbbbbb");
    const turned = await release(h, clear);
    assert.equal(turned.ok, true, turned.text);
    assert.equal(row(h).sessionId, B);
  } finally {
    h.dispose();
  }
});

test("pin: after a re-pin to the cleared session, its compact hook alone moves nothing and its next pressure hook moves the ear", async () => {
  const h = harness();
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    await release(h, { sessionId: B, source: "clear", hostPid: HOST });
    assert.equal((await pin(h, B)).ok, true);
    const compact = await release(h, {
      sessionId: B,
      source: "compact",
      hostPid: HOST,
    });
    assert.equal(compact.ok, false);
    assert.equal(row(h).sessionId, A);
    const read = await pressure(h, { sessionId: B, hostPid: HOST });
    assert.equal(read.ok, true, read.text);
    assert.equal(row(h).sessionId, B);
  } finally {
    h.dispose();
  }
});

/**
 * A deliberate /clear to B refused under the pin, then `pin --session B`, then the daemon
 * restarts before B's first hook (#236 review): the same shim says hello with its spawn-time
 * id A from the same Claude process. Returns the restarted daemon; the caller disposes it.
 */
async function repinThenRestart(
  options: { bootId?: string | null } = {},
): Promise<{ h2: H; dir: string }> {
  const h1 = harness(testConfig(), options);
  const path = join(h1.directory, "ear.db");
  const shim = h1.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
  assert.equal((await pin(h1, A)).ok, true);
  const refused = await release(h1, {
    sessionId: B,
    source: "clear",
    hostPid: HOST,
  });
  assert.equal(refused.ok, false);
  const moved = await pin(h1, B);
  assert.equal(moved.ok, true, moved.text);
  assert.equal(row(h1).sessionId, A, "nothing turned it yet");
  shim.close();
  h1.daemon.shutdown();
  h1.store.close();
  const h2 = harness(testConfig(), { ...options, path });
  h2.clock.value = h1.clock.now();
  return { h2, dir: h1.directory };
}

test("pin: a re-pin after a deliberate /clear survives a daemon restart before the new session's first hook; another process's hello with the old id is refused", async () => {
  const { h2, dir } = await repinThenRestart();
  try {
    // A CLI under the same Claude (the seat's process deeper than index 0), then a new
    // Claude process: each names the old id A, and neither is the pinned seat.
    for (const hostPids of [
      [9000, 9001, HOST, 1200],
      [5151, 1200],
    ]) {
      const stray = h2.attach("scribe", { sessionId: A, hostPids });
      assert.equal(welcome(stray)?.attached, false, String(hostPids));
      assert.equal(welcome(stray)?.error, PINNED_TO_B("aaaaaaaa"));
    }
    const refusals = logged(h2, "ear.pin_refused").length;

    const seat = h2.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    assert.equal(
      row(h2).sessionId,
      B,
      "the shim speaks for the pinned session",
    );
    assert.equal(logged(h2, "ear.pin_refused").length, refusals);
    // B's own hooks are the holder's.
    const read = await pressure(h2, { sessionId: B, hostPid: HOST });
    assert.equal(read.ok, true, read.text);
    const compacted = await release(h2, { sessionId: B, source: "compact" });
    assert.equal(compacted.ok, true, compacted.text);
  } finally {
    h2.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pin: the re-pin's binding to the seat's process holds only in the boot it was made in, and a pin set with no holder makes none", async () => {
  const { h2, dir } = await repinThenRestart();
  try {
    // After a reboot the seat's pid may name another process: the binding is void.
    const bound = h2.store.runtimeState("ear.pin_host.scribe");
    assert.ok(bound, "the re-pin bound the seat's process");
    h2.store.setRuntimeState(
      "ear.pin_host.scribe",
      JSON.stringify({ ...JSON.parse(bound), bootId: "another-boot" }),
    );
    const reused = h2.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal(welcome(reused)?.attached, false);
    assert.equal(welcome(reused)?.error, PINNED_TO_B("aaaaaaaa"));
  } finally {
    h2.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
  const h = harness();
  try {
    assert.equal((await pin(h, B)).ok, true);
    assert.equal(h.store.runtimeState("ear.pin_host.scribe"), undefined);
    const hello = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal(welcome(hello)?.attached, false, "as before: A is not B");
    // Clearing the pin clears a binding with it.
    const holder = h.attach("scribe", { sessionId: B, hostPids: [HOST] });
    assert.equal(welcome(holder)?.attached, true);
    assert.equal((await pin(h, D)).ok, true);
    assert.ok(h.store.runtimeState("ear.pin_host.scribe"));
    assert.equal((await pin(h, null)).ok, true);
    assert.equal(h.store.runtimeState("ear.pin_host.scribe"), undefined);
  } finally {
    h.dispose();
  }
});

test("pin: once the pinned session attaches as itself, the re-pin's binding is gone and the old process's shim can't take the ear back (#238)", async () => {
  const { h2, dir } = await repinThenRestart();
  try {
    assert.ok(h2.store.runtimeState("ear.pin_host.scribe"), "bound at re-pin");
    // B in a Claude process of its own: its shim's spawn-time id is the pin.
    const seat = h2.attach("scribe", { sessionId: B, hostPids: [5151, 1200] });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    assert.equal(
      h2.store.runtimeState("ear.pin_host.scribe"),
      undefined,
      "the pinned session speaks for itself now",
    );
    // The old process, in the same boot, says hello with its spawn-time id A.
    const old = h2.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
    assert.equal(welcome(old)?.attached, false);
    assert.equal(welcome(old)?.error, PINNED_TO_B("aaaaaaaa"));
    assert.equal(detached(seat), 0, "B is not superseded");
    assert.equal(row(h2).sessionId, B);
  } finally {
    h2.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pin: where the host has no boot id (off Linux), a re-pin binds no process, and a binding left in the store never matches (#238)", async () => {
  const { h2, dir } = await repinThenRestart({ bootId: null });
  try {
    assert.equal(
      h2.store.runtimeState("ear.pin_host.scribe"),
      undefined,
      "no binding without a boot id to bound it",
    );
    const seat = h2.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
    assert.equal(welcome(seat)?.attached, false);
    assert.equal(welcome(seat)?.error, PINNED_TO_B("aaaaaaaa"));
    // One written with no boot id (by an earlier head) is void too: null names no boot.
    h2.store.setRuntimeState(
      "ear.pin_host.scribe",
      JSON.stringify({ spawned: A, hostPid: HOST, bootId: null }),
    );
    const again = h2.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
    assert.equal(welcome(again)?.attached, false);
    assert.equal(welcome(again)?.error, PINNED_TO_B("aaaaaaaa"));
  } finally {
    h2.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- case 6 --------------------------------------------------------------------------

test("pin: a stray hello is refused and the holder is sent no detached", async () => {
  const h = harness();
  try {
    const holder = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(h, A)).ok, true);
    const stray = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [9000, 9001],
    });
    assert.equal(welcome(stray)?.attached, false);
    assert.equal(welcome(stray)?.error, PINNED_TO_A("cccccccc"));
    const nameless = h.attach("scribe", { hostPids: [9100] });
    assert.equal(welcome(nameless)?.attached, false);
    assert.equal(welcome(nameless)?.error, PINNED_TO_A("(none)"));
    assert.equal(detached(holder), 0);
    assert.equal(row(h).sessionId, A);
    assert.equal(row(h).attached, true);
    assert.deepEqual(
      logged(h, "ear.pin_refused").map((entry) => entry.via),
      ["hello", "hello"],
    );
    // The holder still holds: its tools work.
    const status = await h.call(holder, "ear_status", {});
    assert.equal(status.ok, true);
  } finally {
    h.dispose();
  }
});

// ---- case 8 --------------------------------------------------------------------------

test("unpinned: a startup (or source-less, or Copilot new) release with the holder's CLAUDE_PID does not turn the holder", async () => {
  const h = harness();
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    for (const source of ["startup", "new", "compact", undefined]) {
      const stray = await release(h, {
        sessionId: STRAY,
        ...(source === undefined ? {} : { source }),
        hostPid: HOST,
      });
      assert.equal(stray.ok, false, `source ${String(source)}`);
      assert.match(stray.text, /only for a \/clear or a \/resume/u);
      assert.equal(row(h).sessionId, A, `source ${String(source)}`);
      assert.equal(row(h).schedules.holderIdentity, "known");
      assert.equal(h.store.runtimeState("session.turn.scribe"), undefined);
    }
    assert.equal(logged(h, "ear.turn_refused_source").length, 4);
  } finally {
    h.dispose();
  }
});

test("unpinned residual, as the runbook names it: a stray CLI's pressure report with the holder's CLAUDE_PID turns the holder; pinning refuses it (#238 item 1)", async () => {
  const h = harness();
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    // A pressure report carries no source: the #111 backstop takes it for a /resume.
    await pressure(h, { sessionId: STRAY, hostPid: HOST });
    assert.equal(row(h).sessionId, STRAY, "unpinned: the stray holds the ear");
  } finally {
    h.dispose();
  }
  // The cure the runbook gives, in the order a seat uses it: pin its own session first,
  // before any stray comes (🌿 on #247). The same report is then refused.
  const pinned = harness();
  try {
    pinned.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal((await pin(pinned, A)).ok, true);
    await pressure(pinned, { sessionId: STRAY, hostPid: HOST });
    assert.equal(row(pinned).sessionId, A, "pinned: nothing turns");
    assert.deepEqual(
      logged(pinned, "ear.pin_refused").map((entry) => entry.via),
      ["pressure"],
    );
  } finally {
    pinned.dispose();
  }
});

// ---- case 9 --------------------------------------------------------------------------

test("unpinned: as before #235: a tied /clear turns, an untied hook falls in doubt, a new process's hello takes the ear", async () => {
  const h = harness();
  try {
    const holder = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    assert.equal(row(h).pin, null);
    const cleared = await release(h, {
      sessionId: B,
      source: "clear",
      hostPid: HOST,
    });
    assert.equal(cleared.ok, true, cleared.text);
    assert.equal(row(h).sessionId, B);

    const untied = await release(h, { sessionId: STRAY, source: "clear" });
    assert.equal(untied.ok, false);
    assert.match(untied.text, /in doubt/u);
    assert.equal(row(h).schedules.holderIdentity, "in-doubt");

    const fresh = h.attach("scribe", { sessionId: D, hostPids: [5151] });
    assert.equal(welcome(fresh)?.attached, true);
    assert.equal(row(h).sessionId, D);
    assert.equal(detached(holder), 1);
    // A freshly started seat isn't left deaf: its own startup hook names the session its
    // new shim attached with, so the clear/resume rule never comes into it.
    const started = await release(h, {
      sessionId: D,
      source: "startup",
      hostPid: 5151,
    });
    assert.equal(started.ok, true, started.text);
    assert.equal(row(h).sessionId, D);
    assert.equal(logged(h, "ear.turn_refused_source").length, 0);
    assert.equal(logged(h, "ear.pin_refused").length, 0);
  } finally {
    h.dispose();
  }
});

// ---- the pin request -----------------------------------------------------------------

test("pin request: only a CLI client; a well-formed id; never a pull target; cleared with null or an empty id", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    await shim.send({ type: "pin", id: 7, ear: "scribe", sessionId: STRAY });
    const fromShim = shim.connection.results().find((item) => item.id === 7);
    assert.equal(fromShim?.ok, false);
    assert.match(fromShim?.text ?? "", /only a CLI client/u);
    assert.equal(row(h).pin, null);

    for (const bad of ["has space", "x".repeat(129), "-leading", 42]) {
      const refused = await pin(h, bad as never);
      assert.equal(refused.ok, false, String(bad));
      assert.equal(row(h).pin, null);
    }
    const unknown = await cli(h, { type: "pin", ear: "nope", sessionId: A });
    assert.equal(unknown.ok, false);

    const set = await pin(h, B);
    assert.equal(set.ok, true);
    assert.match(set.text, /held by aaaaaaaa now/u);
    assert.equal(row(h).pin, "bbbbbbbb");
    assert.equal(row(h).sessionId, A, "a pin moves no holder");
    assert.equal(logged(h, "ear.pinned").length, 1);
    for (const clear of [null, ""]) {
      assert.equal((await pin(h, B)).ok, true);
      const cleared = await pin(h, clear);
      assert.equal(cleared.ok, true, cleared.text);
      assert.equal(row(h).pin, null);
    }
  } finally {
    h.dispose();
  }
  const pull = harness(
    testConfig({
      ears: {
        scribe: {
          target: "codex",
          dms: true,
          attachCanary: false,
          channels: {},
        },
      },
    }),
  );
  try {
    const refused = await pin(pull, A);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /pull target/u);
    assert.equal(pull.store.runtimeState("ear.pin.scribe"), undefined);
  } finally {
    pull.dispose();
  }
});

// ---- case 10: the CLI, through a real socket -----------------------------------------

function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdin = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...argv], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.stdin.end(stdin);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("pin CLI: frond-ear pin sets and clears; a refused release --hook exits 0 with the line and no letter hint; without --hook, 1", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fe-pin-"));
  const socketPath = join(directory, "d.sock");
  const h = harness();
  const server = await listenUnix(h.daemon, socketPath);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: directory,
    FROND_EAR_SOCKET: socketPath,
    FROND_EAR_TCP: "",
    CLAUDE_PID: String(HOST),
  };
  try {
    h.attach("scribe", { sessionId: A, hostPids: [HOST] });
    const set = await run(["pin", "--ear", "scribe", "--session", A], env);
    assert.equal(set.code, 0, set.stderr);
    assert.equal(set.stdout, "frond-ear: ear scribe is pinned to aaaaaaaa\n");
    assert.equal(row(h).pin, "aaaaaaaa");

    const hooked = await run(
      ["release", "--ear", "scribe", "--hook"],
      env,
      JSON.stringify({ session_id: STRAY, source: "new" }),
    );
    assert.equal(hooked.code, 0);
    assert.equal(hooked.stdout, `frond-ear: ${PINNED_TO_A("cccccccc")}\n`);
    assert.ok(!hooked.stdout.includes(LETTER_HINT), "no letter hint");
    assert.equal(row(h).sessionId, A);

    const bare = await run(
      ["release", "--ear", "scribe", "--session", STRAY, "--source", "clear"],
      env,
    );
    assert.equal(bare.code, 1);
    assert.equal(bare.stdout, `frond-ear: ${PINNED_TO_A("cccccccc")}\n`);

    const own = await run(
      ["release", "--ear", "scribe", "--hook"],
      env,
      JSON.stringify({ session_id: A, source: "compact" }),
    );
    assert.equal(own.code, 0);
    assert.ok(own.stdout.includes(LETTER_HINT), "the pinned session's hint");

    for (const argv of [
      ["pin", "--ear", "scribe"],
      ["pin", "--session", A],
      ["pin", "--ear", "scribe", "--session", A, "--clear"],
      ["pin", "--ear", "scribe", "--session", "has space"],
    ]) {
      const bad = await run(argv, env);
      assert.equal(bad.code, 1, argv.join(" "));
      assert.equal(bad.stdout, "");
    }
    assert.equal(row(h).pin, "aaaaaaaa");
    const cleared = await run(["pin", "--ear", "scribe", "--clear"], env);
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.match(cleared.stdout, /not pinned \(was aaaaaaaa\)/u);
    assert.equal(row(h).pin, null);

    const down = await run(["pin", "--ear", "scribe", "--session", A], {
      ...env,
      FROND_EAR_SOCKET: join(directory, "absent.sock"),
    });
    assert.equal(down.code, 1);
    assert.match(down.stderr, /nothing pinned/u);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    h.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('pin CLI: a lost reply is an unknown outcome, never "nothing pinned"; only an unreached daemon pinned nothing (#236 review)', async () => {
  const pinIo = (fail: () => never) => {
    let stderr = "";
    let applied = 0;
    return {
      io: {
        stdout: { write: () => true },
        stderr: { write: (text: string) => (stderr += text) },
        env: {},
        request: async () => {
          applied += 1; // the daemon took the pin; its reply never arrived
          return fail();
        },
      },
      stderr: () => stderr,
      applied: () => applied,
    };
  };
  for (const lost of [
    () => {
      throw new DaemonTimeoutError("the daemon did not answer within 5000ms");
    },
    () => {
      throw new Error("daemon closed the connection");
    },
    () => {
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    },
  ]) {
    const run = pinIo(lost);
    const code = await runPin(["--ear", "scribe", "--session", A], run.io);
    assert.equal(code, 1);
    assert.equal(run.applied(), 1);
    assert.doesNotMatch(run.stderr(), /nothing pinned/u);
    assert.match(run.stderr(), /outcome unknown/u);
    assert.match(run.stderr(), /frond-ear status --ear scribe/u);
  }
  for (const code of ["ENOENT", "ECONNREFUSED"]) {
    const run = pinIo(() => {
      throw Object.assign(new Error(`connect ${code}`), { code });
    });
    assert.equal(await runPin(["--ear", "scribe", "--clear"], run.io), 1);
    assert.match(run.stderr(), /nothing pinned; the daemon was not reached/u);
  }
});

// ---- fe#238 item 3: the `session` message ---------------------------------------------

test("pin: a session message naming a stray session is refused via session; holder, promise and grant unchanged (#238)", async () => {
  const h = harness();
  try {
    const { shim, promise } = await pinnedHolder(h);

    await shim.send({ type: "session", sessionId: STRAY, source: "probe" });
    assertUntouched(h, shim, promise);
    // The pinned session itself still passes: nothing changes, nothing is refused.
    await shim.send({ type: "session", sessionId: A });
    assertUntouched(h, shim, promise);

    const refusals = logged(h, "ear.pin_refused");
    assert.deepEqual(
      refusals.map((entry) => [entry.via, entry.source, entry.sessionId]),
      [["session", "probe", "cccccccc"]],
    );
    assert.equal(logged(h, "ear.session_changed").length, 0);
  } finally {
    h.dispose();
  }
});

test("unpinned: a session message still turns the holder, as before #235 (#238)", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [HOST, 1200] });
    await shim.send({ type: "session", sessionId: B });
    assert.equal(row(h).sessionId, B);
    assert.equal(logged(h, "ear.session_changed").length, 1);
    assert.equal(logged(h, "ear.pin_refused").length, 0);
  } finally {
    h.dispose();
  }
});
