// Quota warn steps (figs, 2026-12-19: "quota warns ... like at 80%, 90%, 95%, and alarm at
// full", then "knowing when it's really close is good"). `quotaAlert.warnPercents` (default
// 85, 90, 95) posts one line each time the highest step reached rises; `exhausted` stays the
// alarm. The usage endpoint is always a fake, the token a fake in a temp dir, and every id a
// fixture id.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  parseQuotaAlertState,
  QUOTA_ALERT_FAST_POLL_MS,
  QUOTA_ALERT_POLL_MS,
  QUOTA_ALERT_WARN_PERCENTS,
  QuotaAlert,
  quotaAlertDecide,
  type QuotaAlertTold,
} from "../src/quota-alert.ts";
import type { QuotaFetch } from "../src/quota.ts";
import {
  CHANNEL,
  FakeClock,
  FakeTimers,
  harness,
  OTHER_BOT,
  PEER_BOT,
  PRINCIPAL,
  ROOM,
  SILENT,
  testConfig,
  type Harness,
} from "./helpers.ts";

const NOW = Date.parse("2026-12-05T02:58:00Z");
const RESET = "2026-12-08T03:00:00.123456+00:00";
const TOKEN = "sk-ant-oat01-QUOTA-STEPS-NEVER-PRINT-ME";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;
const SESSION = "11111111-2222-4333-8444-555555555555";
const MENTIONS = { near: [PRINCIPAL], exhausted: [PEER_BOT, OTHER_BOT] };
const TAIL = "weekly resets 2026-12-08T03:00Z";

function seatDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "quota-steps-seat-"));
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }),
  );
  return dir;
}

const config = (quotaAlert: Record<string, unknown>) =>
  testConfig({
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: {
          [CHANNEL]: { mode: "mentions" },
          [ROOM]: { mode: "room" },
          [SILENT]: { mode: "silent" },
        },
        quotaAlert,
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
  public next: object | number = usage(10, 5);
  public readonly impl: QuotaFetch = async () => {
    this.calls += 1;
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

const sends = (h: Harness) => h.rest.calls.filter((c) => c.method === "send");
const posts = (h: Harness) => sends(h).map((c) => c.content ?? "");

function quotaView(h: Harness): Record<string, unknown> {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<{ quotaAlert: Record<string, unknown> }>;
  };
  return status.ears[0]!.quotaAlert;
}

const dbPath = () =>
  join(mkdtempSync(join(tmpdir(), "quota-steps-db-")), "ear.db");

// ---- config ------------------------------------------------------------------------------

test("steps config: warnPercents parses when set, is absent unless set, and defaults to 85, 90, 95", () => {
  assert.deepEqual([...QUOTA_ALERT_WARN_PERCENTS], [85, 90, 95]);
  assert.equal(
    Object.hasOwn(config(on("/seat")).ears.scribe!.quotaAlert, "warnPercents"),
    false,
    "a config without it reads exactly as before",
  );
  assert.deepEqual(
    config(on("/seat", { warnPercents: [50, 75, 99] })).ears.scribe!.quotaAlert
      .warnPercents,
    [50, 75, 99],
  );
  assert.deepEqual(
    config(on("/seat", { warnPercents: [] })).ears.scribe!.quotaAlert
      .warnPercents,
    [],
  );
});

test("steps config: refuses unsorted, duplicate, 0, 100, non-integer and non-array values", () => {
  for (const bad of [
    [90, 85],
    [85, 85],
    [0, 50],
    [50, 100],
    [85.5],
    ["85"],
    [null],
    [-5],
    85,
    "85,90",
    null,
    {},
    Array.from({ length: 100 }, (_, n) => n + 1),
  ]) {
    assert.throws(
      () => config(on("/seat", { warnPercents: bad })),
      /^Error: ears\.scribe\.quotaAlert\.warnPercents must be whole percents from 1 to 99, strictly increasing/u,
      JSON.stringify(bad),
    );
  }
});

// ---- posting -----------------------------------------------------------------------------

test("steps: 85, 90 and 95 crossed one at a time post three lines; 95 pings the exhausted mentions; full is the alarm", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir(), { mentions: MENTIONS })), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(80, 10);
    await poll(h, POLL); // 03:08, under the lowest step: nothing
    api.next = usage(86, 10);
    await poll(h, POLL); // 03:18
    api.next = usage(88, 10);
    await poll(h, FAST); // 03:20, still 85: nothing
    api.next = usage(91, 40);
    await poll(h, FAST); // 03:22
    api.next = usage(96, 40);
    await poll(h, FAST); // 03:24
    api.next = usage(100, 40);
    await poll(h, FAST); // 03:26
    assert.deepEqual(posts(h), [
      `<@${PRINCIPAL}> scribe quota warn 85%: weekly 86%, 5h 10%; ${TAIL} (read 03:18Z)`,
      `<@${PRINCIPAL}> scribe quota warn 90%: weekly 91%, 5h 40%; ${TAIL} (read 03:22Z)`,
      `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota warn 95%: weekly 96%, 5h 40%; ${TAIL} (read 03:24Z)`,
      `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota exhausted: weekly 100%, 5h 40%; ${TAIL} (read 03:26Z)`,
    ]);
    assert.deepEqual(
      sends(h).map((call) => call.allowedUsers),
      [[PRINCIPAL], [PRINCIPAL], [PEER_BOT, OTHER_BOT], [PEER_BOT, OTHER_BOT]],
      "85 and 90 ping the near ids; the highest step and full ping the exhausted ids",
    );
    assert.equal(quotaView(h).lastPostedLevel, "exhausted");
    assert.equal(quotaView(h).lastPostedStep, null);
  } finally {
    h.dispose();
  }
});

