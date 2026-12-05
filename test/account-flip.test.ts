// Account flip, dry run (#181): when the quota alert reads the account in use exhausted (or
// near, if configured) and the next stored account reads not exhausted, the room hears "would
// flip"; when every account is exhausted, it hears that once. Nothing is swapped, stopped or
// resumed. The usage endpoint is always a fake, and every credentials file a fake in a temp dir.
import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ACCOUNT_FLIP_READ_MS,
  AccountFlip,
  SWAP_OFF,
  accountFlipDecide,
  readLiveAccount,
  resetOf,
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
  quotaReading,
  readAccountQuota,
  type QuotaFetch,
  type QuotaReading,
} from "../src/quota.ts";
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
const SPARE_RESET = "2026-12-09T05:00:00+00:00";
const POLL = QUOTA_ALERT_POLL_MS;
const FAST = QUOTA_ALERT_FAST_POLL_MS;

// Fake tokens, one per account; each says which account a request was for.
const TOKENS = {
  live: "sk-ant-oat01-FLIP-LIVE-NEVER-PRINT-ME",
  /** A second seat's live token: another seat directory (🌫 on #182). */
  liveB: "sk-ant-oat01-FLIP-LIVEB-NEVER-PRINT-ME",
  /** The seat's live token after a manual login to spare in the same dir (🌫 on #182). */
  liveSpare: "sk-ant-oat01-FLIP-LIVESPARE-NEVER-PRINT-ME",
  main: "sk-ant-oat01-FLIP-MAIN-NEVER-PRINT-ME",
  spare: "sk-ant-oat01-FLIP-SPARE-NEVER-PRINT-ME",
  third: "sk-ant-oat01-FLIP-THIRD-NEVER-PRINT-ME",
};
const REFRESH = "sk-ant-ort01-FLIP-REFRESH-NEVER-USED";
type Who = keyof typeof TOKENS;

// Placeholder account uuids (not secrets): what recognises the account in use.
const UUIDS = {
  main: "00000000-0000-4000-8000-000000000001",
  spare: "00000000-0000-4000-8000-000000000002",
  third: "00000000-0000-4000-8000-000000000003",
  stranger: "00000000-0000-4000-8000-000000000099",
};
/** Stands in for the rest of the seat's .claude.json, which must never be shown. */
const PRIVATE = "FLIP-PRIVATE-FIELD-NEVER-SHOWN";

/** The seat's .claude.json, logged in as `uuid` (upper case: matched without case). */
function login(dir: string, uuid: string | null): void {
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({
      numStartups: 7,
      projects: { [PRIVATE]: { history: [PRIVATE] } },
      oauthAccount: {
        ...(uuid !== null ? { accountUuid: uuid.toUpperCase() } : {}),
        emailAddress: PRIVATE,
        organizationName: PRIVATE,
      },
    }),
  );
}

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
  login(dir, UUIDS.main);
  const store = mkdtempSync(join(tmpdir(), "account-flip-store-"));
  credentials(join(store, "main.json"), TOKENS.main);
  credentials(join(store, "spare.json"), TOKENS.spare);
  credentials(join(store, "third.json"), TOKENS.third);
  return { dir, store };
}

