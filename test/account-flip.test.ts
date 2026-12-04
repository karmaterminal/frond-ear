// Account flip, dry run (#181): when the quota alert reads the account in use exhausted (or
// near, if configured) and the next stored account reads not exhausted, the room hears "would
// flip"; when every account is exhausted, it hears that once. Nothing is swapped, stopped or
// resumed. The usage endpoint is always a fake, and every credentials file a fake in a temp dir.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ACCOUNT_FLIP_READ_MS,
  AccountFlip,
  accountFlipDecide,
  type AccountFlipEar,
} from "../src/account-flip.ts";
import { parseConfig } from "../src/config.ts";
import {
  QUOTA_ALERT_FAST_POLL_MS,
  QUOTA_ALERT_POLL_MS,
  QuotaAlert,
} from "../src/quota-alert.ts";
import {
  QUOTA_URL,
  readAccountQuota,
  type QuotaFetch,
  type QuotaReading,
} from "../src/quota.ts";
import {
  BOT,
  CHANNEL,
  FakeClock,
  harness,
  PRINCIPAL,
  ROOM,
  SILENT,
  testConfig,
  type Harness,
} from "./helpers.ts";

const NOW = Date.parse("2026-12-05T02:58:00Z");
const RESET = "2026-12-08T03:00:00.123456+00:00";
const SPARE_RESET = "2026-12-09T05:00:00+00:00";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;

// Fake tokens, one per account; each says which account a request was for.
const TOKENS = {
  live: "sk-ant-oat01-FLIP-LIVE-NEVER-PRINT-ME",
  main: "sk-ant-oat01-FLIP-MAIN-NEVER-PRINT-ME",
  spare: "sk-ant-oat01-FLIP-SPARE-NEVER-PRINT-ME",
  third: "sk-ant-oat01-FLIP-THIRD-NEVER-PRINT-ME",
};
const REFRESH = "sk-ant-ort01-FLIP-REFRESH-NEVER-USED";
type Who = keyof typeof TOKENS;

function credentials(
  file: string,
  token: string,
  options: { mode?: number; expiresAt?: number } = {},
): string {
  writeFileSync(
    file,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: token,
        refreshToken: REFRESH,
        ...(options.expiresAt !== undefined
          ? { expiresAt: options.expiresAt }
          : {}),
      },
    }),
    { mode: options.mode ?? 0o600 },
  );
  chmodSync(file, options.mode ?? 0o600);
  return file;
}

/** A seat dir (the live file) and a separate dir holding the stored accounts. */
function seat(): { dir: string; store: string } {
  const dir = mkdtempSync(join(tmpdir(), "account-flip-seat-"));
  credentials(join(dir, ".credentials.json"), TOKENS.live);
  const store = mkdtempSync(join(tmpdir(), "account-flip-store-"));
  credentials(join(store, "main.json"), TOKENS.main);
  credentials(join(store, "spare.json"), TOKENS.spare);
  credentials(join(store, "third.json"), TOKENS.third);
  return { dir, store };
}

const usage = (weekly: number, fiveHour: number, resetsAt = RESET) => ({
  five_hour: { utilization: fiveHour, resets_at: resetsAt },
  seven_day: { utilization: weekly, resets_at: resetsAt },
});

/** A usage endpoint that answers per account, by the token it was sent. */
class FakeUsage {
  public readonly urls: string[] = [];
  public readonly asked: Who[] = [];
  public readonly next: Record<Who, object | number> = {
    live: usage(10, 5),
    main: usage(10, 5),
    spare: usage(20, 5, SPARE_RESET),
    third: usage(30, 5),
  };
  public readonly impl: QuotaFetch = async (url, init) => {
    this.urls.push(url);
    const auth = (init.headers as Record<string, string>).Authorization;
    const who = (Object.keys(TOKENS) as Who[]).find(
      (key) => auth === `Bearer ${TOKENS[key]}`,
    );
    assert.ok(who, "a request with a token no fixture holds");
    this.asked.push(who);
    const next = this.next[who];
    return typeof next === "number"
      ? new Response("{}", { status: next })
      : new Response(JSON.stringify(next), { status: 200 });
  };
  public count(who: Who): number {
    return this.asked.filter((one) => one === who).length;
  }
}

