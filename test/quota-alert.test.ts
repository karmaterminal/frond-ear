// Quota alerts to the room (figs, 2026-12-03): an exhausted seat goes silent and can't say so,
// so the daemon reads the seat's usage and posts one line on a change of level. The usage
// endpoint here is always a fake, and the token a fake in a temp dir.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseConfig } from "../src/config.ts";
import {
  QUOTA_ALERT_FAST_POLL_MS,
  QUOTA_ALERT_POLL_MS,
  QuotaAlert,
  quotaAlertDecide,
} from "../src/quota-alert.ts";
import { QUOTA_URL, type QuotaFetch } from "../src/quota.ts";
import {
  BOT,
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
const TOKEN = "sk-ant-oat01-QUOTA-ALERT-NEVER-PRINT-ME";
const REFRESH = "sk-ant-ort01-QUOTA-ALERT-REFRESH-NEVER-USED";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;

function seatDir(token = TOKEN): string {
  const dir = mkdtempSync(join(tmpdir(), "quota-alert-seat-"));
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: token, refreshToken: REFRESH },
    }),
  );
  return dir;
}

function scribe(quotaAlert?: unknown): Record<string, unknown> {
  return {
    target: "claude-channel",
    dms: true,
    attachCanary: false,
    channels: {
      [CHANNEL]: { mode: "mentions" },
      [ROOM]: { mode: "room" },
      [SILENT]: { mode: "silent" },
    },
    ...(quotaAlert !== undefined ? { quotaAlert } : {}),
  };
}

const config = (quotaAlert?: unknown) =>
  testConfig({ ears: { scribe: scribe(quotaAlert) } });

const on = (dir: string) => ({
  enabled: true,
  chatId: CHANNEL,
  claudeConfigDir: dir,
});

const usage = (weekly: number, fiveHour: number, resetsAt = RESET) => ({
  five_hour: { utilization: fiveHour, resets_at: resetsAt },
  seven_day: { utilization: weekly, resets_at: resetsAt },
});

class FakeUsage {
  public readonly urls: string[] = [];
  public readonly calls: RequestInit[] = [];
  public next: object | number = usage(10, 5);
  public gate: Promise<void> | undefined;
  public readonly impl: QuotaFetch = async (url, init) => {
    this.urls.push(url);
    this.calls.push(init);
    if (this.gate) await this.gate;
    const next = this.next;
    return typeof next === "number"
      ? new Response("{}", { status: next })
      : new Response(JSON.stringify(next), { status: 200 });
  };
}

const alert = (h: Harness) =>
  (h.daemon as unknown as { quotaAlert: QuotaAlert }).quotaAlert;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Moves the clock, fires what came due, and waits for the reads it started to settle. */
async function poll(h: Harness, ms: number): Promise<void> {
  h.timers.advance(ms);
  await alert(h).settled();
  await flush();
}

const posts = (h: Harness) =>
  h.rest.calls
    .filter((call) => call.method === "send")
    .map((call) => ({ chatId: call.channelId, content: call.content ?? "" }));

function quotaView(h: Harness): Record<string, unknown> {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<{ quotaAlert: Record<string, unknown> }>;
  };
  return status.ears[0]!.quotaAlert;
}

// ---- config ------------------------------------------------------------------------------

test("config: quotaAlert is off by default and parses an explicit, served chat", () => {
  assert.deepEqual(config().ears.scribe!.quotaAlert, {
    enabled: false,
    chatId: null,
    claudeConfigDir: null,
  });
  assert.deepEqual(
    config({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat/.claude",
    }).ears.scribe!.quotaAlert,
    { enabled: true, chatId: CHANNEL, claudeConfigDir: "/seat/.claude" },
  );
  assert.deepEqual(
    config({ claudeConfigDir: "/seat/.claude" }).ears.scribe!.quotaAlert,
    { enabled: false, chatId: null, claudeConfigDir: "/seat/.claude" },
    "a disabled alert may keep its fields",
  );
});

