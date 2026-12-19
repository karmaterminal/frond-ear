// Quota alerts without Discord (#256): under a dry-run daemon, or with quotaAlert.deliver
// "session", each level change goes to the ear's attached session as a kind="quota" event,
// under the same change-only rule and stored state as a room post. With no session attached
// it is held and told at the next attach or SessionStart release. The usage endpoint is
// always a fake, the token a fake in a temp dir, and every id a fixture id.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  QUOTA_ALERT_FAST_POLL_MS,
  QUOTA_ALERT_POLL_MS,
  QuotaAlert,
  type QuotaAlertTold,
} from "../src/quota-alert.ts";
import type { QuotaFetch, QuotaLevel } from "../src/quota.ts";
import {
  CHANNEL,
  FakeClock,
  FakeTimers,
  harness,
  PRINCIPAL,
  ROOM,
  SILENT,
  testConfig,
  type Harness,
} from "./helpers.ts";

const NOW = Date.parse("2026-12-05T02:58:00Z");
const RESET = "2026-12-08T03:00:00.123456+00:00";
const TOKEN = "sk-ant-oat01-QUOTA-SESSION-NEVER-PRINT-ME";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;
const SESSION = "11111111-2222-4333-8444-555555555555";

function seatDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "quota-session-seat-"));
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }),
  );
  return dir;
}

const config = (
  quotaAlert?: unknown,
  target: "claude-channel" | "codex" = "claude-channel",
) =>
  testConfig({
    ears: {
      scribe: {
        target,
        dms: true,
        attachCanary: false,
        channels: {
          [CHANNEL]: { mode: "mentions" },
          [ROOM]: { mode: "room" },
          [SILENT]: { mode: "silent" },
        },
        ...(quotaAlert !== undefined ? { quotaAlert } : {}),
      },
    },
  });

const on = (dir: string, extra: Record<string, unknown> = {}) => ({
  enabled: true,
  chatId: CHANNEL,
  claudeConfigDir: dir,
  ...extra,
});

const usage = (weekly: number, fiveHour: number) => ({
  five_hour: { utilization: fiveHour, resets_at: RESET },
  seven_day: { utilization: weekly, resets_at: RESET },
});

class FakeUsage {
  public calls = 0;
  /** A body, or an HTTP status to answer with instead. */
  public next: object | number = usage(10, 5);
  /** While set, a read waits for it, so a test can hold one out. */
  public gate: Promise<void> | undefined;
  public readonly impl: QuotaFetch = async () => {
    this.calls += 1;
    const gate = this.gate;
    if (gate) await gate;
    const next = this.next;
    return typeof next === "number"
      ? new Response("{}", { status: next })
      : new Response(JSON.stringify(next), { status: 200 });
  };
}

const alert = (h: Harness) =>
  (h.daemon as unknown as { quotaAlert: QuotaAlert }).quotaAlert;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function poll(h: Harness, ms: number): Promise<void> {
  h.timers.advance(ms);
  await alert(h).settled();
  await flush();
}

const roomPosts = (h: Harness) =>
  h.rest.calls.filter((call) => call.method === "send");

type Shim = ReturnType<Harness["attach"]>;

const quotaEvents = (shim: Shim) =>
  shim.connection.events().filter((event) => event.meta.kind === "quota");

function quotaView(h: Harness): Record<string, unknown> {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<{ quotaAlert: Record<string, unknown> }>;
  };
  return status.ears[0]!.quotaAlert;
}

const dbPath = () =>
  join(mkdtempSync(join(tmpdir(), "quota-session-db-")), "ear.db");

// ---- config ------------------------------------------------------------------------------

test('config: quotaAlert.deliver takes only "session", and is absent unless set', () => {
  assert.equal(
    Object.hasOwn(config(on("/seat")).ears.scribe!.quotaAlert, "deliver"),
    false,
    "a config without it reads exactly as before",
  );
  assert.equal(
    config(on("/seat", { deliver: "session" })).ears.scribe!.quotaAlert.deliver,
    "session",
  );
  for (const bad of ["room", "Session", "", true, 1, null, ["session"]]) {
    assert.throws(
      () => config(on("/seat", { deliver: bad })),
      /^Error: ears\.scribe\.quotaAlert\.deliver must be "session"/u,
      JSON.stringify(bad),
    );
  }
  assert.throws(
    () => config(on("/seat", { delivery: "session" })),
    /quotaAlert\.delivery: unknown key/u,
  );
});