function scribe(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    target: "claude-channel",
    dms: true,
    attachCanary: false,
    channels: {
      [CHANNEL]: { mode: "mentions" },
      [ROOM]: { mode: "room" },
      [SILENT]: { mode: "silent" },
    },
    ...extra,
  };
}

const accountsOf = (store: string, labels: string[] = ["main", "spare"]) =>
  labels.map((label) => ({
    label,
    credentialsFile: join(store, `${label}.json`),
  }));

/** A scribe ear with the quota alert on and the flip in dry run. */
function flipConfig(
  s: { dir: string; store: string },
  options: { labels?: string[]; on?: string; enabled?: boolean } = {},
) {
  return testConfig({
    ears: {
      scribe: scribe({
        quotaAlert: { enabled: true, chatId: CHANNEL, claudeConfigDir: s.dir },
        accounts: accountsOf(s.store, options.labels),
        accountFlip: {
          enabled: options.enabled ?? true,
          dryRun: true,
          ...(options.on ? { on: options.on } : {}),
        },
      }),
    },
  });
}

const quotaAlertOf = (h: Harness) =>
  (h.daemon as unknown as { quotaAlert: QuotaAlert }).quotaAlert;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function poll(h: Harness, ms: number): Promise<void> {
  h.timers.advance(ms);
  await quotaAlertOf(h).settled();
  await flush();
}

const posts = (h: Harness) =>
  h.rest.calls
    .filter((call) => call.method === "send")
    .map((call) => call.content ?? "");

const flips = (h: Harness) =>
  posts(h).filter((post) => post.startsWith("would "));

function flipView(h: Harness): Record<string, unknown> {
  const status = h.daemon.earStatus("scribe") as {
    ears: Array<{ accountFlip: Record<string, unknown> }>;
  };
  return status.ears[0]!.accountFlip;
}

// ---- config ------------------------------------------------------------------------------

test("config: accounts and accountFlip are off by default and parse an explicit dry run", () => {
  const plain = testConfig().ears.scribe!;
  assert.deepEqual(plain.accounts, []);
  assert.deepEqual(plain.accountFlip, {
    enabled: false,
    dryRun: true,
    on: "exhausted",
  });
  const s = { dir: "/seat/.claude", store: "/stored" };
  const ear = flipConfig(s, { on: "near" }).ears.scribe!;
  assert.deepEqual(ear.accounts, [
    { label: "main", credentialsFile: "/stored/main.json" },
    { label: "spare", credentialsFile: "/stored/spare.json" },
  ]);
  assert.deepEqual(ear.accountFlip, {
    enabled: true,
    dryRun: true,
    on: "near",
  });
  // Accounts may be listed with the flip off, and the flip off needs nothing else.
  const listed = testConfig({
    ears: {
      scribe: scribe({
        accounts: accountsOf("/stored", ["main"]),
        accountFlip: { enabled: false },
      }),
    },
  }).ears.scribe!;
  assert.equal(listed.accounts.length, 1);
  assert.equal(listed.accountFlip.enabled, false);
});