test("config: quotaAlert refuses a bad dir, a bad or unserved chat, unknown keys and a half-set enable", () => {
  const refuses = (value: unknown, pattern: RegExp) =>
    assert.throws(() => config(value), pattern, JSON.stringify(value));
  refuses("on", /quotaAlert must be an object/u);
  refuses([], /quotaAlert must be an object/u);
  refuses({ enabled: "yes" }, /enabled must be true or false/u);
  refuses({ enabled: false, chat: CHANNEL }, /quotaAlert\.chat: unknown key/u);
  refuses(
    { ...on("seat/.claude") },
    /claudeConfigDir must be an absolute directory/u,
  );
  refuses(
    { ...on("/seat/../etc") },
    /claudeConfigDir must be an absolute directory/u,
  );
  refuses({ ...on("/") }, /claudeConfigDir must be an absolute directory/u);
  refuses(
    { ...on("/seat\n/.claude") },
    /claudeConfigDir must be an absolute directory/u,
  );
  refuses(
    { enabled: true, chatId: "general", claudeConfigDir: "/seat" },
    /chatId must be a Discord channel ID/u,
  );
  refuses(
    { enabled: true, chatId: 700000000000000007, claudeConfigDir: "/seat" },
    /chatId must be a Discord channel ID/u,
  );
  refuses(
    { enabled: true, chatId: "700000000000000099", claudeConfigDir: "/seat" },
    /is not one of ears\.scribe\.channels/u,
  );
  refuses(
    { enabled: true, claudeConfigDir: "/seat" },
    /needs chatId and claudeConfigDir/u,
  );
  refuses(
    { enabled: true, chatId: CHANNEL },
    /needs chatId and claudeConfigDir/u,
  );
  // A chat another ear serves is not this ear's to post in.
  assert.throws(
    () =>
      parseConfig({
        botUserId: BOT,
        principals: [PRINCIPAL],
        ears: {
          scribe: scribe({
            enabled: true,
            chatId: "700000000000000020",
            claudeConfigDir: "/seat",
          }),
          other: { channels: { "700000000000000020": "mentions" } },
        },
      }),
    /is not one of ears\.scribe\.channels/u,
  );
});

// ---- posting -----------------------------------------------------------------------------

test("ok -> warn 90 -> exhausted -> ok posts exactly three lines, to the configured chat", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.equal(api.calls.length, 1, "the first read is at start");
    assert.deepEqual(posts(h), [], "a routine ok says nothing");

    api.next = usage(90, 40);
    await poll(h, POLL);
    api.next = usage(100, 100);
    await poll(h, FAST);
    api.next = usage(3, 0);
    await poll(h, FAST);

    assert.deepEqual(posts(h), [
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
    ]);
    assert.equal(h.store.counters()["quota_alerts_posted.scribe"], 3);
    assert.ok(
      posts(h).every((post) => !post.content.includes("@")),
      "no mention in any line",
    );
  } finally {
    h.dispose();
  }
});

test("the same level read again posts nothing", async () => {
  const api = new FakeUsage();
  api.next = usage(90, 10);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    await poll(h, FAST);
    await poll(h, FAST);
    assert.equal(api.calls.length, 3);
    assert.equal(posts(h).length, 1, "near, once");
    api.next = usage(100, 10);
    for (let n = 0; n < 4; n += 1) await poll(h, FAST);
    assert.equal(posts(h).length, 2, "exhausted, once");
    assert.match(posts(h)[1]!.content, /^scribe quota exhausted: /u);
  } finally {
    h.dispose();
  }
});

test("burn never posts; back from exhausted posts back, never burn", async () => {
  const api = new FakeUsage();
  const soon = new Date(NOW + 86_400_000).toISOString();
  api.next = usage(10, 0, soon);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.equal(quotaView(h).level, "burn");
    api.next = usage(10, 0);
    await poll(h, POLL);
    api.next = usage(10, 0, soon);
    await poll(h, POLL);
    assert.equal(api.calls.length, 3);
    assert.deepEqual(posts(h), [], "burn and ok, back and forth: nothing");

    // A five-hour lock with most of the week unused; when the window resets the level is burn,
    // and the room hears that the seat is back.
    api.next = usage(10, 100, soon);
    await poll(h, POLL);
    api.next = usage(10, 0, soon);
    await poll(h, FAST);
    assert.equal(posts(h).length, 2);
    assert.match(
      posts(h)[1]!.content,
      /^scribe quota back: weekly 10%, 5h 0%/u,
    );
    assert.ok(posts(h).every((post) => !/burn/u.test(post.content)));
  } finally {
    h.dispose();
  }
});