/** A seat whose config dir has no .claude.json at all. */
function seatWithout(): { dir: string; store: string } {
  const s = seat();
  const dir = mkdtempSync(join(tmpdir(), "account-flip-bare-"));
  credentials(join(dir, ".credentials.json"), TOKENS.live);
  return { dir, store: s.store };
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
    liveB: usage(10, 5),
    liveSpare: usage(10, 5, SPARE_RESET),
    main: usage(10, 5),
    spare: usage(20, 5, SPARE_RESET),
    third: usage(30, 5),
  };
  /** A request for this account waits here until the test lets it go. */
  public readonly holds: Partial<Record<Who, Promise<void>>> = {};
  public readonly impl: QuotaFetch = async (url, init) => {
    this.urls.push(url);
    const auth = (init.headers as Record<string, string>).Authorization;
    const who = (Object.keys(TOKENS) as Who[]).find(
      (key) => auth === `Bearer ${TOKENS[key]}`,
    );
    assert.ok(who, "a request with a token no fixture holds");
    this.asked.push(who);
    await this.holds[who];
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

const accountsOf = (
  store: string,
  labels: Array<"main" | "spare" | "third"> = ["main", "spare"],
) =>
  labels.map((label) => ({
    label,
    credentialsFile: join(store, `${label}.json`),
    accountUuid: UUIDS[label],
  }));

/** A scribe ear with the quota alert on and the flip in dry run. */
function flipConfig(
  s: { dir: string; store: string },
  options: {
    labels?: Array<"main" | "spare" | "third">;
    on?: string;
    enabled?: boolean;
  } = {},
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
    swap: {
      enabled: false,
      backupDir: null,
      rezHoldDir: null,
      rezScript: null,
      provedVersions: [],
      resumeMs: 900_000,
      heldPollMs: 60_000,
    },
  });
  const s = { dir: "/seat/.claude", store: "/stored" };
  const ear = flipConfig(s, { on: "near" }).ears.scribe!;
  assert.deepEqual(ear.accounts, [
    {
      label: "main",
      credentialsFile: "/stored/main.json",
      accountUuid: UUIDS.main,
    },
    {
      label: "spare",
      credentialsFile: "/stored/spare.json",
      accountUuid: UUIDS.spare,
    },
  ]);
  assert.equal(
    testConfig({
      ears: {
        scribe: scribe({
          accounts: [
            {
              label: "a",
              credentialsFile: "/stored/a.json",
              accountUuid: UUIDS.main.toUpperCase(),
            },
          ],
        }),
      },
    }).ears.scribe!.accounts[0]!.accountUuid,
    UUIDS.main,
    "kept in lower case",
  );
  assert.deepEqual(ear.accountFlip, {
    enabled: true,
    dryRun: true,
    on: "near",
    swap: {
      enabled: false,
      backupDir: null,
      rezHoldDir: null,
      rezScript: null,
      provedVersions: [],
      resumeMs: 900_000,
      heldPollMs: 60_000,
    },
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
  refuses(
    { accountFlip: { swap: true } },
    /accountFlip\.swap must be an object/u,
  );
  refuses({ accountFlip: { stop: true } }, /accountFlip\.stop: unknown key/u);
  refuses(
    { accountFlip: { enabled: "yes" } },
    /enabled must be true or false/u,
  );
  refuses({ accountFlip: { dryRun: "no" } }, /dryRun must be true or false/u);
  refuses(
    { accountFlip: { dryRun: false } },
    /dryRun must be true unless accountFlip\.swap is enabled/u,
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
  refuses(
    { accounts: [{ ...two[0], accountUuid: "not-a-uuid" }] },
    /accounts\[0\]\.accountUuid \(main\) must be a UUID/u,
  );
  refuses(
    { accounts: [{ ...two[0], accountUuid: 7 }] },
    /accounts\[0\]\.accountUuid \(main\) must be a UUID/u,
  );
  refuses(
    {
      accounts: [two[0], { ...two[1], accountUuid: UUIDS.main.toUpperCase() }],
    },
    /accounts\[1\]\.accountUuid \(spare\) is another account's too/u,
  );
  refuses(
    {
      quotaAlert,
      accounts: [two[0], { ...two[1], accountUuid: undefined }],
      accountFlip: { enabled: true },
    },
    /accounts\[1\]\.accountUuid is required when accountFlip is enabled/u,
  );
  // 🩸 on #182: a symlink at another path to the live file is the live file.
  const live = mkdtempSync(join(tmpdir(), "account-flip-secret-dir-live-"));
  credentials(join(live, ".credentials.json"), TOKENS.live);
  const aliasDir = mkdtempSync(
    join(tmpdir(), "account-flip-secret-dir-alias-"),
  );
  symlinkSync(join(live, ".credentials.json"), join(aliasDir, "spare.json"));
  refuses(
    {
      quotaAlert: { ...quotaAlert, claudeConfigDir: live },
      accounts: [
        two[0],
        { ...two[1], credentialsFile: join(aliasDir, "spare.json") },
      ],
    },
    /accounts\[1\]\.credentialsFile \(spare\) is the seat's live \.credentials\.json/u,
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
  // 🩸 on #182: under on: near the target must be below the trigger, not another near one.
  assert.deepEqual(accountFlipDecide("near", "near", [at("spare", "near")]), {
    kind: "none",
    reason: "no other account is below the trigger",
  });
  assert.deepEqual(
    accountFlipDecide("near", "near", [
      at("spare", "near"),
      at("third", "burn"),
    ]),
    { kind: "flip", target: "third" },
    "burn is below near",
  );
  assert.deepEqual(
    accountFlipDecide("near", "exhausted", [at("spare", "exhausted")]),
    { kind: "all_exhausted" },
  );
});

test("the reset said is the window that set the level: five-hour, weekly, the later of both", () => {
  const WEEKLY = "2026-12-08T03:00:00Z";
  const FIVE = "2026-12-05T06:00:00Z";
  const body = (weekly: number, fiveHour: number) => ({
    seven_day: { utilization: weekly, resets_at: WEEKLY },
    five_hour: { utilization: fiveHour, resets_at: FIVE },
  });
  const fiveOnly = quotaReading(body(40, 100), NOW);
  assert.equal(fiveOnly.level, "exhausted");
  assert.deepEqual(fiveOnly.limitedBy, ["five_hour"]);
  assert.equal(resetOf(fiveOnly), Date.parse(FIVE));
  const weeklyOnly = quotaReading(body(100, 10), NOW);
  assert.deepEqual(weeklyOnly.limitedBy, ["weekly"]);
  assert.equal(resetOf(weeklyOnly), Date.parse(WEEKLY));
  const both = quotaReading(body(100, 100), NOW);
  assert.deepEqual(both.limitedBy, ["weekly", "five_hour"]);
  assert.equal(resetOf(both), Date.parse(WEEKLY), "the later of the two");
  const locked = quotaReading(
    {
      seven_day: { utilization: 40, resets_at: WEEKLY, locked_reason: "x" },
      five_hour: { utilization: 100, resets_at: FIVE },
    },
    NOW,
  );
  assert.deepEqual(locked.limitedBy, ["weekly", "five_hour"]);
  const nearFive = quotaReading(body(10, 90), NOW);
  assert.equal(nearFive.level, "near");
  assert.equal(resetOf(nearFive), Date.parse(FIVE));
  assert.equal(
    resetOf({
      level: "exhausted",
      limitedBy: ["five_hour"],
      weeklyResetsAt: WEEKLY,
    }),
    undefined,
    "the window's own time unknown: unknown, never the other window's",
  );
  assert.equal(
    resetOf({ level: "exhausted", weeklyResetsAt: WEEKLY }),
    undefined,
  );
  assert.equal(resetOf(quotaReading(body(10, 10), NOW)), undefined);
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

test("a near target: allowed under on: exhausted, skipped for one below the trigger under on: near", async () => {
  for (const on of ["exhausted", "near"] as const) {
    const s = seat();
    const api = new FakeUsage();
    api.next.live = usage(100, 100);
    api.next.spare = usage(90, 10, SPARE_RESET);
    const h = harness(
      flipConfig(s, { on, labels: ["main", "spare", "third"] }),
      { now: NOW, quotaFetch: api.impl },
    );
    try {
      await poll(h, 0);
      assert.match(
        flips(h)[0] ?? "",
        on === "exhausted"
          ? /^would flip scribe to account spare; /u
          : /^would flip scribe to account third; /u,
        on,
      );
      assert.equal(flips(h).length, 1, on);
    } finally {
      h.dispose();
    }
  }
});

// ---- which account is in use (🩸 on #182) ------------------------------------------------

test("in use is the account the seat's .claude.json names: candidates follow it, wrapping, never itself", async () => {
  // The seat is on spare (accounts[1]): the next is third (accounts[2]).
  let s = seat();
  login(s.dir, UUIDS.spare);
  let api = new FakeUsage();
  api.next.live = usage(100, 100, SPARE_RESET);
  let h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.deepEqual(flips(h), [
      "would flip scribe to account third; spare resets 2026-12-09T05:00Z (read 02:58Z)",
    ]);
    assert.equal(flipView(h).inUse, "spare");
    assert.equal(
      api.count("spare"),
      0,
      "the account in use is never a candidate",
    );
  } finally {
    h.dispose();
  }
  // The seat is on third (the last), and main is exhausted too: it wraps to main, then spare.
  s = seat();
  login(s.dir, UUIDS.third);
  api = new FakeUsage();
  api.next.live = usage(100, 100);
  api.next.main = 401;
  h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    await poll(h, 0);
    assert.deepEqual(flips(h), [
      "would flip scribe to account spare; third resets 2026-12-08T03:00Z (read 02:58Z)",
    ]);
    assert.deepEqual(
      (flipView(h).readings as Array<{ label: string }>).map((r) => r.label),
      ["main", "spare"],
      "read in order after third, wrapping",
    );
    assert.equal(api.count("third"), 0);
  } finally {
    h.dispose();
  }
});

test("in use not established: no match, no uuid or no .claude.json posts nothing, and ear_status says why", async () => {
  const cases: Array<[string, (dir: string) => void, RegExp]> = [
    [
      "no match",
      (dir) => login(dir, UUIDS.stranger),
      /none of the configured accounts/u,
    ],
    ["no uuid", (dir) => login(dir, null), /no oauthAccount\.accountUuid/u],
    [
      "unparseable",
      (dir) => writeFileSync(join(dir, ".claude.json"), "{"),
      /no readable \.claude\.json/u,
    ],
    ["missing", () => {}, /no readable \.claude\.json/u],
  ];
  for (const [name, setUp, why] of cases) {
    const s = name === "missing" ? seatWithout() : seat();
    setUp(s.dir);
    const api = new FakeUsage();
    api.next.live = usage(100, 100);
    const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
    try {
      await poll(h, 0);
      await poll(h, FAST);
      assert.deepEqual(flips(h), [], name);
      assert.equal(
        api.count("spare") + api.count("main"),
        0,
        `${name}: no account read`,
      );
      const view = flipView(h);
      assert.equal(view.inUse, null, name);
      assert.equal(view.wouldFlipTo, null, name);
      assert.match(
        String(view.reason),
        /^in-use account not established: /u,
        name,
      );
      assert.match(String(view.reason), why, name);
      assert.equal(
        posts(h).length,
        1,
        `${name}: the quota alert itself still says exhausted`,
      );
      const seen = [
        ...h.logs,
        JSON.stringify(h.daemon.earStatus("scribe")),
        h.store.runtimeState("account_flip.scribe") ?? "",
      ].join("\n");
      assert.ok(
        !seen.includes(PRIVATE),
        `${name}: nothing else from .claude.json`,
      );
    } finally {
      h.dispose();
    }
  }
});

test("readLiveAccount takes only the account uuid, and nothing else from the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "account-flip-live-"));
  login(dir, UUIDS.spare);
  const live = readLiveAccount(dir);
  assert.deepEqual(live, { uuid: UUIDS.spare });
  assert.ok(!JSON.stringify(live).includes(PRIVATE));
  assert.deepEqual(
    readLiveAccount(mkdtempSync(join(tmpdir(), "account-flip-none-"))),
    { problem: "no readable .claude.json in the seat's config dir" },
  );
});

test("an exhaustion of the five-hour window says the five-hour reset; a weekly one, the weekly", async () => {
  const WEEKLY = "2026-12-08T03:00:00Z";
  const FIVE = "2026-12-05T06:00:00Z";
  for (const [window, live, expected] of [
    [
      "five_hour",
      {
        seven_day: { utilization: 40, resets_at: WEEKLY },
        five_hour: { utilization: 100, resets_at: FIVE },
      },
      "main resets 2026-12-05T06:00Z",
    ],
    [
      "weekly",
      {
        seven_day: { utilization: 100, resets_at: WEEKLY },
        five_hour: { utilization: 10, resets_at: FIVE },
      },
      "main resets 2026-12-08T03:00Z",
    ],
  ] as const) {
    const s = seat();
    const api = new FakeUsage();
    api.next.live = live;
    const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
    try {
      await poll(h, 0);
      assert.deepEqual(
        flips(h),
        [`would flip scribe to account spare; ${expected} (read 02:58Z)`],
        window,
      );
    } finally {
      h.dispose();
    }
  }
});

// ---- the reading's source, bound through the decision (🌫 on #182) ----------------------

/** A gate a test opens by hand. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Lets promises run until `done` holds (bounded). */
async function until(done: () => boolean): Promise<void> {
  for (let n = 0; n < 200 && !done(); n += 1) await flush();
  assert.ok(done(), "never got there");
}

/** Seat B: another seat directory, on the same account, with its own live token. */
function seatB(store: string): { dir: string; store: string } {
  const dir = mkdtempSync(join(tmpdir(), "account-flip-seat-b-"));
  credentials(join(dir, ".credentials.json"), TOKENS.liveB);
  login(dir, UUIDS.main);
  return { dir, store };
}

test("🌫 #182 (a): a reload onto another seat while a stored account is read posts nothing, and the new seat is read at once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.spare = held.wait;
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await until(() => api.count("spare") === 1);
    h.daemon.reloadConfig(flipConfig(seatB(s.store)));
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), [], "seat A's recommendation is never said");
    assert.ok(
      h.logs.some((line) => line.includes("account_flip.read_discarded")),
    );
    // Read again at once on the current source, not at the next poll.
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    assert.equal(api.count("liveB"), 1, "seat B was read at once");
    assert.deepEqual(flips(h), [], "seat B has room: nothing to say");
  } finally {
    h.dispose();
  }
});