test("config: bad accounts and accountFlip shapes are refused, and no error names a credentials file", () => {
  const quotaAlert = {
    enabled: true,
    chatId: CHANNEL,
    claudeConfigDir: "/seat/.claude",
  };
  const messages: string[] = [];
  const refuses = (extra: Record<string, unknown>, pattern: RegExp) => {
    assert.throws(
      () => {
        try {
          testConfig({ ears: { scribe: scribe(extra) } });
        } catch (error) {
          messages.push((error as Error).message);
          throw error;
        }
      },
      pattern,
      JSON.stringify(extra),
    );
  };
  const two = accountsOf("/stored/secret-dir");
  refuses({ accounts: "main" }, /accounts must be an array/u);
  refuses({ accounts: { main: "/a" } }, /accounts must be an array/u);
  refuses(
    {
      accounts: Array.from({ length: 9 }, (_, n) => ({
        label: `a${n}`,
        credentialsFile: `/stored/secret-dir/a${n}.json`,
      })),
    },
    /at most 8/u,
  );
  refuses(
    { accounts: ["/stored/secret-dir/a.json"] },
    /accounts\[0\] must be an object/u,
  );
  refuses(
    { accounts: [{ ...two[0], token: "x" }] },
    /accounts\[0\]\.token: unknown key/u,
  );
  refuses(
    {
      accounts: [
        { label: "has space", credentialsFile: "/stored/secret-dir/a" },
      ],
    },
    /accounts\[0\]\.label must be/u,
  );
  refuses(
    { accounts: [{ label: "<@1>", credentialsFile: "/stored/secret-dir/a" }] },
    /accounts\[0\]\.label must be/u,
  );
  refuses(
    {
      accounts: [
        { label: "x".repeat(33), credentialsFile: "/stored/secret-dir/a" },
      ],
    },
    /accounts\[0\]\.label must be/u,
  );
  refuses(
    { accounts: [two[0], { ...two[1], label: "main" }] },
    /accounts\[1\]\.label main is used twice/u,
  );
  refuses(
    {
      accounts: [
        { label: "main", credentialsFile: "stored/secret-dir/main.json" },
      ],
    },
    /credentialsFile \(main\) must be an absolute file path/u,
  );
  refuses(
    {
      accounts: [
        { label: "main", credentialsFile: "/stored/secret-dir/../main.json" },
      ],
    },
    /credentialsFile \(main\) must be an absolute file path/u,
  );
  refuses(
    { accounts: [{ label: "main", credentialsFile: "/stored/secret-dir/" }] },
    /credentialsFile \(main\) must be an absolute file path/u,
  );
  refuses(
    {
      accounts: [
        { label: "main", credentialsFile: "/stored/secret-dir/m\n.json" },
      ],
    },
    /credentialsFile \(main\) must be an absolute file path/u,
  );
  refuses(
    { accounts: [{ label: "main", credentialsFile: 7 }] },
    /credentialsFile \(main\) must be an absolute file path/u,
  );
  refuses(
    {
      accounts: [
        two[0],
        { ...two[1], credentialsFile: two[0]!.credentialsFile },
      ],
    },
    /accounts\[1\]\.credentialsFile \(spare\) is another account's file too/u,
  );
  refuses(
    {
      quotaAlert,
      accounts: [
        { label: "main", credentialsFile: "/seat/.claude/.credentials.json" },
      ],
    },
    /is the seat's live \.credentials\.json/u,
  );
  refuses({ accountFlip: true }, /accountFlip must be an object/u);
  refuses({ accountFlip: [] }, /accountFlip must be an object/u);
  refuses({ accountFlip: { swap: true } }, /accountFlip\.swap: unknown key/u);
  refuses(
    { accountFlip: { enabled: "yes" } },
    /enabled must be true or false/u,
  );
  refuses({ accountFlip: { dryRun: "no" } }, /dryRun must be true or false/u);
  refuses(
    { accountFlip: { dryRun: false } },
    /dryRun must be true: .*not built yet/u,
  );
  refuses({ accountFlip: { on: "burn" } }, /on must be exhausted or near/u);
  refuses(
    {
      quotaAlert,
      accounts: two,
      accountFlip: { enabled: true },
      target: "copilot-extension",
    },
    /Claude Code seats only .*not copilot-extension/u,
  );
  refuses(
    { accounts: two, accountFlip: { enabled: true } },
    /needs ears\.scribe\.quotaAlert enabled/u,
  );
  refuses(
    { quotaAlert, accounts: [two[0]], accountFlip: { enabled: true } },
    /needs at least two ears\.scribe\.accounts/u,
  );
  assert.ok(messages.length > 20);
  for (const message of messages) {
    assert.ok(!message.includes("secret-dir"), message);
    assert.ok(!message.includes(".credentials.json/"), message);
  }
  // The whole config parses with a full, valid shape (control).
  assert.doesNotThrow(() =>
    parseConfig({
      botUserId: BOT,
      principals: [PRINCIPAL],
      ears: {
        scribe: scribe({
          quotaAlert,
          accounts: two,
          accountFlip: { enabled: true },
        }),
      },
    }),
  );
});

