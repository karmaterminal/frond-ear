// A config key the loader doesn't read is refused, never ignored (frond-ear#154). 🍃's repro on
// #137: `canticle.wakeClasses`, which is derived from `canticle.wakeKeys` and not a setting,
// loaded cleanly and did nothing, so `alarm` + `advisory` silently came out `alarm` only.
// Every object in the config takes a fixed set of keys; any other fails load with its path
// and, where there is one, the setting it was likely meant to be.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfigFile, parseConfig } from "../src/config.ts";
import { BOT, CHANNEL, PRINCIPAL, ROOM } from "./helpers.ts";

const KEY = "0123456789abcdef";
const OTHER_KEY = "fedcba9876543210";

type Json = Record<string, any>;

function base(): Json {
  return {
    botUserId: BOT,
    principals: [PRINCIPAL],
    ears: {
      scribe: {
        target: "claude-channel",
        channels: { [CHANNEL]: { mode: "mentions" }, [ROOM]: "room" },
      },
    },
  };
}

/** `base()` with canticle on and one ear's delivery, the shape 🍃's repro had. */
function withCanticle(): Json {
  const config = base();
  config.canticle = {
    enabled: true,
    source: "host-daemon",
    wakeKeys: [KEY],
    delivery: { scribe: { mode: "immediate" } },
  };
  return config;
}

/** `load` throws, and the error's message (not its `Name: message` string) matches. */
function throwsMessage(load: () => unknown, pattern: RegExp, what: string) {
  assert.throws(
    load,
    (error: unknown) => {
      assert.ok(error instanceof Error, what);
      assert.match(error.message, pattern, what);
      return true;
    },
    what,
  );
}

function refuses(config: Json, pattern: RegExp): void {
  throwsMessage(() => parseConfig(config), pattern, JSON.stringify(config));
}

test("config: canticle.wakeClasses is refused, naming its path and where wake classes are set (#154, 🍃's repro on #137)", () => {
  const config = withCanticle();
  // What the reader meant: this key may wake for advisory as well as alarm.
  config.canticle.wakeClasses = { [KEY]: ["advisory", "alarm"] };
  refuses(
    config,
    /^canticle\.wakeClasses: unknown key, not a setting; did you mean canticle\.wakeKeys\[\]\.classes/u,
  );
  // Near spellings of it, and the same key written on an ear or at the top, are pointed there too.
  for (const [where, mutate, path] of [
    [
      "case",
      (c: Json) => (c.canticle.wakeclasses = {}),
      "canticle\\.wakeclasses",
    ],
    [
      "singular",
      (c: Json) => (c.canticle.wakeClass = {}),
      "canticle\\.wakeClass",
    ],
    [
      "on an ear",
      (c: Json) => (c.ears.scribe.wakeClasses = {}),
      "ears\\.scribe\\.wakeClasses",
    ],
    ["at the top", (c: Json) => (c.wakeClasses = {}), "wakeClasses"],
  ] as const) {
    const near = withCanticle();
    mutate(near);
    throwsMessage(
      () => parseConfig(near),
      new RegExp(
        `^${path}: unknown key, not a setting; did you mean canticle\\.wakeKeys\\[\\]\\.classes\\?`,
        "u",
      ),
      where,
    );
  }
  // The setting it names is the one that works.
  const fixed = withCanticle();
  fixed.canticle.wakeKeys = [{ key: KEY, classes: ["advisory", "alarm"] }];
  assert.deepEqual(parseConfig(fixed).canticle?.wakeClasses, {
    [KEY]: ["advisory", "alarm"],
  });
});

