// frond-ear#176: elective compaction. A session asks for its own compaction with
// request_compaction; the daemon arms it, and only after that session's Stop hook says
// the turn ended, and the seat's configured pane reads idle, types `/compact <focus>`
// (literal text, then a separate Enter). It is done only when the seat's SessionStart
// hook reports a compact of the same session. tmux here is always a fake: nothing in
// these tests reaches a real pane.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseConfig } from "../src/config.ts";
import {
  compactCommand,
  ELECTIVE_LIMITS,
  normalizeFocus,
  paneIdle,
  type TmuxRunner,
} from "../src/elective.ts";
import { listenUnix } from "../src/server.ts";
import { CLAUDE_ONLY_TOOLS, TOOLS } from "../src/shim.ts";
import {
  BOT,
  CHANNEL,
  harness,
  message,
  PRINCIPAL,
  testConfig,
} from "./helpers.ts";

const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const OTHER = "bbbbbbbb-1111-2222-3333-444444444444";
const TARGET = "seat-scribe";
const PANE_PID = 4242;
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

// ---- pane captures -------------------------------------------------------------------

const IDLE_BOX = [
  "⏺ Done. The PR is open.",
  "",
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────────────────────╯",
  "  ? for shortcuts",
].join("\n");

const IDLE_RULED = [
  "⏺ Done.",
  "",
  "────────────────────────────────────────────",
  "❯\u00a0",
  "────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

const BUSY = [
  "✻ Pondering… (12s · ↑ 1.2k tokens · esc to interrupt)",
  "",
  "╭──────────────╮",
  "│ >            │",
  "╰──────────────╯",
].join("\n");

const DRAFT = [
  "⏺ Done.",
  "",
  "╭──────────────────────────────╮",
  "│ > half a thought, not sent   │",
  "╰──────────────────────────────╯",
].join("\n");

const MULTILINE_DRAFT = [
  "╭──────────────────────────────╮",
  "│ >                            │",
  "│   a second line of a draft   │",
  "╰──────────────────────────────╯",
].join("\n");

// 🌫 on #178: an empty first line, then a draft line that starts like a rule.
const RULE_LIKE_DRAFT = [
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "── keep this unsent note",
  "╰──────────────────────────────────────────╯",
].join("\n");

const RULE_LIKE_DRAFT_RULED = [
  "────────────────────────────────────────────",
  "❯",
  "── keep this unsent note",
  "────────────────────────────────────────────",
].join("\n");

// A draft line made only of box glyphs, shorter than the box.
const GLYPH_DRAFT = [
  "────────────────────────────────────────────",
  "❯",
  "────────",
  "────────────────────────────────────────────",
].join("\n");

const GLYPH_DRAFT_SHORT_BOX = ["╭───────╮", "│ >     │", "╰───────╯"].join(
  "\n",
);

// A box whose sides don't line up: not the shape Claude Code draws.
const UNKNOWN_LAYOUT = [
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────╯",
].join("\n");

// An empty box from an earlier screen, with output printed under it since.
const STALE_PROMPT = [
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────────────────────╯",
  "  ? for shortcuts",
  "⏺ Bash(ls)",
  "  ⎿  a.txt",
  "     b.txt",
  "⏺ Two files.",
].join("\n");

const DIALOG = [
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. No, and tell Claude what to do differently",
].join("\n");

const HISTORY_ONLY = ["> what was asked", "", "⏺ the answer"].join("\n");

// ---- fakes ---------------------------------------------------------------------------

/** The seat's own pane, and a second pane in the same tmux session (another program). */
const PANE = "%7";
const OTHER_PANE = "%8";

interface FakePane {
  pid: number;
  capture: string;
}

/**
 * A tmux server in miniature. A pane id (`%7`) names that pane while it exists; any
 * other target (a session or window name) names whichever pane is active *at that
 * call*, as real tmux resolves it on every command (🩸 on #178).
 */
interface FakeTmux {
  run: TmuxRunner;
  calls: string[][];
  panes: Map<string, FakePane>;
  active: string;
  /** The seat pane's capture (kept as `pane` for the rows that only change the screen). */
  pane: string;
  /** Runs after each call is recorded and before it is answered: the world moving. */
  onCall?: (argv: string[], index: number) => void;
  /** A deferred answer for the next `send-keys -l`, to hold the typing window open. */
  holdLiteral?: { resolve: () => void; promise: Promise<void> };
  /** Holds the answer to any call it returns a promise for (after the call is recorded). */
  gate?: (argv: string[]) => Promise<void> | undefined;
}

function fakeTmux(pane = IDLE_BOX): FakeTmux {
  const fake: FakeTmux = {
    calls: [],
    panes: new Map([
      [PANE, { pid: PANE_PID, capture: "" }],
      [OTHER_PANE, { pid: 31_337, capture: IDLE_BOX }],
    ]),
    active: PANE,
    pane,
    run: async (argv) => {
      fake.calls.push([...argv]);
      fake.onCall?.(argv, fake.calls.length - 1);
      const gated = fake.gate?.(argv);
      if (gated) {
        await gated;
      }
      const target = argv[argv.indexOf("-t") + 1] ?? "";
      const id = target.startsWith("%") ? target : fake.active;
      const found = fake.panes.get(id);
      if (!found) {
        // tmux 3.8 answers display-message for a killed %pane_id with a blank line and
        // exit 0 (checked on a private server); other commands exit 1.
        return argv.includes("display-message")
          ? { code: 0, stdout: " \n" }
          : { code: 1, stdout: "" };
      }
      if (argv.includes("display-message")) {
        return { code: 0, stdout: `${id} ${found.pid}\n` };
      }
      if (argv.includes("capture-pane")) {
        return { code: 0, stdout: id === PANE ? fake.pane : found.capture };
      }
      if (argv.includes("-l") && fake.holdLiteral) {
        await fake.holdLiteral.promise;
      }
      return { code: 0, stdout: "" };
    },
  };
  return fake;
}

/** Makes `pane` the active one for name targets, on the fake behind `h`. */
function tmuxActive(h: H, pane: string): void {
  const entry = fakes.get(h);
  assert.ok(entry);
  entry.fake.active = pane;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

/** Holds the next answer to a call matching `match`, once. */
function holdNext(
  fake: FakeTmux,
  match: (argv: string[]) => boolean,
): () => void {
  const gate = deferred();
  let used = false;
  fake.gate = (argv) => {
    if (!used && match(argv)) {
      used = true;
      return gate.promise;
    }
    return undefined;
  };
  return gate.release;
}

function sendKeys(fake: FakeTmux): string[][] {
  return fake.calls.filter((call) => call.includes("send-keys"));
}

/** The test ear's config; `compaction` undefined leaves the key out (the default). */
function config(compaction: unknown, target = "claude-channel") {
  const base = testConfig();
  return parseConfig({
    botUserId: base.botUserId,
    principals: base.principals,
    peerAgents: base.peerAgents,
    labels: base.labels,
    mentionPatterns: base.mentionPatterns,
    ears: {
      scribe: {
        target,
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" } },
        ...(compaction === undefined ? {} : { compaction }),
      },
    },
    defaults: {
      quietWindowMs: 4_000,
      maxDelayMs: 20_000,
      priorityQuietMs: 1_000,
      historyLimit: 5,
    },
  });
}

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

/** Lets the daemon's awaited (fake) tmux calls run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function cliMessage(
  h: H,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  const client = h.attach(undefined, { role: "cli" });
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await client.send({ id, ear: "scribe", ...fields } as never);
  const result = client.connection.results().find((item) => item.id === id);
  assert.ok(result, `${String(fields.type)} answered`);
  return result;
}

const stop = (h: H, sessionId = SESSION) =>
  cliMessage(h, { type: "compact_seam", sessionId, event: "Stop" });

const sessionStart = (h: H, source: string, sessionId = SESSION) =>
  cliMessage(h, { type: "release", sessionId, source });

/** Stop, the settle wait, and the pane read; resolves once the daemon acted on it. */
async function seam(h: H, sessionId = SESSION): Promise<void> {
  const answer = await stop(h, sessionId);
  assert.equal(answer.ok, true, answer.text);
  h.timers.advance(ELECTIVE_LIMITS.settleMs);
  await settle();
}

async function fire(h: H): Promise<void> {
  await seam(h);
  h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
  await settle();
}

interface View {
  enabled: boolean;
  state: string;
  request: Record<string, unknown> | null;
  last: { state: string; why: string } | null;
  targetCheck: {
    state: string;
    session?: string;
    target?: string;
    paneId?: string | null;
    why?: string | null;
  } | null;
}

async function view(h: H, shim: Shim): Promise<View> {
  const status = await h.call(shim, "ear_status", {});
  const parsed = JSON.parse(status.text) as {
    ears: Array<{ name: string; compaction: View }>;
  };
  const ear = parsed.ears.find((item) => item.name === "scribe");
  assert.ok(ear, "scribe in ear_status");
  return ear.compaction;
}

const fakes = new WeakMap<H, { fake: FakeTmux; target: unknown }>();

function setup(
  options: { compaction?: unknown; target?: string; pane?: string } = {},
): { h: H; tmux: FakeTmux } {
  const tmux = fakeTmux(options.pane);
  const h = harness(
    config(
      "compaction" in options
        ? options.compaction
        : { enabled: true, tmuxTarget: TARGET },
      options.target,
    ),
    { tmux: tmux.run },
  );
  const compaction =
    "compaction" in options ? options.compaction : { tmuxTarget: TARGET };
  fakes.set(h, {
    fake: tmux,
    target: (compaction as { tmuxTarget?: unknown } | undefined)?.tmuxTarget,
  });
  return { h, tmux };
}

/** The attach-time read of the target (#241): one display-message, nothing else. */
function isTargetCheck(call: string[] | undefined, target: unknown): boolean {
  return (
    call !== undefined &&
    call.includes("display-message") &&
    call[call.indexOf("-t") + 1] === target &&
    !call.includes("send-keys") &&
    !call.includes("capture-pane")
  );
}

/**
 * Attaches, and takes the attach-time target read (#241) out of the fake's call list, so
 * the rows below count only the seam's calls. Only that one call is taken out, and only
 * after checking it is exactly the read; every other call stays.
 */
function attach(h: H, sessionId = SESSION): Shim {
  const { fake, target } = fakes.get(h) ?? {};
  const before = fake?.calls.length ?? 0;
  const shim = h.attach("scribe", {
    sessionId,
    hostPids: [PANE_PID + 1, PANE_PID],
  });
  if (fake && fake.calls.length > before) {
    assert.equal(fake.calls.length, before + 1, "one call at attach");
    assert.ok(
      isTargetCheck(fake.calls[before], target),
      "the attach call is the read",
    );
    fake.calls.splice(before, 1);
  }
  return shim;
}

async function armed(
  h: H,
  shim: Shim,
  focus = "keep the PR thread and the CI run id",
): Promise<void> {
  await h.call(shim, "leave_letter", { reason: "seam", body: "threads" });
  const result = await h.call(shim, "request_compaction", {
    reason: "PR merged, a clean seam",
    focus,
  });
  assert.equal(result.ok, true, result.text);
}

// ---- pure parts ----------------------------------------------------------------------

test("focus: one line, no control characters, no leading slash, at most 500 characters; normalized", () => {
  assert.equal(normalizeFocus(undefined), "");
  assert.equal(normalizeFocus(""), "");
  assert.equal(
    normalizeFocus("  keep   the PR   thread "),
    "keep the PR thread",
  );
  assert.equal(normalizeFocus("café"), "café", "NFC");
  for (const [bad, why] of [
    ["first\nsecond", /one line/u],
    ["first\rsecond", /one line/u],
    ["tab\there", /control/u],
    ["bell\u0007", /control/u],
    ["escape \u001b[2J", /control/u],
    ["c1 \u009b", /control/u],
    ["bidi \u202e", /control/u],
    ["line sep \u2028", /one line/u],
    ["/clear", /must not start with \//u],
    ["   /exit", /must not start with \//u],
    ["x".repeat(ELECTIVE_LIMITS.maxFocusChars + 1), /500/u],
  ] as const) {
    assert.throws(() => normalizeFocus(bad), why, JSON.stringify(bad));
  }
  assert.throws(() => normalizeFocus(42), /string/u);
  assert.equal(
    normalizeFocus("x".repeat(ELECTIVE_LIMITS.maxFocusChars)).length,
    ELECTIVE_LIMITS.maxFocusChars,
  );
  // Characters, not UTF-16 units: 500 leaves fit.
  assert.equal(
    [...normalizeFocus("🍃".repeat(ELECTIVE_LIMITS.maxFocusChars))].length,
    ELECTIVE_LIMITS.maxFocusChars,
  );
  assert.equal(compactCommand(""), "/compact");
  assert.equal(compactCommand("keep x"), "/compact keep x");
});

test("paneIdle: an empty prompt directly over the box's border, with no busy marker, and nothing else", () => {
  assert.deepEqual(paneIdle(IDLE_BOX), { idle: true });
  assert.deepEqual(paneIdle(IDLE_RULED), { idle: true });
  for (const [pane, why] of [
    [BUSY, /busy/u],
    [DRAFT, /draft/u],
    [MULTILINE_DRAFT, /draft/u],
    [DIALOG, /draft|prompt/u],
    [HISTORY_ONLY, /draft|prompt/u],
    [RULE_LIKE_DRAFT, /draft/u],
    [RULE_LIKE_DRAFT_RULED, /draft/u],
    [GLYPH_DRAFT, /draft/u],
    [GLYPH_DRAFT_SHORT_BOX, /not recognized|draft/u],
    [UNKNOWN_LAYOUT, /not recognized/u],
    [STALE_PROMPT, /not the last thing|not recognized/u],
    ["", /no input prompt/u],
    ["just some output\nwith no box", /no input prompt/u],
  ] as const) {
    const verdict = paneIdle(pane);
    assert.equal(verdict.idle, false, pane);
    assert.match((verdict as { why: string }).why, why, pane);
  }
});

// ---- the footer under the box is an allowlist (🩸 on #178) ---------------------------

const EMPTY_BOX = [
  "╭──────────────────────────────────────────╮",
  "│ >                                        │",
  "╰──────────────────────────────────────────╯",
];

test("footer: only known Claude Code 2.1 footer shapes (or blank lines) under the box read idle", () => {
  const idle = (footer: string[]) =>
    paneIdle([...EMPTY_BOX, ...footer].join("\n"));
  for (const footer of [
    [],
    [""],
    ["  ? for shortcuts"],
    ["  ⏵⏵ bypass permissions on (shift+tab to cycle)"],
    ["  ⏵⏵ accept edits on (shift+tab to cycle)"],
    ["  ⏸ plan mode on (shift+tab to cycle)"],
    ["  Context left until auto-compact: 12%"],
    [
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)        Context left until auto-compact: 8%",
    ],
    ["  ? for shortcuts", "", "  ⏵⏵ accept edits on (shift+tab to cycle)"],
  ]) {
    assert.deepEqual(idle(footer), { idle: true }, JSON.stringify(footer));
  }
  for (const footer of [
    // 🩸's case: one arbitrary line under a valid empty box.
    ["npm test passed"],
    ["⏺ New output after the old box."],
    // An allowed shape with extra text, joined or spaced apart.
    ["  ? for shortcuts npm test passed"],
    ["  ? for shortcuts        npm test passed"],
    ["  ⏵⏵ bypass permissions on (shift+tab to cycle) and more"],
    ["  Context left until auto-compact: 12% (approx)"],
    ["  ? for shortcuts", "npm test passed"],
  ]) {
    const verdict = idle(footer);
    assert.equal(verdict.idle, false, JSON.stringify(footer));
    assert.match(
      (verdict as { why: string }).why,
      /not the last thing|footer/u,
      JSON.stringify(footer),
    );
  }
});

test("🩸's case through the daemon: an empty box over one arbitrary line types nothing", async () => {
  const { h, tmux } = setup({
    pane: [...EMPTY_BOX, "npm test passed"].join("\n"),
  });
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    assert.equal(sendKeys(tmux).length, 0);
    assert.match(
      String((await view(h, shim)).request?.lastSkip),
      /footer|not the last thing/u,
    );
  } finally {
    h.dispose();
  }
});

test("🌫's border-looking draft (an empty first line, then `── …`) is not idle, and the daemon types nothing over it", async () => {
  const verdict = paneIdle(RULE_LIKE_DRAFT);
  assert.equal(verdict.idle, false);
  const { h, tmux } = setup({ pane: RULE_LIKE_DRAFT });
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    assert.equal(sendKeys(tmux).length, 0, "no /compact over the draft");
    assert.equal((await view(h, shim)).state, "armed");
  } finally {
    h.dispose();
  }
});

test("config: compaction is off by default, needs a target when on, and takes only a safe target and an absolute socket", () => {
  const off = config(undefined);
  assert.deepEqual(off.ears.scribe?.compaction, {
    enabled: false,
    tmuxTarget: null,
    tmuxSocket: null,
  });
  assert.equal(
    config({ tmuxTarget: TARGET }).ears.scribe?.compaction.enabled,
    false,
    "a target alone does not turn it on",
  );
  assert.throws(() => config({ enabled: true }), /tmuxTarget/u);
  for (const bad of ["-t evil", "a b", "x;rm", "", "a".repeat(101)]) {
    assert.throws(
      () => config({ enabled: true, tmuxTarget: bad }),
      /tmuxTarget/u,
      bad,
    );
  }
  for (const good of ["frond-gloss", "frond-gloss:1.1", "%12", "$3"]) {
    assert.equal(
      config({ enabled: true, tmuxTarget: good }).ears.scribe?.compaction
        .tmuxTarget,
      good,
    );
  }
  assert.throws(
    () => config({ enabled: true, tmuxTarget: TARGET, tmuxSocket: "rel/sock" }),
    /tmuxSocket/u,
  );
  assert.throws(
    () => config({ enabled: "yes", tmuxTarget: TARGET }),
    /enabled/u,
  );
});

test("the tool is Claude-only: the Copilot extension is never offered it", () => {
  const tool = TOOLS.find((item) => item.name === "request_compaction");
  assert.ok(tool, "the shim offers request_compaction");
  assert.ok(CLAUDE_ONLY_TOOLS.has("request_compaction"));
  assert.match(tool.description, /leave_letter/u);
  assert.match(tool.description, /Stop/u);
});

// ---- the tool's preconditions --------------------------------------------------------

test("refused while compaction is off for the ear (the default)", async () => {
  const { h, tmux } = setup({ compaction: undefined });
  try {
    const shim = attach(h);
    await h.call(shim, "leave_letter", { reason: "r", body: "b" });
    const result = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(result.ok, false);
    assert.match(result.text, /off for ear scribe/u);
    assert.equal((await view(h, shim)).state, "off");
    assert.equal(tmux.calls.length, 0);
  } finally {
    h.dispose();
  }
});

test("refused for a Copilot ear", async () => {
  const { h } = setup({ target: "copilot-extension" });
  try {
    const shim = attach(h);
    await h.call(shim, "leave_letter", { reason: "r", body: "b" });
    const result = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(result.ok, false);
    assert.match(result.text, /claude-channel/u);
    // The reason is the missing proof, not a missing /compact (#177).
    assert.match(result.text, /no post-compaction hook/u);
  } finally {
    h.dispose();
  }
});

test("refused without a letter left since the last release; the error says to leave_letter first", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    const bare = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(bare.ok, false);
    assert.match(bare.text, /leave_letter first/u);

    // A letter left, then a compaction (a release): it was the last phylactery, not this one.
    await h.call(shim, "leave_letter", { reason: "r", body: "old threads" });
    assert.equal((await sessionStart(h, "compact")).ok, true);
    const stale = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(stale.ok, false, "a letter from before the last compaction");
    assert.match(stale.text, /leave_letter first/u);

    // Another session's fresh letter doesn't count either.
    const other = attach(h, OTHER);
    await h.call(other, "leave_letter", { reason: "r", body: "not yours" });
    const back = attach(h);
    const theirs = await h.call(back, "request_compaction", { reason: "r" });
    assert.equal(theirs.ok, false);
    assert.match(theirs.text, /leave_letter first/u);

    await h.call(back, "leave_letter", { reason: "r", body: "fresh threads" });
    const ok = await h.call(back, "request_compaction", { reason: "r" });
    assert.equal(ok.ok, true, ok.text);
    assert.match(ok.text, /armed/u);
  } finally {
    h.dispose();
  }
});