// ---- to an attached session --------------------------------------------------------------

test("dry run: ok -> warn 90 -> exhausted -> ok tells the attached session exactly three quota events, and the room nothing", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await poll(h, 0);
    assert.equal(api.calls, 1);
    api.next = usage(90, 40);
    await poll(h, POLL);
    await poll(h, FAST); // still 90: said once
    api.next = usage(100, 100);
    await poll(h, FAST);
    api.next = usage(3, 0);
    await poll(h, FAST);
    await poll(h, POLL); // still ok: nothing

    const events = quotaEvents(shim);
    assert.deepEqual(
      events.map((event) => event.content.split("\n\n")[1]),
      [
        "scribe quota warn 90%: weekly 90%, 5h 40%; weekly resets 2026-12-08T03:00Z (read 03:08Z)",
        "scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:12Z)",
        "scribe quota back: weekly 3%, 5h 0%; weekly resets 2026-12-08T03:00Z (read 03:14Z)",
      ],
      "the very lines a room post carries",
    );
    assert.deepEqual(
      events.map((event) => event.meta),
      [
        { kind: "quota", ear: "scribe", level: "warn", step: "90" },
        { kind: "quota", ear: "scribe", level: "exhausted" },
        { kind: "quota", ear: "scribe", level: "ok" },
      ],
    );
    for (const event of events) {
      assert.equal(event.batchId, null, "a notice, outside the Discord ledger");
      assert.match(event.content, /^frond-ear: a quota alert for this seat/u);
      assert.ok(!event.content.includes(TOKEN));
    }
    assert.deepEqual(roomPosts(h), [], "nothing for the room");
    assert.equal(h.store.counters()["quota_alerts_session.scribe"], 3);
    assert.equal(h.store.counters()["quota_alerts_posted.scribe"], undefined);
    const view = quotaView(h);
    assert.equal(view.delivery, "session");
    assert.equal(view.lastSessionDeliveryAt, NOW + POLL + 3 * FAST);
    assert.equal(view.lastPostedLevel, "ok");
    assert.equal(Object.hasOwn(view, "held"), false);
    assert.ok(h.logs.some((line) => line.includes("quota_alert.told")));
  } finally {
    h.dispose();
  }
});

test('deliver: "session" on a daemon with Discord tells the session, never the room, mentions or webhook', async () => {
  const api = new FakeUsage();
  let webhookCalls = 0;
  const h = harness(
    config(
      on(seatDir(), {
        deliver: "session",
        mentions: { near: [PRINCIPAL], exhausted: [PRINCIPAL] },
        webhookUrlFile: "/nonexistent/quota-webhook",
      }),
    ),
    {
      now: NOW,
      quotaFetch: api.impl,
      quotaWebhookFetch: async () => {
        webhookCalls += 1;
        throw new Error("no webhook in this test");
      },
    },
  );
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await poll(h, 0);
    api.next = usage(100, 100);
    await poll(h, POLL);
    const events = quotaEvents(shim);
    assert.equal(events.length, 1);
    assert.match(events[0]!.content, /\n\nscribe quota exhausted: /u);
    assert.ok(
      !events[0]!.content.includes("<@"),
      "no mention in a session line",
    );
    assert.deepEqual(roomPosts(h), []);
    assert.equal(webhookCalls, 0);
    assert.equal(quotaView(h).delivery, "session", "not webhook");
  } finally {
    h.dispose();
  }
});

// ---- held while no session holds the ear -------------------------------------------------

