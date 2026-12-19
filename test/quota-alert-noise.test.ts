// Quota alerts that make noise (figs, 2026-12-09: "we need to be able to detect and alert on
// this in frond-ear… it should be making noise at princes", then "make it webhook post here …
// then the other princes can raise alarm"). Mentions from config only, repeats while
// exhausted, and a webhook path with the bot as its fallback. Every endpoint here is a fake,
// every id a fixture id, and the webhook URL a .invalid one.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  QUOTA_ALERT_FAST_POLL_MS,
  QUOTA_ALERT_MAX_REPEATS,
  QUOTA_ALERT_POLL_MS,
  QuotaAlert,
  quotaAlertPlain,
  type QuotaAlertConfig,
} from "../src/quota-alert.ts";
import {
  QUOTA_WEBHOOK_TIMEOUT_MS,
  readWebhookUrl,
} from "../src/quota-webhook.ts";
import { HttpDiscordRest } from "../src/rest.ts";
import {
  LIVE_TOKEN_REFUSED,
  type QuotaFetch,
  type QuotaReading,
} from "../src/quota.ts";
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
const TOKEN = "sk-ant-oat01-QUOTA-NOISE-NEVER-PRINT-ME";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;
const MIN = 60_000;
const WEBHOOK = "https://discord.invalid/api/webhooks/1/fake-webhook-secret";

function seatDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "quota-noise-seat-"));
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }),
  );
  return dir;
}

/** A webhook URL file as the daemon wants it: 0600, the test's own user, no checkout above. */
function webhookFile(url = WEBHOOK, mode = 0o600): string {
  const file = join(mkdtempSync(join(tmpdir(), "quota-noise-hook-")), "url");
  writeFileSync(file, `${url}\n`, { mode });
  chmodSync(file, mode);
  return file;
}

