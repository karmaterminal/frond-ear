// Account swap wiring (#181): the daemon drives `AccountSwap` at the right events. A flip
// decision arms it (only with `accountFlip.swap.enabled`), the holder's Stop hook is its seam
// (with the hook's CLAUDE_PID), the SessionStart hook feeds its resume wait, a poll carries
// its expiry, resume and rollback, the daemon's start recovers it, and ear_status shows it.
// The swap here is a fake that records each call; what it does with them is
// test/account-swap.test.ts's. Nothing reaches a real seat, process, pane or credentials file:
// the seat and stored logins are dummies in temp dirs, the usage endpoint a fake, HOME a temp.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import type {
  AccountSwapDeps,
  AccountSwapDriver,
} from "../src/account-swap.ts";
import { SWAP_LIMITS } from "../src/account-swap.ts";
import type { QuotaAlert } from "../src/quota-alert.ts";
import type { QuotaFetch } from "../src/quota.ts";
import {
  BOT,
  CHANNEL,
  harness,
  message,
  PRINCIPAL,
  testConfig,
  type Harness,
} from "./helpers.ts";

// Config parsing resolves ~/.claude (the default config dir): a fake home, never the real one.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "swap-wiring-home-"));
mkdirSync(join(FAKE_HOME, ".claude"));
process.env.HOME = FAKE_HOME;
after(() => rmSync(FAKE_HOME, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-05T02:58:00Z");
const RESET = "2026-12-08T03:00:00+00:00";
const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const OTHER = "bbbbbbbb-1111-2222-3333-444444444444";
/** The holder shim's ancestors, nearest first: a shell, Claude Code, the pane's shell. */
const SH = 5002;
const CLAUDE = 5001;
const PANE_PID = 4242;
const CHAIN = [SH, CLAUDE, PANE_PID];

/** Dummy tokens: each says which account a usage request was for. */
const TOKENS = {
  live: "dummy-wiring-live-access",
  main: "dummy-wiring-main-access",
  spare: "dummy-wiring-spare-access",
};
const UUIDS = {
  main: "00000000-0000-4000-8000-000000000001",
  spare: "00000000-0000-4000-8000-000000000002",
};

function credentials(file: string, token: string): void {
  writeFileSync(
    file,
    JSON.stringify({ claudeAiOauth: { accessToken: token } }),
    { mode: 0o600 },
  );
  chmodSync(file, 0o600);
}

interface Seat {
  dir: string;
  store: string;
  backups: string;
  root: string;
}

function seat(): Seat {
  const root = mkdtempSync(join(tmpdir(), "swap-wiring-"));
  const dir = join(root, "seat");
  const store = join(root, "stored");
  const backups = join(root, "backups");
  for (const one of [dir, store, backups]) mkdirSync(one, { mode: 0o700 });
  credentials(join(dir, ".credentials.json"), TOKENS.live);
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: UUIDS.main } }),
  );
  credentials(join(store, "main.json"), TOKENS.main);
  credentials(join(store, "spare.json"), TOKENS.spare);
  return { dir, store, backups, root };
}

/** The scribe ear: quota alert on, two accounts, the flip on; the swap on only with `swap`. */
function config(
  s: Seat,
  options: { swap?: boolean; compaction?: boolean } = {},
) {
  return testConfig({
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" } },
        quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: s.dir },
        accounts: [
          {
            label: "main",
            credentialsFile: join(s.store, "main.json"),
            accountUuid: UUIDS.main,
          },
          {
            label: "spare",
            credentialsFile: join(s.store, "spare.json"),
            accountUuid: UUIDS.spare,
          },
        ],
        compaction: {
          enabled: options.compaction ?? false,
          tmuxTarget: "seat-scribe",
        },
        accountFlip: options.swap
          ? {
              enabled: true,
              dryRun: false,
              swap: {
                enabled: true,
                backupDir: s.backups,
                rezHoldDir: join(s.root, "rez.disabled.d"),
                rezScript: join(s.root, "seat-rez.sh"),
                provedVersions: ["2.1.316"],
                heldPollMs: 30_000,
              },
            }
          : { enabled: true, dryRun: true },
      },
    },
  });
}