test("🌫 #182 (b): a reload onto another seat while the quota alert's own post is out posts no flip", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  const held = gate();
  const send = h.rest.sendMessage.bind(h.rest);
  let first = true;
  h.rest.sendMessage = async (...args: Parameters<typeof send>) => {
    if (first) {
      first = false;
      await held.wait;
    }
    return send(...args);
  };
  try {
    h.timers.advance(0);
    await until(() => !first);
    h.daemon.reloadConfig(flipConfig(seatB(s.store)));
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.match(posts(h)[0] ?? "", /^scribe quota exhausted: /u);
    assert.deepEqual(
      flips(h),
      [],
      "seat A's reading never reaches a flip line",
    );
    assert.equal(api.count("spare"), 0, "nothing read for seat A's reading");
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    assert.equal(api.count("liveB"), 1, "seat B was read at once");
  } finally {
    h.dispose();
  }
});

test("🩸 #182: a reload A to B and back to A while a stored account is read posts nothing, and A is read again at once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.spare = held.wait;
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await until(() => api.count("spare") === 1);
    // The same values again at the end: only the epoch tells this reading is from before.
    h.daemon.reloadConfig(flipConfig(seatB(s.store)));
    h.daemon.reloadConfig(flipConfig(s));
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(
      flips(h),
      [],
      "the reading from before the reloads is never said",
    );
    assert.ok(
      h.logs.some((line) => line.includes("account_flip.read_discarded")),
    );
    assert.equal(api.count("live"), 1);
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    await flush();
    assert.equal(api.count("live"), 2, "seat A was read again at once");
    assert.deepEqual(
      flips(h),
      [
        "would flip scribe to account spare; main resets 2026-12-08T03:00Z (read 02:58Z)",
      ],
      "and the fresh reading decides",
    );
  } finally {
    h.dispose();
  }
});

