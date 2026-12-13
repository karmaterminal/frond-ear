/**
 * A second shim under the holder's Claude (#238 item 4, #235 design item 3). A CLI the
 * seat's session runs from a tool call (`claude mcp list`, `claude -p`) starts a Claude of
 * its own, whose MCP shim says hello to the same ear; the newest hello takes the ear, so the
 * seat went deaf. That shim's ancestors hold the seat's own Claude process two or more
 * places up (stray claude, the tool's shell, the seat's claude). The holder's own shim has
 * it at index 0 (its parent), or at index 1 behind one MCP launch wrapper (`sh -c`, `npx`).
 * A hello whose ancestors hold the holder's host deeper than index 1 is refused, and
 * nothing moves.
 *
 * Measured chains (Linux, Claude Code native binary in tmux, 12-13): the holder's shim
 * `node-MainThread` → `claude` → `tmux: server` → `systemd` on two seats; a tool call's
 * shell `zsh` → `claude` (holder) → `tmux: server` → `systemd`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { DaemonMessage } from "../src/protocol.ts";
import { harness } from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const STRAY = "cccccccc-1111-2222-3333-444444444444";
/** The seat's Claude Code process, the holding shim's parent. */
const HOST = 4242;
const TMUX = 77;
/** A Claude a tool call started, and the shell it ran in. */
const STRAY_CLAUDE = 9001;
const TOOL_SHELL = 9000;

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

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

function holderSession(h: H): unknown {
  const status = h.daemon.status("scribe") as {
    ears: Array<Record<string, unknown>>;
  };
  return status.ears[0]?.sessionId;
}

function logged(h: H, event: string): Array<Record<string, unknown>> {
  return h.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === event);
}

function holder(h: H): Shim {
  const shim = h.attach("scribe", {
    sessionId: A,
    hostPids: [HOST, TMUX, 1],
  });
  assert.equal(welcome(shim)?.attached, true, welcome(shim)?.error);
  return shim;
}

test("second shim: a Claude started from the holder's tool call does not take the ear; the holder keeps it", () => {
  const h = harness();
  try {
    const seat = holder(h);
    const stray = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX, 1],
    });
    assert.equal(welcome(stray)?.attached, false, "the stray is not attached");
    assert.match(String(welcome(stray)?.error), /second shim/);
    assert.equal(detached(seat), 0, "the holder was told nothing");
    assert.equal(holderSession(h), A, "the holder is still A");
    const refusals = logged(h, "ear.second_shim_refused");
    assert.equal(refusals.length, 1);
    assert.deepEqual(
      [refusals[0]?.depth, refusals[0]?.holder, refusals[0]?.sessionId],
      [2, "aaaaaaaa", "cccccccc"],
      "logged with short ids only",
    );

    // Deeper still (a wrapper around the tool's claude) is refused the same way.
    const deeper = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [STRAY_CLAUDE, 9002, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(deeper)?.attached, false);
    assert.equal(holderSession(h), A);
  } finally {
    h.dispose();
  }
});

test("second shim controls: the holder's own shim, one launch wrapper, and another Claude still attach as before", () => {
  const h = harness();
  try {
    let seat = holder(h);

    // The holder's shim reconnecting (a daemon or MCP restart): its parent is the host.
    const again = h.attach("scribe", {
      sessionId: A,
      hostPids: [HOST, TMUX, 1],
    });
    assert.equal(welcome(again)?.attached, true, welcome(again)?.error);
    assert.equal(detached(seat), 1, "superseded, as before");
    seat = again;

    // The same Claude after a /clear: a new id, the host still the parent.
    const cleared = h.attach("scribe", {
      sessionId: B,
      hostPids: [HOST, TMUX, 1],
    });
    assert.equal(welcome(cleared)?.attached, true, welcome(cleared)?.error);
    assert.equal(holderSession(h), B);
    seat = cleared;

    // An MCP config that launches the shim through one wrapper (`sh -c`, `npx`): index 1.
    const wrapped = h.attach("scribe", {
      sessionId: B,
      hostPids: [5000, HOST, TMUX, 1],
    });
    assert.equal(welcome(wrapped)?.attached, true, welcome(wrapped)?.error);
    assert.equal(detached(seat), 1);

    // A Claude in another pane: the holder's host is nowhere in its chain; newest wins.
    const other = h.attach("scribe", {
      sessionId: A,
      hostPids: [8000, TMUX, 1],
    });
    assert.equal(welcome(other)?.attached, true, welcome(other)?.error);
    assert.equal(holderSession(h), A);

    assert.equal(logged(h, "ear.second_shim_refused").length, 0);
  } finally {
    h.dispose();
  }
});

