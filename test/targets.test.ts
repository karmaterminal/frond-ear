// frond-ear#177 P0: one capability table per ear target. What a target can't do, it
// refuses with the reason; the Copilot installer's tool list is read from the same table.
import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig, type EarTarget } from "../src/config.ts";
import { CLAUDE_ONLY_TOOLS, TOOLS } from "../src/shim.ts";
import {
  TARGET_CAPABILITIES,
  TOOL_CAPABILITY,
  idleCompactForecast,
  letterReturn,
  targetCan,
  targetCannot,
  toolsForTarget,
} from "../src/targets.ts";
import { BOT, CHANNEL, PRINCIPAL } from "./helpers.ts";

test("targets: every row is a target the config accepts", () => {
  for (const target of Object.keys(TARGET_CAPABILITIES)) {
    const config = parseConfig({
      botUserId: BOT,
      principals: [PRINCIPAL],
      ears: { a: { target, channels: { [CHANNEL]: "mentions" } } },
    });
    assert.equal(config.ears.a?.target, target);
  }
});

test("targets: claude-channel can hold and request a compaction, and is served every tool", () => {
  assert.equal(targetCannot("claude-channel", "holdCompaction"), null);
  assert.equal(targetCannot("claude-channel", "requestCompaction"), null);
  assert.equal(targetCan("claude-channel", "holdCompaction"), true);
  assert.deepEqual(toolsForTarget("claude-channel", TOOLS), [...TOOLS]);
  assert.equal(TARGET_CAPABILITIES["claude-channel"].events, "push");
});

test("targets: copilot-extension can't hold or request a compaction, and says why", () => {
  const hold = targetCannot("copilot-extension", "holdCompaction");
  assert.ok(hold);
  assert.match(hold, /preCompact/u);
  const request = targetCannot("copilot-extension", "requestCompaction");
  assert.ok(request);
  assert.match(request, /no post-compaction hook/u);
  assert.equal(targetCan("copilot-extension", "holdCompaction"), false);
  assert.equal(targetCan("copilot-extension", "requestCompaction"), false);
  assert.equal(TARGET_CAPABILITIES["copilot-extension"].events, "push");
  const names = toolsForTarget("copilot-extension", TOOLS).map(
    (tool) => tool.name,
  );
  assert.ok(!names.includes("hold_compaction"));
  assert.ok(!names.includes("request_compaction"));
  assert.equal(names.length, TOOLS.length - 2);
});

test("targets: every gated tool is a shim tool, and CLAUDE_ONLY_TOOLS is derived from the table", () => {
  const shimNames = new Set<string>(TOOLS.map((tool) => tool.name));
  for (const name of Object.keys(TOOL_CAPABILITY)) {
    assert.ok(shimNames.has(name), `${name} is a shim tool`);
  }
  assert.deepEqual([...CLAUDE_ONLY_TOOLS].sort(), [
    "hold_compaction",
    "request_compaction",
  ]);
});

test("targets: a target with no row can do nothing (fails closed, never throws)", () => {
  const unknown = "copilot-sdk" as EarTarget;
  assert.match(
    targetCannot(unknown, "holdCompaction") ?? "",
    /no capability row for target copilot-sdk/u,
  );
  assert.equal(targetCan(unknown, "requestCompaction"), false);
  assert.equal(
    toolsForTarget(unknown, TOOLS).length,
    TOOLS.length - Object.keys(TOOL_CAPABILITY).length,
  );
});

test("targets: letters come back by the SessionStart hook on claude-channel and by the events.jsonl push on copilot-extension (#177 C1)", () => {
  assert.equal(
    TARGET_CAPABILITIES["claude-channel"].letters.via,
    "session-start-hook",
  );
  assert.match(letterReturn("claude-channel"), /SessionStart hook/u);
  assert.equal(
    TARGET_CAPABILITIES["copilot-extension"].letters.via,
    "events-jsonl-push",
  );
  assert.match(
    letterReturn("copilot-extension"),
    /session\.compaction_complete row in this session's events\.jsonl/u,
  );
  assert.doesNotMatch(letterReturn("copilot-extension"), /SessionStart/u);
  // No row: no way back is promised.
  assert.match(
    letterReturn("copilot-sdk" as EarTarget),
    /knows no way to release it on target copilot-sdk/u,
  );
});

test("targets: leave_letter's description says how a letter comes back on each target (#201)", () => {
  const description = (target: EarTarget) =>
    toolsForTarget(target, TOOLS).find((tool) => tool.name === "leave_letter")
      ?.description ?? "";
  const shared = TOOLS.find(
    (tool) => tool.name === "leave_letter",
  )?.description;
  assert.ok(
    shared?.includes(`(${letterReturn("claude-channel")})`),
    "the shared description names claude-channel's way back, from the table",
  );
  assert.equal(description("claude-channel"), shared);
  const copilot = description("copilot-extension");
  assert.ok(copilot.includes(`(${letterReturn("copilot-extension")})`));
  assert.doesNotMatch(copilot, /SessionStart/u);
  // The rest of the description is unchanged.
  assert.equal(
    copilot.replace(
      `(${letterReturn("copilot-extension")})`,
      `(${letterReturn("claude-channel")})`,
    ),
    shared,
  );
  // Other tools' descriptions are never rewritten.
  const others = (target: EarTarget) =>
    toolsForTarget(target, TOOLS)
      .filter((tool) => tool.name !== "leave_letter")
      .map((tool) => tool.description);
  assert.deepEqual(
    others("copilot-extension"),
    TOOLS.filter(
      (tool) =>
        tool.name !== "leave_letter" &&
        toolsForTarget("copilot-extension", [tool]).length === 1,
    ).map((tool) => tool.description),
  );
});

test("targets: pressure comes from the transcript hook on claude-channel and from events.jsonl on copilot-extension, with Claude's idle forecast only for Claude (#177 C3)", () => {
  assert.deepEqual(TARGET_CAPABILITIES["claude-channel"].pressure, {
    from: "transcript-hook",
    warnings: "hook-output",
    idleCompactForecast: true,
  });
  // Copilot gets the same report and ear_status bands, but no warning in the session:
  // an enqueued push would start a turn (🌿 on #200).
  assert.deepEqual(TARGET_CAPABILITIES["copilot-extension"].pressure, {
    from: "events-jsonl",
    warnings: "none",
    idleCompactForecast: false,
  });
  assert.equal(idleCompactForecast("claude-channel"), true);
  assert.equal(idleCompactForecast("copilot-extension"), false);
  assert.equal(idleCompactForecast("copilot-sdk" as EarTarget), false);
});
