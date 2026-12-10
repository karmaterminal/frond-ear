// frond-ear#177 X0: a codex ear is tools only. Codex CLI is an MCP client, so the shim
// serves it, but no way is known yet to put an event into a running Codex session without
// starting a turn (X1). So the daemon pushes it nothing, and nothing is marked offered or
// delivered that no one heard: messages wait for inbox, letters for letters pull, wakes for
// schedules owed. A claude-channel ear in the same harness is the control.
import assert from "node:assert/strict";
import test from "node:test";

import { targetAdvice } from "../src/advice.ts";
import { channelInstructions } from "../src/render.ts";
import { canticleDelivers, parseConfig } from "../src/config.ts";
import { TOOLS } from "../src/shim.ts";
import {
  letterReturn,
  targetCannot,
  targetHears,
  toolsForTarget,
} from "../src/targets.ts";
import {
  AMBIENT,
  BOT,
  CHANNEL,
  PRINCIPAL,
  harness,
  message,
  testConfig,
} from "./helpers.ts";
import { canticleConfig, pushes, setup } from "./canticle-host.ts";

const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const HOUR = 3_600_000;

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

const mention = (text: string) =>
  message({
    author: { id: AMBIENT, username: "ana" },
    content: `<@${BOT}> ${text}`,
  });

test("codex: config accepts the target, and the refusal names it", () => {
  assert.equal(codexConfig().ears.scribe?.target, "codex");
  assert.throws(
    () =>
      parseConfig({
        botUserId: BOT,
        principals: [PRINCIPAL],
        ears: { scribe: { target: "codex-app", channels: {} } },
      }),
    /claude-channel, copilot-extension or codex/u,
  );
});

test("codex: the table says pull, no gated tools, and a letter comes back by letters pull", () => {
  assert.equal(targetHears("codex"), false);
  assert.equal(targetHears("claude-channel"), true);
  assert.equal(targetHears("copilot-extension"), true);
  assert.match(targetCannot("codex", "holdCompaction") ?? "", /#177/u);
  assert.match(targetCannot("codex", "requestCompaction") ?? "", /X5/u);
  const names = toolsForTarget("codex", TOOLS).map((tool) => tool.name);
  assert.ok(!names.includes("hold_compaction"));
  assert.ok(!names.includes("request_compaction"));
  assert.ok(names.includes("inbox") && names.includes("letters"));
  assert.match(letterReturn("codex"), /letters with pull: true/u);
  // #218: leave_letter's description says the codex way back, never Claude's hook.
  const leave = toolsForTarget("codex", TOOLS).find(
    (tool) => tool.name === "leave_letter",
  );
  assert.ok(leave?.description?.includes(`(${letterReturn("codex")})`));
  assert.doesNotMatch(leave?.description ?? "", /SessionStart/u);
});

test("codex: a mention is never pushed or taken as a batch; inbox shows it", async () => {
  const h = harness(codexConfig());
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.daemon.ingest(mention("are you there?"));
    h.timers.advance(60_000);
    assert.equal(shim.connection.events().length, 0, "nothing pushed");
    const inbox = await h.call(shim, "inbox", {});
    assert.equal(inbox.ok, true, inbox.text);
    assert.match(inbox.text, /are you there\?/u);
  } finally {
    h.dispose();
  }
});

test("codex control: the same mention on a claude-channel ear is pushed", () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.daemon.ingest(mention("are you there?"));
    h.timers.advance(60_000);
    assert.equal(shim.connection.events().length, 1);
  } finally {
    h.dispose();
  }
});

test("codex: a release delivers nothing and points to letters pull; the pull hands the letter", async () => {
  const h = harness(codexConfig(), { nonce: "n0nce0000001" });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    const left = await h.call(shim, "leave_letter", {
      reason: "before the compaction",
      body: "the thread in flight",
    });
    assert.equal(left.ok, true, left.text);
    const cli = h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 9_001,
      ear: "scribe",
      source: "compact",
      sessionId: SESSION,
    });
    const result = cli.connection.results().find((item) => item.id === 9_001);
    assert.ok(result);
    assert.match(result.text, /1 letter from this session waits/u);
    assert.match(result.text, /letters with pull: true/u);
    assert.equal(shim.connection.events().length, 0, "no letter pushed");
    const pulled = await h.call(shim, "letters", { pull: true });
    assert.equal(pulled.ok, true, pulled.text);
    assert.match(pulled.text, /the thread in flight/u);
    assert.match(pulled.text, /n0nce0000001/u);
  } finally {
    h.dispose();
  }
});

test("codex: a due wake is never pushed; schedules owed hands it", async () => {
  const h = harness(codexConfig());
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    const set = await h.call(shim, "schedule", {
      every: "1h",
      note: "the hourly sweep",
    });
    assert.equal(set.ok, true, set.text);
    h.timers.advance(HOUR);
    assert.equal(shim.connection.events().length, 0, "no wake pushed");
    const owed = await h.call(shim, "schedules", { owed: true });
    assert.equal(owed.ok, true, owed.text);
    assert.match(owed.text, /the hourly sweep/u);
  } finally {
    h.dispose();
  }
});