test("config: an unknown top-level key is refused before anything else is checked", () => {
  refuses(
    { ...base(), _comment: "ear for the scribe seat" },
    /^_comment: unknown key, not a setting \(the config takes botUserId, principals, /u,
  );
  // A misspelt key is named as such, not as the setting it left unset.
  const typo: Json = base();
  typo.botUserID = typo.botUserId;
  delete typo.botUserId;
  refuses(
    typo,
    /^botUserID: unknown key, not a setting; did you mean botUserId\?/u,
  );
  // A setting one level too high is pointed at where it lives.
  refuses(
    { ...base(), quietWindowMs: 8_000 },
    /^quietWindowMs: unknown key, not a setting; did you mean defaults\.quietWindowMs\?/u,
  );
  refuses(
    { ...base(), wakeKeys: [KEY] },
    /^wakeKeys: unknown key, not a setting; did you mean canticle\.wakeKeys\?/u,
  );
  refuses(
    { ...base(), channels: {} },
    /^channels: unknown key, not a setting; did you mean ears\.<ear>\.channels\?/u,
  );
  // What the loader derives is not a setting either.
  refuses(
    { ...base(), mentionMatchers: ["scribe"] },
    /^mentionMatchers: unknown key, not a setting; did you mean mentionPatterns/u,
  );
  refuses(
    { ...base(), dmEar: "scribe" },
    /^dmEar: unknown key, not a setting; did you mean ears\.<ear>\.dms/u,
  );
});

test("config: an unknown key is refused at every depth, with its path and the nearest real key", () => {
  const cases: [string, (config: Json) => void, RegExp][] = [
    [
      "an ear",
      (c) => (c.ears.scribe.channel = {}),
      /^ears\.scribe\.channel: unknown key, not a setting; did you mean ears\.scribe\.channels\? \(ears\.scribe takes target, channels, /u,
    ],
    [
      "an ear's per-ear setting kept in another section",
      (c) => (c.ears.scribe.delivery = { mode: "digest" }),
      /^ears\.scribe\.delivery: unknown key, not a setting; did you mean canticle\.delivery\.scribe\?/u,
    ],
    [
      // Spelling alone would say dmMode, a different setting that would then load.
      "a channel's mode, written on the ear",
      (c) => (c.ears.scribe.mode = "room"),
      /^ears\.scribe\.mode: unknown key, not a setting; did you mean ears\.scribe\.channels\.<id>\.mode\?/u,
    ],
    [
      "an ear's tune, written on the ear",
      (c) => (c.ears.scribe.tune = ["*:ops.fleet"]),
      /^ears\.scribe\.tune: unknown key, not a setting; did you mean canticle\.tune\.scribe\?/u,
    ],
    [
      "an ear's GitHub repos, written on the ear",
      (c) => (c.ears.scribe.repos = ["owner/name"]),
      /^ears\.scribe\.repos: unknown key, not a setting; did you mean github\.repos\.scribe\?/u,
    ],
    [
      "wake keys, written on an ear",
      (c) => (c.ears.scribe.wakeKeys = [KEY]),
      /^ears\.scribe\.wakeKeys: unknown key, not a setting; did you mean canticle\.wakeKeys\?/u,
    ],
    [
      "a channel",
      (c) => (c.ears.scribe.channels[CHANNEL].quietWindow = 8_000),
      new RegExp(
        `^ears\\.scribe\\.channels\\.${CHANNEL}\\.quietWindow: unknown key, not a setting; did you mean ears\\.scribe\\.channels\\.${CHANNEL}\\.quietWindowMs\\?`,
        "u",
      ),
    ],
    [
      "an ear's compaction",
      (c) => (c.ears.scribe.compaction = { enabled: false, pane: "%1" }),
      /^ears\.scribe\.compaction\.pane: unknown key, not a setting \(ears\.scribe\.compaction takes enabled, tmuxTarget, tmuxSocket, autoCompactWindowTokens\)/u,
    ],
    [
      "an ear's quota alert",
      (c) => (c.ears.scribe.quotaAlert = { enabled: false, chat: CHANNEL }),
      /^ears\.scribe\.quotaAlert\.chat: unknown key, not a setting; did you mean ears\.scribe\.quotaAlert\.chatId\?/u,
    ],
    [
      "an ear's stored account",
      (c) =>
        (c.ears.scribe.accounts = [
          { label: "main", credentialsFile: "/stored/main.json", labe: "x" },
        ]),
      /^ears\.scribe\.accounts\[0\]\.labe: unknown key, not a setting; did you mean ears\.scribe\.accounts\[0\]\.label\?/u,
    ],
    [
      "an ear's account flip",
      (c) => (c.ears.scribe.accountFlip = { dryrun: true }),
      /^ears\.scribe\.accountFlip\.dryrun: unknown key, not a setting; did you mean ears\.scribe\.accountFlip\.dryRun\?/u,
    ],
    [
      "an ear's account swap",
      (c) => (c.ears.scribe.accountFlip = { swap: { resume: 60_000 } }),
      /^ears\.scribe\.accountFlip\.swap\.resume: unknown key, not a setting; did you mean ears\.scribe\.accountFlip\.swap\.resumeMs\?/u,
    ],
    [
      "defaults",
      (c) => (c.defaults = { quietWindow: 8_000 }),
      /^defaults\.quietWindow: unknown key, not a setting; did you mean defaults\.quietWindowMs\?/u,
    ],
    [
      "botLoop",
      (c) => (c.botLoop = { maxEvent: 5 }),
      /^botLoop\.maxEvent: unknown key, not a setting; did you mean botLoop\.maxEvents\?/u,
    ],
    [
      "ambientWake",
      (c) => (c.ambientWake = { cooldown: 5 }),
      /^ambientWake\.cooldown: unknown key, not a setting; did you mean ambientWake\.cooldownMs\?/u,
    ],
    [
      "limits",
      (c) => (c.limits = { catchupMessages: 10 }),
      /^limits\.catchupMessages: unknown key, not a setting; did you mean limits\.catchUpMessages\?/u,
    ],
    [
      "canticle",
      (c) => (c.canticle.wakekeys = [OTHER_KEY]),
      /^canticle\.wakekeys: unknown key, not a setting; did you mean canticle\.wakeKeys\?/u,
    ],
    [
      "a canticle wakeKeys entry",
      (c) => c.canticle.wakeKeys.push({ key: OTHER_KEY, class: ["advisory"] }),
      /^canticle\.wakeKeys\[1\]\.class: unknown key, not a setting; did you mean canticle\.wakeKeys\[1\]\.classes\?/u,
    ],
    [
      "an ear's canticle delivery",
      (c) => (c.canticle.delivery.scribe.debounce = 5_000),
      /^canticle\.delivery\.scribe\.debounce: unknown key, not a setting; did you mean canticle\.delivery\.scribe\.debounceMs\?/u,
    ],
    [
      "a canticle autoTune rule",
      (c) =>
        (c.canticle.autoTune = [
          { match: "*:emergency", ears: ["scribe"], mode: "off", ear: "x" },
        ]),
      /^canticle\.autoTune\[0\]\.ear: unknown key, not a setting; did you mean canticle\.autoTune\[0\]\.ears\?/u,
    ],
    [
      "a standing wake",
      (c) => {
        c.canticle.allowStandingWake = true;
        c.canticle.autoTune = [
          {
            match: "*:emergency",
            ears: ["scribe"],
            mode: "immediate",
            wake: { collapseMs: 60_000 },
          },
        ];
      },
      /^canticle\.autoTune\[0\]\.wake\.collapseMs: unknown key, not a setting; did you mean canticle\.autoTune\[0\]\.wake\.collapseSeconds\?/u,
    ],
    [
      "canticle exposure",
      (c) => (c.canticle.exposure = { maxAge: 1 }),
      /^canticle\.exposure\.maxAge: unknown key, not a setting; did you mean canticle\.exposure\.maxAgeMs\?/u,
    ],
    [
      "canticle coverage",
      (c) => (c.canticle.coverage = { enabled: true, signal: true }),
      /^canticle\.coverage\.signal: unknown key, not a setting; did you mean canticle\.coverage\.signals\?/u,
    ],
    [
      "github",
      (c) => (c.github = { enabled: false, pollMs: 120_000 }),
      /^github\.pollMs: unknown key, not a setting; did you mean github\.pollSeconds\?/u,
    ],
  ];
  for (const [where, mutate, pattern] of cases) {
    const config = withCanticle();
    mutate(config);
    throwsMessage(() => parseConfig(config), pattern, where);
  }
});

test("config: labels are keyed by Discord user ID; any other key labels nobody and is refused", () => {
  const config = base();
  config.labels = { [PRINCIPAL]: "figs", "figs-label-key": "figs" };
  refuses(config, /^labels keys must be Discord user IDs/u);
  assert.throws(
    () => parseConfig(config),
    (error: unknown) =>
      error instanceof Error && !error.message.includes("figs-label-key"),
    "the key is not echoed: one that isn't an ID may be a mangled one",
  );
  // A malformed principal is still named first, as before labels were checked.
  const mention = `<@${PRINCIPAL}>`;
  refuses(
    { ...base(), principals: [mention], labels: { [mention]: "figs" } },
    /^principals entries must be Discord snowflake IDs/u,
  );
});

test("config: a section that takes keys must be an object, not left out silently", () => {
  for (const section of ["defaults", "botLoop", "ambientWake", "limits"]) {
    for (const value of [[], "x", null, 5]) {
      refuses(
        { ...base(), [section]: value },
        new RegExp(`^${section} must be an object`, "u"),
      );
    }
  }
});

test("config: a key that is not a plain name is quoted in the path, never written raw", () => {
  refuses(
    { ...base(), "bad\nkey": 1 },
    /^\["bad\\nkey"\]: unknown key, not a setting/u,
  );
  // What JSON.stringify leaves raw is escaped too: a bidi override, DEL, a C1 control, U+2028.
  refuses(
    { ...base(), "a\u202Eb\u007Fc\u009Bd\u2028e": 1 },
    /^\["a\\u202eb\\u007fc\\u009bd\\u2028e"\]: unknown key/u,
  );
  const config = base();
  config.ears.scribe["x".repeat(200)] = 1;
  assert.throws(
    () => parseConfig(config),
    (error: unknown) =>
      error instanceof Error &&
      error.message.startsWith(`ears.scribe["${"x".repeat(64)}…"]: unknown`),
  );
});

test("config: the refusal is an UnknownConfigKeyError carrying the path and the suggestion", () => {
  const config = withCanticle();
  config.canticle.wakeClasses = {};
  assert.throws(
    () => parseConfig(config),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "UnknownConfigKeyError");
      const fields = error as Error & { path?: string; suggestion?: string };
      assert.equal(fields.path, "canticle.wakeClasses");
      assert.match(
        fields.suggestion ?? "",
        /^canticle\.wakeKeys\[\]\.classes/u,
      );
      return true;
    },
  );
});