test("only the session holding the ear, and only with a known session id", async () => {
  const { h } = setup();
  try {
    const anonymous = h.attach("scribe", { hostPids: [PANE_PID] });
    const result = await h.call(anonymous, "request_compaction", {
      reason: "r",
    });
    assert.equal(result.ok, false);
    assert.match(result.text, /session's id/u);
    const shim = attach(h);
    const superseded = await h.call(anonymous, "request_compaction", {
      reason: "r",
    });
    assert.equal(superseded.ok, false);
    assert.match(superseded.text, /only the session attached/u);
    await h.call(shim, "leave_letter", { reason: "r", body: "b" });
    assert.equal(
      (await h.call(shim, "request_compaction", { reason: "r" })).ok,
      true,
    );
  } finally {
    h.dispose();
  }
});

test("focus and reason are validated at the tool, and nothing is armed on a refusal", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await h.call(shim, "leave_letter", { reason: "r", body: "b" });
    for (const args of [
      { reason: "r", focus: "a\nb" },
      { reason: "r", focus: "/clear" },
      { reason: "r", focus: "\u001b[2J" },
      { reason: "r", focus: "x".repeat(501) },
      { reason: "" },
      { reason: "x".repeat(201) },
      {},
    ]) {
      const result = await h.call(shim, "request_compaction", args);
      assert.equal(result.ok, false, JSON.stringify(args));
    }
    assert.equal((await view(h, shim)).state, "idle");
  } finally {
    h.dispose();
  }
});