// ---- the trigger table -------------------------------------------------------------------

test("decide: the trigger table", () => {
  const at = (label: string, level: QuotaReading["level"]) => ({
    label,
    reading: { level },
  });
  assert.deepEqual(
    accountFlipDecide("exhausted", "exhausted", [at("spare", "ok")]),
    {
      kind: "flip",
      target: "spare",
    },
  );
  assert.deepEqual(
    accountFlipDecide("exhausted", "exhausted", [at("spare", "near")]),
    { kind: "flip", target: "spare" },
    "near is not exhausted",
  );
  assert.deepEqual(
    accountFlipDecide("exhausted", "exhausted", [at("spare", "exhausted")]),
    { kind: "all_exhausted" },
  );
  assert.deepEqual(
    accountFlipDecide("exhausted", "exhausted", [
      at("spare", "unknown"),
      at("third", "burn"),
    ]),
    { kind: "flip", target: "third" },
    "an unknown account is skipped for the one after",
  );
  assert.equal(
    accountFlipDecide("exhausted", "exhausted", [
      at("spare", "exhausted"),
      at("third", "unknown"),
    ]).kind,
    "none",
    "not every account read exhausted: not said to be",
  );
  assert.equal(
    accountFlipDecide("exhausted", "exhausted", [at("spare", "unknown")]).kind,
    "none",
  );
  for (const level of ["ok", "burn", "near", "unknown"] as const) {
    assert.equal(
      accountFlipDecide("exhausted", level, [at("spare", "ok")]).kind,
      "none",
      level,
    );
  }
  assert.deepEqual(accountFlipDecide("near", "near", [at("spare", "ok")]), {
    kind: "flip",
    target: "spare",
  });
  assert.deepEqual(
    accountFlipDecide("near", "exhausted", [at("spare", "ok")]),
    {
      kind: "flip",
      target: "spare",
    },
  );
  assert.equal(
    accountFlipDecide("near", "ok", [at("spare", "ok")]).kind,
    "none",
  );
});

// ---- the daemon --------------------------------------------------------------------------

test("in use exhausted and the next account ok: one would-flip line, read with the next account's own token", async () => {
  const s = seat();
  const api = new FakeUsage();
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    assert.deepEqual(
      api.asked,
      ["live"],
      "below the trigger: no other account is read",
    );
    api.next.live = usage(100, 100);
    await poll(h, POLL);
    assert.deepEqual(flips(h), [
      "would flip scribe to account spare; main resets 2026-12-08T03:00Z (read 03:08Z)",
    ]);
    assert.equal(api.count("spare"), 1);
    assert.equal(
      api.count("main"),
      0,
      "the account in use is read through the seat, not its stored copy",
    );
    assert.ok(api.urls.every((url) => url === QUOTA_URL));
    for (let n = 0; n < 5; n += 1) await poll(h, FAST);
    assert.equal(flips(h).length, 1, "said once while it stays so");
    assert.equal(
      api.count("spare"),
      2,
      "the stored account is read at most once per ACCOUNT_FLIP_READ_MS",
    );
    assert.equal(h.store.counters()["account_flip_posted.scribe"], 1);
    assert.equal(
      h.store.counters()["quota_alerts_posted.scribe"],
      1,
      "the quota alert says exhausted too",
    );
    assert.ok(flips(h).every((post) => !post.includes("@")));
    assert.ok(h.logs.some((line) => line.includes("account_flip.would_flip")));
  } finally {
    h.dispose();
  }
});

