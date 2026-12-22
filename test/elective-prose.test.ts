// frond-ear#237: the elective tools are described so a session reaches for them on its own.
// Each first sentence says what the move is and when you'd want it, with no issue number; a
// pull target (Codex) is never told a wake will come, since nothing there starts a turn; the
// Stop hook offers a later turn as one of its moves; and the instructions say a chosen turn
// is provisional. No text orders the session to go on.
import assert from "node:assert/strict";
import test from "node:test";

import type { EarTarget } from "../src/config.ts";
import { stopLine, DEFAULT_BANDS } from "../src/pressure.ts";
import { channelInstructions } from "../src/render.ts";
import { TOOLS } from "../src/shim.ts";
import { toolsForTarget } from "../src/targets.ts";
import { CHANNEL, PRINCIPAL, harness, testConfig } from "./helpers.ts";

const ELECTIVE = [
  "schedule",
  "schedules",
  "promise",
  "promises",
  "wake_on",
  "wake_grant",
  "leave_letter",
  "letters",
  "request_compaction",
  "hold_compaction",
];

const TARGETS: EarTarget[] = ["claude-channel", "codex", "copilot-extension"];

/** Up to and including the first sentence's end: . ! or ? before a space or the end. */
function firstSentence(text: string): string {
  return /^.*?[.!?](?=\s|$)/su.exec(text)?.[0] ?? text;
}

function described(target: EarTarget, name: string): string | undefined {
  return toolsForTarget(target, TOOLS).find((tool) => tool.name === name)
    ?.description;
}

const codexConfig = () =>
  testConfig({
    ears: {
      scribe: {
        target: "codex",
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" } },
      },
    },
  });