test("unattached: a change is held, told once at attach, and not again after a restart", async () => {
  const dir = seatDir();
  const db = dbPath();
  const api = new FakeUsage();
  const first = harness(config(on(dir)), {
    now: NOW,
    path: db,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    await poll(first, 0);
    api.next = usage(90, 10);
    await poll(first, POLL);
    assert.deepEqual(quotaView(first).held, {
      level: "warn",
      step: 90,
      since: NOW + POLL,
    });
    api.next = usage(100, 100);
    await poll(first, FAST);
    await poll(first, FAST);
    assert.deepEqual(
      quotaView(first).held,
      { level: "exhausted", since: NOW + POLL + FAST },
      "only the latest change is held, not a backlog",
    );
    assert.equal(quotaView(first).lastPostedLevel, null, "nobody told yet");
    assert.ok(first.logs.some((line) => line.includes("quota_alert.held")));
  } finally {
    first.dispose();
  }
  // A restart keeps it held, and the next attach tells it before any read.
  const second = harness(config(on(dir)), {
    now: NOW + POLL + 3 * FAST,
    path: db,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = second.attach("scribe", { sessionId: SESSION });
    const events = quotaEvents(shim);
    assert.equal(events.length, 1, "told at attach");
    assert.match(
      events[0]!.content,
      /held from 2026-12-05T03:10Z until now\. .*\n\nscribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z \(read 03:12Z\)$/su,
    );
    assert.equal(events[0]!.meta.level, "exhausted");
    assert.equal(events[0]!.meta.held_since, "2026-12-05T03:10:00.000Z");
    assert.equal(Object.hasOwn(quotaView(second), "held"), false);
    assert.equal(quotaView(second).lastPostedLevel, "exhausted");
    // A second attach in the same daemon, and reads of the same level: nothing more.
    const again = second.attach("scribe", { sessionId: SESSION });
    await poll(second, 0);
    await poll(second, FAST);
    assert.equal(quotaEvents(again).length, 0);
  } finally {
    second.dispose();
  }
  const third = harness(config(on(dir)), {
    now: NOW + POLL + 6 * FAST,
    path: db,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = third.attach("scribe", { sessionId: SESSION });
    await poll(third, 0);
    assert.equal(quotaEvents(shim).length, 0, "not told again after a restart");
    api.next = usage(2, 0);
    await poll(third, FAST);
    assert.deepEqual(
      quotaEvents(shim).map((event) => event.meta.level),
      ["ok"],
      "and the next change is",
    );
  } finally {
    third.dispose();
  }
});

test("unattached: a held change the next reading makes untrue is dropped, never told", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    await poll(h, 0);
    api.next = usage(90, 10);
    await poll(h, POLL);
    assert.equal((quotaView(h).held as { level: string }).level, "warn");
    api.next = usage(5, 0);
    await poll(h, FAST);
    assert.equal(Object.hasOwn(quotaView(h), "held"), false);
    assert.ok(h.logs.some((line) => line.includes("quota_alert.held_dropped")));
    const shim = h.attach("scribe", { sessionId: SESSION });
    await poll(h, POLL);
    assert.equal(
      quotaEvents(shim).length,
      0,
      "the session was never told the warn, so ok is no change to it",
    );
  } finally {
    h.dispose();
  }
});

test("a line no session took is told at the SessionStart release", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    // The shim's socket takes nothing for a while, as a dead one would.
    let alive = false;
    const send = shim.connection.send.bind(shim.connection);
    shim.connection.send = (message) => (alive ? send(message) : false);
    await poll(h, 0);
    api.next = usage(100, 100);
    await poll(h, POLL);
    assert.equal(quotaEvents(shim).length, 0);
    assert.equal((quotaView(h).held as { level: string }).level, "exhausted");
    alive = true;
    const cli = h.attach(undefined, { role: "cli" });
    await cli.send({
      type: "release",
      id: 4_242,
      ear: "scribe",
      source: "compact",
      sessionId: SESSION,
    });
    const result = cli.connection.results().find((item) => item.id === 4_242);
    assert.equal(result?.ok, true, result?.text);
    assert.deepEqual(
      quotaEvents(shim).map((event) => event.meta.level),
      ["exhausted"],
    );
    assert.equal(Object.hasOwn(quotaView(h), "held"), false);
  } finally {
    h.dispose();
  }
});

