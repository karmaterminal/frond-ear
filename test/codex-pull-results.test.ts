/**
 * #177 X0, 🕯 and 🌻 on #219: what a pull target's successful tool results say, for the
 * wake_on paths, and that its owed wakes arm no re-push retry. Each codex case has a
 * claude-channel control.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { harness, testConfig } from "./helpers.ts";

const API = "https://api.github.com";
const REPO = "karmaterminal/frond-ear";
const SESSION = "aaaaaaaa-1111-2222-3333-444444444444";
const PULL = /schedules with owed: true/u;

function fakeGithub(pr: Record<string, unknown>) {
  return async (url: string): Promise<Response> => {
    if (url.split("?")[0] === `${API}/repos/${REPO}/pulls/3`) {
      return new Response(JSON.stringify(pr), { status: 200 });
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  };
}

function config(target: "codex" | "claude-channel") {
  return testConfig({
    github: {
      enabled: true,
      pollSeconds: 120,
      maxRequestsPerHour: 100,
      repos: { scribe: [REPO] },
    },
    ears: {
      scribe: { target, dms: true, attachCanary: false, channels: {} },
    },
  });
}

async function watch(
  target: "codex" | "claude-channel",
  pr: Record<string, unknown>,
) {
  const h = harness(config(target), { githubFetch: fakeGithub(pr) });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    const set = await h.call(shim, "wake_on", {
      source: "github",
      repo: REPO,
      target: "pr",
      number: 3,
      on: "merged",
      note: "tell me when it lands",
    });
    assert.equal(set.ok, true, set.text);
    return set.text;
  } finally {
    h.dispose();
  }
}

const OPEN = { state: "open", merged: false, head: { sha: "1".repeat(40) } };
const MERGED = {
  state: "closed",
  merged: true,
  merged_at: "2026-12-10T00:00:00Z",
  head: { sha: "1".repeat(40) },
};

test("codex: a polled wake_on's result says to read the wake with schedules owed: true; claude-channel's doesn't", async () => {
  assert.match(await watch("codex", OPEN), PULL);
  assert.doesNotMatch(await watch("claude-channel", OPEN), PULL);
});

test("codex: a wake_on that already holds says to read the wake, not ack an event; claude-channel keeps its event", async () => {
  const codex = await watch("codex", MERGED);
  assert.match(codex, /already holds/u);
  assert.match(codex, PULL);
  assert.doesNotMatch(codex, /kind="wake" event/u);
  const claude = await watch("claude-channel", MERGED);
  assert.match(claude, /Ack the kind="wake" event's nonce/u);
});

/** wakeTick calls over ten unread minutes after a one-shot comes due. */
async function retryTicks(target: "codex" | "claude-channel") {
  const h = harness(config(target));
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    const set = await h.call(shim, "schedule", {
      at: new Date(h.clock.now() + 60_000).toISOString(),
      note: "check",
    });
    assert.equal(set.ok, true, set.text);
    h.timers.advance(61_000);
    const daemon = h.daemon as unknown as { wakeTick: () => void };
    const original = daemon.wakeTick.bind(h.daemon);
    let ticks = 0;
    daemon.wakeTick = () => {
      ticks += 1;
      original();
    };
    for (let minute = 0; minute < 10; minute += 1) {
      h.timers.advance(60_000);
    }
    return ticks;
  } finally {
    h.dispose();
  }
}

test("codex: an owed wake on a pull ear arms no re-push retry (🌻's reproducer, 🕯 on #219)", async () => {
  assert.equal(await retryTicks("codex"), 0);
});