test("codex: doctor's advice names codex mcp add and the pull tools, never a Claude relaunch", () => {
  const advice = targetAdvice(
    { name: "scribe", target: "codex", sessionId: SESSION },
    {},
  );
  assert.ok(advice);
  assert.match(
    advice.attach,
    /codex mcp add frond-ear --env FROND_EAR_EAR=scribe/u,
  );
  assert.match(advice.deaf, /inbox/u);
  assert.match(advice.deaf, /letters with pull: true/u);
  assert.match(advice.deaf, /schedules with owed: true/u);
  assert.doesNotMatch(advice.deaf, /claude --resume|development-channel/u);
});

test("codex: an attach pushes no notice (canary, digest); they wait for inbox", async () => {
  const config = testConfig({
    ears: {
      scribe: {
        target: "codex",
        dms: true,
        attachCanary: true,
        channels: { [CHANNEL]: { mode: "mentions" } },
      },
    },
  });
  const h = harness(config);
  try {
    h.daemon.ingest(mention("while nobody held the ear"));
    h.timers.advance(60_000);
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(60_000);
    assert.equal(shim.connection.events().length, 0, "no notice pushed");
    const inbox = await h.call(shim, "inbox", {});
    assert.match(inbox.text, /while nobody held the ear/u);
  } finally {
    h.dispose();
  }
});

test("codex: no attach canary exists to pull, so nothing certifies a push; ear_status says pull (🕯 on #219)", async () => {
  const config = testConfig({
    ears: {
      scribe: {
        target: "codex",
        dms: true,
        attachCanary: true,
        channels: { [CHANNEL]: { mode: "mentions" } },
      },
    },
  });
  const h = harness(config, { nonce: "canary000001" });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(120_000);
    const inbox = await h.call(shim, "inbox", {});
    assert.doesNotMatch(
      inbox.text,
      /canary000001|canary/iu,
      "no canary to pull",
    );
    const acked = await h.call(shim, "ack", { nonce: "canary000001" });
    assert.doesNotMatch(acked.text, /delivery confirmed/u);
    const { ears } = h.daemon.status("scribe") as {
      ears: Array<{ delivery: string; registered: boolean }>;
    };
    const status = ears[0]!;
    assert.equal(status.delivery, "pull");
    assert.equal(status.registered, false);
    assert.doesNotMatch(inbox.text, /⚠️ frond-ear/u, "no unconfirmed warning");
  } finally {
    h.dispose();
  }
});

const codexEar = {
  target: "codex",
  dms: true,
  attachCanary: false,
  channels: { [CHANNEL]: { mode: "mentions" } },
};

test("codex: a configured canticle delivery is never pushed; the instructions name hear, never 'reach you unasked' (🕯 on #219)", async () => {
  const codexCanticle = canticleConfig(
    { mode: "immediate" },
    {},
    { ears: { scribe: codexEar } },
  );
  assert.equal(canticleDelivers(codexCanticle.canticle, "scribe"), true);
  const text = channelInstructions(codexCanticle, "scribe");
  assert.match(text, /not pushed to this session: hear shows them/u);
  assert.doesNotMatch(text, /reach you unasked|omissions note/u);
  // Control: the same delivery on claude-channel keeps the push text.
  const claude = channelInstructions(
    canticleConfig({ mode: "immediate" }),
    "scribe",
  );
  assert.match(claude, /reach you unasked/u);

  const { h, host } = setup(
    { mode: "immediate" },
    {},
    { ears: { scribe: codexEar } },
  );
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    host.sing(1);
    host.sing(2);
    h.timers.advance(10_000);
    assert.equal(pushes(shim).length, 0, "no canticle push");
    const heard = await h.call(shim, "hear", {});
    assert.equal(heard.ok, true, heard.text);
    assert.match(heard.text, /ops\.fleet\/2|canticle:heard/u);
  } finally {
    h.dispose();
  }
});

test("codex control: the same canticle delivery on claude-channel is pushed", () => {
  const { h, host } = setup({ mode: "immediate" });
  try {
    const shim = h.attach("scribe");
    host.sing(1);
    h.timers.advance(10_000);
    assert.equal(pushes(shim).length, 1);
  } finally {
    h.dispose();
  }
});

test("codex: the attach instructions say read with inbox, never wait for <channel> pushes; claude-channel keeps its text (🕯 on #219)", () => {
  const codex = channelInstructions(codexConfig(), "scribe");
  assert.match(codex, /Nothing is pushed to this session/u);
  assert.match(codex, /call inbox/u);
  assert.match(codex, /letters with pull: true/u);
  assert.match(codex, /schedules with owed: true/u);
  assert.doesNotMatch(
    codex,
    /<channel> events|batch_id, copied whole|reach you unasked/u,
  );
  const claude = channelInstructions(testConfig(), "scribe");
  assert.match(claude, /<channel> events are notifications/u);
  assert.match(claude, /batch_id, copied whole/u);
});