/** The usage endpoint: the live seat exhausted, the stored spare below the trigger. */
const usage: QuotaFetch = async (_url, init) => {
  const auth = (init.headers as Record<string, string>).Authorization ?? "";
  const exhausted = auth === `Bearer ${TOKENS.live}`;
  return new Response(
    JSON.stringify({
      five_hour: { utilization: exhausted ? 100 : 5, resets_at: RESET },
      seven_day: { utilization: exhausted ? 100 : 10, resets_at: RESET },
    }),
    { status: 200 },
  );
};

const SETTLED = [
  "verified",
  "verified_unlabelled",
  "unconfirmed",
  "rolled_back",
  "halted",
  "abandoned",
];

/** Records every call; answers from a per-method queue, else a default. */
class FakeSwap {
  public deps: AccountSwapDeps | undefined;
  public readonly calls: Array<{ name: string; args: unknown[] }> = [];
  public phase: string | null = null;
  public why: string | null = null;
  public armExpiresAt: number | null = null;
  public rolledBack = false;
  public readonly answers: Record<string, string[]> = {};

  private answer(name: string, args: unknown[], fallback: string): string {
    this.calls.push({ name, args });
    const next = this.answers[name]?.shift() ?? fallback;
    if (
      name !== "arm" &&
      next !== "none" &&
      next !== "unreadable" &&
      !next.startsWith("not ")
    ) {
      this.phase = next;
    }
    return next;
  }

  public named(name: string): unknown[][] {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
  }

  public async arm(ear: string, input: unknown): Promise<string> {
    // As the real one: never a second swap while one is under way.
    const said = this.answer(
      "arm",
      [ear, input],
      this.phase !== null && !SETTLED.includes(this.phase)
        ? "not armed: a swap is already under way"
        : "armed: scribe moves",
    );
    if (said.startsWith("armed:")) {
      this.phase = "armed";
      this.armExpiresAt = (this.deps?.clock.now() ?? 0) + SWAP_LIMITS.armMs;
    }
    return said;
  }

  public async seam(ear: string, session: string, pid: number) {
    return this.answer("seam", [ear, session, pid], "written");
  }

  public async resume(ear: string) {
    return this.answer("resume", [ear], "verified");
  }

  public async rollback(ear: string, why: string) {
    return this.answer("rollback", [ear, why], "rolled_back");
  }

  public async recover(ear: string) {
    return this.answer("recover", [ear], this.phase ?? "none");
  }

  public async expire(ear: string) {
    return this.answer("expire", [ear], "abandoned");
  }

  public sessionStart(ear: string, session: string, pid: number): void {
    this.calls.push({ name: "sessionStart", args: [ear, session, pid] });
  }

  public liveTrusted(ear: string): boolean {
    this.calls.push({ name: "liveTrusted", args: [ear] });
    return true;
  }

  public active(ear: string): boolean {
    this.calls.push({ name: "active", args: [ear] });
    return this.phase !== null && !SETTLED.includes(this.phase);
  }

  public view(): object {
    return {
      fake: "the swap's own view",
      phase: this.phase,
      why: this.why,
      armExpiresAt: this.armExpiresAt,
      rolledBack: this.rolledBack,
    };
  }
}

function setup(
  options: { swap?: boolean; compaction?: boolean; path?: string } = {},
): { h: Harness; fake: FakeSwap; s: Seat } {
  const s = seat();
  const fake = new FakeSwap();
  const h = harness(config(s, options), {
    now: NOW,
    quotaFetch: usage,
    ...(options.path ? { path: options.path } : {}),
    accountSwap: (deps) => {
      fake.deps = deps;
      return fake as unknown as AccountSwapDriver;
    },
  });
  return { h, fake, s };
}