test("steps: a jump from 70 to 93 posts once, for 90; a fall from 95 to 90 posts nothing", async () => {
  const api = new FakeUsage();
  api.next = usage(70, 10);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(93, 10);
    await poll(h, POLL); // 03:08
    assert.deepEqual(posts(h), [
      `scribe quota warn 90%: weekly 93%, 5h 10%; ${TAIL} (read 03:08Z)`,
    ]);
    assert.equal(quotaView(h).lastPostedLevel, "warn");
    assert.equal(quotaView(h).lastPostedStep, 90);

    api.next = usage(97, 10);
    await poll(h, FAST); // 03:10
    api.next = usage(91, 10);
    await poll(h, FAST); // a lower step after a higher one
    api.next = usage(86, 10);
    await poll(h, FAST);
    assert.equal(posts(h).length, 2, "95 once; the falls say nothing");
    assert.match(posts(h)[1]!, /^scribe quota warn 95%: weekly 97%/u);
    assert.equal(quotaView(h).lastPostedStep, 95);
  } finally {
    h.dispose();
  }
});

test("steps: back below the lowest step says back and forgets the step; 86 again warns 85 again", async () => {
  const api = new FakeUsage();
  api.next = usage(91, 10);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0); // 02:58
    api.next = usage(84, 10); // a window reset, or a lower reading: under 85
    await poll(h, FAST); // 03:00
    assert.equal(quotaView(h).lastPostedStep, null, "the step is forgotten");
    api.next = usage(80, 10);
    await poll(h, POLL); // 03:10: still under, nothing
    api.next = usage(86, 10);
    await poll(h, POLL); // 03:20
    assert.deepEqual(posts(h), [
      `scribe quota warn 90%: weekly 91%, 5h 10%; ${TAIL} (read 02:58Z)`,
      `scribe quota back: weekly 84%, 5h 10%; ${TAIL} (read 03:00Z)`,
      `scribe quota warn 85%: weekly 86%, 5h 10%; ${TAIL} (read 03:20Z)`,
    ]);
  } finally {
    h.dispose();
  }
});

test("steps: the five-hour window counts too, and its reset under the lowest step says back", async () => {
  const api = new FakeUsage();
  api.next = usage(20, 92);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(20, 0);
    await poll(h, FAST);
    assert.deepEqual(posts(h), [
      `scribe quota warn 90%: weekly 20%, 5h 92%; ${TAIL} (read 02:58Z)`,
      `scribe quota back: weekly 20%, 5h 0%; ${TAIL} (read 03:00Z)`,
    ]);
  } finally {
    h.dispose();
  }
});

test("steps: exhausted, then back under full but over a step, warns that step (the alarm is over)", async () => {
  const api = new FakeUsage();
  api.next = usage(30, 100);
  const h = harness(config(on(seatDir())), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(91, 0); // the 5h window reset; the week is at 91
    await poll(h, FAST);
    assert.deepEqual(posts(h), [
      `scribe quota exhausted: weekly 30%, 5h 100%; ${TAIL} (read 02:58Z)`,
      `scribe quota warn 90%: weekly 91%, 5h 0%; ${TAIL} (read 03:00Z)`,
    ]);
  } finally {
    h.dispose();
  }
});