test("unknown three reads in a row after a known level posts once; unknown from the start never", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = 500;
    await poll(h, POLL);
    await poll(h, POLL);
    assert.deepEqual(posts(h), [], "two unknown reads: not yet");
    await poll(h, POLL);
    assert.deepEqual(
      posts(h).map((post) => post.content),
      [
        "scribe quota can't be read: HTTP 500; 3 reads in a row since ok (read 03:28Z)",
      ],
    );
    await poll(h, POLL);
    await poll(h, POLL);
    assert.equal(posts(h).length, 1, "once");
    assert.equal(quotaView(h).problem, "HTTP 500");
    api.next = usage(20, 5);
    await poll(h, POLL);
    assert.equal(posts(h).length, 2, "readable again is said");
    assert.match(posts(h)[1]!.content, /^scribe quota back: weekly 20%/u);
  } finally {
    h.dispose();
  }

  const never = new FakeUsage();
  never.next = 401;
  const fresh = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: never.impl,
  });
  try {
    await poll(fresh, 0);
    for (let n = 0; n < 5; n += 1) await poll(fresh, POLL);
    assert.equal(never.calls.length, 6);
    assert.deepEqual(posts(fresh), [], "no known level yet: never posted");
    assert.match(String(quotaView(fresh).problem), /access token expired/u);
  } finally {
    fresh.dispose();
  }
});

// ---- polling -----------------------------------------------------------------------------

test("polls every 10 minutes, every 2 while near or exhausted, and relaxes after", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.equal(api.calls.length, 1);
    await poll(h, FAST);
    assert.equal(api.calls.length, 1, "ok: not after 2 minutes");
    api.next = usage(88, 0);
    await poll(h, POLL - FAST);
    assert.equal(api.calls.length, 2, "ok: after 10");
    await poll(h, FAST);
    assert.equal(api.calls.length, 3, "near: after 2");
    api.next = usage(100, 0);
    await poll(h, FAST);
    assert.equal(api.calls.length, 4, "near: after 2");
    api.next = usage(5, 0);
    await poll(h, FAST);
    assert.equal(api.calls.length, 5, "exhausted: after 2");
    await poll(h, FAST);
    assert.equal(api.calls.length, 5, "back to ok: not after 2");
    await poll(h, POLL - FAST);
    assert.equal(api.calls.length, 6, "ok: after 10");
    assert.ok(
      api.calls.every((init) => init.signal instanceof AbortSignal),
      "every read is bounded (QUOTA_FETCH_TIMEOUT_MS)",
    );
  } finally {
    h.dispose();
  }
});