function config(
  quotaAlert: Record<string, unknown>,
  top: Record<string, unknown> = {},
) {
  return testConfig({
    ...top,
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
}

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

/**
 * A fake webhook: a GET answers with the webhook object (its channel, and its token, as
 * Discord's does), a POST with the message. `requests` holds the POSTs alone.
 */
class FakeWebhook {
  public readonly requests: { url: string; body: Record<string, unknown> }[] =
    [];
  public readonly gets: string[] = [];
  /** GET and POST, in the order they came. */
  public readonly order: string[] = [];
  public status = 200;
  public hang = false;
  /** The POST's fetch rejects at once, as a refused connection does. */
  public refuse = false;
  /** The channel the webhook posts in, as its GET says. */
  public channel: string = CHANNEL;
  public getStatus = 200;
  public getHang = false;
  /** A GET reply body in place of the webhook object. */
  public getBody: string | undefined;
  public readonly impl: QuotaFetch = async (url, init) => {
    const hang = () =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new Error(`aborted ${url}`)),
        );
      });
    if (init.method === "GET") {
      this.gets.push(url);
      this.order.push("GET");
      if (this.getHang) return await hang();
      return new Response(
        this.getBody ??
          JSON.stringify(
            this.getStatus < 300
              ? {
                  type: 1,
                  id: "1",
                  channel_id: this.channel,
                  token: "fake-webhook-secret",
                }
              : { message: `refused ${url}` },
          ),
        { status: this.getStatus },
      );
    }
    this.order.push("POST");
    this.requests.push({
      url,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    if (this.hang) return await hang();
    if (this.refuse) {
      throw new TypeError(`fetch failed: connect ECONNREFUSED ${url}`);
    }
    return new Response(
      JSON.stringify(
        this.status < 300
          ? { id: "900000000000000001", channel_id: this.channel }
          : { message: `refused ${url}` },
      ),
      { status: this.status },
    );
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

const MENTIONS = { near: [PRINCIPAL], exhausted: [PEER_BOT, OTHER_BOT] };

// ---- config ------------------------------------------------------------------------------

test("noise config: mentions, repeatExhaustedMinutes and webhookUrlFile parse; unset they are absent", () => {
  assert.deepEqual(
    config(
      on("/seat", {
        mentions: MENTIONS,
        repeatExhaustedMinutes: 30,
        webhookUrlFile: "/srv/seat/quota-webhook",
      }),
    ).ears.scribe!.quotaAlert,
    {
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
      mentions: MENTIONS,
      repeatExhaustedMinutes: 30,
      webhookUrlFile: "/srv/seat/quota-webhook",
    },
  );
  assert.deepEqual(
    config(on("/seat", { mentions: { exhausted: [PEER_BOT] } })).ears.scribe!
      .quotaAlert.mentions,
    { near: [], exhausted: [PEER_BOT] },
  );
  assert.deepEqual(config(on("/seat")).ears.scribe!.quotaAlert, {
    enabled: true,
    chatId: CHANNEL,
    claudeConfigDir: "/seat",
  });
});

test("noise config: refuses non-digit or bad ids, unknown keys, a repeat under 10, and a URL in place of its file", () => {
  const refuses = (extra: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(
      () => config(on("/seat", extra)),
      pattern,
      JSON.stringify(extra),
    );
  const ids =
    /mentions\.(near|exhausted) must be up to 10 distinct Discord user IDs/u;
  refuses({ mentions: { near: ["abc"] } }, ids);
  refuses({ mentions: { near: [`<@${PRINCIPAL}>`] } }, ids);
  refuses({ mentions: { exhausted: ["@everyone"] } }, ids);
  refuses({ mentions: { exhausted: [`&${PRINCIPAL}`] } }, ids);
  refuses({ mentions: { exhausted: [" 200000000000000002"] } }, ids);
  refuses({ mentions: { near: [200000000000000002] } }, ids);
  refuses({ mentions: { near: ["012345"] } }, ids);
  refuses({ mentions: { near: ["123456789012345678901"] } }, ids);
  refuses({ mentions: { near: [PRINCIPAL, PRINCIPAL] } }, ids);
  refuses(
    {
      mentions: {
        near: Array.from(
          { length: 11 },
          (_, n) => `${PRINCIPAL.slice(0, -2)}${n + 10}`,
        ),
      },
    },
    ids,
  );
  refuses({ mentions: { near: PRINCIPAL } }, ids);
  refuses({ mentions: [PRINCIPAL] }, /mentions must be an object/u);
  refuses(
    { mentions: { everyone: [PRINCIPAL] } },
    /quotaAlert\.mentions\.everyone: unknown key/u,
  );
  refuses({ mention: MENTIONS }, /quotaAlert\.mention: unknown key/u);
  const repeat =
    /repeatExhaustedMinutes must be a whole number of minutes from 10 to 1440/u;
  refuses({ repeatExhaustedMinutes: 9 }, repeat);
  refuses({ repeatExhaustedMinutes: 0 }, repeat);
  refuses({ repeatExhaustedMinutes: -10 }, repeat);
  refuses({ repeatExhaustedMinutes: 10.5 }, repeat);
  refuses({ repeatExhaustedMinutes: "30" }, repeat);
  refuses({ repeatExhaustedMinutes: 1_441 }, repeat);
  refuses({ webhookUrl: WEBHOOK }, /quotaAlert\.webhookUrl: unknown key/u);
  refuses(
    { webhookUrlFile: WEBHOOK },
    /webhookUrlFile must be an absolute file path/u,
  );
  refuses(
    { webhookUrlFile: "/srv/../etc/hook" },
    /webhookUrlFile must be an absolute file path/u,
  );
  // The edges that load.
  config(on("/seat", { repeatExhaustedMinutes: 10 }));
  config(on("/seat", { repeatExhaustedMinutes: 1_440 }));
});

test("noise config: a URL in webhookUrlFile's place never reaches an error message", () => {
  try {
    config(on("/seat", { webhookUrlFile: WEBHOOK }));
    assert.fail("refused");
  } catch (error) {
    assert.ok(!String(error).includes("fake-webhook-secret"));
  }
});

// ---- mentions ----------------------------------------------------------------------------

test("mentions come only from config, for their own level, and are the only users let ping", async () => {
  const api = new FakeUsage();
  const h = harness(config(on(seatDir(), { mentions: MENTIONS })), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    api.next = usage(90, 40);
    await poll(h, POLL);
    api.next = usage(100, 100);
    await poll(h, FAST);
    api.next = usage(3, 0);
    await poll(h, FAST);
    api.next = 500;
    for (let n = 0; n < 3; n += 1) await poll(h, POLL);
    assert.deepEqual(posts(h), [
      `<@${PRINCIPAL}> scribe quota warn 90%: weekly 90%, 5h 40%; weekly resets 2026-12-08T03:00Z (read 03:08Z)`,
      `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:10Z)`,
      "scribe quota back: weekly 3%, 5h 0%; weekly resets 2026-12-08T03:00Z (read 03:12Z)",
      "scribe quota can't be read: HTTP 500; 3 reads in a row since ok (read 03:42Z)",
    ]);
    assert.deepEqual(
      sends(h).map((call) => call.allowedUsers),
      [[PRINCIPAL], [PEER_BOT, OTHER_BOT], [], []],
      "exactly the configured users of each line's level; none for back or unknown",
    );
  } finally {
    h.dispose();
  }
});

test("no mentions configured: every line is byte-identical to before, and pings nobody", async () => {
  for (const extra of [{}, { mentions: { near: [], exhausted: [] } }]) {
    const api = new FakeUsage();
    const h = harness(config(on(seatDir(), extra)), {
      now: NOW,
      quotaFetch: api.impl,
    });
    try {
      await poll(h, 0);
      api.next = usage(90, 40);
      await poll(h, POLL);
      api.next = usage(100, 100);
      await poll(h, FAST);
      api.next = usage(3, 0);
      await poll(h, FAST);
      // The lines the existing suite pins for this sequence (quota-alert.test.ts).
      assert.deepEqual(posts(h), [
        "scribe quota warn 90%: weekly 90%, 5h 40%; weekly resets 2026-12-08T03:00Z (read 03:08Z)",
        "scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:10Z)",
        "scribe quota back: weekly 3%, 5h 0%; weekly resets 2026-12-08T03:00Z (read 03:12Z)",
      ]);
      assert.deepEqual(
        sends(h).map((call) => call.allowedUsers),
        [[], [], []],
      );
      assert.equal(quotaView(h).repeats, undefined);
    } finally {
      h.dispose();
    }
  }
});

/** A QuotaAlert alone, on fake timers, with what it posts and logs. */
function component(
  read: () => QuotaReading,
  cfg: Partial<QuotaAlertConfig>,
  saved = new Map<string, string>(),
  post?: (text: string, mentions: readonly string[]) => void,
) {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  const sent: { text: string; mentions: readonly string[] }[] = [];
  const logged: { event: string; fields: object }[] = [];
  const make = () =>
    new QuotaAlert({
      clock,
      timers,
      ears: () => ["seat"],
      config: () => ({
        enabled: true,
        chatId: CHANNEL,
        claudeConfigDir: "/seat",
        ...cfg,
      }),
      read: async () => read(),
      post: async (_ear, _chat, text, mentions) => {
        post?.(text, mentions);
        sent.push({ text, mentions });
      },
      load: (ear) => saved.get(ear),
      save: (ear, value) => saved.set(ear, value),
      log: (_level, event, fields) => logged.push({ event, fields }),
    });
  return { clock, timers, sent, logged, saved, make };
}

async function step(c: { timers: FakeTimers }, alert: QuotaAlert, ms: number) {
  c.timers.advance(ms);
  await alert.settled();
  await flush();
}

test("text from a reading can neither mention nor format: <@id>, @everyone and markdown are made plain", async () => {
  let reading: QuotaReading = { level: "ok", weeklyPercent: 1 };
  const c = component(() => reading, { mentions: MENTIONS });
  const a = c.make();
  a.start();
  await step(c, a, 0);
  reading = {
    level: "unknown",
    problem:
      "<@123> <@&456> @everyone @here **bold** `code` [x](https://example.invalid) ||s|| # h _i_ ~s~ > q",
  };
  for (let n = 0; n < 3; n += 1) await step(c, a, POLL);
  // An exhausted reading whose reset is not a time: it is left out, never echoed.
  reading = {
    level: "exhausted",
    weeklyPercent: 100,
    weeklyResetsAt: "<@123> @everyone",
  };
  await step(c, a, POLL);
  assert.equal(c.sent.length, 2);
  const [unknown, exhausted] = c.sent;
  assert.equal(
    unknown!.text,
    "seat quota can't be read: 123 456 everyone here bold code x(https://example.invalid) s h i s q; 3 reads in a row since ok (read 03:28Z)",
  );
  assert.deepEqual(unknown!.mentions, [], "unknown pings nobody");
  for (const bad of ["<", ">", "@", "*", "`", "[", "]", "|", "#", "_", "~"]) {
    assert.ok(!unknown!.text.includes(bad), `no ${bad} from the reading`);
  }
  assert.equal(
    exhausted!.text,
    `<@${PEER_BOT}> <@${OTHER_BOT}> seat quota exhausted: weekly 100% (read 03:38Z)`,
  );
  assert.equal(
    exhausted!.text.match(/<@/gu)?.length,
    2,
    "the configured two, nothing from the reading",
  );
  a.shutdown();
});

test("plain: every reason readQuota gives passes unchanged, so unknown lines are as before", () => {
  for (const reason of [
    LIVE_TOKEN_REFUSED,
    "stored access token refused (HTTP 401); frond-ear never refreshes it",
    "stored access token expired; frond-ear never refreshes it",
    "credentials file is readable by group or others (not 0600)",
    "credentials file is not owned by the daemon's user",
    "the seat's live credentials can't be compared with it",
    "no readable .credentials.json",
    "usage request failed or timed out",
    "HTTP 503",
  ]) {
    assert.equal(quotaAlertPlain(reason), reason);
  }
  assert.equal(quotaAlertPlain("@@@"), "the check failed");
});

// ---- repeats -----------------------------------------------------------------------------

test("repeat: none before N minutes, one at N, with the exhausted mentions; none once the level changes", async () => {
  let reading: QuotaReading = { level: "exhausted", weeklyPercent: 100 };
  const c = component(() => reading, {
    mentions: MENTIONS,
    repeatExhaustedMinutes: 10,
  });
  const a = c.make();
  a.start();
  await step(c, a, 0);
  assert.equal(c.sent.length, 1);
  for (let n = 0; n < 4; n += 1) await step(c, a, FAST);
  assert.equal(c.sent.length, 1, "8 minutes: not yet");
  await step(c, a, FAST);
  assert.equal(c.sent.length, 2, "10 minutes: once");
  assert.equal(
    c.sent[1]!.text,
    `<@${PEER_BOT}> <@${OTHER_BOT}> seat quota still exhausted (repeat 1 of ${QUOTA_ALERT_MAX_REPEATS}): weekly 100% (read 03:08Z)`,
  );
  assert.deepEqual(c.sent[1]!.mentions, [PEER_BOT, OTHER_BOT]);
  for (let n = 0; n < 4; n += 1) await step(c, a, FAST);
  assert.equal(c.sent.length, 2, "counted from the repeat, not the first line");
  await step(c, a, FAST);
  assert.equal(c.sent.length, 3);
  assert.match(c.sent[2]!.text, /still exhausted \(repeat 2 of 24\)/u);
  // An unknown read in between never repeats: it doesn't know the seat is still exhausted.
  reading = { level: "unknown", problem: "HTTP 500" };
  await step(c, a, 20 * MIN);
  assert.equal(c.sent.length, 3);
  reading = { level: "ok", weeklyPercent: 2 };
  await step(c, a, POLL);
  assert.equal(c.sent.length, 4);
  assert.match(c.sent[3]!.text, /^seat quota back: /u);
  for (let n = 0; n < 6; n += 1) await step(c, a, POLL);
  assert.equal(c.sent.length, 4, "back: no repeats");
  // A new exhausted episode starts its count again.
  reading = { level: "exhausted", weeklyPercent: 100 };
  await step(c, a, POLL);
  assert.match(c.sent[4]!.text, /seat quota exhausted: /u);
  for (let n = 0; n < 5; n += 1) await step(c, a, FAST);
  assert.match(c.sent[5]!.text, /still exhausted \(repeat 1 of 24\)/u);
  assert.equal(c.sent.length, 6);
  a.shutdown();
});

test("repeat: off unless configured; near never repeats", async () => {
  let reading: QuotaReading = { level: "exhausted", weeklyPercent: 100 };
  const c = component(() => reading, { mentions: MENTIONS });
  const a = c.make();
  a.start();
  await step(c, a, 0);
  for (let n = 0; n < 60; n += 1) await step(c, a, FAST);
  assert.equal(c.sent.length, 1, "two hours exhausted, no repeat configured");
  a.shutdown();
  const n2 = component(() => ({ level: "near", weeklyPercent: 90 }), {
    repeatExhaustedMinutes: 10,
  });
  const b = n2.make();
  b.start();
  await step(n2, b, 0);
  for (let n = 0; n < 60; n += 1) await step(n2, b, FAST);
  assert.equal(n2.sent.length, 1);
  b.shutdown();
});

test("repeat: at most 24 an episode, the last saying so, once", async () => {
  const c = component(() => ({ level: "exhausted", weeklyPercent: 100 }), {
    repeatExhaustedMinutes: 10,
  });
  const a = c.make();
  a.start();
  await step(c, a, 0);
  for (let n = 0; n < 24 * 5 + 200; n += 1) await step(c, a, FAST);
  assert.equal(c.sent.length, 1 + QUOTA_ALERT_MAX_REPEATS);
  const last = c.sent.at(-1)!.text;
  assert.equal(
    last,
    "seat quota still exhausted (repeat 24 of 24, the last: no more until the level changes): weekly 100% (read 06:58Z)",
  );
  assert.equal(
    c.sent.filter((s) => s.text.includes("the last")).length,
    1,
    "said once",
  );
  assert.equal(
    c.logged.filter((l) => l.event === "quota_alert.repeats_capped").length,
    1,
  );
  assert.equal(
    (a.view("seat") as { repeats: number }).repeats,
    QUOTA_ALERT_MAX_REPEATS,
  );
  a.shutdown();
});

test("repeat: a repeat whose acknowledgement was lost is retried with the very same text", async () => {
  let failing = false;
  const c = component(
    () => ({ level: "exhausted", weeklyPercent: 100 }),
    { repeatExhaustedMinutes: 10 },
    new Map(),
    () => {
      if (failing) {
        failing = false;
        throw new Error("acknowledgement lost");
      }
    },
  );
  const attempts: string[] = [];
  const a = c.make();
  a.start();
  await step(c, a, 0);
  failing = true;
  for (let n = 0; n < 5; n += 1) await step(c, a, FAST);
  assert.equal(c.sent.length, 1, "the repeat's send failed");
  assert.match(
    c.saved.get("seat") ?? "",
    /"pending":\{"post":"exhausted"[^}]*"repeat":1/u,
  );
  attempts.push(JSON.parse(c.saved.get("seat")!).pending.text);
  await step(c, a, FAST);
  assert.equal(c.sent.length, 2);
  assert.equal(c.sent[1]!.text, attempts[0], "the retry is the same text");
  assert.match(c.sent[1]!.text, /repeat 1 of 24/u);
  a.shutdown();
});

test("repeat: survives a daemon restart, with neither an early repeat nor a forgotten one", async () => {
  const dir = seatDir();
  const db = join(mkdtempSync(join(tmpdir(), "quota-noise-db-")), "ear.db");
  const api = new FakeUsage();
  api.next = usage(100, 100);
  const cfg = config(
    on(dir, { mentions: MENTIONS, repeatExhaustedMinutes: 10 }),
  );
  const first = harness(cfg, { now: NOW, path: db, quotaFetch: api.impl });
  try {
    await poll(first, 0);
    for (let n = 0; n < 5; n += 1) await poll(first, FAST);
    assert.equal(posts(first).length, 2, "the line and one repeat");
    assert.equal(quotaView(first).repeats, 1);
    assert.equal(quotaView(first).lastRepeatAt, NOW + 10 * MIN);
  } finally {
    first.dispose();
  }
  // Back 5 minutes after the repeat: the next is due 10 after it, not 10 after the restart.
  const second = harness(cfg, {
    now: NOW + 15 * MIN,
    path: db,
    quotaFetch: api.impl,
  });
  try {
    assert.equal(quotaView(second).repeats, 1, "kept");
    await poll(second, 0);
    await poll(second, FAST);
    await poll(second, FAST);
    assert.deepEqual(posts(second), [], "19 minutes: no early repeat");
    await poll(second, FAST);
    assert.equal(posts(second).length, 1, "21 minutes: the repeat it owed");
    assert.match(posts(second)[0]!, /still exhausted \(repeat 2 of 24\)/u);
    assert.deepEqual(sends(second)[0]!.allowedUsers, [PEER_BOT, OTHER_BOT]);
  } finally {
    second.dispose();
  }
});

// ---- allowed_mentions at the REST call ---------------------------------------------------

test("REST: allowedUsers sends exactly those users and no parse; left out, the reply default", async () => {
  const bodies: Record<string, unknown>[] = [];
  const rest = new HttpDiscordRest({
    token: "fixture-token",
    apiBase: "https://discord.example/api/v10",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: "1" }), { status: 200 });
    },
  });
  await rest.sendMessage(CHANNEL, "a", undefined, "n1", [], [PEER_BOT]);
  await rest.sendMessage(CHANNEL, "b", undefined, "n2", [], []);
  await rest.sendMessage(CHANNEL, "c", undefined, "n3");
  assert.deepEqual(
    bodies.map((b) => b.allowed_mentions),
    [
      { parse: [], users: [PEER_BOT], replied_user: false },
      { parse: [], users: [], replied_user: false },
      { parse: ["users"], replied_user: false },
    ],
  );
});