// ---- no session: a pull target or a standing silence still waits for one (🪨 on #257) ----

/** frond-ear's held notices for the ear, as ear_status lists them (kinds only). */
function heldKinds(h: Harness): string[] {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<{ heldNotices: Array<{ kind: string }> }>;
  };
  return status.ears[0]!.heldNotices.map((notice) => notice.kind);
}

/**
 * The unattached case for an ear whose notices go to inbox (a pull target, or a silence for
 * everything): the change stays held in the quota record while no session holds the ear, then
 * lands in inbox once, for the session that attaches, and not again after a restart.
 */
async function heldUntilASessionHolds(
  target: "claude-channel" | "codex",
  before: (h: Harness) => Promise<void>,
): Promise<void> {
  const dir = seatDir();
  const db = dbPath();
  const api = new FakeUsage();
  const first = harness(config(on(dir), target), {
    now: NOW,
    path: db,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    await before(first);
    await poll(first, 0);
    api.next = usage(100, 100);
    await poll(first, POLL);
    assert.deepEqual(quotaView(first).held, {
      level: "exhausted",
      since: NOW + POLL,
    });
    assert.equal(quotaView(first).lastPostedLevel, null, "nobody told yet");
    assert.deepEqual(
      heldKinds(first),
      [],
      "not in inbox: no session to hold it for",
    );
    assert.equal(
      first.store.counters()["quota_alerts_session.scribe"],
      undefined,
    );

    const shim = first.attach("scribe", { sessionId: SESSION });
    assert.equal(quotaEvents(shim).length, 0, "kept for inbox, not pushed");
    assert.deepEqual(heldKinds(first), ["quota"], "in inbox once");
    assert.equal(Object.hasOwn(quotaView(first), "held"), false);
    assert.equal(quotaView(first).lastPostedLevel, "exhausted", "told");
    await poll(first, FAST);
    assert.deepEqual(heldKinds(first), ["quota"], "the next read adds nothing");
  } finally {
    first.dispose();
  }
  const second = harness(config(on(dir), target), {
    now: NOW + POLL + 2 * FAST,
    path: db,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = second.attach("scribe", { sessionId: SESSION });
    await poll(second, 0);
    assert.deepEqual(
      heldKinds(second),
      ["quota"],
      "not repeated after a restart",
    );
    const inbox = await second.call(shim, "inbox", {});
    assert.equal(inbox.ok, true, inbox.text);
    assert.equal(inbox.text.match(/kind="quota"/gu)?.length, 1, inbox.text);
    assert.match(
      inbox.text,
      new RegExp(`held for session ${SESSION.slice(0, 8)}`, "u"),
    );
    assert.match(inbox.text, /scribe quota exhausted: weekly 100%, 5h 100%/u);
    assert.deepEqual(heldKinds(second), [], "read once");
  } finally {
    second.dispose();
  }
}

test("no session, codex pull target: held in the quota record until a session holds the ear, then in its inbox once", async () => {
  await heldUntilASessionHolds("codex", async () => {});
});

test("no session, a standing silence for everything: held in the quota record until a session holds the ear, then in its inbox once", async () => {
  await heldUntilASessionHolds("claude-channel", async (h) => {
    // A session chooses silence and lets go; the silence stays with the ear.
    const before = h.attach("scribe", { sessionId: SESSION });
    const set = await h.call(before, "set_attention", { mode: "silent" });
    assert.equal(set.ok, true, set.text);
    before.close();
  });
});

test("control: with a session attached under a silence, the line goes to inbox at once", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    const set = await h.call(shim, "set_attention", { mode: "silent" });
    assert.equal(set.ok, true, set.text);
    await poll(h, 0);
    api.next = usage(90, 10);
    await poll(h, POLL);
    assert.equal(quotaEvents(shim).length, 0, "a silence holds it");
    assert.deepEqual(heldKinds(h), ["quota"]);
    assert.equal(Object.hasOwn(quotaView(h), "held"), false);
    assert.equal(quotaView(h).lastPostedLevel, "warn");
    assert.equal(quotaView(h).lastPostedStep, 90);
  } finally {
    h.dispose();
  }
});