test("second shim: with no holder, or a holder whose host is unknown, nothing is refused", () => {
  const h = harness();
  try {
    const first = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(first)?.attached, true, "no holder: attaches");

    const anonymous = h.attach("scribe", { sessionId: A });
    assert.equal(welcome(anonymous)?.attached, true);
    const under = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(
      welcome(under)?.attached,
      true,
      "the holder named no host, so nothing places the hello under it",
    );
  } finally {
    h.dispose();
  }
});

test("second shim on a pinned ear: a stray that inherited the pinned id itself is refused when it runs under the holder", async () => {
  const h = harness();
  try {
    const seat = holder(h);
    const cli = h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "pin",
      id: 1,
      ear: "scribe",
      sessionId: A,
    } as never);
    assert.equal(
      cli.connection.results().find((item) => item.id === 1)?.ok,
      true,
    );

    // The pin alone lets this through: the hello names the pinned id.
    const inherited = h.attach("scribe", {
      sessionId: A,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(inherited)?.attached, false);
    assert.match(String(welcome(inherited)?.error), /second shim/);
    assert.equal(detached(seat), 0);
    assert.equal(holderSession(h), A);
  } finally {
    h.dispose();
  }
});

/** One hook report, as `frond-ear pressure --hook` or `release --hook` sends it. */
async function hook(
  h: H,
  id: number,
  fields: Record<string, unknown>,
): Promise<{ ok: boolean; text: string } | undefined> {
  const client = h.attach(undefined, { role: "cli" });
  await client.send({ id, ear: "scribe", ...fields } as never);
  return client.connection.results().find((item) => item.id === id);
}

test("second shim behind a holder's launch wrapper (🪨 on #248): once the holder's own hook names its Claude, a stray under it is refused", async () => {
  const WRAP = 5000;
  for (const via of ["pressure", "release"] as const) {
    const h = harness();
    try {
      // The holder's shim runs behind one wrapper: hostPids[0] is the wrapper, not Claude.
      const seat = h.attach("scribe", {
        sessionId: A,
        hostPids: [WRAP, HOST, TMUX, 1],
      });
      assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);

      // The holder's own hook carries CLAUDE_PID: that is the holder's Claude.
      const fields =
        via === "pressure"
          ? {
              type: "pressure",
              sessionId: A,
              hostPid: HOST,
              tokens: 1_000,
              band: null,
              boundary: null,
              at: h.clock.now(),
              event: "PostToolUse",
            }
          : { type: "release", sessionId: A, source: "compact", hostPid: HOST };
      assert.equal((await hook(h, 1, fields))?.ok, true, via);

      const stray = h.attach("scribe", {
        sessionId: STRAY,
        hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX, 1],
      });
      assert.equal(welcome(stray)?.attached, false, via);
      assert.match(String(welcome(stray)?.error), /second shim/);
      assert.equal(detached(seat), 0);
      assert.equal(holderSession(h), A);

      // The holder's own shim through the same kind of wrapper still re-attaches.
      const again = h.attach("scribe", {
        sessionId: A,
        hostPids: [WRAP + 1, HOST, TMUX, 1],
      });
      assert.equal(welcome(again)?.attached, true, welcome(again)?.error);
    } finally {
      h.dispose();
    }
  }
});