// ---- the webhook -------------------------------------------------------------------------

function hooked(
  extra: Record<string, unknown> = {},
  file = webhookFile(),
  hook = new FakeWebhook(),
  top: Record<string, unknown> = {},
) {
  const api = new FakeUsage();
  const h = harness(
    config(
      on(seatDir(), { mentions: MENTIONS, webhookUrlFile: file, ...extra }),
      top,
    ),
    { now: NOW, quotaFetch: api.impl, quotaWebhookFetch: hook.impl },
  );
  return { api, h, hook };
}

test("webhook: when configured, the lines go by it, with exactly the configured users; the bot stays quiet", async () => {
  const { api, h, hook } = hooked();
  try {
    await poll(h, 0);
    api.next = usage(100, 100);
    await poll(h, POLL);
    api.next = usage(3, 0);
    await poll(h, FAST);
    assert.deepEqual(posts(h), [], "nothing by the bot");
    assert.equal(hook.requests.length, 2);
    assert.equal(hook.requests[0]!.url, `${WEBHOOK}?wait=true`);
    assert.deepEqual(hook.requests[0]!.body, {
      content: `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:08Z)`,
      allowed_mentions: { parse: [], users: [PEER_BOT, OTHER_BOT] },
      username: "frond-ear quota · scribe",
    });
    assert.deepEqual(hook.requests[1]!.body.allowed_mentions, {
      parse: [],
      users: [],
    });
    assert.match(
      String(hook.requests[1]!.body.content),
      /^scribe quota back: /u,
    );
    const counters = h.store.counters();
    assert.equal(counters["quota_alerts_webhook.scribe"], 2);
    assert.equal(counters["quota_alerts_posted.scribe"], 2);
    assert.equal(quotaView(h).delivery, "webhook");
    assert.equal(quotaView(h).lastPostedLevel, "ok");
  } finally {
    h.dispose();
  }
});