// ---- a manual login change in the same seat dir, no reload (🌫 on #182) -------------------

/**
 * A person logs the seat in as spare by hand: the live credentials file is replaced (a new
 * file renamed over it, as a login writes it) and .claude.json names spare. No config reload.
 */
function handoffToSpare(dir: string): void {
  const next = join(dir, ".credentials.json.next");
  credentials(next, TOKENS.liveSpare);
  renameSync(next, join(dir, ".credentials.json"));
  login(dir, UUIDS.spare);
}

test("🌫 #182: a login moved to spare while the live usage read is out: no would-flip, and spare is read at once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.live = held.wait;
  const h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    h.timers.advance(0);
    await until(() => api.count("live") === 1);
    handoffToSpare(s.dir);
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), [], "main's reading is never spare's");
    assert.equal(
      api.count("third") + api.count("spare"),
      0,
      "no candidate read",
    );
    assert.ok(
      h.logs.some((line) => line.includes("account_flip.read_discarded")),
    );
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    await flush();
    assert.equal(api.count("liveSpare"), 1, "spare's live usage read at once");
    assert.deepEqual(flips(h), [], "spare has room: nothing to say");
    assert.equal(flipView(h).inUse, "spare");
    assert.equal(flipView(h).level, "ok");
  } finally {
    h.dispose();
  }
});