test("both accounts exhausted: that is said once, and nothing else", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  api.next.spare = usage(100, 40, SPARE_RESET);
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    for (let n = 0; n < 8; n += 1) await poll(h, FAST);
    assert.deepEqual(flips(h), [
      "would not flip scribe: every account is exhausted; main resets 2026-12-08T03:00Z, spare resets 2026-12-09T05:00Z (read 02:58Z)",
    ]);
    assert.equal(flipView(h).allExhausted, true);
    assert.equal(flipView(h).wouldFlipTo, null);
    // The spare comes back: now there is somewhere to go, and that is said.
    api.next.spare = usage(5, 0, SPARE_RESET);
    await poll(h, ACCOUNT_FLIP_READ_MS);
    assert.equal(flips(h).length, 2);
    assert.match(flips(h)[1]!, /^would flip scribe to account spare; /u);
  } finally {
    h.dispose();
  }
});

test("an unreadable next account is skipped for the one after: missing, loose, expired, refused", async () => {
  const cases: Array<[string, (s: { store: string }, api: FakeUsage) => void]> =
    [
      ["missing", () => {}],
      [
        "readable by others",
        (s) =>
          credentials(join(s.store, "spare.json"), TOKENS.spare, {
            mode: 0o644,
          }),
      ],
      [
        "expired",
        (s) =>
          credentials(join(s.store, "spare.json"), TOKENS.spare, {
            expiresAt: NOW - 1,
          }),
      ],
      ["refused", (_s, api) => (api.next.spare = 401)],
    ];
  for (const [name, setUp] of cases) {
    const s = seat();
    const api = new FakeUsage();
    api.next.live = usage(100, 100);
    setUp(s, api);
    const config = flipConfig(s, { labels: ["main", "spare", "third"] });
    if (name === "missing") {
      // A label whose file was never written.
      config.ears.scribe!.accounts[1]!.credentialsFile = join(
        s.store,
        "absent.json",
      );
    }
    const h = harness(config, { now: NOW, quotaFetch: api.impl });
    try {
      await poll(h, 0);
      assert.deepEqual(
        flips(h),
        [
          "would flip scribe to account third; main resets 2026-12-08T03:00Z (read 02:58Z)",
        ],
        name,
      );
      const readings = flipView(h).readings as Array<{
        label: string;
        level: string;
      }>;
      assert.deepEqual(
        readings.map((one) => [one.label, one.level]),
        [
          ["spare", "unknown"],
          ["third", "ok"],
        ],
        name,
      );
      if (name !== "refused") {
        assert.equal(api.count("spare"), 0, `${name}: its token is never sent`);
      }
    } finally {
      h.dispose();
    }
  }
});

test("near triggers only when configured", async () => {
  for (const on of [undefined, "near"] as const) {
    const s = seat();
    const api = new FakeUsage();
    api.next.live = usage(90, 10);
    const h = harness(flipConfig(s, on ? { on } : {}), {
      now: NOW,
      quotaFetch: api.impl,
    });
    try {
      await poll(h, 0);
      await poll(h, FAST);
      if (on === "near") {
        assert.equal(flips(h).length, 1);
        assert.match(flips(h)[0]!, /^would flip scribe to account spare; /u);
      } else {
        assert.deepEqual(
          flips(h),
          [],
          "on: exhausted (the default) ignores near",
        );
        assert.equal(api.count("spare"), 0);
        assert.equal(
          flipView(h).reason,
          "the account in use is below the trigger",
        );
      }
    } finally {
      h.dispose();
    }
  }
});

test("back below the trigger re-arms it: the next exhaustion is said again", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    assert.equal(flips(h).length, 1);
    api.next.live = 503;
    await poll(h, FAST); // exhausted reads every 2 minutes
    await poll(h, POLL); // unknown, every 10
    assert.equal(
      flips(h).length,
      1,
      "unknown says nothing and forgets nothing",
    );
    assert.equal(flipView(h).lastPosted !== null, true);
    api.next.live = usage(3, 0);
    await poll(h, POLL);
    assert.equal(flipView(h).lastPosted, null);
    api.next.live = usage(100, 100);
    await poll(h, POLL);
    assert.equal(flips(h).length, 2);
  } finally {
    h.dispose();
  }
});