test("second shim: a hook's CLAUDE_PID deeper than index 1 of the holder's chain is not taken as its Claude", async () => {
  const h = harness();
  try {
    // A valid, non-init pid two places up the holder's chain (🌫 on #248: pid 1 never
    // reaches the depth check, since pidList drops it).
    const UP = 7000;
    const seat = h.attach("scribe", {
      sessionId: A,
      hostPids: [HOST, TMUX, UP],
    });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    assert.equal(
      (
        await hook(h, 1, {
          type: "pressure",
          sessionId: A,
          hostPid: UP,
          tokens: 1_000,
          band: null,
          boundary: null,
          at: h.clock.now(),
          event: "PostToolUse",
        })
      )?.ok,
      true,
      "accepted, but its CLAUDE_PID is too deep to be the holder's Claude",
    );
    // A shim with UP two places up: had UP been taken as the holder's Claude, refused.
    const other = h.attach("scribe", {
      sessionId: B,
      hostPids: [8000, 8001, UP],
    });
    assert.equal(welcome(other)?.attached, true, welcome(other)?.error);
    assert.equal(detached(seat), 1);
  } finally {
    h.dispose();
  }
});

test("second shim behind a holder's launch wrapper on a pinned ear (🌫 on #248): a stray that inherited the pinned id is refused once the holder's hook names its Claude", async () => {
  const WRAP = 5000;
  const h = harness();
  try {
    const seat = h.attach("scribe", {
      sessionId: A,
      hostPids: [WRAP, HOST, TMUX, 1],
    });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    assert.equal((await hook(h, 1, { type: "pin", sessionId: A }))?.ok, true);
    assert.equal(
      (
        await hook(h, 2, {
          type: "pressure",
          sessionId: A,
          hostPid: HOST,
          tokens: 1_000,
          band: null,
          boundary: null,
          at: h.clock.now(),
          event: "PostToolUse",
        })
      )?.ok,
      true,
    );

    const inherited = h.attach("scribe", {
      sessionId: A,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(inherited)?.attached, false);
    assert.match(String(welcome(inherited)?.error), /second shim/);
    assert.equal(detached(seat), 0);
    assert.equal(holderSession(h), A);
  } finally {
    h.dispose();
  }
});

test("second shim: a refused hook from another session never moves the holder's Claude (🪨 on #248 at 26c8e75)", async () => {
  const WRAP = 5000;
  const h = harness();
  try {
    const seat = h.attach("scribe", {
      sessionId: A,
      hostPids: [WRAP, HOST, TMUX, 1],
    });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    assert.equal((await hook(h, 1, { type: "pin", sessionId: A }))?.ok, true);
    const report = (id: number, sessionId: string, hostPid: number) =>
      hook(h, id, {
        type: "pressure",
        sessionId,
        hostPid,
        tokens: 1_000,
        band: null,
        boundary: null,
        at: h.clock.now(),
        event: "PostToolUse",
      });
    assert.equal((await report(2, A, HOST))?.ok, true, "the holder's own");

    // Refused by the pin, naming the wrapper: it must not become the holder's Claude.
    assert.equal((await report(3, STRAY, WRAP))?.ok, false);
    // Nor does a later hook of the holder's own session move it (set once per attach).
    assert.equal((await report(4, A, WRAP))?.ok, true);

    const inherited = h.attach("scribe", {
      sessionId: A,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(inherited)?.attached, false);
    assert.match(String(welcome(inherited)?.error), /second shim/);
    assert.equal(detached(seat), 0);
  } finally {
    h.dispose();
  }
});

test("second shim: a refused report of the holder's own session names no Claude (🌫 on #248 at 26c8e75)", async () => {
  const WRAP = 5000;
  const h = harness();
  try {
    const seat = h.attach("scribe", {
      sessionId: A,
      hostPids: [WRAP, HOST, TMUX, 1],
    });
    assert.equal(welcome(seat)?.attached, true, welcome(seat)?.error);
    const report = (id: number, hostPid: number, tokens: unknown) =>
      hook(h, id, {
        type: "pressure",
        sessionId: A,
        hostPid,
        tokens,
        band: null,
        boundary: null,
        at: h.clock.now(),
        event: "PostToolUse",
      });
    // Refused for its fields, naming the wrapper first: nothing is learned from it.
    assert.equal((await report(1, WRAP, "many"))?.ok, false);
    // The holder's accepted report names its Claude.
    assert.equal((await report(2, HOST, 1_000))?.ok, true);

    const stray = h.attach("scribe", {
      sessionId: STRAY,
      hostPids: [STRAY_CLAUDE, TOOL_SHELL, HOST, TMUX],
    });
    assert.equal(welcome(stray)?.attached, false);
    assert.equal(detached(seat), 0);
  } finally {
    h.dispose();
  }
});