for (const [name, status] of [
  ["4xx", 404],
  ["5xx", 503],
] as const) {
  test(`webhook: falls back to the bot on ${name}, the same line and users, and says so in the log`, async () => {
    const hook = new FakeWebhook();
    hook.status = status;
    const { api, h } = hooked({}, webhookFile(), hook);
    try {
      await poll(h, 0);
      api.next = usage(100, 100);
      await poll(h, POLL);
      assert.equal(hook.requests.length, 1);
      assert.deepEqual(posts(h), [
        `<@${PEER_BOT}> <@${OTHER_BOT}> scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-08T03:00Z (read 03:08Z)`,
      ]);
      assert.deepEqual(sends(h)[0]!.allowedUsers, [PEER_BOT, OTHER_BOT]);
      const failed = h.logs.find((l) =>
        l.includes("quota_alert.webhook_failed"),
      );
      assert.ok(failed, "logged");
      assert.match(failed, new RegExp(`"reason":"HTTP ${status}"`, "u"));
      assert.match(failed, /"webhook":"webhook:1"/u);
      assert.match(failed, /"fallback":"bot"/u);
      assert.equal(h.store.counters()["quota_alert_webhook_failed.scribe"], 1);
      assert.equal(quotaView(h).lastPostedLevel, "exhausted");
    } finally {
      h.dispose();
    }
  });
}