test("steps: warnPercents [] is today's behaviour, one near line at 85 with the near mentions", async () => {
  const api = new FakeUsage();
  const h = harness(
    config(on(seatDir(), { warnPercents: [], mentions: MENTIONS })),
    { now: NOW, quotaFetch: api.impl },
  );
  try {
    await poll(h, 0);
    api.next = usage(84, 10);
    await poll(h, POLL); // 03:08
    api.next = usage(86, 10);
    await poll(h, POLL); // 03:18
    api.next = usage(91, 10);
    await poll(h, FAST);
    api.next = usage(96, 10);
    await poll(h, FAST);
    api.next = usage(100, 10);
    await poll(h, FAST); // 03:24
    api.next = usage(3, 0);
    await poll(h, FAST); // 03:26
    assert.deepEqual(posts(h), [
      `<@${PRINCIPAL}> scribe quota near: weekly 86%, 5h 10%; ${TAIL} (read 03:18Z)`,
      `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota exhausted: weekly 100%, 5h 10%; ${TAIL} (read 03:24Z)`,
      `scribe quota back: weekly 3%, 5h 0%; ${TAIL} (read 03:26Z)`,
    ]);
    assert.equal(quotaView(h).lastPostedStep, null);
  } finally {
    h.dispose();
  }
});

// ---- restart -----------------------------------------------------------------------------

test("steps: the posted step survives a daemon restart, so it is not posted again", async () => {
  const dir = seatDir();
  const db = dbPath();
  const api = new FakeUsage();
  api.next = usage(91, 10);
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
    assert.equal(quotaView(second).lastPostedLevel, "warn");
    assert.equal(quotaView(second).lastPostedStep, 90, "what the room heard");
    api.next = usage(93, 10);
    await poll(second, 0);
    await poll(second, FAST);
    assert.deepEqual(posts(second), [], "still 90: not posted again");
    api.next = usage(95, 10);
    await poll(second, FAST); // 03:07
    assert.deepEqual(posts(second), [
      `scribe quota warn 95%: weekly 95%, 5h 10%; ${TAIL} (read 03:07Z)`,
    ]);
  } finally {
    second.dispose();
  }
});

test("steps: a state stored before warnPercents loads as no step posted", async () => {
  const old = JSON.stringify({
    level: "near",
    lastReadAt: NOW - FAST,
    problem: null,
    lastKnown: "near",
    unknownReads: 0,
    lastPostedLevel: "near",
    lastPostedAt: NOW - FAST,
    repeats: 0,
    lastRepeatAt: null,
    pending: null,
    claudeConfigDir: "/seat",
    chatId: CHANNEL,
    lastSessionDeliveryAt: null,
  });
  const parsed = parseQuotaAlertState(old);
  assert.equal(parsed.lastPostedLevel, "near");
  assert.equal(parsed.lastPostedStep, null);
  for (const bad of [0, 100, 90.5, "90", -1]) {
    assert.equal(
      parseQuotaAlertState(
        JSON.stringify({ lastPostedLevel: "warn", lastPostedStep: bad }),
      ).lastPostedStep,
      null,
      JSON.stringify(bad),
    );
  }

  // Through the component: the room last heard "near" (85, the old way), which counts as the
  // 85 step: a reading at 87 says nothing more, one at 91 warns 90.
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const saved = new Map([["seat", old]]);
  const sent: string[] = [];
  let weekly = 87;
  const component = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
    }),
    read: async () => ({ level: "near", weeklyPercent: weekly }),
    post: async (_ear, _chat, text) => {
      sent.push(text);
    },
    load: (ear) => saved.get(ear),
    save: (ear, value) => saved.set(ear, value),
    log: () => {},
  });
  assert.equal(
    (component.view("seat") as { lastPostedStep: unknown }).lastPostedStep,
    null,
  );
  component.start();
  timers.advance(0);
  await component.settled();
  assert.deepEqual(sent, [], "near was said: the 85 step is not said again");
  weekly = 91;
  timers.advance(FAST);
  await component.settled();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^seat quota warn 90%: weekly 91% /u);
  assert.match(saved.get("seat") ?? "", /"lastPostedStep":90/u);
  component.shutdown();
});

// ---- to the session ----------------------------------------------------------------------