test("elective prose: every elective tool's first sentence, on every target, has no issue number and is at most 200 characters", () => {
  let seen = 0;
  for (const target of TARGETS) {
    for (const name of ELECTIVE) {
      const text = described(target, name);
      if (text === undefined) {
        continue; // a target that doesn't offer it (the compaction tools off Claude)
      }
      seen += 1;
      const first = firstSentence(text);
      assert.doesNotMatch(first, /#\d+/u, `${target} ${name}: ${first}`);
      assert.ok(
        first.length <= 200,
        `${target} ${name}: ${first.length} characters: ${first}`,
      );
    }
  }
  // Claude is offered all ten; Codex and Copilot all but the two compaction tools.
  assert.equal(seen, 10 + 8 + 8);
});

test("elective prose: on Codex, schedule's and wake_on's first sentences never promise a wake and say to check schedules", () => {
  for (const name of ["schedule", "wake_on"]) {
    const first = firstSentence(described("codex", name) ?? "");
    assert.doesNotMatch(first, /wake you/iu, `codex ${name}: ${first}`);
    assert.match(first, /\bcheck\b/u, `codex ${name}: ${first}`);
    assert.match(first, /\bschedules\b/u, `codex ${name}: ${first}`);
  }
});

test("elective prose: the Stop hook's line offers schedule as one of its moves", () => {
  const line = stopLine(212_000, 1, DEFAULT_BANDS);
  assert.match(line, /\bschedule\b/u);
  assert.match(line, /leave_letter/u);
  assert.match(line, /just stop/u);
});

test("elective prose: the instructions say a turn you choose is provisional and revisable, push and pull alike", () => {
  for (const [label, config] of [
    ["claude-channel", testConfig()],
    ["codex", codexConfig()],
  ] as const) {
    const text = channelInstructions(config, "scribe");
    assert.match(text, /provisional/u, label);
    assert.match(text, /revis/u, label);
    assert.match(text, /quiet stop is fine/u, label);
  }
});

test("elective prose: a push ear's instructions say a named next step isn't armed by naming it, before any seat text; a pull ear's don't", () => {
  const push = channelInstructions(testConfig(), "scribe");
  const at = push.indexOf("Naming a next step doesn't arm it");
  assert.ok(at >= 0, push);
  assert.ok(
    at < push.indexOf("Each event's attributes"),
    "in the first paragraph",
  );
  const pull = channelInstructions(codexConfig(), "scribe");
  assert.doesNotMatch(pull, /doesn't arm it/u);
});

test('elective prose: no elective description, on any target, says "you must" or "when work remains"', () => {
  for (const target of TARGETS) {
    for (const name of ELECTIVE) {
      const text = described(target, name) ?? "";
      assert.doesNotMatch(
        text,
        /you must|when work remains/iu,
        `${target} ${name}`,
      );
    }
  }
});

test("elective prose: on a pull ear (Codex), the promise tool's result never says a wake will come", async () => {
  const h = harness(codexConfig());
  try {
    const shim = h.attach("scribe", {
      sessionId: "aaaaaaaa-1111-2222-3333-444444444444",
    });
    const made = await h.call(shim, "promise", {
      idem_key: "pull-result",
      reason: "see whether figs answered",
      body: "If he answered, read it first.",
      assumed: [
        {
          claim: "figs answers in the channel",
          settle: {
            check: "room_message",
            chat_id: CHANNEL,
            author_id: PRINCIPAL,
            expect: "present",
          },
        },
      ],
      in_seconds: 600,
    });
    assert.equal(made.ok, true, made.text);
    assert.match(made.text, /^promise \d+ made/u);
    assert.doesNotMatch(made.text, /wake/iu, made.text);
    assert.match(made.text, /schedules with owed: true/u, made.text);
  } finally {
    h.dispose();
  }
});

test("elective prose: on a pull target (Codex), no tool in the catalog the shim serves, description or parameter, claims a wake or a push (🕯 on #239, #238)", () => {
  // The shim answers tools/list on a non-Claude target with toolsForTarget(target, TOOLS).
  const claims =
    /wakes? you|should wake|next push|pushes it|is pushed to you|mutes canticle pushes/iu;
  const catalog = toolsForTarget("codex", TOOLS);
  let checked = 0;
  for (const tool of catalog) {
    const properties = (
      tool as { inputSchema?: { properties?: Record<string, unknown> } }
    ).inputSchema?.properties;
    const texts: Array<[string, string]> = [
      ["description", tool.description ?? ""],
      ...Object.entries(properties ?? {}).map(
        ([name, property]): [string, string] => [
          name,
          String((property as { description?: unknown }).description ?? ""),
        ],
      ),
    ];
    for (const [where, text] of texts) {
      checked += 1;
      assert.doesNotMatch(
        text,
        claims,
        `codex ${tool.name} ${where}: ${text.match(claims)?.[0]}`,
      );
    }
  }
  // The whole catalog, set_attention (which #239 left out) included.
  assert.ok(catalog.some((tool) => tool.name === "set_attention"));
  assert.ok(catalog.length >= 20, `checked ${catalog.length} codex tools`);
  assert.ok(checked > catalog.length, `checked ${checked} texts`);
});

test("elective prose: on Codex, set_attention says nothing is pushed there and hear reads canticle; Claude keeps the push text (#238)", () => {
  const codex = described("codex", "set_attention") ?? "";
  assert.match(codex, /nothing is pushed to this target/iu);
  assert.match(codex, /\bhear\b/u);
  const claude = described("claude-channel", "set_attention") ?? "";
  assert.match(claude, /mutes canticle pushes/u);
  const mode = (name: EarTarget) =>
    String(
      (
        toolsForTarget(name, TOOLS).find(
          (tool) => tool.name === "set_attention",
        )?.inputSchema as { properties: { mode: { description: string } } }
      ).properties.mode.description,
    );
  assert.match(mode("claude-channel"), /every message wakes you/u);
  assert.doesNotMatch(mode("codex"), /wake/iu);
  assert.match(mode("codex"), /\binbox\b/u);
});