test("single armed per ear, and a cooldown after one settles", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const second = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(second.ok, false);
    assert.match(second.text, /already armed/u);

    const cancel = await h.call(shim, "request_compaction", { cancel: true });
    assert.equal(cancel.ok, true, cancel.text);
    assert.equal((await view(h, shim)).last?.state, "cancelled");

    const soon = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(soon.ok, false);
    assert.match(soon.text, /cooldown/u);

    h.timers.advance(ELECTIVE_LIMITS.cooldownMs);
    const later = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(later.ok, true, later.text);
  } finally {
    h.dispose();
  }
});

test("hold interplay: refused while a hold stands; a hold set later cancels the armed request", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await h.call(shim, "leave_letter", { reason: "r", body: "b" });
    await h.call(shim, "hold_compaction", { reason: "waiting on CI" });
    const held = await h.call(shim, "request_compaction", { reason: "r" });
    assert.equal(held.ok, false);
    assert.match(held.text, /hold_compaction/u);
    await h.call(shim, "hold_compaction", { release: true });

    assert.equal(
      (await h.call(shim, "request_compaction", { reason: "r" })).ok,
      true,
    );
    const hold = await h.call(shim, "hold_compaction", { reason: "wait" });
    assert.equal(hold.ok, true, hold.text);
    assert.match(hold.text, /elective compaction .*cancelled/u);
    const after = await view(h, shim);
    assert.equal(after.state, "idle");
    assert.equal(after.last?.state, "cancelled");
    assert.match(after.last?.why ?? "", /hold/u);
    await seam(h);
    assert.equal(sendKeys(tmux).length, 0, "nothing typed");
  } finally {
    h.dispose();
  }
});