function done(h: Harness, s: Seat): void {
  h.dispose();
  rmSync(s.root, { recursive: true, force: true });
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await (
      h.daemon as unknown as { quotaAlert: QuotaAlert }
    ).quotaAlert.settled();
    await (
      h.daemon as unknown as { swapSettled?: () => Promise<void> }
    ).swapSettled?.();
    await flush();
  }
}

/** The timers advanced by `ms`, and what they started let run. */
async function advance(h: Harness, ms: number): Promise<void> {
  h.timers.advance(ms);
  await settle(h);
}

async function cliMessage(
  h: Harness,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  const client = h.attach(undefined, { role: "cli" });
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await client.send({ id, ear: "scribe", ...fields } as never);
  const result = client.connection.results().find((item) => item.id === id);
  assert.ok(result, `${String(fields.type)} answered`);
  return result;
}

const attach = (h: Harness, sessionId = SESSION) =>
  h.attach("scribe", { sessionId, hostPids: [...CHAIN] });

const posts = (h: Harness) =>
  h.rest.calls
    .filter((call) => call.method === "send")
    .map((call) => call.content ?? "");

function earView(h: Harness): Record<string, unknown> {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<Record<string, unknown>>;
  };
  return status.ears[0] as Record<string, unknown>;
}

// ---- off by default ---------------------------------------------------------------------------

test("swap off (the default): the daemon builds the swap and asks liveTrusted, but a flip decision never arms it", async () => {
  const { h, fake, s } = setup();
  try {
    assert.ok(fake.deps, "the daemon built its swap");
    await advance(h, 0);
    const flips = posts(h).filter((line) => line.startsWith("would flip"));
    assert.equal(flips.length, 1);
    assert.match(flips[0] ?? "", /^would flip scribe to account spare; /u);
    assert.deepEqual(fake.named("arm"), [], "a dry run never arms the swap");
    assert.deepEqual(fake.named("liveTrusted"), [["scribe"]]);
    assert.equal((earView(h).accountFlip as { dryRun: boolean }).dryRun, true);
  } finally {
    done(h, s);
  }
});

// ---- arm on the flip decision -----------------------------------------------------------------

test("swap on: the flip decision arms it with the target, the reading's epoch and the reset; the arm window's end expires it", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    await advance(h, 0);
    const arms = fake.named("arm");
    assert.equal(arms.length, 1);
    const [ear, input] = arms[0] as [string, Record<string, unknown>];
    assert.equal(ear, "scribe");
    assert.deepEqual(input, {
      target: "spare",
      origin: fake.deps?.origin("scribe"),
      resetsAt: Date.parse(RESET),
    });
    // The dry run's line still goes out, through its own path.
    assert.equal(
      posts(h).filter((line) => line.startsWith("would flip scribe")).length,
      1,
    );
    assert.equal(
      (earView(h).swap as { fake?: string }).fake,
      "the swap's own view",
      "ear_status shows the swap beside accountFlip",
    );
    assert.deepEqual(fake.named("expire"), []);
    await advance(h, SWAP_LIMITS.armMs + 1_000);
    assert.deepEqual(fake.named("expire")[0], ["scribe"]);
  } finally {
    done(h, s);
  }
});

// ---- the seam ---------------------------------------------------------------------------------

test("the holder's Stop hook is the seam: seam(ear, session, CLAUDE_PID); written is resumed at once, verified ends the polls", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    attach(h);
    // The first reading's flip decision arms it.
    await advance(h, 0);
    assert.equal(fake.phase, "armed");
    const answer = await cliMessage(h, {
      type: "compact_seam",
      sessionId: SESSION,
      event: "Stop",
      hostPid: CLAUDE,
    });
    assert.equal(answer.ok, true, answer.text);
    await settle(h);
    assert.deepEqual(fake.named("seam"), [["scribe", SESSION, CLAUDE]]);
    assert.deepEqual(fake.named("resume"), []);
    await advance(h, 0);
    assert.deepEqual(fake.named("resume"), [["scribe"]]);
    await advance(h, SWAP_LIMITS.resumePollMs * 3);
    assert.equal(fake.named("resume").length, 1, "settled: no more polls");
  } finally {
    done(h, s);
  }
});