test("🌫 #182: a login moved while the quota alert's post is out: no would-flip, and the seat is read at once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  const held = gate();
  const send = h.rest.sendMessage.bind(h.rest);
  let first = true;
  h.rest.sendMessage = async (...args: Parameters<typeof send>) => {
    if (first) {
      first = false;
      await held.wait;
    }
    return send(...args);
  };
  try {
    h.timers.advance(0);
    await until(() => !first);
    handoffToSpare(s.dir);
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), []);
    assert.equal(
      api.count("third") + api.count("spare"),
      0,
      "no candidate read",
    );
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    assert.equal(api.count("liveSpare"), 1, "the seat read again at once");
  } finally {
    h.dispose();
  }
});

test("🌫 #182: a login moved while a stored account is read: no would-flip, and the seat is read at once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.spare = held.wait;
  const h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    h.timers.advance(0);
    await until(() => api.count("spare") === 1);
    handoffToSpare(s.dir);
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), []);
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    assert.equal(api.count("liveSpare"), 1, "the seat read again at once");
    assert.deepEqual(flips(h), []);
  } finally {
    h.dispose();
  }
});

test("the same login's credentials rewritten during the read (a token refresh) costs one read, never a wrong line", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.live = held.wait;
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await until(() => api.count("live") === 1);
    // Claude Code renews its token: a new file, same account, same uuid.
    const next = join(s.dir, ".credentials.json.next");
    credentials(next, TOKENS.live);
    renameSync(next, join(s.dir, ".credentials.json"));
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), [], "the generation moved: not trusted");
    delete api.holds.live;
    h.timers.advance(0);
    await quotaAlertOf(h).settled();
    await flush();
    assert.equal(api.count("live"), 2, "read again at once");
    assert.deepEqual(flips(h), [
      "would flip scribe to account spare; main resets 2026-12-08T03:00Z (read 02:58Z)",
    ]);
    const logs = h.logs.join("\n");
    assert.ok(!logs.includes(UUIDS.main), "no uuid in a log");
    assert.ok(!logs.includes(".credentials"), "no file in a log");
  } finally {
    h.dispose();
  }
});