test("webhook: falls back to the bot when it times out, one POST in flight meanwhile", async () => {
  const hook = new FakeWebhook();
  const { api, h } = hooked({}, webhookFile(), hook);
  try {
    await poll(h, 0);
    hook.hang = true;
    api.next = usage(100, 100);
    h.timers.advance(POLL);
    for (let n = 0; n < 5; n += 1) await flush();
    assert.equal(hook.requests.length, 1);
    // A re-read asked for while the POST hangs waits for it: never a second POST.
    alert(h).rereadSoon("scribe");
    h.timers.advance(QUOTA_WEBHOOK_TIMEOUT_MS - 1);
    for (let n = 0; n < 5; n += 1) await flush();
    assert.equal(hook.requests.length, 1);
    assert.deepEqual(posts(h), [], "not yet timed out");
    h.timers.advance(1);
    await alert(h).settled();
    await flush();
    assert.equal(hook.requests.length, 1);
    assert.equal(posts(h).length, 1, "the bot posted it");
    assert.match(posts(h)[0]!, /scribe quota exhausted: /u);
    assert.ok(
      h.logs.some(
        (l) =>
          l.includes("quota_alert.webhook_failed") &&
          l.includes('"reason":"timed out"'),
      ),
    );
  } finally {
    h.dispose();
  }
});

test("webhook: a URL file that is not 0600, a symlink, in a checkout, or not a Discord webhook is refused, and the bot posts", async () => {
  const base = mkdtempSync(join(tmpdir(), "quota-noise-bad-"));
  const checkout = join(base, "repo");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const inCheckout = join(checkout, "hook");
  writeFileSync(inCheckout, WEBHOOK, { mode: 0o600 });
  const link = join(base, "link");
  symlinkSync(webhookFile(), link);
  const cases: [string, string][] = [
    [webhookFile(WEBHOOK, 0o644), "webhook URL file is not mode 0600"],
    [webhookFile(WEBHOOK, 0o640), "webhook URL file is not mode 0600"],
    [webhookFile(WEBHOOK, 0o400), "webhook URL file is not mode 0600"],
    [link, "webhook URL file is a symlink"],
    [inCheckout, "webhook URL file is inside a git checkout"],
    [join(base, "missing"), "no readable webhook URL file"],
    [
      webhookFile("https://example.com/api/webhooks/1/fake-webhook-secret"),
      "webhook URL file does not hold a Discord webhook URL",
    ],
    [
      webhookFile("http://discord.invalid/api/webhooks/1/fake-webhook-secret"),
      "webhook URL file does not hold a Discord webhook URL",
    ],
  ];
  for (const [file, reason] of cases) {
    const { api, h, hook } = hooked({}, file);
    try {
      await poll(h, 0);
      api.next = usage(100, 100);
      await poll(h, POLL);
      assert.equal(hook.requests.length, 0, `${reason}: never POSTed`);
      assert.equal(posts(h).length, 1, `${reason}: the bot posted`);
      const failed = h.logs.find((l) =>
        l.includes("quota_alert.webhook_failed"),
      );
      assert.ok(
        failed?.includes(`"reason":"${reason}"`),
        `${reason}: ${failed}`,
      );
    } finally {
      h.dispose();
    }
  }
});