test("a Stop from another session, or with no swap under way, is no seam; one without CLAUDE_PID gives the swap a pid it refuses", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    attach(h);
    // Nothing under way: the swap is not asked.
    await cliMessage(h, {
      type: "compact_seam",
      sessionId: SESSION,
      event: "Stop",
      hostPid: CLAUDE,
    });
    await settle(h);
    assert.deepEqual(fake.named("seam"), []);
    fake.phase = "armed";
    const other = await cliMessage(h, {
      type: "compact_seam",
      sessionId: OTHER,
      event: "Stop",
      hostPid: CLAUDE,
    });
    assert.equal(other.ok, false);
    await settle(h);
    assert.deepEqual(fake.named("seam"), [], "not the holder: no seam");
    fake.answers.seam = ["armed"];
    await cliMessage(h, {
      type: "compact_seam",
      sessionId: SESSION,
      event: "Stop",
    });
    await settle(h);
    assert.deepEqual(fake.named("seam"), [["scribe", SESSION, 0]]);
  } finally {
    done(h, s);
  }
});

// ---- the resume wait --------------------------------------------------------------------------

test("the SessionStart hook feeds the resume wait: sessionStart(ear, session, CLAUDE_PID)", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    await cliMessage(h, {
      type: "release",
      sessionId: SESSION,
      source: "resume",
      hostPid: 6001,
    });
    await cliMessage(h, {
      type: "release",
      sessionId: OTHER,
      source: "startup",
    });
    assert.deepEqual(fake.named("sessionStart"), [
      ["scribe", SESSION, 6001],
      ["scribe", OTHER, 0],
    ]);
  } finally {
    done(h, s);
  }
});

test("the poll: held_elsewhere waits swap.heldPollMs, a due rollback is polled with its why until it settles", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    attach(h);
    fake.phase = "armed";
    fake.answers.resume = ["held_elsewhere", "rollback_due"];
    fake.answers.rollback = ["rollback_due", "rolled_back"];
    await cliMessage(h, {
      type: "compact_seam",
      sessionId: SESSION,
      event: "Stop",
      hostPid: CLAUDE,
    });
    await settle(h);
    await advance(h, 0);
    assert.equal(fake.named("resume").length, 1);
    assert.equal(fake.phase, "held_elsewhere");
    await advance(h, 29_000);
    assert.equal(fake.named("resume").length, 1, "not before heldPollMs");
    fake.why = "the resumed login is exhausted";
    await advance(h, 1_000);
    assert.equal(fake.named("resume").length, 2);
    assert.equal(fake.phase, "rollback_due");
    await advance(h, SWAP_LIMITS.resumePollMs);
    assert.deepEqual(fake.named("rollback"), [
      ["scribe", "the resumed login is exhausted"],
    ]);
    await advance(h, SWAP_LIMITS.resumePollMs);
    assert.equal(fake.named("rollback").length, 2);
    assert.equal(fake.phase, "rolled_back");
    await advance(h, SWAP_LIMITS.resumePollMs * 3);
    assert.equal(fake.named("rollback").length, 2, "settled: no more polls");
  } finally {
    done(h, s);
  }
});

// ---- the daemon's start -----------------------------------------------------------------------