// ---- a held line's source (🌫 on #257) ----------------------------------------------------

/**
 * Seat A's exhausted line held with no session; A's next read held out while the config is
 * reloaded onto `next` (same chat), a session attaches, then A's read lands (`landed`).
 */
async function heldThenReload(
  h: Harness,
  api: FakeUsage,
  next: unknown,
  landed: object | number,
): Promise<Shim> {
  await poll(h, 0);
  api.next = usage(100, 100);
  await poll(h, POLL);
  assert.equal((quotaView(h).held as { level: string }).level, "exhausted");
  let open!: () => void;
  api.gate = new Promise<void>((resolve) => (open = resolve));
  h.timers.advance(FAST); // A's read is out
  await flush();
  h.daemon.reloadConfig(config(next));
  const shim = h.attach("scribe", { sessionId: SESSION });
  assert.equal(quotaEvents(shim).length, 0, "release waits for the read out");
  api.next = landed;
  api.gate = undefined;
  open();
  await alert(h).settled();
  await flush();
  return shim;
}

test("🌫 #257: a line held from seat A is dropped, never told, when the ear was reloaded onto seat B (same chat) while A's read was out", async () => {
  const api = new FakeUsage();
  const a = seatDir();
  const b = seatDir();
  const h = harness(config(on(a)), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = await heldThenReload(h, api, on(b), usage(3, 0));
    assert.equal(quotaEvents(shim).length, 0, "A's line is not B's to tell");
    assert.equal(Object.hasOwn(quotaView(h), "held"), false, "held cleared");
    // B's own first read, at once after A's was discarded: B is healthy.
    await poll(h, 0);
    await poll(h, POLL);
    assert.equal(quotaEvents(shim).length, 0, "nor a back from healthy B");
    assert.equal(quotaView(h).lastPostedLevel, null);
    assert.ok(h.logs.some((line) => line.includes("quota_alert.held_dropped")));
  } finally {
    h.dispose();
  }
});

test("control: across a reload that keeps the seat and chat, a held line is still told once", async () => {
  const api = new FakeUsage();
  const dir = seatDir();
  const h = harness(config(on(dir)), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    // The read that lands is unknown: it neither tells nor drops the held line, so only the
    // release after it can tell it.
    const shim = await heldThenReload(
      h,
      api,
      on(dir, { repeatExhaustedMinutes: 30 }),
      503,
    );
    const events = quotaEvents(shim);
    assert.equal(events.length, 1, "told once, by the deferred release");
    assert.equal(events[0]!.meta.level, "exhausted");
    assert.equal(
      events[0]!.meta.held_since,
      new Date(NOW + POLL).toISOString(),
    );
    assert.equal(Object.hasOwn(quotaView(h), "held"), false);
    assert.equal(quotaView(h).lastPostedLevel, "exhausted");
    await poll(h, FAST);
    assert.equal(quotaEvents(shim).length, 1, "not again");
  } finally {
    h.dispose();
  }
});

test("a held line stored without its seat (a record from before the seat was kept) is dropped at release, and the next read says it again if still true", async () => {
  // Conservative way: drop, not tell. Without a seat the line can't be shown to be the one
  // configured now, and telling another seat's level is the harm; dropping costs at most a
  // read's delay, since lastPostedLevel says the session was never told and the next read that
  // still finds the level tells it afresh.
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const saved = new Map<string, string>([
    [
      "seat",
      JSON.stringify({
        level: "exhausted",
        lastReadAt: NOW - FAST,
        lastKnown: "exhausted",
        claudeConfigDir: "/seat",
        chatId: CHANNEL,
        pending: {
          post: "exhausted",
          chatId: CHANNEL,
          text: "seat quota exhausted: weekly 100% (read 02:56Z)",
          held: NOW - FAST,
        },
      }),
    ],
  ]);
  const told: QuotaAlertTold[] = [];
  const component = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
    }),
    read: async () => ({ level: "exhausted", weeklyPercent: 100 }),
    post: async () => {
      throw new Error("never the room");
    },
    toSession: () => true,
    tell: (_ear, line) => {
      told.push(line);
      return true;
    },
    load: (ear) => saved.get(ear),
    save: (ear, value) => saved.set(ear, value),
    log: () => {},
  });
  assert.deepEqual(
    (component.view("seat") as { held?: unknown }).held,
    { level: "exhausted", since: NOW - FAST },
    "the old record parses",
  );
  component.release("seat");
  assert.equal(told.length, 0, "dropped, not told");
  assert.match(saved.get("seat") ?? "", /"pending":null/u);
  component.start();
  timers.advance(0);
  await component.settled();
  assert.equal(told.length, 1, "the next read tells it afresh");
  assert.equal(told[0]!.post, "exhausted");
  assert.equal(told[0]!.heldSince, undefined);
  component.shutdown();
});