test("webhook: its URL is never in a log, the stored state, ear_status, status or an error", async () => {
  const hook = new FakeWebhook();
  const { api, h } = hooked(
    { repeatExhaustedMinutes: 10 },
    webhookFile(),
    hook,
  );
  try {
    await poll(h, 0);
    api.next = usage(100, 100);
    await poll(h, POLL);
    for (let n = 0; n < 5; n += 1) await poll(h, FAST); // a repeat, by the webhook
    hook.status = 500;
    api.next = usage(3, 0);
    await poll(h, FAST); // back: the webhook fails, the bot posts
    hook.hang = true;
    api.next = usage(100, 100);
    h.timers.advance(POLL);
    for (let n = 0; n < 5; n += 1) await flush();
    h.timers.advance(QUOTA_WEBHOOK_TIMEOUT_MS);
    await alert(h).settled();
    await flush();
    assert.equal(hook.requests.length, 4);
    assert.equal(
      posts(h).length,
      2,
      "back and the timed-out exhausted, by the bot",
    );
    const seen = [
      ...posts(h),
      ...h.logs,
      JSON.stringify(h.daemon.status()),
      JSON.stringify(h.daemon.earStatus("scribe")),
      h.store.runtimeState("quota_alert.scribe") ?? "",
    ].join("\n");
    assert.ok(seen.includes("webhook:1"), "its label may be shown");
    assert.ok(!seen.includes("fake-webhook-secret"), "never its token");
    assert.ok(!seen.includes("discord.invalid"), "never its URL");
    assert.ok(!seen.includes("/webhooks/"), "never its path");
  } finally {
    h.dispose();
  }
});

// ---- 🩸 on #207: the webhook's destination, checked before every POST ----------------------

/** Exhausted once the ear is read: one alert line, then the harness's sends and the hook's. */
async function oneAlert(h: Harness, api: FakeUsage): Promise<void> {
  await poll(h, 0);
  api.next = usage(100, 100);
  await poll(h, POLL);
}

const failedReason = (h: Harness) =>
  h.logs
    .filter((l) => l.includes("quota_alert.webhook_failed"))
    .map((l) => /"reason":"([^"]*)"/u.exec(l)?.[1]);

test("webhook destination: a GET of the webhook comes before every POST, and a matching channel posts", async () => {
  const { api, h, hook } = hooked();
  try {
    await oneAlert(h, api);
    api.next = usage(3, 0);
    await poll(h, FAST);
    assert.deepEqual(hook.order, ["GET", "POST", "GET", "POST"]);
    assert.deepEqual(hook.gets, [WEBHOOK, WEBHOOK], "the webhook's own URL");
    assert.equal(hook.requests.length, 2);
    assert.deepEqual(posts(h), [], "nothing by the bot");
  } finally {
    h.dispose();
  }
});

test("webhook destination: a webhook bound to another channel gets no POST at all, and the bot posts", async () => {
  const hook = new FakeWebhook();
  hook.channel = ROOM; // one of this ear's own channels, but not quotaAlert.chatId
  const { api, h } = hooked({}, webhookFile(), hook);
  try {
    await oneAlert(h, api);
    assert.equal(hook.gets.length, 1);
    assert.equal(hook.requests.length, 0, "no POST to the wrong room");
    assert.equal(posts(h).length, 1, "the bot posted it, in chatId");
    assert.equal(sends(h)[0]!.channelId, CHANNEL);
    assert.deepEqual(sends(h)[0]!.allowedUsers, [PEER_BOT, OTHER_BOT]);
    assert.deepEqual(failedReason(h), [
      "webhook posts in another channel than chatId",
    ]);
    assert.equal(h.store.counters()["quota_alerts_webhook.scribe"], undefined);
  } finally {
    h.dispose();
  }
});

for (const [name, set, reason] of [
  [
    "a 4xx",
    (hook: FakeWebhook) => (hook.getStatus = 404),
    "binding check HTTP 404",
  ],
  [
    "a 5xx",
    (hook: FakeWebhook) => (hook.getStatus = 502),
    "binding check HTTP 502",
  ],
  [
    "an unparsable reply",
    (hook: FakeWebhook) => (hook.getBody = "not json"),
    "binding check reply unreadable",
  ],
  [
    "a reply with no channel",
    (hook: FakeWebhook) => (hook.getBody = JSON.stringify({ id: "1" })),
    "binding check reply unreadable",
  ],
] as const) {
  test(`webhook destination: ${name} to the GET means no POST, and the bot posts`, async () => {
    const hook = new FakeWebhook();
    set(hook);
    const { api, h } = hooked({}, webhookFile(), hook);
    try {
      await oneAlert(h, api);
      assert.equal(hook.gets.length, 1);
      assert.equal(hook.requests.length, 0, "no POST");
      assert.equal(posts(h).length, 1, "the bot posted it");
      assert.deepEqual(failedReason(h), [reason]);
    } finally {
      h.dispose();
    }
  });
}