test("steps, dry run: the session is told each step as a kind=quota event with its step, the room nothing", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir(), { mentions: MENTIONS })), {
    now: NOW,
    quotaFetch: api.impl,
    dryRun: true,
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    await poll(h, 0);
    api.next = usage(86, 10);
    await poll(h, POLL); // 03:08
    api.next = usage(96, 10);
    await poll(h, FAST); // 03:10
    api.next = usage(3, 0);
    await poll(h, FAST); // 03:12
    const events = shim.connection
      .events()
      .filter((event) => event.meta.kind === "quota");
    assert.deepEqual(
      events.map((event) => event.content.split("\n\n")[1]),
      [
        `scribe quota warn 85%: weekly 86%, 5h 10%; ${TAIL} (read 03:08Z)`,
        `scribe quota warn 95%: weekly 96%, 5h 10%; ${TAIL} (read 03:10Z)`,
        `scribe quota back: weekly 3%, 5h 0%; ${TAIL} (read 03:12Z)`,
      ],
      "the very lines a room post carries, without mentions",
    );
    assert.deepEqual(
      events.map((event) => event.meta),
      [
        { kind: "quota", ear: "scribe", level: "warn", step: "85" },
        { kind: "quota", ear: "scribe", level: "warn", step: "95" },
        { kind: "quota", ear: "scribe", level: "ok" },
      ],
    );
    assert.deepEqual(sends(h), [], "nothing for the room");
  } finally {
    h.dispose();
  }
});

test("steps, held for the session: a held step line is told at release with its step", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const saved = new Map<string, string>();
  const told: QuotaAlertTold[] = [];
  let attached = false;
  const component = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
    }),
    read: async () => ({ level: "near", weeklyPercent: 92 }),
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
  await component.settled();
  assert.deepEqual((component.view("seat") as { held?: unknown }).held, {
    level: "warn",
    step: 90,
    since: NOW,
  });
  attached = true;
  component.release("seat");
  assert.equal(told.length, 1);
  assert.equal(told[0]!.post, "warn");
  assert.equal(told[0]!.step, 90);
  assert.equal(told[0]!.text, "seat quota warn 90%: weekly 92% (read 02:58Z)");
  assert.equal(
    (component.view("seat") as { lastPostedStep: unknown }).lastPostedStep,
    90,
  );
  component.shutdown();
});

// ---- the table ---------------------------------------------------------------------------

test("decide with steps: the posting table", () => {
  const steps = [85, 90, 95];
  const fresh = {
    lastPostedLevel: null,
    lastPostedStep: null,
    lastKnown: null,
    unknownReads: 0,
  };
  const at = (percent: number) => ({ steps, percent });
  assert.equal(quotaAlertDecide(fresh, "ok", at(84)).post, undefined);
  assert.deepEqual(
    [
      quotaAlertDecide(fresh, "near", at(93)).post,
      quotaAlertDecide(fresh, "near", at(93)).step,
    ],
    ["warn", 90],
  );
  const warned = {
    ...fresh,
    lastPostedLevel: "warn" as const,
    lastPostedStep: 90,
  };
  assert.equal(quotaAlertDecide(warned, "near", at(94)).post, undefined);
  assert.equal(quotaAlertDecide(warned, "near", at(86)).post, undefined);
  assert.equal(quotaAlertDecide(warned, "near", at(95)).step, 95);
  assert.equal(quotaAlertDecide(warned, "ok", at(84)).post, "ok");
  assert.equal(quotaAlertDecide(warned, "burn", at(10)).post, "ok");
  assert.equal(
    quotaAlertDecide(warned, "exhausted", at(100)).post,
    "exhausted",
  );
  const near = { ...fresh, lastPostedLevel: "near" as const };
  assert.equal(quotaAlertDecide(near, "near", at(88)).post, undefined);
  assert.equal(quotaAlertDecide(near, "near", at(90)).step, 90);
  assert.equal(quotaAlertDecide(near, "ok", at(80)).post, "ok");
  const lost = { ...fresh, lastPostedLevel: "unknown" as const };
  assert.equal(quotaAlertDecide(lost, "near", at(91)).step, 90);
  assert.equal(quotaAlertDecide(lost, "ok", at(40)).post, "ok");
  // No steps: the table as before, and a warn last posted reads like near.
  assert.equal(
    quotaAlertDecide(warned, "near", { steps: [], percent: 91 }).post,
    "near",
  );
  assert.equal(
    quotaAlertDecide(warned, "ok", { steps: [], percent: 40 }).post,
    "ok",
  );
});