test("config: loadConfigFile, which the daemon's start and its live reload call, refuses an unknown key", () => {
  const dir = mkdtempSync(join(tmpdir(), "frond-ear-config-keys-"));
  const path = join(dir, "frond-ear.json");
  const config = withCanticle();
  config.canticle.wakeClasses = { [KEY]: ["advisory", "alarm"] };
  writeFileSync(path, JSON.stringify(config));
  throwsMessage(
    () => loadConfigFile(path),
    /^canticle\.wakeClasses: unknown key/u,
    path,
  );
});

test("config: the shipped example and a config with every setting at every depth still load", () => {
  parseConfig(
    JSON.parse(
      readFileSync(
        new URL("../frond-ear.example.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const every: Json = {
    botUserId: BOT,
    principals: [PRINCIPAL],
    peerAgents: ["300000000000000003"],
    labels: { [PRINCIPAL]: "figs" },
    mentionPatterns: ["\\bscribe\\b"],
    ears: {
      scribe: {
        target: "claude-channel",
        channels: {
          [CHANNEL]: {
            mode: "room",
            quietWindowMs: 8_000,
            maxDelayMs: 60_000,
            historyLimit: 30,
          },
          [ROOM]: "silent",
        },
        dms: true,
        dmMode: "silent",
        attachCanary: false,
        instructions: "Keep replies short.",
        sendFileRoots: ["/srv/scribe/out"],
        compaction: {
          enabled: true,
          tmuxTarget: "scribe:0.0",
          tmuxSocket: "/srv/scribe/tmux.sock",
          autoCompactWindowTokens: 400_000,
        },
        quotaAlert: {
          enabled: true,
          chatId: CHANNEL,
          claudeConfigDir: "/srv/scribe/.claude",
          mentions: { near: [PRINCIPAL], exhausted: [PRINCIPAL] },
          repeatExhaustedMinutes: 30,
          webhookUrlFile: "/srv/scribe/quota-webhook",
          deliver: "session",
        },
        accounts: [
          {
            label: "main",
            credentialsFile: "/srv/stored/main.credentials.json",
            accountUuid: "00000000-0000-4000-8000-000000000001",
          },
          {
            label: "spare",
            credentialsFile: "/srv/stored/spare.credentials.json",
            accountUuid: "00000000-0000-4000-8000-000000000002",
          },
        ],
        accountFlip: {
          enabled: true,
          dryRun: true,
          on: "near",
          swap: {
            enabled: false,
            backupDir: "/srv/stored/backups",
            rezHoldDir: "/srv/scribe/rez.disabled.d",
            rezScript: "/srv/scribe/seat-rez.sh",
            provedVersions: ["2.1.300"],
            resumeMs: 900_000,
            heldPollMs: 60_000,
          },
        },
      },
    },
    defaults: {
      quietWindowMs: 4_000,
      maxDelayMs: 30_000,
      priorityQuietMs: 1_500,
      historyLimit: 20,
    },
    botLoop: { maxEvents: 20, windowMs: 60_000, cooldownMs: 60_000 },
    ambientWake: { maxEvents: 6, windowMs: 60_000, cooldownMs: 300_000 },
    limits: {
      maxMessageChars: 4_000,
      maxNotificationChars: 6_000,
      maxAttachmentBytes: 8_388_608,
      maxSendFileBytes: 10_485_760,
      maxPendingPerEar: 500,
      retentionMs: 1_209_600_000,
      catchUpMessages: 50,
      catchUpChats: 25,
      schedulesPerSession: 48,
      schedulesPerEar: 96,
      maxSnoozes: 5,
      afterTurnGraceMs: 2_000,
    },
    paused: false,
    canticle: {
      enabled: true,
      manifestPath: "/srv/canticle-fleet.json",
      bindHost: "127.0.0.1",
      port: 9999,
      binding: "host",
      tune: { scribe: ["*:ops.fleet"] },
      autoTune: [
        {
          match: "*:emergency",
          ears: ["scribe"],
          mode: "immediate",
          wake: { classes: ["alarm"], collapseSeconds: 60 },
        },
      ],
      allowStandingWake: true,
      source: "host-daemon",
      hostSocket: "/run/user/1000/canticle/daemon.sock",
      wakeKeys: [KEY, { key: OTHER_KEY, classes: ["advisory", "alarm"] }],
      muted: false,
      delivery: {
        scribe: {
          mode: "digest",
          stations: { "station-a": "immediate", [KEY]: "off" },
          windowMs: 60_000,
          debounceMs: 5_000,
          maxAgeMs: 30_000,
          style: "counts",
          maxItems: 5,
          bufferPerStream: 32,
          maxPushesPerHour: 60,
          maxWithdrawnPerHour: 30,
        },
      },
      derivedPublication: false,
      roomPolicy: "observe",
      exposure: { enabled: true, maxAgeMs: 3_600_000, maxRecords: 100 },
      coverage: { enabled: true, signals: true },
    },
    github: {
      enabled: true,
      apiBase: "https://api.github.com",
      pollSeconds: 120,
      maxRequestsPerHour: 120,
      repos: { scribe: ["karmaterminal/frond-ear"] },
    },
  };
  const parsed = parseConfig(every);
  // The derived values, each from the setting its refusal names.
  assert.deepEqual(parsed.canticle?.wakeClasses, {
    [KEY]: ["alarm"],
    [OTHER_KEY]: ["advisory", "alarm"],
  });
  assert.equal(parsed.github?.pollMs, 120_000);
  assert.equal(parsed.dmEar, "scribe");
  assert.equal(parsed.mentionMatchers.length, 1);
  assert.equal(parsed.canticle?.autoTune[0]?.wake?.collapseMs, 60_000);
  // And the loader reads every one of them: a key it takes but never reads would be the same
  // silent no-op as an unknown one.
  const read = new Set<string>();
  parseConfig(recording(every, "", read));
  assert.deepEqual(
    keyPaths(every).filter((path) => !read.has(path)),
    [],
    "keys the loader takes but never reads",
  );
});

/** `value` with each object wrapped to record the paths of the own keys the loader reads. */
function recording(value: unknown, path: string, read: Set<string>): any {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    return value.map((item, i) => recording(item, `${path}[${i}]`, read));
  }
  const at = (key: string) => (path === "" ? key : `${path}.${key}`);
  const copy = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      recording(item, at(key), read),
    ]),
  );
  return new Proxy(copy, {
    get(target, key, receiver) {
      if (typeof key === "string" && Object.hasOwn(target, key)) {
        read.add(at(key));
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

/** Every own key's path in `value`'s objects, as `recording` names them. */
function keyPaths(value: unknown, path = ""): string[] {
  if (typeof value !== "object" || value === null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => keyPaths(item, `${path}[${i}]`));
  }
  return Object.entries(value).flatMap(([key, item]) => {
    const at = path === "" ? key : `${path}.${key}`;
    return [at, ...keyPaths(item, at)];
  });
}