test("webhook destination: a GET that times out means no POST, and the bot posts", async () => {
  const hook = new FakeWebhook();
  hook.getHang = true;
  const { api, h } = hooked({}, webhookFile(), hook);
  try {
    await poll(h, 0);
    api.next = usage(100, 100);
    h.timers.advance(POLL);
    for (let n = 0; n < 5; n += 1) await flush();
    assert.equal(hook.gets.length, 1);
    assert.deepEqual(posts(h), [], "not yet timed out");
    h.timers.advance(QUOTA_WEBHOOK_TIMEOUT_MS);
    await alert(h).settled();
    await flush();
    assert.equal(hook.requests.length, 0, "no POST");
    assert.equal(posts(h).length, 1, "the bot posted it");
    assert.deepEqual(failedReason(h), ["binding check timed out"]);
  } finally {
    h.dispose();
  }
});

test("webhook destination: the same URL moved to another channel between two alerts: the second goes by the bot", async () => {
  const { api, h, hook } = hooked();
  try {
    await oneAlert(h, api);
    assert.equal(hook.requests.length, 1, "first alert by the webhook");
    hook.channel = ROOM; // moved on Discord's side; the file is unchanged
    api.next = usage(3, 0);
    await poll(h, FAST);
    assert.deepEqual(hook.order, ["GET", "POST", "GET"]);
    assert.equal(hook.requests.length, 1, "no second POST");
    assert.equal(posts(h).length, 1);
    assert.match(posts(h)[0]!, /^scribe quota back: /u);
    assert.deepEqual(failedReason(h), [
      "webhook posts in another channel than chatId",
    ]);
  } finally {
    h.dispose();
  }
});

test("webhook destination: a changed file is checked again, at its own URL, before its first POST", async () => {
  const file = webhookFile();
  const { api, h, hook } = hooked({}, file);
  try {
    await oneAlert(h, api);
    const other = "https://discord.invalid/api/webhooks/2/fake-webhook-secret";
    writeFileSync(file, `${other}\n`);
    api.next = usage(3, 0);
    await poll(h, FAST);
    assert.deepEqual(hook.gets, [WEBHOOK, other]);
    assert.deepEqual(hook.order, ["GET", "POST", "GET", "POST"]);
    assert.equal(hook.requests[1]!.url, `${other}?wait=true`);
  } finally {
    h.dispose();
  }
});

// ---- 🩸 on #207: where the URL file really is --------------------------------------------

/** A base directory with a checkout, a linked worktree and a plain place, each with a hook. */
function places() {
  const base = mkdtempSync(join(tmpdir(), "quota-noise-real-"));
  const repo = join(base, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "secrets"));
  const worktree = join(base, "worktree");
  mkdirSync(join(worktree, "secrets"), { recursive: true });
  writeFileSync(join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/w\n");
  const plain = join(base, "plain");
  mkdirSync(plain);
  // explicit 0700: the valid directory must not depend on the runner's umask (🩸, #207)
  chmodSync(plain, 0o700);
  for (const dir of [join(repo, "secrets"), join(worktree, "secrets"), plain]) {
    writeFileSync(join(dir, "hook"), `${WEBHOOK}\n`, { mode: 0o600 });
    chmodSync(join(dir, "hook"), 0o600);
  }
  return { base, repo, worktree, plain };
}

test("URL file: a symlinked parent that leads into a checkout or a linked worktree is refused, and nothing is sent to it", async () => {
  const { base, repo, worktree } = places();
  symlinkSync(join(repo, "secrets"), join(base, "alias"));
  symlinkSync(join(worktree, "secrets"), join(base, "wt-alias"));
  for (const file of [
    join(base, "alias", "hook"),
    join(base, "wt-alias", "hook"),
  ]) {
    assert.throws(
      () => readWebhookUrl(file),
      /webhook URL file is inside a git checkout/u,
      file,
    );
    const { api, h, hook } = hooked({}, file);
    try {
      await oneAlert(h, api);
      assert.deepEqual(hook.order, [], "neither GET nor POST");
      assert.equal(posts(h).length, 1, "the bot posted it");
      assert.deepEqual(failedReason(h), [
        "webhook URL file is inside a git checkout",
      ]);
    } finally {
      h.dispose();
    }
  }
});

test("URL file: 🌫's control, a 0600 file in repo/sub reached through outside/alias, is refused", () => {
  const base = mkdtempSync(join(tmpdir(), "quota-noise-alias-"));
  const repo = join(base, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "url"), `${WEBHOOK}\n`, { mode: 0o600 });
  chmodSync(join(repo, "sub", "url"), 0o600);
  mkdirSync(join(base, "outside"));
  symlinkSync(join(repo, "sub"), join(base, "outside", "alias"));
  for (const file of [
    join(repo, "sub", "url"),
    join(base, "outside", "alias", "url"),
  ]) {
    assert.throws(
      () => readWebhookUrl(file),
      /webhook URL file is inside a git checkout/u,
      file,
    );
  }
});

test("URL file: a symlinked parent that leads outside any checkout is allowed (the resolved place is judged)", async () => {
  const { base, plain } = places();
  symlinkSync(plain, join(base, "plain-alias"));
  const file = join(base, "plain-alias", "hook");
  assert.equal(readWebhookUrl(file).label, "webhook:1");
  const { api, h, hook } = hooked({}, file);
  try {
    await oneAlert(h, api);
    assert.deepEqual(hook.order, ["GET", "POST"]);
    assert.deepEqual(posts(h), []);
  } finally {
    h.dispose();
  }
});

