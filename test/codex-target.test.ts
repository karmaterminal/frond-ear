// frond-ear#177 X0: a codex ear is tools only. Codex CLI is an MCP client, so the shim
// serves it, but no way is known yet to put an event into a running Codex session without
// starting a turn (X1). So the daemon pushes it nothing, and nothing is marked offered or
// delivered that no one heard: messages wait for inbox, letters for letters pull, wakes for
// schedules owed. A claude-channel ear in the same harness is the control.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { targetAdvice } from "../src/advice.ts";
import { channelInstructions } from "../src/render.ts";
import { canticleDelivers, parseConfig } from "../src/config.ts";
import { listenUnix } from "../src/server.ts";
import { ChannelShim, TOOLS } from "../src/shim.ts";
import {
  letterReturn,
  PULL_DESCRIPTION_REWRITES,
  PULL_PROPERTY_REWRITES,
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
  // X2: Codex's own SessionStart hook prints it; never Claude's channel event.
  assert.match(letterReturn("codex"), /release --hook/u);
  assert.doesNotMatch(leave?.description ?? "", /channel event/u);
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

test("codex: a release prints the letter inline (X2), and a later pull hands it again under a fresh nonce", async () => {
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
    assert.match(result.text, /the thread in flight/u);
    assert.match(result.text, /n0nce0000001/u);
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

test("codex: the instructions say inbox gives no batch_id and to quote-reply with reply_to (the live run, #177)", () => {
  const codex = channelInstructions(codexConfig(), "scribe");
  assert.match(codex, /inbox marks what it shows seen as it reads it/u);
  assert.match(codex, /leave batch_id out of reply, react and edit_message/u);
  assert.match(codex, /need no ack/u);
  assert.doesNotMatch(
    codex,
    /ack what you read/u,
    "no contradiction with the ack tool (🌿 on #225)",
  );
  assert.match(codex, /reply_to/u);
  const claude = channelInstructions(testConfig(), "scribe");
  assert.doesNotMatch(
    claude,
    /leave batch_id out/u,
    "a pushed ear keeps passing it",
  );
});

/**
 * The real channel shim on a real Unix socket to the daemon, as Codex or Claude Code
 * runs it (🌻 on #219): the MCP initialize and tools/list a session actually sees.
 */
async function mcpBoundary(config: ReturnType<typeof testConfig>) {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-codex-mcp-"));
  const socketPath = join(directory, "daemon.sock");
  const h = harness(config);
  const server = await listenUnix(h.daemon, socketPath);
  const input = new PassThrough();
  const output = new PassThrough();
  const answers = new Map<number, Record<string, unknown>>();
  const notifications: Array<{ method: string }> = [];
  let buffer = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      const line = JSON.parse(buffer.slice(0, at)) as {
        id?: number;
        result?: Record<string, unknown>;
      };
      buffer = buffer.slice(at + 1);
      if (typeof line.id === "number" && line.result) {
        answers.set(line.id, line.result);
      } else if ((line as { method?: string }).method !== undefined) {
        notifications.push(line as { method: string });
      }
    }
  });
  const shim = new ChannelShim({
    input,
    output,
    connect: () => connect(socketPath),
    ear: "scribe",
    sessionId: SESSION,
    log: () => undefined,
    channelSettleMs: 50,
  });
  shim.start();
  let id = 0;
  const request = async (method: string, params: object) => {
    const n = ++id;
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`,
    );
    const deadline = Date.now() + 5_000;
    while (!answers.has(n)) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${method}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return answers.get(n)!;
  };
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  const list = await request("tools/list", {});
  return {
    h,
    notifications,
    instructions: String(init.instructions),
    tools: list.tools as Array<{ name: string; description: string }>,
    call: (name: string, args: Record<string, unknown>) =>
      request("tools/call", { name, arguments: args }) as Promise<{
        content?: Array<{ text: string }>;
        isError?: boolean;
      }>,
    close: async () => {
      shim.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      h.dispose();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("codex, through the real shim and daemon: initialize gives the pull instructions and tools/list leaves out the compaction tools and names letters pull as the way back (🌻 on #219)", async () => {
  const mcp = await mcpBoundary(codexConfig());
  try {
    assert.match(mcp.instructions, /Nothing is pushed to this session/u);
    const names = mcp.tools.map((tool) => tool.name);
    assert.ok(!names.includes("hold_compaction"), "no hold_compaction");
    assert.ok(!names.includes("request_compaction"), "no request_compaction");
    assert.ok(names.includes("inbox") && names.includes("letters"));
    const leave = mcp.tools.find((tool) => tool.name === "leave_letter");
    assert.ok(leave);
    assert.ok(leave.description.includes(`(${letterReturn("codex")})`));
    // X2: the way back is Codex's own SessionStart hook output, never a channel event.
    assert.match(leave.description, /SessionStart hook's output/u);
    // No description promises a push this target never gets (🌻 on #219).
    const described = (name: string) =>
      mcp.tools.find((tool) => tool.name === name)?.description ?? "";
    assert.doesNotMatch(
      described("leave_letter"),
      /kind="letter" channel event/u,
    );
    assert.doesNotMatch(
      described("schedule"),
      /pushes it as|hourly while you hold/u,
    );
    assert.doesNotMatch(described("promise"), /wakes you \(kind="wake"/u);
    // Nothing comes through a silence on a target that is pushed nothing (🌫 on #240).
    assert.doesNotMatch(described("set_attention"), /come through/u);
    assert.match(described("set_attention"), /letters \(pull: true\)/u);
    assert.match(described("ear_status"), /delivery "pull"/u);
    // A call the list left out is still refused by the daemon's own per-target check.
    const held = await mcp.call("hold_compaction", { reason: "x" });
    assert.match(held.content?.[0]?.text ?? "", /codex/u);
    assert.match(held.content?.[0]?.text ?? "", /#177/u);
    assert.doesNotMatch(held.content?.[0]?.text ?? "", /^held/iu);
  } finally {
    await mcp.close();
  }
});

test("codex control, through the real shim and daemon: claude-channel keeps the push instructions, both compaction tools and its SessionStart way back", async () => {
  const mcp = await mcpBoundary(testConfig());
  try {
    assert.match(mcp.instructions, /<channel> events are notifications/u);
    const names = mcp.tools.map((tool) => tool.name);
    assert.ok(names.includes("hold_compaction"));
    assert.ok(names.includes("request_compaction"));
    assert.equal(names.length, TOOLS.length);
    const leave = mcp.tools.find((tool) => tool.name === "leave_letter");
    assert.ok(
      leave?.description.includes(`(${letterReturn("claude-channel")})`),
    );
  } finally {
    await mcp.close();
  }
});

test("codex, through the real shim and daemon: schedule and leave_letter results name the pull, and a supersede pushes no notification but the next tool result says it (🌻 on #219)", async () => {
  const mcp = await mcpBoundary(codexConfig());
  try {
    const set = await mcp.call("schedule", {
      at: new Date(mcp.h.clock.now() + 600_000).toISOString(),
      note: "check the build",
    });
    const setText = set.content?.[0]?.text ?? "";
    assert.match(setText, /schedules with owed: true/u);
    assert.doesNotMatch(setText, /pushes it|kind="wake" event/u);
    const left = await mcp.call("leave_letter", {
      reason: "before the compaction",
      body: "the thread in flight",
    });
    const leftText = left.content?.[0]?.text ?? "";
    assert.match(leftText, /letters pull: true/u);
    assert.doesNotMatch(leftText, /kind="letter" event/u);

    await new Promise((resolve) => setTimeout(resolve, 300)); // past the settle
    const before = mcp.notifications.length;
    mcp.h.attach("scribe", {
      sessionId: "bbbbbbbb-1111-2222-3333-444444444444",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(mcp.notifications.length, before, "no pushed detached notice");
    const after = await mcp.call("inbox", {});
    assert.ok(
      (after.content?.[0]?.text ?? "").startsWith(
        "frond-ear: this session no longer receives Discord events for its ear (superseded)",
      ),
      after.content?.[0]?.text,
    );
    const next = await mcp.call("ear_status", {});
    assert.doesNotMatch(
      next.content?.[0]?.text ?? "",
      /no longer receives/u,
      "said once",
    );
  } finally {
    await mcp.close();
  }
});

test("codex control, through the real shim and daemon: a claude-channel supersede pushes one detached notification", async () => {
  const mcp = await mcpBoundary(testConfig());
  try {
    await new Promise((resolve) => setTimeout(resolve, 300)); // past the settle
    const before = mcp.notifications.length;
    mcp.h.attach("scribe", {
      sessionId: "bbbbbbbb-1111-2222-3333-444444444444",
    });
    const deadline = Date.now() + 3_000;
    while (mcp.notifications.length === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(mcp.notifications.length - before, 1);
  } finally {
    await mcp.close();
  }
});

test("codex, through the real shim and daemon: tools/list tells reply, react and ack that inbox gives no batch_id, and the batch_id property says so; claude keeps its text (🕯 on #225)", async () => {
  type Listed = {
    name: string;
    description: string;
    inputSchema?: { properties?: Record<string, { description?: string }> };
  };
  const batchText = (tools: Listed[], name: string) =>
    tools.find((tool) => tool.name === name)?.inputSchema?.properties?.batch_id
      ?.description ?? "";
  const described = (tools: Listed[], name: string) =>
    tools.find((tool) => tool.name === name)?.description ?? "";
  const codex = await mcpBoundary(codexConfig());
  try {
    const tools = codex.tools as Listed[];
    for (const name of ["reply", "react", "ack"]) {
      assert.doesNotMatch(
        described(tools, name),
        /the event's batch_id|chat_id and batch_id/u,
        `${name} asks for no event batch_id`,
      );
      assert.match(described(tools, name), /inbox/u, `${name} names inbox`);
    }
    assert.match(described(tools, "reply"), /reply_to/u);
    for (const name of ["reply", "react", "ack", "fetch_messages"]) {
      assert.match(
        batchText(tools, name),
        /Leave this out for a message read with inbox/u,
      );
      assert.doesNotMatch(batchText(tools, name), /<channel> event/u);
    }
  } finally {
    await codex.close();
  }
  const claude = await mcpBoundary(testConfig());
  try {
    const tools = claude.tools as Listed[];
    assert.match(
      described(tools, "reply"),
      /Pass the event's chat_id and batch_id/u,
    );
    assert.match(batchText(tools, "reply"), /batch_id of the <channel> event/u);
    assert.doesNotMatch(batchText(tools, "reply"), /inbox/u);
  } finally {
    await claude.close();
  }
});

test("codex: every pull rewrite matches its tool's description exactly once", () => {
  for (const [name, from] of PULL_DESCRIPTION_REWRITES) {
    const description =
      TOOLS.find((tool) => tool.name === name)?.description ?? "";
    assert.equal(description.split(from).length - 1, 1, `${name}: ${from}`);
  }
});

test("codex: every pull property rewrite matches its property's description exactly once (#238)", () => {
  for (const [name, property, from] of PULL_PROPERTY_REWRITES) {
    const schema = TOOLS.find((tool) => tool.name === name)?.inputSchema as
      | { properties?: Record<string, { description?: string }> }
      | undefined;
    const description = schema?.properties?.[property]?.description ?? "";
    assert.equal(
      description.split(from).length - 1,
      1,
      `${name}.${property}: ${from}`,
    );
  }
});

test("codex, through the real shim and daemon: an ear removed on reload pushes nothing, settled; the next tool result says it once (🌻, 🕯 on #219)", async () => {
  const mcp = await mcpBoundary(codexConfig());
  try {
    await new Promise((resolve) => setTimeout(resolve, 300)); // past the settle
    const before = mcp.notifications.length;
    mcp.h.daemon.reloadConfig(testConfig({ ears: { other: { dms: true } } }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(mcp.notifications.length, before, "no pushed detached notice");
    const after = await mcp.call("ear_status", {});
    assert.ok(
      (after.content?.[0]?.text ?? "").startsWith(
        "frond-ear: this session no longer receives Discord events for its ear (ear_removed)",
      ),
      after.content?.[0]?.text,
    );
  } finally {
    await mcp.close();
  }
});