test("🌫 #182 control: the login unchanged while the live usage read is out: main to spare, posted once", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.live = held.wait;
  const h = harness(flipConfig(s, { labels: ["main", "spare", "third"] }), {
    now: NOW,
    quotaFetch: api.impl,
  });
  try {
    h.timers.advance(0);
    await until(() => api.count("live") === 1);
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), [
      "would flip scribe to account spare; main resets 2026-12-08T03:00Z (read 02:58Z)",
    ]);
    assert.equal(api.count("live"), 1, "no extra read");
  } finally {
    h.dispose();
  }
});

test("🩸 #182 control: with no reload while the stored account is read, it posts", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.spare = held.wait;
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await until(() => api.count("spare") === 1);
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.equal(flips(h).length, 1);
    assert.equal(api.count("live"), 1, "no extra read");
  } finally {
    h.dispose();
  }
});

test("🌫 #182 (c) control: a reload that leaves the source as it was keeps the decision, and it posts", async () => {
  const s = seat();
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const held = gate();
  api.holds.spare = held.wait;
  const h = harness(flipConfig(s), { now: NOW, quotaFetch: api.impl });
  try {
    h.timers.advance(0);
    await until(() => api.count("spare") === 1);
    h.daemon.reloadConfig(flipConfig(s));
    held.open();
    await quotaAlertOf(h).settled();
    await flush();
    assert.deepEqual(flips(h), [
      "would flip scribe to account spare; main resets 2026-12-08T03:00Z (read 02:58Z)",
    ]);
  } finally {
    h.dispose();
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
      lastPosted: { kind: "flip", from: "main", target: "third", at: NOW },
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
    liveTrusted?: () => boolean;
  } = {},
) {
  const clock = options.clock ?? new FakeClock(NOW);
  const saved = options.saved ?? new Map<string, string>();
  const ear: AccountFlipEar = {
    target: options.target ?? "claude-channel",
    accounts: [
      {
        label: "main",
        credentialsFile: "/stored/main.json",
        accountUuid: UUIDS.main,
      },
      {
        label: "spare",
        credentialsFile: "/stored/spare.json",
        accountUuid: UUIDS.spare,
      },
    ],
    accountFlip: {
      enabled: true,
      dryRun: true,
      on: "exhausted",
      swap: SWAP_OFF,
    },
    chatId: CHANNEL,
    claudeConfigDir: "/seat/.claude",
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
      liveAccount: () => ({ uuid: UUIDS.main }),
      ...(options.liveTrusted ? { liveTrusted: options.liveTrusted } : {}),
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
    /"pending":\{"kind":"flip","from":"main","target":"spare"/u,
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
  const live = join(dir, "seat", ".credentials.json");
  const good = credentials(join(dir, "good.json"), TOKENS.spare, {
    expiresAt: NOW + 60_000,
  });
  assert.equal(
    (await readAccountQuota(good, live, NOW, fetchImpl)).level,
    "ok",
    "no live file: no alias possible",
  );
  assert.deepEqual(sent, [{ url: QUOTA_URL, auth: `Bearer ${TOKENS.spare}` }]);

  const refusals: Array<[string, RegExp]> = [
    [join(dir, "absent.json"), /^no readable credentials file$/u],
    [dir, /^credentials file is not a regular file$/u],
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
    const reading = await readAccountQuota(file, live, NOW, fetchImpl);
    assert.equal(reading.level, "unknown", file);
    assert.match(reading.problem ?? "", problem, file);
    assert.ok(
      !(reading.problem ?? "").includes(dir),
      "no reason names the file",
    );
  }
  assert.equal(sent.length, 1, "none of them sent a token");
});

// 🩸 on #182: a 0600 symlink at another path to the live .credentials.json passed the config
// and sent the live token. The read opens without following, and compares device and inode.
test("readAccountQuota: a symlink or hard link to the live file is refused, and nothing is fetched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "account-flip-alias-"));
  const seatDir = join(dir, "seat");
  mkdirSync(seatDir);
  const live = credentials(join(seatDir, ".credentials.json"), TOKENS.live);
  const stored = join(dir, "stored");
  mkdirSync(stored);
  let fetched = 0;
  const fetchImpl: QuotaFetch = async () => {
    fetched += 1;
    return new Response(JSON.stringify(usage(40, 10)), { status: 200 });
  };
  symlinkSync(live, join(stored, "symlink.json"));
  linkSync(live, join(stored, "hardlink.json"));
  // A symlinked directory: the last component is a plain file, so only the inode tells.
  symlinkSync(seatDir, join(dir, "seat-alias"));
  const cases: Array<[string, string, RegExp]> = [
    [
      "symlink",
      join(stored, "symlink.json"),
      /^credentials file is a symlink$/u,
    ],
    [
      "hard link",
      join(stored, "hardlink.json"),
      /^credentials file is the seat's live credentials file$/u,
    ],
    [
      "symlinked directory",
      join(dir, "seat-alias", ".credentials.json"),
      /^credentials file is the seat's live credentials file$/u,
    ],
  ];
  for (const [name, file, problem] of cases) {
    const reading = await readAccountQuota(file, live, NOW, fetchImpl);
    assert.equal(reading.level, "unknown", name);
    assert.match(reading.problem ?? "", problem, name);
  }
  assert.equal(fetched, 0, "no alias ever sent the live token");
  // Control: a regular stored copy beside them is read.
  const copy = credentials(join(stored, "copy.json"), TOKENS.spare);
  assert.equal(
    (await readAccountQuota(copy, live, NOW, fetchImpl)).level,
    "ok",
  );
  assert.equal(fetched, 1);
});

test("an alias of the live file configured as an account is never read through the daemon either", async () => {
  const s = seat();
  // Made an alias after the config loaded: the read itself must refuse it.
  const api = new FakeUsage();
  api.next.live = usage(100, 100);
  const config = flipConfig(s, { labels: ["main", "spare", "third"] });
  const alias = join(s.store, "spare-alias.json");
  linkSync(join(s.dir, ".credentials.json"), alias);
  config.ears.scribe!.accounts[1]!.credentialsFile = alias;
  const h = harness(config, { now: NOW, quotaFetch: api.impl });
  try {
    await poll(h, 0);
    assert.deepEqual(flips(h), [
      "would flip scribe to account third; main resets 2026-12-08T03:00Z (read 02:58Z)",
    ]);
    assert.equal(
      api.count("live"),
      1,
      "the live token only for the seat's own read",
    );
    const spare = (
      flipView(h).readings as Array<{ label: string; problem?: string }>
    ).find((r) => r.label === "spare");
    assert.equal(
      spare?.problem,
      "credentials file is the seat's live credentials file",
    );
  } finally {
    h.dispose();
  }
});

test("🌫 #182: a reload seen after the live .claude.json read drops the reading, and asks for a re-read", async () => {
  const ear = (dir: string): AccountFlipEar => ({
    target: "claude-channel",
    accounts: [
      {
        label: "main",
        credentialsFile: "/stored/main.json",
        accountUuid: UUIDS.main,
      },
      {
        label: "spare",
        credentialsFile: "/stored/spare.json",
        accountUuid: UUIDS.spare,
      },
    ],
    accountFlip: {
      enabled: true,
      dryRun: true,
      on: "exhausted",
      swap: SWAP_OFF,
    },
    chatId: CHANNEL,
    claudeConfigDir: dir,
  });
  let now = ear("/seat-a/.claude");
  const posted: string[] = [];
  const rereads: string[] = [];
  const reads: string[] = [];
  const flip = new AccountFlip({
    clock: new FakeClock(NOW),
    config: () => now,
    read: async (file) => {
      reads.push(file);
      return { level: "ok" };
    },
    liveAccount: () => {
      // The config moves to seat B while the seat's login is being read.
      now = ear("/seat-b/.claude");
      return { uuid: UUIDS.main };
    },
    post: async (_ear, _chat, text) => {
      posted.push(text);
    },
    load: () => undefined,
    save: () => {},
    log: () => {},
    reread: (which) => rereads.push(which),
  });
  const origin = flip.origin("seat");
  await flip.afterRead("seat", { level: "exhausted" }, NOW, origin);
  assert.deepEqual(posted, []);
  assert.deepEqual(reads, [], "nothing read for a reading of seat A");
  assert.deepEqual(rereads, ["seat"]);
  // Control: the same reading, taken for seat B as it is now, decides and posts.
  await flip.afterRead(
    "seat",
    { level: "exhausted" },
    NOW,
    flip.origin("seat"),
  );
  assert.equal(posted.length, 1);
});

test("rereadSoon moves the next read up to now; it never sets a second timer", async () => {
  const clock = new FakeClock(NOW);
  const timers = new FakeTimers(clock);
  let reads = 0;
  const alert = new QuotaAlert({
    clock,
    timers,
    ears: () => ["seat"],
    config: () => ({
      enabled: true,
      chatId: CHANNEL,
      claudeConfigDir: "/seat",
    }),
    read: async () => {
      reads += 1;
      return { level: "ok", weeklyPercent: 1 };
    },
    post: async () => {},
    load: () => undefined,
    save: () => {},
    log: () => {},
  });
  alert.start();
  timers.advance(0);
  await alert.settled();
  await flush();
  assert.equal(reads, 1);
  assert.equal(timers.count, 1, "the next poll");
  alert.rereadSoon("seat");
  assert.equal(timers.count, 1, "moved, not added");
  timers.advance(0);
  await alert.settled();
  assert.equal(reads, 2, "read at once");
  alert.shutdown();
});

test("a seat whose .claude.json a swap left unrelabelled is not established, and nothing is said", async () => {
  const posted: string[] = [];
  let trusted = false;
  const one = component({
    post: (text) => posted.push(text),
    liveTrusted: () => trusted,
  });
  const exhausted: QuotaReading = {
    level: "exhausted",
    weeklyPercent: 100,
    weeklyResetsAt: RESET,
  };
  await one.flip.afterRead("seat", exhausted, NOW);
  assert.equal(posted.length, 0);
  const view = one.flip.view("seat") as { inUse: unknown; reason: string };
  assert.equal(view.inUse, null);
  assert.match(view.reason, /has not relabelled since an account swap/u);
  // A throwing reader is untrusted too.
  const throwing = component({
    post: (text: string) => {
      posted.push(text);
    },
    liveTrusted: (): boolean => {
      throw new Error("state gone");
    },
  });
  await throwing.flip.afterRead("seat", exhausted, NOW);
  assert.equal(posted.length, 0);
  // Relabelled: read as before.
  trusted = true;
  await one.flip.afterRead("seat", exhausted, NOW + 60_000);
  assert.equal(posted.length, 1);
  assert.match(posted[0] ?? "", /^would flip seat to account spare/u);
});