test("a daemon restart does not post the same would-flip again", async () => {
  const s = seat();
  const db = join(mkdtempSync(join(tmpdir(), "account-flip-db-")), "ear.db");
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const first = harness(flipConfig(s), {
    now: NOW,
    path: db,
    quotaFetch: api.impl,
  });
  try {
    await poll(first, 0);
    assert.equal(flips(first).length, 1);
  } finally {
    first.dispose();
  }
  const second = harness(flipConfig(s), {
    now: NOW + 5 * 60_000,
    path: db,
    quotaFetch: api.impl,
  });
  try {
    assert.deepEqual(
      (flipView(second).lastPosted as { kind: string; target: string }).target,
      "spare",
      "what the room heard survives",
    );
    await poll(second, 0);
    await poll(second, FAST);
    assert.deepEqual(flips(second), [], "still exhausted: not posted again");
  } finally {
    second.dispose();
  }
});

test("ear_status shows the dry run; no credentials path or token is in any post, log, status or state", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  api.next.spare = 401;
  const h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.deepEqual(flipView(h), {
      enabled: true,
      dryRun: true,
      on: "exhausted",
      accounts: ["main", "spare", "third"],
      inUse: "main",
      level: "exhausted",
      lastReadAt: NOW,
      wouldFlipTo: "third",
      allExhausted: false,
      reason: null,
      readings: [
        {
          label: "spare",
          level: "unknown",
          readAt: NOW,
          problem:
            "stored access token refused (HTTP 401); frond-ear never refreshes it",
        },
        { label: "third", level: "ok", readAt: NOW },
      ],
      lastPosted: { kind: "flip", target: "third", at: NOW },
    });
    // Every token went only to the usage endpoint, each in its own request.
    assert.ok(api.urls.every((url) => url === QUOTA_URL));
    const seen = [
      ...posts(h),
      ...h.logs,
      JSON.stringify(h.daemon.status()),
      JSON.stringify(h.daemon.earStatus("scribe")),
      h.store.runtimeState("account_flip.scribe") ?? "",
      h.store.runtimeState("quota_alert.scribe") ?? "",
    ].join("\n");
    assert.ok(h.logs.some((line) => line.includes("account_flip.posted")));
    assert.ok(
      h.logs.some((line) => line.includes("account_flip.account_unknown")),
    );
    for (const file of [
      s.store,
      "main.json",
      "spare.json",
      "third.json",
      "credentials",
    ]) {
      assert.ok(!seen.includes(file), `a credentials path: ${file}`);
    }
    for (const token of [...Object.values(TOKENS), REFRESH]) {
      assert.ok(!seen.includes(token), "a token");
    }
    assert.ok(!seen.includes("FLIP-"), "no part of any token");
    assert.ok(!/sk-ant-/u.test(seen), "nothing token-shaped");
  } finally {
    h.dispose();
  }
});

// ---- the component alone -----------------------------------------------------------------

function component(
  options: {
    clock?: FakeClock;
    saved?: Map<string, string>;
    target?: string;
    read?: (file: string) => QuotaReading;
    post?: (text: string) => void;
  } = {},
) {
  const clock = options.clock ?? new FakeClock(NOW);
  const saved = options.saved ?? new Map<string, string>();
  const ear: AccountFlipEar = {
    target: options.target ?? "claude-channel",
    accounts: [
      { label: "main", credentialsFile: "/stored/main.json" },
      { label: "spare", credentialsFile: "/stored/spare.json" },
    ],
    accountFlip: { enabled: true, dryRun: true, on: "exhausted" },
    chatId: CHANNEL,
  };
  const reads: string[] = [];
  return {
    clock,
    saved,
    reads,
    flip: new AccountFlip({
      clock,
      config: () => ear,
      read: async (file) => {
        reads.push(file);
        return options.read?.(file) ?? { level: "ok", weeklyPercent: 1 };
      },
      post: async (_ear, _chat, text) => options.post?.(text),
      load: (key) => saved.get(key),
      save: (key, value) => saved.set(key, value),
      log: () => {},
    }),
  };
}