// ---- arm, seam, relay ----------------------------------------------------------------

test("no fire mid-turn: an armed request waits for its own session's Stop", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    h.timers.advance(ELECTIVE_LIMITS.armMs - 10_000);
    await settle();
    assert.equal(tmux.calls.length, 0, "no Stop: the pane is not even read");

    // Another session's Stop is not this session's seam.
    const refused = await stop(h, OTHER);
    assert.equal(refused.ok, false);
    h.timers.advance(ELECTIVE_LIMITS.settleMs);
    await settle();
    assert.equal(tmux.calls.length, 0);
    // A non-Stop event is no seam either.
    const notStop = await cliMessage(h, {
      type: "compact_seam",
      sessionId: SESSION,
      event: "PostToolUse",
    });
    assert.equal(notStop.ok, false);
    assert.equal((await view(h, shim)).state, "armed");
  } finally {
    h.dispose();
  }
});

test("no fire when the pane shows a draft (or is busy): stays armed, says why, fires at the next idle Stop", async () => {
  const { h, tmux } = setup({ pane: DRAFT });
  try {
    const shim = attach(h);
    await armed(h, shim);
    await seam(h);
    assert.equal(sendKeys(tmux).length, 0, "no keys over a draft");
    let state = await view(h, shim);
    assert.equal(state.state, "armed");
    assert.equal(state.request?.skips, 1);
    assert.match(String(state.request?.lastSkip), /draft/u);

    tmux.pane = BUSY;
    await seam(h);
    assert.equal(sendKeys(tmux).length, 0, "no keys mid-turn");
    state = await view(h, shim);
    assert.equal(state.request?.skips, 2);
    assert.match(String(state.request?.lastSkip), /busy/u);

    tmux.pane = IDLE_RULED;
    await fire(h);
    assert.equal(sendKeys(tmux).length, 2);
    assert.equal((await view(h, shim)).state, "fired");
  } finally {
    h.dispose();
  }
});

test("fires after Stop with an idle pane: exact argv, literal text, then a separate Enter after a delay", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim, "  keep the PR   thread ");
    await seam(h);
    // The name is resolved once; every later command names the pane's own id, and the
    // pane is re-checked right before each send.
    assert.deepEqual(tmux.calls, [
      ["display-message", "-p", "-t", TARGET, "#{pane_id} #{pane_pid}"],
      ["capture-pane", "-p", "-e", "-t", PANE],
      ["display-message", "-p", "-t", PANE, "#{pane_id} #{pane_pid}"],
      ["send-keys", "-t", PANE, "-l", "/compact keep the PR thread"],
    ]);
    h.timers.advance(ELECTIVE_LIMITS.enterDelayMs - 1);
    await settle();
    assert.equal(sendKeys(tmux).length, 1, "Enter waits for its delay");
    h.timers.advance(1);
    await settle();
    assert.deepEqual(tmux.calls.slice(-2), [
      ["display-message", "-p", "-t", PANE, "#{pane_id} #{pane_pid}"],
      ["send-keys", "-t", PANE, "Enter"],
    ]);
    const state = await view(h, shim);
    assert.equal(state.state, "fired");
    assert.equal(typeof state.request?.firedAt, "number");
  } finally {
    h.dispose();
  }
});

test("a configured tmux socket goes first, as -S <path>", async () => {
  const { h, tmux } = setup({
    compaction: {
      enabled: true,
      tmuxTarget: TARGET,
      tmuxSocket: "/run/user/1000/tmux-seat",
    },
  });
  try {
    const shim = attach(h);
    await armed(h, shim, "");
    await fire(h);
    for (const call of tmux.calls) {
      assert.deepEqual(call.slice(0, 2), ["-S", "/run/user/1000/tmux-seat"]);
    }
    assert.deepEqual(sendKeys(tmux)[0], [
      "-S",
      "/run/user/1000/tmux-seat",
      "send-keys",
      "-t",
      PANE,
      "-l",
      "/compact",
    ]);
  } finally {
    h.dispose();
  }
});

test("a pane that doesn't run this session's Claude is never typed into: failed, not retried", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    tmux.panes.set(PANE, { pid: 999, capture: "" });
    await seam(h);
    assert.equal(sendKeys(tmux).length, 0);
    const state = await view(h, shim);
    assert.equal(state.state, "idle");
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /pane/u);
    const told = shim.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(told.length, 1);
    assert.match(told[0]?.content ?? "", /failed/u);
  } finally {
    h.dispose();
  }
});

test("Discord batches wait while the daemon types, and flow once Enter is sent", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    let release = () => {};
    const promise = new Promise<void>((resolve) => (release = resolve));
    tmux.holdLiteral = { resolve: release, promise };
    await seam(h);
    assert.equal(sendKeys(tmux).length, 1, "typing");
    assert.equal(
      h.daemon.ingest(
        message({
          author: { id: PRINCIPAL, username: "figs" },
          mentions: [{ id: BOT }],
        }),
      ),
      "inserted",
    );
    const before = shim.connection
      .events()
      .filter((event) => event.batchId !== null).length;
    h.timers.advance(5_000);
    await settle();
    assert.equal(
      shim.connection.events().filter((event) => event.batchId !== null).length,
      before,
      "no batch pushed while typing",
    );
    release();
    await settle();
    h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
    await settle();
    assert.deepEqual(tmux.calls.at(-1), ["send-keys", "-t", PANE, "Enter"]);
    assert.equal(
      shim.connection.events().filter((event) => event.batchId !== null).length,
      before + 1,
      "the held batch goes out after Enter",
    );
  } finally {
    h.dispose();
  }
});

// ---- the pane is resolved once (🩸 on #178) -------------------------------------------

test("the active pane switching after the check: capture and both sends still go to the original %pane_id", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    // Right after the name resolved (to the seat's pane, which passed the pid check),
    // someone selects the other pane in the session: the name now means that one.
    tmux.onCall = (_argv, index) => {
      if (index === 1) {
        tmux.active = OTHER_PANE;
      }
    };
    await fire(h);
    assert.equal((await view(h, shim)).state, "fired");
    const after = tmux.calls.slice(1);
    assert.ok(after.length >= 5);
    for (const call of after) {
      assert.ok(call.includes(PANE), `names ${PANE}: ${call.join(" ")}`);
      assert.ok(!call.includes(TARGET), `never the name: ${call.join(" ")}`);
      assert.ok(!call.includes(OTHER_PANE), call.join(" "));
    }
    assert.deepEqual(
      sendKeys(tmux).map((call) => call[2]),
      [PANE, PANE],
      "the text and the Enter both went to the seat's pane",
    );
  } finally {
    h.dispose();
  }
});

test("every tmux call after the first names the %pane_id, never the configured name", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    assert.deepEqual(tmux.calls[0]?.slice(-2), [
      TARGET,
      "#{pane_id} #{pane_pid}",
    ]);
    for (const call of tmux.calls.slice(1)) {
      assert.equal(call[call.indexOf("-t") + 1], PANE, call.join(" "));
    }
  } finally {
    h.dispose();
  }
});

test("a %pane_id configured directly is used as it is", async () => {
  const { h, tmux } = setup({
    compaction: { enabled: true, tmuxTarget: PANE },
  });
  try {
    const shim = attach(h);
    await armed(h, shim);
    tmux.active = OTHER_PANE;
    await fire(h);
    assert.equal((await view(h, shim)).state, "fired");
    for (const call of tmux.calls) {
      assert.equal(call[call.indexOf("-t") + 1], PANE, call.join(" "));
    }
  } finally {
    h.dispose();
  }
});

test("the pane disappears between the read and the keys: aborted, no keys", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    // Gone after the idle read, just as the pre-send re-check asks for it.
    tmux.onCall = (argv) => {
      if (argv.includes("display-message") && argv.includes(PANE)) {
        tmux.panes.delete(PANE);
      }
    };
    await fire(h);
    assert.equal(sendKeys(tmux).length, 0);
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /gone/u);
    assert.match(state.last?.why ?? "", /nothing was typed/u);
  } finally {
    h.dispose();
  }
});