test("never more than one read in flight per ear", async () => {
  const api = new FakeUsage();
  let release!: () => void;
  api.gate = new Promise<void>((resolve) => (release = resolve));
  const cfg = config(on(seatDir()));
  const h = harness(cfg, { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await flush();
    assert.equal(api.calls.length, 1);
    h.timers.advance(5 * POLL);
    h.daemon.reloadConfig(cfg);
    h.timers.advance(0);
    await flush();
    assert.equal(api.calls.length, 1, "a hung read blocks the next");
    api.gate = undefined;
    release();
    await alert(h).settled();
    await flush();
    assert.equal(api.calls.length, 1);
    await poll(h, POLL);
    assert.equal(api.calls.length, 2, "the next read follows the settled one");
  } finally {
    h.dispose();
  }
});

test("a disabled or absent quotaAlert never reads; enabling and disabling take effect on reload", async () => {
  const api = new FakeUsage();
  const dir = seatDir();
  const h = harness(config({ ...on(dir), enabled: false }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    await poll(h, 6 * POLL);
    assert.equal(api.calls.length, 0);
    assert.deepEqual(quotaView(h), {
      enabled: false,
      level: null,
      lastReadAt: null,
      lastPostedLevel: null,
      lastPostedStep: null,
      lastPostedAt: null,
    });
    h.daemon.reloadConfig(config(on(dir)));
    await poll(h, 0);
    assert.equal(api.calls.length, 1, "on: read at once");
    h.daemon.reloadConfig(config());
    await poll(h, 6 * POLL);
    assert.equal(api.calls.length, 1, "off again: no more reads");
  } finally {
    h.dispose();
  }

  const absent = new FakeUsage();
  const plain = harness(config(), { now: NOW, quotaFetch: absent.impl });
  try {
    await poll(plain, 6 * POLL);
    assert.equal(absent.calls.length, 0);
  } finally {
    plain.dispose();
  }
});

// ---- restart -----------------------------------------------------------------------------

test("a daemon restart does not post the same level again", async () => {
  const dir = seatDir();
  const db = join(mkdtempSync(join(tmpdir(), "quota-alert-db-")), "ear.db");
  const api = new FakeUsage();
  api.next = usage(100, 100);
  const first = harness(config(on(dir)), {
    now: NOW,
    path: db,
    quotaFetch: api.impl,
  });
  try {
    await poll(first, 0);
    assert.equal(posts(first).length, 1);
  } finally {
    first.dispose();
  }
  const second = harness(config(on(dir)), {
    now: NOW + 5 * 60_000,
    path: db,
    quotaFetch: api.impl,
  });
  try {
    assert.equal(
      quotaView(second).lastPostedLevel,
      "exhausted",
      "what the room heard survives",
    );
    await poll(second, 0);
    await poll(second, FAST);
    assert.equal(api.calls.length, 3);
    assert.deepEqual(posts(second), [], "still exhausted: not posted again");
    api.next = usage(1, 0);
    await poll(second, FAST);
    assert.match(posts(second)[0]?.content ?? "", /^scribe quota back: /u);
  } finally {
    second.dispose();
  }
});

// ---- status and the token ----------------------------------------------------------------

test("ear_status shows quotaAlert; the token is only in the request, never in a post, log, status or state", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(100, 100);
    await poll(h, POLL);
    api.next = 503;
    await poll(h, FAST); // exhausted reads every 2 minutes
    await poll(h, POLL); // unknown, every 10
    await poll(h, POLL);
    assert.equal(posts(h).length, 2, "exhausted, then can't be read");
    assert.deepEqual(quotaView(h), {
      enabled: true,
      level: "unknown",
      lastReadAt: NOW + 3 * POLL + FAST,
      lastPostedLevel: "unknown",
      lastPostedStep: null,
      lastPostedAt: NOW + 3 * POLL + FAST,
      problem: "HTTP 503",
    });

    assert.ok(api.urls.every((url) => url === QUOTA_URL));
    for (const init of api.calls) {
      const headers = init.headers as Record<string, string>;
      assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
    }
    const seen = [
      ...posts(h).map((post) => post.content),
      ...h.logs,
      JSON.stringify(h.daemon.status()),
      JSON.stringify(h.daemon.earStatus("scribe")),
      h.store.runtimeState("quota_alert.scribe") ?? "",
    ].join("\n");
    assert.ok(h.logs.some((line) => line.includes("quota_alert.posted")));
    assert.ok(!seen.includes(TOKEN), "the access token");
    assert.ok(!seen.includes(REFRESH), "the refresh token");
    assert.ok(!seen.includes("QUOTA-ALERT"), "no part of either");
  } finally {
    h.dispose();
  }
});

// ---- the component alone -----------------------------------------------------------------

test("a post that fails is not marked posted, and the next read tries again", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const sent: string[] = [];
  const logged: string[] = [];
  let failNext = true;
  const saved = new Map<string, string>();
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
    post: async (_ear, _chat, text) => {
      if (failNext) {
        failNext = false;
        throw new Error("refused");
      }
      sent.push(text);
    },
    load: (ear) => saved.get(ear),
    save: (ear, value) => saved.set(ear, value),
    log: (_level, event) => logged.push(event),
  });
  component.start();
  timers.advance(0);
  await component.settled();
  assert.deepEqual(sent, []);
  assert.ok(logged.includes("quota_alert.post_failed"));
  assert.equal(
    (component.view("seat") as { lastPostedLevel: unknown }).lastPostedLevel,
    null,
  );
  timers.advance(FAST);
  await component.settled();
  assert.equal(sent.length, 1);
  // The retry is the very alert written before the first send, read time and all.
  assert.match(
    sent[0]!,
    /^seat quota exhausted: weekly 100% \(read 02:58Z\)$/u,
  );
  component.shutdown();
  assert.equal(timers.count, 0, "shutdown leaves no timer");
});