test("a would-flip whose acknowledgement was lost is retried with the same text, across a restart too", async () => {
  const attempts: string[] = [];
  const clock = new FakeClock(NOW);
  const saved = new Map<string, string>();
  const lost = (text: string) => {
    attempts.push(text);
    throw new Error("acknowledgement lost");
  };
  let one = component({ clock, saved, post: lost });
  const exhausted: QuotaReading = {
    level: "exhausted",
    weeklyPercent: 100,
    weeklyResetsAt: RESET,
  };
  await one.flip.afterRead("seat", exhausted, clock.now());
  clock.advance(FAST);
  await one.flip.afterRead("seat", exhausted, clock.now());
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0], "the retry is the same text");
  assert.match(
    saved.get("seat") ?? "",
    /"pending":\{"kind":"flip","target":"spare"/u,
  );
  assert.ok(
    !(saved.get("seat") ?? "").includes("/stored/"),
    "no path in the stored state",
  );
  // A restart finds the written-ahead line and retries it unchanged.
  clock.advance(60 * 60_000);
  const delivered: string[] = [];
  one = component({ clock, saved, post: (text) => delivered.push(text) });
  await one.flip.afterRead("seat", exhausted, clock.now());
  assert.deepEqual(delivered, [attempts[0]], "after a restart too");
  await one.flip.afterRead("seat", exhausted, clock.now());
  assert.equal(delivered.length, 1, "and then not again");
});

test("a seat that isn't Claude Code is never read for or flipped, whatever its state says", async () => {
  const posted: string[] = [];
  const one = component({
    target: "copilot-extension",
    post: (text) => posted.push(text),
  });
  await one.flip.afterRead("seat", { level: "exhausted" }, NOW);
  assert.deepEqual(one.reads, []);
  assert.deepEqual(posted, []);
  assert.equal((one.flip.view("seat") as { enabled: boolean }).enabled, false);
});

test("shutdown: a reading after it reads and posts nothing", async () => {
  const posted: string[] = [];
  const one = component({ post: (text) => posted.push(text) });
  one.flip.shutdown();
  await one.flip.afterRead("seat", { level: "exhausted" }, NOW);
  assert.deepEqual(one.reads, []);
  assert.deepEqual(posted, []);
});

// ---- the stored account's read -----------------------------------------------------------

test("readAccountQuota: only a 0600, unexpired file's token is sent, only to the usage endpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "account-flip-read-"));
  const sent: Array<{ url: string; auth: string }> = [];
  const fetchImpl: QuotaFetch = async (url, init) => {
    sent.push({
      url,
      auth: (init.headers as Record<string, string>).Authorization ?? "",
    });
    return new Response(JSON.stringify(usage(40, 10)), { status: 200 });
  };
  const good = credentials(join(dir, "good.json"), TOKENS.spare, {
    expiresAt: NOW + 60_000,
  });
  assert.equal((await readAccountQuota(good, NOW, fetchImpl)).level, "ok");
  assert.deepEqual(sent, [{ url: QUOTA_URL, auth: `Bearer ${TOKENS.spare}` }]);

  const refusals: Array<[string, RegExp]> = [
    [join(dir, "absent.json"), /^no readable credentials file$/u],
    [dir, /^no readable credentials file$/u],
    [
      credentials(join(dir, "loose.json"), TOKENS.spare, { mode: 0o640 }),
      /not 0600/u,
    ],
    [
      credentials(join(dir, "expired.json"), TOKENS.spare, { expiresAt: NOW }),
      /expired; frond-ear never refreshes it/u,
    ],
    [credentials(join(dir, "empty.json"), ""), /^no OAuth access token$/u],
  ];
  for (const [file, problem] of refusals) {
    const reading = await readAccountQuota(file, NOW, fetchImpl);
    assert.equal(reading.level, "unknown", file);
    assert.match(reading.problem ?? "", problem, file);
    assert.ok(
      !(reading.problem ?? "").includes(dir),
      "no reason names the file",
    );
  }
  assert.equal(sent.length, 1, "none of them sent a token");
});