// ---- the room, unchanged -----------------------------------------------------------------

test("control: a daemon with Discord and no deliver posts to the room exactly as before, and tells the session nothing", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await poll(h, 0);
    api.next = usage(90, 40);
    await poll(h, POLL);
    api.next = usage(100, 100);
    await poll(h, FAST);
    api.next = usage(3, 0);
    await poll(h, FAST);
    assert.deepEqual(
      roomPosts(h).map((call) => ({
        chatId: call.channelId,
        content: call.content,
      })),
      [
        {
          chatId: CHANNEL,
          content:
            "scribe quota warn 90%: weekly 90%, 5h 40%; weekly resets 2026-12-08T03:00Z (read 03:08Z)",
        },
        {
          chatId: CHANNEL,
          content:
            "scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:10Z)",
        },
        {
          chatId: CHANNEL,
          content:
            "scribe quota back: weekly 3%, 5h 0%; weekly resets 2026-12-08T03:00Z (read 03:12Z)",
        },
      ],
    );
    assert.equal(quotaEvents(shim).length, 0);
    assert.equal(h.store.counters()["quota_alerts_posted.scribe"], 3);
    assert.equal(h.store.counters()["quota_alerts_session.scribe"], undefined);
    const view = quotaView(h);
    assert.equal(Object.hasOwn(view, "delivery"), false);
    assert.equal(Object.hasOwn(view, "lastSessionDeliveryAt"), false);
  } finally {
    h.dispose();
  }
});

// ---- the component alone -----------------------------------------------------------------

test("component: a session reached while a read is out hears the held line once that read settles, though the read says nothing", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const saved = new Map<string, string>();
  const told: QuotaAlertTold[] = [];
  let attached = false;
  let level: QuotaLevel = "exhausted";
  let gate: (() => void) | undefined;
  const component = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
    }),
    read: async () => {
      if (gate === undefined) {
        await new Promise<void>((resolve) => (gate = resolve));
      }
      return level === "unknown"
        ? { level, problem: "HTTP 503" }
        : { level, weeklyPercent: 100 };
    },
    post: async () => {
      throw new Error("never the room");
    },
    toSession: () => true,
    tell: (_ear, line) => {
      if (!attached) return false;
      told.push(line);
      return true;
    },
    load: (ear) => saved.get(ear),
    save: (ear, value) => saved.set(ear, value),
    log: () => {},
  });
  component.start();
  timers.advance(0);
  gate!();
  await component.settled();
  assert.equal(told.length, 0);
  assert.match(saved.get("seat") ?? "", /"held":/u, "held, and stored");
  // The next read is out when the session comes; release waits for it. That read is unknown:
  // it neither tells the held line nor drops it, so only the deferred release tells it.
  gate = undefined;
  level = "unknown";
  timers.advance(FAST);
  attached = true;
  component.release("seat");
  assert.equal(told.length, 0, "not while the read is out");
  await flush();
  gate!();
  await component.settled();
  await flush();
  assert.equal(told.length, 1, "told once, by the release after the read");
  assert.equal(told[0]!.post, "exhausted");
  assert.equal(told[0]!.heldSince, NOW, "held since the first read");
  component.release("seat");
  assert.equal(told.length, 1, "nothing left to release");
  component.shutdown();
});