// 🌫 on #180: a send whose acknowledgement is lost may have posted. Its retry, and a retry
// after a daemon restart, must be the same text, so the send ledger can dedupe it by identity.
test("a send whose acknowledgement was lost is retried with the same text, across a restart too", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const attempts: string[] = [];
  const saved = new Map<string, string>();
  let level: "exhausted" | "ok" = "exhausted";
  const make = () =>
    new QuotaAlert({
      clock,
      timers,
      ears: () => ["seat"],
      config: () => ({
        enabled: true,
        chatId: CHANNEL,
        claudeConfigDir: "/seat",
      }),
      read: async () => ({ level, weeklyPercent: level === "ok" ? 1 : 100 }),
      post: async (_ear, _chat, text) => {
        attempts.push(text);
        throw new Error("acknowledgement lost");
      },
      load: (ear) => saved.get(ear),
      save: (ear, value) => saved.set(ear, value),
      log: () => {},
    });
  let component = make();
  component.start();
  timers.advance(0);
  await component.settled();
  timers.advance(FAST);
  await component.settled();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0], "the retry is the same text");
  // Written before the send: a restart finds it and retries it unchanged.
  assert.match(saved.get("seat") ?? "", /"pending":\{"post":"exhausted"/u);
  component.shutdown();
  clock.advance(60 * 60_000);
  component = make();
  component.start();
  timers.advance(0);
  await component.settled();
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2], attempts[0], "after a restart too");
  // A different alert is a new text, and the stale one is dropped.
  level = "ok";
  timers.advance(FAST);
  await component.settled();
  assert.equal(attempts.length, 4);
  assert.match(attempts[3]!, /^seat quota back: /u);
  component.shutdown();
});

test("decide: the posting table", () => {
  const fresh = { lastPostedLevel: null, lastKnown: null, unknownReads: 0 };
  assert.equal(quotaAlertDecide(fresh, "ok").post, undefined);
  assert.equal(quotaAlertDecide(fresh, "burn").post, undefined);
  assert.equal(quotaAlertDecide(fresh, "near").post, "near");
  assert.equal(quotaAlertDecide(fresh, "exhausted").post, "exhausted");
  assert.equal(quotaAlertDecide(fresh, "unknown").post, undefined);
  const near = {
    lastPostedLevel: "near" as const,
    lastKnown: "near" as const,
    unknownReads: 0,
  };
  assert.equal(quotaAlertDecide(near, "near").post, undefined);
  assert.equal(quotaAlertDecide(near, "ok").post, "ok");
  assert.equal(quotaAlertDecide(near, "burn").post, "ok");
  assert.equal(
    quotaAlertDecide({ ...near, unknownReads: 2 }, "unknown").post,
    "unknown",
  );
  assert.equal(
    quotaAlertDecide(
      { ...near, lastPostedLevel: "unknown", unknownReads: 7 },
      "unknown",
    ).post,
    undefined,
  );
});

// ---- 🌫 on #180: shutdown drains a quota post; a reload discards a read of the old source ----

const tick = async (rounds = 5) => {
  for (let n = 0; n < rounds; n += 1) await flush();
};

test("🌫 #180: shutdown waits for a quota post in flight, and its receipt and state persist", async () => {
  const api = new FakeUsage();
  api.next = usage(100, 100);
  const h = harness(config(on(seatDir())), { now: NOW, quotaFetch: api.impl });
  try {
    // Hold the bot's REST write open: the alert is mid-send when the daemon is asked to stop.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const send = h.rest.sendMessage.bind(h.rest);
    let writes = 0;
    h.rest.sendMessage = async (...args: Parameters<typeof send>) => {
      writes += 1;
      await gate;
      return send(...args);
    };
    h.timers.advance(0);
    await tick();
    assert.equal(writes, 1, "the alert's send is held open");

    let settled = false;
    const done = h.daemon.shutdown(2_000).then((result) => {
      settled = true;
      return result;
    });
    await tick();
    assert.equal(settled, false, "shutdown waits for the quota post");
    release();
    assert.deepEqual(await done, { drained: true });
    await alert(h).settled();

    assert.deepEqual(
      h.store.ambiguousSends(new Set()),
      [],
      "the send's receipt was recorded",
    );
    const saved = JSON.parse(
      h.store.runtimeState("quota_alert.scribe") ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(saved.lastPostedLevel, "exhausted");
    assert.equal(saved.pending, null, "pending cleared");
  } finally {
    h.dispose();
  }
});

test("🌫 #180 control: a shutdown with nothing in flight reports drained at once", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir())), { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    assert.equal(api.calls.length, 1);
    const started = Date.now();
    assert.deepEqual(await h.daemon.shutdown(2_000), { drained: true });
    assert.ok(Date.now() - started < 1_000, "no wait");
  } finally {
    h.dispose();
  }
});