test("a daemon start (a restart) calls recover for each ear, on the swap's stored state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swap-wiring-db-"));
  const path = join(dir, "ear.db");
  try {
    const first = setup({ swap: true, path });
    try {
      await settle(first.h);
      assert.deepEqual(first.fake.named("recover"), [["scribe"]]);
      first.h.store.setRuntimeState("account_swap.scribe", "stored-ahead");
    } finally {
      done(first.h, first.s);
    }
    const second = setup({ swap: true, path });
    try {
      assert.equal(
        second.fake.deps?.load("scribe"),
        "stored-ahead",
        "the swap reads the state the last daemon wrote ahead",
      );
      await settle(second.h);
      assert.deepEqual(second.fake.named("recover"), [["scribe"]]);
    } finally {
      done(second.h, second.s);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a recovered swap left written is resumed by the poll, at once", async () => {
  const s = seat();
  const fake = new FakeSwap();
  fake.answers.recover = ["written"];
  const h = harness(config(s, { swap: true }), {
    now: NOW,
    quotaFetch: usage,
    accountSwap: (deps) => {
      fake.deps = deps;
      return fake as unknown as AccountSwapDriver;
    },
  });
  try {
    await settle(h);
    assert.deepEqual(fake.named("recover"), [["scribe"]]);
    await advance(h, 0);
    assert.deepEqual(fake.named("resume"), [["scribe"]]);
  } finally {
    done(h, s);
  }
});

// ---- never both -------------------------------------------------------------------------------

test("never both: request_compaction is refused while a swap is under way, and the swap reads an armed elective as busy", async () => {
  const { h, fake, s } = setup({ swap: true, compaction: true });
  try {
    const shim = attach(h);
    await h.call(shim, "leave_letter", { reason: "seam", body: "threads" });
    fake.phase = "armed";
    const refused = await h.call(shim, "request_compaction", {
      reason: "a clean seam",
    });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /an account swap is under way for ear scribe/u);
    assert.equal(fake.deps?.electiveBusy("scribe"), false);
    fake.phase = "abandoned";
    const armed = await h.call(shim, "request_compaction", {
      reason: "a clean seam",
    });
    assert.equal(armed.ok, true, armed.text);
    assert.equal(fake.deps?.electiveBusy("scribe"), true);
  } finally {
    done(h, s);
  }
});

// ---- the deps the daemon hands the swap ------------------------------------------------------

test("deps: host pids only for the holder session, attached, any standing hold, typing holds the ear's batches, say posts to the quota chat", async () => {
  const { h, fake, s } = setup({ swap: true });
  try {
    const deps = fake.deps as AccountSwapDeps;
    assert.equal(deps.attached("scribe"), false);
    assert.equal(deps.hostPids("scribe", SESSION), undefined);
    const shim = attach(h);
    assert.equal(deps.attached("scribe"), true);
    assert.deepEqual(deps.hostPids("scribe", SESSION), CHAIN);
    assert.equal(deps.hostPids("scribe", OTHER), undefined);
    assert.equal(deps.holdActive("scribe"), false);
    const hold = await h.call(shim, "hold_compaction", {
      reason: "a long review",
    });
    assert.equal(hold.ok, true, hold.text);
    assert.equal(deps.holdActive("scribe"), true);
    // The delivery hold: a batch waits while the swap holds it, and goes once it lets go.
    deps.typing("scribe", true);
    assert.equal(
      h.daemon.ingest(
        message({
          author: { id: PRINCIPAL, username: "figs" },
          mentions: [{ id: BOT }],
        }),
      ),
      "inserted",
    );
    const pushed = () =>
      shim.connection.events().filter((event) => event.batchId !== null).length;
    const before = pushed();
    await advance(h, 30_000);
    assert.equal(pushed(), before, "no batch pushed while the swap holds");
    deps.typing("scribe", false);
    await advance(h, 0);
    assert.equal(pushed(), before + 1, "the held batch goes out");
    deps.say("scribe", "account swap for scribe abandoned: a test line");
    await settle(h);
    assert.ok(
      posts(h).includes("account swap for scribe abandoned: a test line"),
    );
    // The runtime state key is the swap's own.
    deps.save("scribe", "x");
    assert.equal(h.store.runtimeState("account_swap.scribe"), "x");
  } finally {
    done(h, s);
  }
});