test("the pane respawns (a new pid) between the read and the keys: aborted, no keys", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    tmux.onCall = (argv) => {
      if (argv.includes("capture-pane")) {
        tmux.panes.set(PANE, { pid: PANE_PID + 50, capture: "" });
      }
    };
    await fire(h);
    assert.equal(sendKeys(tmux).length, 0);
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /respawned/u);
  } finally {
    h.dispose();
  }
});

test("the pane changes between the text and Enter: no Enter anywhere, failed as possible-stranded-draft, and the session is told", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    tmux.onCall = (argv) => {
      if (argv.includes("-l")) {
        tmux.panes.set(PANE, { pid: PANE_PID + 50, capture: "" });
      }
    };
    await fire(h);
    assert.equal(sendKeys(tmux).length, 1, "the text only");
    assert.ok(
      !tmux.calls.some((call) => call.includes("Enter")),
      "no Enter into any pane, the original or another",
    );
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /^possible-stranded-draft: /u);
    assert.doesNotMatch(state.last?.why ?? "", /nothing was typed/u);
    const told = shim.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(told.length, 1);
    assert.match(told[0]?.content ?? "", /possible-stranded-draft/u);
    assert.match(
      told[0]?.content ?? "",
      /\/compact .* may be sitting unsubmitted in pane %7/u,
    );
  } finally {
    h.dispose();
  }
});

// ---- the pane read stays revocable until the first key (🌫 on #178) --------------------

/** Arms, reports the Stop, and holds the pane capture open; returns its release. */
async function midRead(h: H, tmux: FakeTmux): Promise<() => void> {
  const release = holdNext(tmux, (argv) => argv.includes("capture-pane"));
  await seam(h);
  assert.ok(
    tmux.calls.some((call) => call.includes("capture-pane")),
    "the capture is in flight",
  );
  assert.equal(sendKeys(tmux).length, 0);
  return release;
}

async function finishRead(h: H, release: () => void): Promise<void> {
  release();
  await settle();
  h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
  await settle();
}

test("a takeover while the pane is being read revokes the request: no keys", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = await midRead(h, tmux);
    const other = attach(h, OTHER);
    await finishRead(h, release);
    assert.equal(sendKeys(tmux).length, 0, "no keys for a revoked request");
    const state = await view(h, other);
    assert.equal(state.last?.state, "cancelled");
    assert.match(state.last?.why ?? "", /another session/u);
    void shim;
  } finally {
    h.dispose();
  }
});

test("a hold set while the pane is being read revokes the request: no keys", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = await midRead(h, tmux);
    const hold = await h.call(shim, "hold_compaction", { reason: "wait" });
    assert.match(hold.text, /elective compaction .*cancelled/u);
    await finishRead(h, release);
    assert.equal(sendKeys(tmux).length, 0);
    const state = await view(h, shim);
    assert.equal(state.last?.state, "cancelled");
    assert.match(state.last?.why ?? "", /hold/u);
  } finally {
    h.dispose();
  }
});

test("a compaction landing while the pane is being read revokes the request: no keys", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = await midRead(h, tmux);
    await sessionStart(h, "compact");
    await finishRead(h, release);
    assert.equal(sendKeys(tmux).length, 0);
    const state = await view(h, shim);
    assert.equal(state.last?.state, "cancelled");
    assert.match(state.last?.why ?? "", /compaction ran/u);
  } finally {
    h.dispose();
  }
});

test("cancel: true while the pane is being read withdraws it, and doesn't say the keys are typed", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = await midRead(h, tmux);
    const cancel = await h.call(shim, "request_compaction", { cancel: true });
    assert.equal(cancel.ok, true, cancel.text);
    assert.doesNotMatch(cancel.text, /typed, so/u);
    await finishRead(h, release);
    assert.equal(sendKeys(tmux).length, 0);
    assert.equal((await view(h, shim)).last?.state, "cancelled");
  } finally {
    h.dispose();
  }
});

test("the shim detaching while the pane is being read: no keys, and the request waits for the next seam", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = await midRead(h, tmux);
    shim.close();
    await finishRead(h, release);
    assert.equal(sendKeys(tmux).length, 0);
    const back = attach(h);
    const state = await view(h, back);
    assert.equal(state.state, "armed");
    assert.match(String(state.request?.lastSkip), /no shim/u);
  } finally {
    h.dispose();
  }
});

// ---- a proof that lands while Enter is still returning (🌫 on #178) -------------------

test("a same-session compact arriving while Enter's runner is still pending is kept: done, not a timeout", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const release = holdNext(tmux, (argv) => argv.includes("Enter"));
    await fire(h);
    assert.deepEqual(tmux.calls.at(-1)?.slice(-1), ["Enter"], "Enter issued");
    await sessionStart(h, "compact");
    release();
    await settle();
    let state = await view(h, shim);
    assert.equal(state.state, "idle");
    assert.equal(state.last?.state, "done");
    h.timers.advance(ELECTIVE_LIMITS.proofMs);
    await settle();
    state = await view(h, shim);
    assert.equal(state.last?.state, "done", "no later timeout overwrites it");
  } finally {
    h.dispose();
  }
});

// The first decisive SessionStart wins, whether Enter's answer is still pending or has
// returned (🌫 on #178): an invalidation first stays failed, a proof first stays done.
const ORDERS: Array<{
  name: string;
  hooks: Array<[string, string]>;
  outcome: "done" | "failed";
}> = [
  {
    name: "another session's compact, then this session's",
    hooks: [
      ["compact", OTHER],
      ["compact", SESSION],
    ],
    outcome: "failed",
  },
  {
    name: "this session's own startup, then its compact",
    hooks: [
      ["startup", SESSION],
      ["compact", SESSION],
    ],
    outcome: "failed",
  },
  {
    name: "this session's compact, then another session's",
    hooks: [
      ["compact", SESSION],
      ["compact", OTHER],
    ],
    outcome: "done",
  },
  {
    name: "this session's compact, then its startup",
    hooks: [
      ["compact", SESSION],
      ["startup", SESSION],
    ],
    outcome: "done",
  },
];

for (const order of ORDERS) {
  for (const pending of [true, false]) {
    test(`first decisive SessionStart wins (${order.name}; Enter ${pending ? "still pending" : "returned"}): ${order.outcome}`, async () => {
      const { h, tmux } = setup();
      try {
        const shim = attach(h);
        await armed(h, shim);
        const release = pending
          ? holdNext(tmux, (argv) => argv.includes("Enter"))
          : () => {};
        await fire(h);
        assert.deepEqual(tmux.calls.at(-1)?.slice(-1), ["Enter"]);
        for (const [source, session] of order.hooks) {
          await sessionStart(h, source, session);
        }
        release();
        await settle();
        h.timers.advance(ELECTIVE_LIMITS.proofMs);
        await settle();
        const state = await view(
          h,
          h.attach("scribe", { sessionId: SESSION, hostPids: [PANE_PID] }),
        );
        assert.equal(state.last?.state, order.outcome);
      } finally {
        h.dispose();
      }
    });
  }
}

test("a compact between the text and Enter is not these keys' proof: no Enter, possible-stranded-draft", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await seam(h);
    assert.equal(sendKeys(tmux).length, 1, "the text is in");
    await sessionStart(h, "compact");
    h.timers.advance(ELECTIVE_LIMITS.enterDelayMs);
    await settle();
    assert.ok(!tmux.calls.some((call) => call.includes("Enter")), "no Enter");
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /^possible-stranded-draft: /u);
  } finally {
    h.dispose();
  }
});

// ---- outcomes owed to more than one session (🌫 on #178) ------------------------------