/** A usage endpoint that answers by which seat's (fake) token asked, each one gateable. */
class TwoSeats {
  public readonly asked: string[] = [];
  public readonly bodies = new Map<string, object>();
  public readonly gates = new Map<string, Promise<void>>();
  public readonly impl: QuotaFetch = async (_url, init) => {
    const auth = (init.headers as Record<string, string>).Authorization ?? "";
    const token = auth.replace(/^Bearer /u, "");
    this.asked.push(token);
    await this.gates.get(token);
    return new Response(JSON.stringify(this.bodies.get(token) ?? {}), {
      status: 200,
    });
  };
}

const TOKEN_A = "sk-ant-oat01-QUOTA-ALERT-SEAT-A-FAKE";
const TOKEN_B = "sk-ant-oat01-QUOTA-ALERT-SEAT-B-FAKE";

test("🌫 #180: a read of the old seat that lands after a reload is discarded, and the new seat is read at once", async () => {
  const api = new TwoSeats();
  const a = seatDir(TOKEN_A);
  const b = seatDir(TOKEN_B);
  api.bodies.set(TOKEN_A, usage(100, 100));
  api.bodies.set(TOKEN_B, usage(3, 0));
  let release!: () => void;
  api.gates.set(TOKEN_A, new Promise<void>((resolve) => (release = resolve)));
  const h = harness(config(on(a)), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await tick();
    assert.deepEqual(api.asked, [TOKEN_A], "seat A's read is out");
    h.daemon.reloadConfig(
      config({ enabled: true, chatId: ROOM, claudeConfigDir: b }),
    );
    release();
    await alert(h).settled();
    await poll(h, 0);
    assert.deepEqual(posts(h), [], "A's exhausted is not B's, nor posted");
    assert.deepEqual(api.asked, [TOKEN_A, TOKEN_B], "B read promptly");
    assert.equal(quotaView(h).level, "ok", "the state is B's reading");
    assert.equal(quotaView(h).lastPostedLevel, null, "no back line either");

    // Later, B's own exhausted is posted, to B's chat.
    api.bodies.set(TOKEN_B, usage(100, 40));
    await poll(h, POLL);
    assert.equal(posts(h).length, 1);
    assert.equal(posts(h)[0]!.chatId, ROOM);
    assert.match(posts(h)[0]!.content, /^scribe quota exhausted: weekly 100%/u);
  } finally {
    h.dispose();
  }
});

test("🌫 #180 control: a reload that leaves the source unchanged keeps the read in flight, and it posts", async () => {
  const api = new FakeUsage();
  api.next = usage(100, 100);
  let release!: () => void;
  api.gate = new Promise<void>((resolve) => (release = resolve));
  const cfg = config(on(seatDir()));
  const h = harness(cfg, { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await tick();
    h.daemon.reloadConfig(config(cfg.ears.scribe!.quotaAlert));
    api.gate = undefined;
    release();
    await alert(h).settled();
    await flush();
    assert.equal(api.calls.length, 1);
    assert.equal(posts(h).length, 1);
    assert.match(posts(h)[0]!.content, /^scribe quota exhausted: /u);
  } finally {
    h.dispose();
  }
});

test("🌫 #180: a quota post still out past the drain bound is not drained, and nothing is written after", async () => {
  const api = new FakeUsage();
  api.next = usage(100, 100);
  const h = harness(config(on(seatDir())), { now: NOW, quotaFetch: api.impl });
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const send = h.rest.sendMessage.bind(h.rest);
    h.rest.sendMessage = async (...args: Parameters<typeof send>) => {
      await gate;
      return send(...args);
    };
    h.timers.advance(0);
    await tick();
    assert.deepEqual(await h.daemon.shutdown(50), { drained: false });
    const before = h.store.runtimeState("quota_alert.scribe");
    release();
    await alert(h).settled();
    assert.equal(
      h.store.runtimeState("quota_alert.scribe"),
      before,
      "closed: the late outcome is not written",
    );
    const saved = JSON.parse(before ?? "{}") as {
      pending: { post: string } | null;
      lastPostedLevel: unknown;
    };
    assert.equal(saved.pending?.post, "exhausted", "a restart retries it");
    assert.equal(saved.lastPostedLevel, null);
  } finally {
    h.dispose();
  }
});