test("URL file: a file replaced between its open and the check of where it is, is refused", () => {
  const { plain } = places();
  const file = join(plain, "hook");
  const swap = join(plain, "swap");
  writeFileSync(swap, `${WEBHOOK}\n`, { mode: 0o600 });
  chmodSync(swap, 0o600);
  assert.throws(
    () =>
      readWebhookUrl(file, undefined, {
        afterOpen: () => renameSync(swap, file),
      }),
    /webhook URL file changed while it was checked/u,
  );
  // Control: the same file, left alone, reads.
  assert.equal(readWebhookUrl(file).label, "webhook:1");
});

test("URL file: a directory above it writable by group or others, and not sticky, is refused; a sticky one is not", () => {
  const { base } = places();
  const shared = join(base, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "hook"), `${WEBHOOK}\n`, { mode: 0o600 });
  chmodSync(join(shared, "hook"), 0o600);
  for (const mode of [0o770, 0o757, 0o777]) {
    chmodSync(shared, mode);
    assert.throws(
      () => readWebhookUrl(join(shared, "hook")),
      /a directory above the webhook URL file is writable by group or others/u,
      mode.toString(8),
    );
  }
  chmodSync(shared, 0o1777);
  assert.equal(readWebhookUrl(join(shared, "hook")).label, "webhook:1");
  chmodSync(shared, 0o700);
  assert.equal(readWebhookUrl(join(shared, "hook")).label, "webhook:1");
});

// ---- 🌫 on #207: truthful egress receipts for the webhook --------------------------------

const egress = (h: Harness) =>
  h.store.roomEgress("scribe", 0).map((row) => ({
    outcome: row.outcome,
    messageIds: row.messageIds,
    nonce: row.nonce,
  }));

test("receipts: a webhook POST that posted is a sent row with Discord's message id, and the bot says nothing", async () => {
  const { api, h, hook } = hooked();
  try {
    await oneAlert(h, api);
    assert.equal(hook.requests.length, 1);
    assert.deepEqual(egress(h), [
      { outcome: "sent", messageIds: ["900000000000000001"], nonce: null },
    ]);
    assert.deepEqual(posts(h), []);
  } finally {
    h.dispose();
  }
});

test("receipts: a webhook POST that timed out is unconfirmed (it may have posted), then the bot's row is sent", async () => {
  const hook = new FakeWebhook();
  hook.hang = true;
  const { api, h } = hooked({}, webhookFile(), hook);
  try {
    await poll(h, 0);
    api.next = usage(100, 100);
    h.timers.advance(POLL);
    for (let n = 0; n < 5; n += 1) await flush();
    h.timers.advance(QUOTA_WEBHOOK_TIMEOUT_MS);
    await alert(h).settled();
    await flush();
    assert.equal(hook.requests.length, 1);
    const rows = egress(h);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      outcome: "unconfirmed",
      messageIds: [],
      nonce: null,
    });
    assert.equal(rows[1]!.outcome, "sent", "the bot's fallback");
    assert.equal(rows[1]!.messageIds.length, 1);
    assert.deepEqual(failedReason(h), ["timed out"]);
  } finally {
    h.dispose();
  }
});

test("receipts: a webhook POST whose connection was refused, once handed to fetch, is unconfirmed too, then the bot's row is sent", async () => {
  const hook = new FakeWebhook();
  hook.refuse = true;
  const { api, h } = hooked({}, webhookFile(), hook);
  try {
    await oneAlert(h, api);
    assert.equal(hook.requests.length, 1, "fetch was called");
    assert.deepEqual(
      egress(h).map((row) => row.outcome),
      ["unconfirmed", "sent"],
    );
    assert.deepEqual(failedReason(h), ["request failed"]);
    assert.equal(posts(h).length, 1);
  } finally {
    h.dispose();
  }
});

for (const status of [404, 500]) {
  test(`receipts: a webhook POST answered HTTP ${status} is an error (nothing posted), then the bot's row is sent`, async () => {
    const hook = new FakeWebhook();
    hook.status = status;
    const { api, h } = hooked({}, webhookFile(), hook);
    try {
      await oneAlert(h, api);
      assert.deepEqual(egress(h), [
        { outcome: "error", messageIds: [], nonce: null },
        egress(h)[1]!,
      ]);
      assert.equal(egress(h)[1]!.outcome, "sent");
    } finally {
      h.dispose();
    }
  });
}

test("receipts: a check that stopped the POST (wrong channel, failed GET, refused file) is an error, then the bot's row is sent", async () => {
  const wrong = new FakeWebhook();
  wrong.channel = ROOM;
  const failing = new FakeWebhook();
  failing.getStatus = 404;
  for (const [hook, file] of [
    [wrong, webhookFile()],
    [failing, webhookFile()],
    [new FakeWebhook(), webhookFile(WEBHOOK, 0o644)],
  ] as const) {
    const { api, h } = hooked({}, file, hook);
    try {
      await oneAlert(h, api);
      assert.equal(hook.requests.length, 0, "no POST");
      assert.deepEqual(
        egress(h).map((row) => row.outcome),
        ["error", "sent"],
      );
    } finally {
      h.dispose();
    }
  }
});

test("receipts: a strict-fresh refusal is a refused row; the webhook gets no request and the bot no fallback", async () => {
  const hook = new FakeWebhook();
  const { api, h } = hooked({}, webhookFile(), hook, {
    canticle: { enabled: false, roomPolicy: "strict-fresh" },
  });
  try {
    await oneAlert(h, api);
    assert.deepEqual(hook.order, [], "neither GET nor POST");
    assert.deepEqual(posts(h), [], "no bot fallback");
    assert.deepEqual(
      egress(h).map((row) => row.outcome),
      ["refused"],
    );
    assert.equal(quotaView(h).lastPostedLevel, null, "not marked posted");
  } finally {
    h.dispose();
  }
});