test("an outcome owed to one session isn't overwritten by another session's", async () => {
  const { h } = setup();
  try {
    const a = attach(h);
    await armed(h, a);
    a.close();
    // B takes the ear: A's request is cancelled while A is away, owed to A.
    const b = attach(h, OTHER);
    h.timers.advance(ELECTIVE_LIMITS.cooldownMs);
    await h.call(b, "leave_letter", { reason: "r", body: "b's threads" });
    const armedB = await h.call(b, "request_compaction", { reason: "b" });
    assert.equal(armedB.ok, true, armedB.text);
    b.close();
    // B's request expires while B is away: owed to B.
    h.timers.advance(ELECTIVE_LIMITS.armMs);
    await settle();
    const backA = attach(h);
    const toldA = backA.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(toldA.length, 1, "A still hears its own outcome");
    assert.match(toldA[0]?.content ?? "", /cancelled/u);
    assert.match(toldA[0]?.content ?? "", /another session/u);
    const backB = attach(h, OTHER);
    const toldB = backB.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(toldB.length, 1, "and B its own");
    assert.match(toldB[0]?.content ?? "", /no idle seam/u);
  } finally {
    h.dispose();
  }
});

// ---- proof ---------------------------------------------------------------------------

test("done only on a compact SessionStart of the same session; the session is told", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    // Corroboration, not proof: the PreCompact of the typed /compact.
    await cliMessage(h, {
      type: "precompact",
      sessionId: SESSION,
      trigger: "manual",
    });
    let state = await view(h, shim);
    assert.equal(state.state, "fired");
    assert.equal(typeof state.request?.precompactAt, "number");

    assert.equal((await sessionStart(h, "compact")).ok, true);
    state = await view(h, shim);
    assert.equal(state.state, "idle");
    assert.equal(state.last?.state, "done");
    const told = shim.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(told.length, 1);
    assert.match(told[0]?.content ?? "", /done/u);
    assert.equal(told[0]?.meta.state, "done");
  } finally {
    h.dispose();
  }
});

test("failed on a compact reported for a different session", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    await sessionStart(h, "compact", OTHER);
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /another session|bbbbbbbb/u);
  } finally {
    h.dispose();
  }
});

test("failed on a SessionStart that is not a compact (a restart or /clear) while fired", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    await sessionStart(h, "startup");
    assert.equal((await view(h, shim)).last?.state, "failed");
  } finally {
    h.dispose();
  }
});

test("failed on timeout with no proof; told at the next attach when the session isn't attached", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await fire(h);
    shim.close();
    h.timers.advance(ELECTIVE_LIMITS.proofMs);
    await settle();
    const again = attach(h);
    const told = again.connection
      .events()
      .filter((event) => event.meta.kind === "elective_compaction");
    assert.equal(told.length, 1, "owed to the session, at its attach");
    assert.match(told[0]?.content ?? "", /failed/u);
    assert.match(told[0]?.content ?? "", /no SessionStart/u);
    const state = await view(h, again);
    assert.equal(state.last?.state, "failed");
    // Never retried: nothing is armed now.
    assert.equal(state.state, "idle");
  } finally {
    h.dispose();
  }
});

test("an armed request expires when no idle seam comes in time", async () => {
  const { h, tmux } = setup({ pane: DRAFT });
  try {
    const shim = attach(h);
    await armed(h, shim);
    await seam(h);
    h.timers.advance(ELECTIVE_LIMITS.armMs);
    await settle();
    const state = await view(h, shim);
    assert.equal(state.last?.state, "failed");
    assert.match(state.last?.why ?? "", /no idle seam/u);
    assert.match(state.last?.why ?? "", /draft/u, "the last skip is named");
    assert.equal(sendKeys(tmux).length, 0);
  } finally {
    h.dispose();
  }
});

test("an auto compaction landing before the seam cancels the armed request", async () => {
  const { h, tmux } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    await sessionStart(h, "compact");
    const state = await view(h, shim);
    assert.equal(state.last?.state, "cancelled");
    assert.match(state.last?.why ?? "", /compaction ran/u);
    await seam(h);
    assert.equal(sendKeys(tmux).length, 0);
  } finally {
    h.dispose();
  }
});

test("another session taking the ear cancels an armed request", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await armed(h, shim);
    const other = attach(h, OTHER);
    const state = await view(h, other);
    assert.equal(state.state, "idle");
    assert.equal(state.last?.state, "cancelled");
    void shim;
  } finally {
    h.dispose();
  }
});

test("ear_status shows the state and never the focus text", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    assert.equal((await view(h, shim)).state, "idle");
    const focus = "the secret plan for the ninth gate";
    await armed(h, shim, focus);
    const status = await h.call(shim, "ear_status", {});
    assert.doesNotMatch(status.text, /secret plan/u);
    const state = await view(h, shim);
    assert.equal(state.enabled, true);
    assert.equal(state.state, "armed");
    assert.equal(state.request?.focusChars, focus.length);
    assert.equal(state.request?.reason, "PR merged, a clean seam");
    assert.doesNotMatch(h.logs.join("\n"), /secret plan/u, "nor in the logs");
  } finally {
    h.dispose();
  }
});

// ---- the target, read at attach (#241 item 3) ----------------------------------------

test("attach reads the target once: ok when it names this session's pane; no capture, no keys", async () => {
  const { h, tmux } = setup();
  try {
    const before = tmux.calls.length;
    const shim = h.attach("scribe", {
      sessionId: SESSION,
      hostPids: [PANE_PID + 1, PANE_PID],
    });
    assert.deepEqual(tmux.calls.slice(before), [
      ["display-message", "-p", "-t", TARGET, "#{pane_id} #{pane_pid}"],
    ]);
    await settle();
    const check = (await view(h, shim)).targetCheck;
    assert.equal(check?.state, "ok");
    assert.equal(check?.paneId, PANE);
    assert.equal(check?.target, TARGET);
    assert.equal(check?.why, null);
    assert.equal(tmux.calls.length, before + 1, "one read, nothing else");
  } finally {
    h.dispose();
  }
});

test("attach with a stale %pane_id target: unreadable, names the target and the config key, and logs a warning", async () => {
  const { h, tmux } = setup({
    compaction: { enabled: true, tmuxTarget: "%5" },
  });
  try {
    const shim = attach(h);
    await settle();
    const check = (await view(h, shim)).targetCheck;
    assert.equal(check?.state, "unreadable");
    assert.equal(check?.paneId, null);
    assert.match(check?.why ?? "", /no pane for target %5/u);
    assert.match(check?.why ?? "", /ears\.scribe\.compaction\.tmuxTarget/u);
    assert.match(h.logs.join("\n"), /elective\.target_check/u);
    assert.equal(sendKeys(tmux).length, 0);
  } finally {
    h.dispose();
  }
});