test("🌫 #180: pointed at another seat between reads, the new seat is read at once; the room's last line is kept", async () => {
  const api = new TwoSeats();
  const a = seatDir(TOKEN_A);
  const b = seatDir(TOKEN_B);
  api.bodies.set(TOKEN_A, usage(100, 100));
  api.bodies.set(TOKEN_B, usage(3, 0));
  const h = harness(config(on(a)), { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    assert.equal(posts(h).length, 1, "A exhausted, posted");
    h.daemon.reloadConfig(config(on(b)));
    await poll(h, 0);
    assert.deepEqual(api.asked, [TOKEN_A, TOKEN_B], "not at the next poll");
    // The ear's readings start again from B; the room was told this ear was exhausted, and
    // B's 3% is a change from that.
    assert.equal(posts(h).length, 2);
    assert.match(posts(h)[1]!.content, /^scribe quota back: weekly 3%/u);
    // A chat change: the new chat heard nothing, so B's exhausted is said there.
    api.bodies.set(TOKEN_B, usage(100, 0));
    h.daemon.reloadConfig(
      config({ enabled: true, chatId: ROOM, claudeConfigDir: b }),
    );
    await poll(h, 0);
    assert.equal(posts(h).length, 3);
    assert.equal(posts(h)[2]!.chatId, ROOM);
  } finally {
    h.dispose();
  }
});

// 🩸 on #180: seat A's exhausted alert may have reached the room with its acknowledgement
// lost; the ear is then pointed at seat B, which has room. The room must hear back.
test("an unconfirmed alert survives a switch to another seat, and the new seat's ok says back", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const attempts: string[] = [];
  const saved = new Map<string, string>();
  let dir = "/seat-a";
  let lose = true;
  const component = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({ enabled: true, chatId: CHANNEL, claudeConfigDir: dir }),
    read: async (d) =>
      d === "/seat-a"
        ? { level: "exhausted", weeklyPercent: 100 }
        : { level: "ok", weeklyPercent: 3 },
    post: async (_ear, _chat, text) => {
      attempts.push(text);
      if (lose) throw new Error("acknowledgement lost");
    },
    load: (ear) => saved.get(ear),
    save: (ear, value) => saved.set(ear, value),
    log: () => {},
  });
  component.start();
  timers.advance(0);
  await component.settled();
  assert.equal(attempts.length, 1);
  assert.match(attempts[0]!, /^seat quota exhausted/u);
  lose = false;
  dir = "/seat-b";
  component.reconfigured();
  timers.advance(0);
  await component.settled();
  assert.equal(attempts.length, 2, "the new seat's reading is said");
  assert.match(attempts[1]!, /^seat quota back: weekly 3%/u);
  component.shutdown();
});

// 🌫 on #180: a lost acknowledgement, then one unknown read, then a restart. The retry must
// still be the first text, inside the ledger's dedupe window.
test("an unknown read between a lost acknowledgement and a restart keeps the pending text", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const attempts: string[] = [];
  const saved = new Map<string, string>();
  const levels: ("exhausted" | "unknown")[] = [
    "exhausted",
    "unknown",
    "exhausted",
  ];
  let i = 0;
  const make = () =>
    new QuotaAlert({
      clock,
      timers,
      ears: () => ["seat"],
      config: () => ({
        enabled: true,
        chatId: CHANNEL,
        claudeConfigDir: "/seat",
      }),
      read: async () => {
        const level = levels[Math.min(i++, levels.length - 1)]!;
        return level === "unknown"
          ? { level, problem: "http 500" }
          : { level, weeklyPercent: 100 };
      },
      post: async (_ear, _chat, text) => {
        attempts.push(text);
        if (attempts.length === 1) throw new Error("acknowledgement lost");
      },
      load: (ear) => saved.get(ear),
      save: (ear, value) => saved.set(ear, value),
      log: () => {},
    });
  let component = make();
  component.start();
  timers.advance(0);
  await component.settled();
  timers.advance(FAST);
  await component.settled();
  assert.equal(attempts.length, 1, "the unknown read posts nothing");
  component.shutdown();
  clock.advance(60_000);
  component = make();
  component.start();
  timers.advance(0);
  await component.settled();
  assert.equal(attempts.length, 2);
  assert.equal(
    attempts[1],
    attempts[0],
    "the retry after the restart is the first text",
  );
  component.shutdown();
});