test("attach where the target names a pane that doesn't run this session: not-this-session", async () => {
  const { h } = setup();
  try {
    tmuxActive(h, OTHER_PANE);
    const shim = attach(h);
    await settle();
    const check = (await view(h, shim)).targetCheck;
    assert.equal(check?.state, "not-this-session");
    assert.equal(check?.paneId, OTHER_PANE);
    assert.match(check?.why ?? "", /not among the shim's ancestors/u);
  } finally {
    h.dispose();
  }
});

test("a session turn (/clear) on the same shim drops the previous session's check: ear_status shows none for the new holder (🌿 on #244)", async () => {
  const { h } = setup();
  try {
    const shim = attach(h);
    await settle();
    assert.equal(
      (await view(h, shim)).targetCheck?.session,
      SESSION.slice(0, 8),
    );
    const cleared = await cliMessage(h, {
      type: "release",
      sessionId: OTHER,
      source: "clear",
      hostPid: PANE_PID,
    });
    assert.equal(cleared.ok, true, cleared.text);
    assert.equal((await view(h, shim)).targetCheck, null);
  } finally {
    h.dispose();
  }
});

test("attach with compaction off reads nothing, and ear_status shows no check", async () => {
  const { h, tmux } = setup({ compaction: undefined });
  try {
    const shim = attach(h);
    await settle();
    assert.equal(tmux.calls.length, 0);
    assert.equal((await view(h, shim)).targetCheck, null);
  } finally {
    h.dispose();
  }
});

test("a slow answer for an earlier attach is dropped; the later holder's own read stands", async () => {
  const { h, tmux } = setup();
  try {
    const release = holdNext(tmux, (argv) => argv.includes("display-message"));
    const first = attach(h);
    assert.equal((await view(h, first)).targetCheck?.state, "pending");
    // Another session takes the ear from a shim whose ancestors don't include the pane.
    const second = h.attach("scribe", { sessionId: OTHER, hostPids: [999] });
    await settle();
    release();
    await settle();
    const check = (await view(h, second)).targetCheck;
    assert.equal(check?.state, "not-this-session");
    assert.equal(check?.session, OTHER.slice(0, 8));
  } finally {
    h.dispose();
  }
});

// ---- the hook, through the real CLI --------------------------------------------------

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test("frond-ear compact-seam --hook: reports the Stop, prints nothing on stdout, always exits 0", async () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-seam-"));
  const socketPath = join(directory, "d.sock");
  const { h, tmux } = setup();
  const server = await listenUnix(h.daemon, socketPath);
  try {
    const shim = attach(h);
    await armed(h, shim);
    const env = { ...process.env, FROND_EAR_SOCKET: socketPath };
    const input = JSON.stringify({
      session_id: SESSION,
      hook_event_name: "Stop",
      stop_hook_active: false,
    });
    const args = ["compact-seam", "--ear", "scribe", "--hook"];
    const ok = await run(args, env, input);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.stdout, "", "a Stop hook's stdout stays empty");
    h.timers.advance(ELECTIVE_LIMITS.settleMs);
    await settle();
    assert.equal(sendKeys(tmux).length, 1, "the seam reached the daemon");

    for (const [label, runEnv, stdin, extra] of [
      [
        "no daemon",
        { ...env, FROND_EAR_SOCKET: join(directory, "x") },
        input,
        [],
      ],
      ["bad stdin", env, "{not json", []],
      ["bad flag", env, input, ["--nope"]],
    ] as const) {
      const result = await run([...args, ...extra], runEnv, stdin);
      assert.equal(result.code, 0, `${label}: ${result.stderr}`);
      assert.equal(result.stdout, "", label);
    }
  } finally {
    server.close();
    h.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- calibrated on 🍃's seat: Claude Code 2.1.316, 80 columns, `capture-pane -p -e` ----

const ESC = "\u001b";
const GREY_RULE = (body: string) => `${ESC}[38;5;244m${body}`;
const FOOTER_316 = `${ESC}[39m  ${ESC}[38;5;211m⏵⏵ bypass permissions on${ESC}[38;5;246m · ${ESC}[38;5;44m3 shells${ESC}[38;5;246m · ↓ to manage${ESC}[39m`;
const TOP_316 = GREY_RULE(`${"─".repeat(66)} frond-gloss ─`);
const BOTTOM_316 = GREY_RULE("─".repeat(80));
/** The idle seat: the suggested next prompt sits dim in the empty input. */
const IDLE_316 = [
  `  pick both up when they report.`,
  "",
  `✻ Cogitated for 36s · done 5:02 PM · 3 shells still running`,
  "",
  TOP_316,
  `${ESC}[39m❯ ${ESC}[2madd the real footer and labelled rule to paneIdle${ESC}[0m`,
  BOTTOM_316,
  FOOTER_316,
].join("\n");

test("2.1.316 calibration: the live idle seat (labelled rule, dim suggestion, · footer) reads idle", () => {
  assert.deepEqual(paneIdle(IDLE_316), { idle: true });
  // Without a session name the top rule is plain, and with no shells the footer is the
  // mode alone.
  assert.deepEqual(
    paneIdle(
      [
        BOTTOM_316,
        `${ESC}[39m❯ ${ESC}[2msome suggestion${ESC}[0m`,
        BOTTOM_316,
        `  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage`,
      ].join("\n"),
    ),
    { idle: true },
  );
});

test("2.1.316 calibration: what must still read not idle", () => {
  const swap = (from: string, to: string) => IDLE_316.replace(from, to);
  for (const [pane, why] of [
    // The same words typed (not dim) are a draft.
    [swap(`${ESC}[2m`, ""), /draft/u],
    // Dim switched off part way: the rest is typed.
    [swap("labelled rule", `labelled${ESC}[22m rule`), /draft/u],
    // A colour whose operands hold a 2 is not dim (38;2;r;g;b).
    [swap(`${ESC}[2m`, `${ESC}[38;2;2;2;2m`), /draft/u],
    // The glyph itself drawn dim is no box's prompt.
    [swap(`${ESC}[39m❯`, `${ESC}[2m❯`), /dim|draft|prompt/u],
    // Mid-turn, as captured: the busy marker in the footer.
    [swap("· ↓ to manage", "· esc to interrupt · ↓ to manage"), /busy/u],
    // A label on the bottom rule, or rules of different widths.
    [
      swap(BOTTOM_316, GREY_RULE(`${"─".repeat(66)} frond-gloss ─`)),
      /not recognized|draft/u,
    ],
    [swap(BOTTOM_316, GREY_RULE("─".repeat(79))), /not recognized|draft/u],
    // A label that is a whole draft line under an empty first line.
    [
      [TOP_316, "❯", `── keep this unsent note ─`, BOTTOM_316].join("\n"),
      /not recognized|draft/u,
    ],
    // An unknown segment or extra text in the footer.
    [
      swap(
        `${ESC}[38;5;44m3 shells`,
        `${ESC}[38;5;44m3 shells npm test passed`,
      ),
      /footer/u,
    ],
    [swap("↓ to manage", "↓ to manage · done"), /footer/u],
    // An old screen's labelled box with output under it.
    [`${IDLE_316}\n${TOP_316}`, /not the last thing/u],
    // Any escape other than SGR stays text and matches no shape.
    [swap(`${ESC}[2m`, `${ESC}]8;;x${ESC}\\`), /draft/u],
  ] as const) {
    const verdict = paneIdle(pane);
    assert.equal(verdict.idle, false, JSON.stringify(pane));
    assert.match((verdict as { why: string }).why, why, JSON.stringify(pane));
  }
});

// ---- calibrated on 🍃's seat: Claude Code 2.1.337 (#251) ------------------------------------
// The mode line gained a PR segment (a pull request this session opened) and the subagents
// hint; a session with background agents lists them on lines under the mode line.

const FOOTER_337 = `  ⏵⏵ bypass permissions on · PR #252 · 1 shell · /tasks to see subagents · ↓ to manage`;
const AGENT_MAIN = "  ● main";
const AGENT_ROW =
  "  ◯ general-purpose  waiting on 1 shell · read the board code · since 11:04 AM";
const idle337 = (...under: string[]) =>
  [
    `✻ Cogitated for 36s`,
    "",
    BOTTOM_316,
    `${ESC}[39m❯\u00a0`,
    BOTTOM_316,
    ...under,
  ].join("\n");

test("2.1.337 calibration (#251): the PR and subagents segments, and the agent list under the mode line, read idle", () => {
  assert.deepEqual(paneIdle(idle337(FOOTER_337)), { idle: true });
  assert.deepEqual(paneIdle(idle337(FOOTER_337, AGENT_MAIN, AGENT_ROW)), {
    idle: true,
  });
  // A row's description in colour (SGR only) and with ordinary punctuation is still a row.
  assert.deepEqual(
    paneIdle(
      idle337(
        FOOTER_337,
        AGENT_MAIN,
        AGENT_ROW.replace(
          "read the board code",
          `${ESC}[38;5;246mread "the board" (code), #249 — 2/3${ESC}[39m`,
        ),
      ),
    ),
    { idle: true },
  );
  // Several agents, more than MAX_FOOTER lines in all: the list has its own bound.
  assert.deepEqual(
    paneIdle(
      idle337(
        FOOTER_337,
        AGENT_MAIN,
        AGENT_ROW,
        AGENT_ROW.replace("general-purpose", "Explore"),
        AGENT_ROW.replace("waiting on 1 shell", "done"),
        AGENT_ROW.replace("11:04 AM", "9:58 PM"),
      ),
    ),
    { idle: true },
  );
});

// ---- the PR segment as a live capture shows it: an OSC 8 hyperlink (#251 follow-up) --------
// `capture-pane -e` on 🍃's seat (2.1.337, 12-14): the number is a link, underlined, in the
// mode line's own colours. Shape copied byte for byte; the URI is an example.

const OSC = (uri: string, end = `${ESC}\\`) =>
  `${ESC}]8;id=1l53r9g;${uri}${end}`;
const OSC_CLOSE = (end = `${ESC}\\`) => `${ESC}]8;;${end}`;
const FOOTER_337_LINKED = (
  open = OSC("https://github.com/example/repo/pull/145"),
  close = OSC_CLOSE(),
  number = "#145",
) =>
  `${ESC}[39m  ${ESC}[38;5;211m⏵⏵ bypass permissions on${ESC}[38;5;246m · PR${ESC}[39m ` +
  `${ESC}[4m${ESC}[38;5;246m${open}${number}${ESC}[0m${ESC}[38;5;246m${close} · ` +
  `${ESC}[38;5;44m2 shells${ESC}[38;5;246m · ↓ to manage${ESC}[39m`;

test("2.1.337 live capture (#251 follow-up): a PR number linked with OSC 8 reads idle", () => {
  assert.deepEqual(paneIdle(idle337(FOOTER_337_LINKED())), { idle: true });
  // BEL as the terminator, as some terminals write it.
  assert.deepEqual(
    paneIdle(
      idle337(
        FOOTER_337_LINKED(
          OSC("https://github.com/example/repo/pull/145", "\u0007"),
          OSC_CLOSE("\u0007"),
        ),
      ),
    ),
    { idle: true },
  );
  // With the agent list under it.
  assert.deepEqual(
    paneIdle(idle337(FOOTER_337_LINKED(), AGENT_MAIN, AGENT_ROW)),
    {
      idle: true,
    },
  );
});

test("2.1.337 live capture (#251 follow-up): only a whole https link is read through", () => {
  for (const [footer, label] of [
    // No closer, or no opener.
    [FOOTER_337_LINKED(undefined, ""), "no closer"],
    [FOOTER_337_LINKED("", OSC_CLOSE()), "no opener"],
    // Another scheme, or none.
    [FOOTER_337_LINKED(OSC("file:///etc/passwd")), "file scheme"],
    [FOOTER_337_LINKED(OSC("x")), "no scheme"],
    // A control byte or a non-SGR escape inside the URI or the linked text.
    [FOOTER_337_LINKED(OSC("https://example.org/\u0007x")), "BEL in the URI"],
    [
      FOOTER_337_LINKED(undefined, undefined, `#1${ESC}[2K45`),
      "CSI in the text",
    ],
    [
      FOOTER_337_LINKED(undefined, undefined, "#1\u000845"),
      "backspace in the text",
    ],
    // Unterminated opener.
    [
      FOOTER_337_LINKED(`${ESC}]8;;https://example.org/`),
      "unterminated opener",
    ],
    // Read through, the text must still be a PR segment.
    [
      FOOTER_337_LINKED(undefined, undefined, "#145 merged"),
      "text after the number",
    ],
  ] as const) {
    const verdict = paneIdle(idle337(footer));
    assert.equal(verdict.idle, false, label);
    assert.match((verdict as { why: string }).why, /footer/u, label);
  }
  // A link on an output line under the box is still output, not the footer.
  const verdict = paneIdle(
    idle337(
      FOOTER_337,
      `${OSC("https://example.org/")}see the PR${OSC_CLOSE()}`,
    ),
  );
  assert.equal(verdict.idle, false);
});

test("2.1.337 calibration (#251): what must still read not idle", () => {
  for (const [pane, why] of [
    // Mid-turn: the busy marker in the mode line, agents listed or not.
    [
      idle337(
        FOOTER_337.replace("· ↓ to manage", "· esc to interrupt · ↓ to manage"),
        AGENT_MAIN,
        AGENT_ROW,
      ),
      /busy/u,
    ],
    // An agent line with no mode line above it: output, not the footer.
    [idle337(AGENT_MAIN, AGENT_ROW), /footer/u],
    [idle337(AGENT_ROW, FOOTER_337), /footer/u],
    // The mode line after the agent list (out of order) or output after the list.
    [idle337(FOOTER_337, AGENT_MAIN, AGENT_ROW, FOOTER_337), /footer/u],
    [idle337(FOOTER_337, AGENT_MAIN, AGENT_ROW, "npm test passed"), /footer/u],
    // An agent row without its time, or a PR segment with text after the number.
    [idle337(FOOTER_337, AGENT_MAIN, "  ◯ general-purpose  done"), /footer/u],
    [idle337(FOOTER_337.replace("PR #252", "PR #252 merged")), /footer/u],
    // A control byte or a non-SGR escape in a row's free text stays a refusal, as it is
    // everywhere else under the box (🌫 on #253).
    ...[
      `${ESC}]8;;x${ESC}\\`,
      `${ESC}[2K`,
      `${ESC}(B`,
      "\u0007",
      "\u0000",
      "\u0008",
      "\u009b",
    ].map(
      (junk) =>
        [
          idle337(
            FOOTER_337,
            AGENT_MAIN,
            AGENT_ROW.replace("read the board", `read${junk} the board`),
          ),
          /footer/u,
        ] as const,
    ),
    // Too long a list: more agent lines than any seat runs is output.
    [
      idle337(FOOTER_337, AGENT_MAIN, ...Array(13).fill(AGENT_ROW)),
      /not the last thing|footer/u,
    ],
    // An agent list above an old box, with output under the new one's place.
    [
      [BOTTOM_316, "❯", BOTTOM_316, FOOTER_337, AGENT_MAIN, "some output"].join(
        "\n",
      ),
      /footer/u,
    ],
  ] as const) {
    const verdict = paneIdle(pane);
    assert.equal(verdict.idle, false, JSON.stringify(pane));
    assert.match((verdict as { why: string }).why, why, JSON.stringify(pane));
  }
});

// 🌫 on #179: capture-pane -e writes attribute changes against the previous cell across
// lines, so dim set on one line is still on at the start of the next.
test("2.1.316 calibration: dim carries across capture lines (🌫's witnesses), and the placeholder positives hold", () => {
  const R = "─".repeat(44);
  for (const [pane, why] of [
    // Dim set on the rule line, never reset: the glyph below it is dim.
    [`${ESC}[2m${R}\n❯\n${R}`, /dim/u],
    // The same, with a reset only after the glyph.
    [`${ESC}[2m${R}\n❯ ${ESC}[0;2msome suggestion\n${R}`, /dim/u],
    // Explicit dim on the glyph, for comparison.
    [`${R}\n${ESC}[2m❯\n${R}`, /dim/u],
    // An escape other than SGR inside a dim span stays text (P3).
    [
      `${R}\n❯ ${ESC}[2msugg${ESC}]8;;x${ESC}\\gestion${ESC}[0m\n${R}`,
      /draft/u,
    ],
  ] as const) {
    const verdict = paneIdle(pane);
    assert.equal(verdict.idle, false, JSON.stringify(pane));
    assert.match((verdict as { why: string }).why, why, JSON.stringify(pane));
  }
  for (const pane of [
    IDLE_316,
    // Dim on the line above, reset before the glyph.
    `${ESC}[2m${R}\n${ESC}[0m❯ ${ESC}[2msome suggestion${ESC}[0m\n${R}`,
    // A suggestion left dim to the end of its line: the rule below reads as text.
    `${R}\n❯ ${ESC}[2msome suggestion\n${ESC}[38;5;244m${R}`,
  ]) {
    assert.deepEqual(paneIdle(pane), { idle: true }, JSON.stringify(pane));
  }
});
