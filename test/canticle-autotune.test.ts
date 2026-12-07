// Mirari's Wake slice 1 (binary-canticle#119): `canticle.autoTune` rules tune streams by
// pattern, one segment at a time (`*:emergency`, `mirari:wake.*`), deliver them in the
// rule's mode, and push one metadata-only "appeared" note when a matching stream first
// comes on air. A rule's `wake` is a standing wake allowance in config, apart from the
// session's `wake_grant`: binary-canticle#176 decision 1 holds grants to a visit, not a
// habit, and figs hasn't decided whether a standing one may exist, so it is refused
// unless `canticle.allowStandingWake` is true, and collapses to one wake per 60 s at
// least. The rules reload with the config.
import assert from "node:assert/strict";
import test from "node:test";

import type { HearView, GuideSourceView } from "../src/canticle/receptor.ts";
import { tunes } from "../src/canticle/tune.ts";
import {
  ALPHA,
  canticleConfig,
  Host,
  OPS,
  order,
  type R,
  SESSION,
  status,
} from "./canticle-host.ts";
import { harness, type Harness, testConfig } from "./helpers.ts";

/** Pushes that carry records: neither a withdrawn nor an appeared note. */
const records = (client: ReturnType<Harness["attach"]>) =>
  client.connection
    .events()
    .filter(
      (event) =>
        event.meta.kind === "canticle" &&
        event.meta.delivery !== "withdrawn" &&
        event.meta.delivery !== "appeared",
    );

/** The appeared notes the client was sent. */
const appeared = (client: ReturnType<Harness["attach"]>) =>
  client.connection
    .events()
    .filter(
      (event) =>
        event.meta.kind === "canticle" && event.meta.delivery === "appeared",
    );

/** What a test lays over the view delivery reads: a link down, or a rejoin incomplete. */
type ViewOver = Partial<Pick<HearView, "listening" | "joinedLate">>;

/**
 * The host-daemon side on the harness clock, read through the extra patterns the daemon
 * passes (the ear's autoTune rules, as cli.ts wires `canticleViews`). `over.view` is laid
 * over each read, for a state this connectionless rig can't reach (a join in progress).
 */
function rig(canticle: R): {
  h: Harness;
  host: Host;
  over: { view?: ViewOver };
} {
  let host: Host | undefined;
  const over: { view?: ViewOver } = {};
  const h = harness(canticleConfig(undefined, canticle), {
    canticleHear: (_ear: string, extra: readonly string[] = []): HearView => ({
      ...host!.consumer.hearView(
        [...host!.tune, ...extra],
        host!.now,
        host!.listening,
      ),
      ...over.view,
    }),
    canticleGuide: (
      _ear: string,
      extra: readonly string[] = [],
    ): GuideSourceView =>
      host!.consumer.guideView(
        [...host!.tune, ...extra],
        host!.now,
        host!.listening,
      ),
  });
  host = new Host(h.clock);
  host.start();
  return { h, host, over };
}

const EMERGENCY = { match: "*:emergency", ears: ["scribe"], mode: "immediate" };

// --- the glob, one segment at a time ---------------------------------------------------

test("autoTune glob: * matches one whole segment, or within one, and never crosses : or .", () => {
  const yes: Array<[string, string, string]> = [
    ["*:emergency", "cael", "emergency"],
    ["*:emergency", "mirari", "emergency"],
    ["mirari:wake.*", "mirari", "wake.cael"],
    ["mirari:wake.*", "mirari", "wake.frond-gloss"],
    ["mirari:*.state", "mirari", "wake.state"],
    ["dandelion-cult-*:emergency", "dandelion-cult-gloss", "emergency"],
    ["mirari:wake.*.prior", "mirari", "wake.cael.prior"],
    ["*:*", "ops", "fleet"],
    // canticle.tune's own patterns read as they always have.
    ["ops:ops.fleet", "ops", "ops.fleet"],
    ["*:ops.fleet", "alpha", "ops.fleet"],
  ];
  const no: Array<[string, string, string]> = [
    ["*:emergency", "cael", "emergency.drill"],
    ["*:emergency", "cael", "emergencies"],
    ["mirari:wake.*", "mirari", "wake"],
    ["mirari:wake.*", "mirari", "wake.cael.prior"],
    ["mirari:wake.*", "mirari2", "wake.cael"],
    ["mirari:wake.*", "other", "wake.cael"],
    // `*` stays inside its segment: it can't reach over `:` into the stream ...
    ["m*:cael", "mirari", "wake.cael"],
    ["mirari*:cael", "mirari", "wake.cael"],
    // ... nor over `.` into the next segment.
    ["mirari:w*", "mirari", "wake.cael"],
    ["mirari:*", "mirari", "wake.cael"],
    ["*:*", "ops", "ops.fleet"],
    ["dandelion-cult-*:emergency", "dandelion-other", "emergency"],
    ["ops:ops.fleet", "ops", "ops.deploy"],
  ];
  for (const [pattern, station, stream] of yes) {
    assert.equal(
      tunes([pattern], station, stream),
      true,
      `${pattern} takes in ${station}:${stream}`,
    );
  }
  for (const [pattern, station, stream] of no) {
    assert.equal(
      tunes([pattern], station, stream),
      false,
      `${pattern} leaves ${station}:${stream} alone`,
    );
  }
});

// --- the config schema -----------------------------------------------------------------

const withRules = (autoTune: unknown, more: R = {}) =>
  canticleConfig(undefined, { autoTune, ...more });

test("autoTune config: a rule parses with its ears and mode; an ear named only by a rule gets an off delivery entry", () => {
  const config = withRules([
    EMERGENCY,
    { match: "mirari:wake.*", ears: ["scribe"], mode: "digest" },
  ]);
  assert.deepEqual(config.canticle!.autoTune, [
    { match: "*:emergency", ears: ["scribe"], mode: "immediate" },
    { match: "mirari:wake.*", ears: ["scribe"], mode: "digest" },
  ]);
  assert.equal(config.canticle!.allowStandingWake, false, "off by default");
  assert.equal(config.canticle!.delivery.scribe!.mode, "off");
  assert.deepEqual(withRules(undefined).canticle!.autoTune, []);
});

test("autoTune config: bad patterns are refused (a dot in the station, empty segments, globstars, too many segments)", () => {
  const refused: Array<[string, RegExp]> = [
    ["dandelion.cult-*:emergency", /station.*no dots/u],
    ["mirari:wake.", /empty segment/u],
    ["mirari:.wake", /empty segment/u],
    ["mirari:wake..cael", /empty segment/u],
    [":emergency", /empty segment/u],
    ["mirari:", /empty segment/u],
    ["emergency", /station:stream/u],
    ["a:b:c", /station:stream/u],
    ["mirari:**", /\*\*/u],
    ["Mirari:wake", /lowercase/u],
    ["mirari:wake_cael", /lowercase/u],
    ["mirari:a.b.c.d.e", /4 segments/u],
    ["9ops:fleet", /start with a letter/u],
  ];
  for (const [match, reason] of refused) {
    assert.throws(
      () => withRules([{ match, ears: ["scribe"], mode: "immediate" }]),
      (error: Error) =>
        /canticle\.autoTune\[0\]\.match/u.test(error.message) &&
        reason.test(error.message),
      `${match} is refused (${reason})`,
    );
  }
});

test("autoTune config: unknown ears, bad modes, extra fields and the embedded source are refused", () => {
  assert.throws(
    () => withRules([{ ...EMERGENCY, ears: ["nobody"] }]),
    /canticle\.autoTune\[0\]\.ears: no such ear "nobody"/u,
  );
  assert.throws(
    () => withRules([{ ...EMERGENCY, ears: [] }]),
    /canticle\.autoTune\[0\]\.ears/u,
  );
  assert.throws(
    () => withRules([{ ...EMERGENCY, mode: "loud" }]),
    /canticle\.autoTune\[0\]\.mode must be off, digest or immediate/u,
  );
  assert.throws(
    () => withRules([{ match: "*:emergency", ears: ["scribe"] }]),
    /canticle\.autoTune\[0\]\.mode/u,
  );
  assert.throws(
    () => withRules([{ ...EMERGENCY, signers: ["x"] }]),
    /canticle\.autoTune\[0\]\.signers: unknown key/u,
  );
  assert.throws(() => withRules(EMERGENCY), /canticle\.autoTune must be/u);
  assert.throws(
    () =>
      testConfig({
        canticle: {
          enabled: true,
          manifestPath: "/nonexistent/fleet.json",
          autoTune: [EMERGENCY],
        },
      }),
    /canticle\.autoTune needs canticle\.source host-daemon/u,
  );
});

// --- the standing wake allowance -------------------------------------------------------

const STANDING = {
  match: "mirari:wake.*",
  ears: ["scribe"],
  mode: "immediate",
  wake: { classes: ["ambient"], collapseSeconds: 60 },
};

test("standing wake: refused unless canticle.allowStandingWake is true; collapseSeconds is at least 60", () => {
  assert.throws(
    () => withRules([STANDING]),
    /canticle\.autoTune\[0\]\.wake needs canticle\.allowStandingWake: true.*binary-canticle#176/u,
  );
  assert.throws(
    () => withRules([STANDING], { allowStandingWake: false }),
    /allowStandingWake/u,
  );
  assert.throws(
    () => withRules([STANDING], { allowStandingWake: "yes" }),
    /canticle\.allowStandingWake must be true or false/u,
  );
  assert.throws(
    () =>
      withRules(
        [{ ...STANDING, wake: { classes: ["ambient"], collapseSeconds: 30 } }],
        { allowStandingWake: true },
      ),
    /canticle\.autoTune\[0\]\.wake\.collapseSeconds must be an integer >= 60/u,
  );
  assert.throws(
    () =>
      withRules([{ ...STANDING, wake: { classes: ["ambient"] } }], {
        allowStandingWake: true,
      }),
    /collapseSeconds/u,
  );
  assert.throws(
    () =>
      withRules(
        [{ ...STANDING, wake: { classes: ["loud"], collapseSeconds: 60 } }],
        { allowStandingWake: true },
      ),
    /unknown class "loud"/u,
  );
  assert.throws(
    () =>
      withRules([{ ...STANDING, mode: "off" }], { allowStandingWake: true }),
    /wake needs a mode that pushes/u,
  );
  const on = withRules([STANDING], { allowStandingWake: true }).canticle!;
  assert.equal(on.allowStandingWake, true);
  assert.deepEqual(on.autoTune[0]!.wake, {
    classes: ["ambient"],
    collapseMs: 60_000,
  });
  const bare = withRules([{ ...STANDING, wake: { collapseSeconds: 90 } }], {
    allowStandingWake: true,
  }).canticle!;
  assert.deepEqual(
    bare.autoTune[0]!.wake,
    { classes: ["alarm"], collapseMs: 90_000 },
    "a wake that names no classes is alarm only, as a bare wakeKeys key",
  );
});

test("standing wake: off, an ambient on an auto-tuned stream is withheld like any other; on, it wakes, and further wakes collapse to one per 60 s", async () => {
  // Without a wake on the rule, the bare key wakes for alarm only (#176 decision 1).
  {
    const { h, host } = rig({
      wakeKeys: [OPS],
      autoTune: [{ ...STANDING, wake: undefined }],
    });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, {
        station: "mirari",
        stream: "wake.cael",
        class: "ambient",
      });
      h.timers.advance(10_000);
      assert.equal(records(shim).length, 0, "no wake without the allowance");
      assert.equal(status(h).counts["wake_withheld:ambient"], 1);
    } finally {
      h.dispose();
    }
  }
  const { h, host } = rig({
    wakeKeys: [OPS],
    allowStandingWake: true,
    autoTune: [STANDING],
    // Fresh enough for immediate through the window (past maxAgeMs, what waits goes in
    // the next digest report, marked late, as any record too old for immediate does).
    delivery: { scribe: { mode: "off", maxAgeMs: 120_000 } },
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "mirari", stream: "wake.cael", class: "ambient" });
    h.timers.advance(6_000);
    assert.equal(records(shim).length, 1, "the standing allowance wakes");
    assert.deepEqual(order(records(shim)[0]!.content), ["mirari:wake.cael/1"]);
    const first = h.clock.now();
    host.sing(2, { station: "mirari", stream: "wake.cael", class: "ambient" });
    host.sing(3, { station: "mirari", stream: "wake.gloss", class: "ambient" });
    h.timers.advance(30_000);
    assert.equal(records(shim).length, 1, "collapsed: no second wake in 60 s");
    assert.equal(status(h).waiting, 2, "they wait for the window");
    h.timers.advance(first + 60_000 - h.clock.now() - 1_000);
    assert.equal(records(shim).length, 1, "still inside the 60 s");
    h.timers.advance(2_000);
    assert.equal(records(shim).length, 2, "one wake carries both");
    assert.deepEqual(order(records(shim)[1]!.content), [
      "mirari:wake.cael/2",
      "mirari:wake.gloss/3",
    ]);
    // A class the allowance doesn't name is still withheld.
    host.sing(4, { station: "mirari", stream: "wake.cael", class: "advisory" });
    h.timers.advance(70_000);
    assert.equal(records(shim).length, 2);
    assert.equal(status(h).counts["wake_withheld:advisory"], 1);
  } finally {
    h.dispose();
  }
});

test("standing wake: never widens canticle.wakeKeys, nor reaches a stream the rule doesn't match", () => {
  const { h, host } = rig({
    wakeKeys: [ALPHA],
    allowStandingWake: true,
    autoTune: [STANDING],
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    // mirari sings with OPS's key, which isn't on wakeKeys here.
    host.sing(1, { station: "mirari", stream: "wake.cael", class: "ambient" });
    host.sing(2, { station: "alpha", stream: "wake.cael", class: "ambient" });
    h.timers.advance(70_000);
    assert.equal(records(shim).length, 0);
    assert.equal(status(h).counts.not_allowlisted, 1);
  } finally {
    h.dispose();
  }
});

// --- tuning by rule --------------------------------------------------------------------

test("autoTune: a rule tunes a matching stream in its mode and leaves the rest alone", async () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "emergency", text: "the river is rising" });
    host.sing(2, { stream: "chatter", text: "nobody tunes this" });
    host.sing(3, { stream: "emergency.drill", text: "nor this" });
    const heard = (await h.call(shim, "hear", {})).text;
    assert.match(heard, /> the river is rising/u);
    assert.doesNotMatch(heard, /nobody tunes this/u);
    assert.doesNotMatch(heard, /nor this/u);
    h.timers.advance(6_000);
    assert.equal(records(shim).length, 1, "pushed in the rule's mode");
    assert.deepEqual(order(records(shim)[0]!.content), ["ops:emergency/1"]);
    const guide = JSON.parse(
      (await h.call(shim, "canticle_guide", {})).text,
    ) as {
      rows: Array<{ station: string; stream: string; delivery: string }>;
    };
    assert.deepEqual(
      guide.rows.map((row) => `${row.station}:${row.stream}:${row.delivery}`),
      ["ops:emergency:immediate"],
    );
    // An explicit station entry is never widened by a pattern.
    h.daemon.reloadConfig(
      canticleConfig(
        { mode: "off", stations: { ops: "off" } },
        { autoTune: [EMERGENCY] },
      ),
    );
    host.sing(4, { stream: "emergency", text: "ops is off here" });
    h.timers.advance(10_000);
    assert.equal(records(shim).length, 1);
  } finally {
    h.dispose();
  }
});

/** `ops:emergency` off, then every other station's `emergency` immediate: first match decides. */
const OPS_OFF_FIRST = [
  { match: "ops:emergency", ears: ["scribe"], mode: "off" },
  EMERGENCY,
];

test("autoTune: the first matching rule decides, whatever its mode; a later rule never overrides an earlier off", async () => {
  const { h, host } = rig({ autoTune: OPS_OFF_FIRST });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "emergency", text: "ops says hear only" });
    host.sing(2, { station: "alpha", stream: "emergency", text: "alpha" });
    h.timers.advance(10_000);
    const heard = (await h.call(shim, "hear", {})).text;
    assert.match(heard, /> ops says hear only/u, "the off rule still tunes");
    assert.deepEqual(
      records(shim).flatMap((push) => order(push.content)),
      ["alpha:emergency/2"],
      "ops:emergency is decided by its first (off) rule: nothing pushed",
    );
    const guide = JSON.parse(
      (await h.call(shim, "canticle_guide", {})).text,
    ) as {
      rows: Array<{ station: string; stream: string; delivery: string }>;
    };
    assert.deepEqual(
      guide.rows
        .map((row) => `${row.station}:${row.stream}:${row.delivery}`)
        .sort(),
      ["alpha:emergency:immediate", "ops:emergency:off"],
    );
  } finally {
    h.dispose();
  }
  // The same two rules the other way round: the pushing rule is first, and decides both.
  {
    const { h, host } = rig({ autoTune: [...OPS_OFF_FIRST].reverse() });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, { stream: "emergency" });
      host.sing(2, { station: "alpha", stream: "emergency" });
      h.timers.advance(10_000);
      assert.deepEqual(
        records(shim)
          .flatMap((push) => order(push.content))
          .sort(),
        ["alpha:emergency/2", "ops:emergency/1"],
      );
    } finally {
      h.dispose();
    }
  }
});

test("autoTune: a stream the ear names in canticle.tune keeps the ear's own mode; no rule lowers or widens it, nor announces it", async () => {
  // The rig's canticle.tune is TUNE: `*:ops.fleet` and `*:ops.deploy`.
  {
    const { h, host } = rig({
      autoTune: [
        { match: "ops:ops.fleet", ears: ["scribe"], mode: "off" },
        { match: "*:ops.*", ears: ["scribe"], mode: "immediate" },
      ],
      delivery: { scribe: { mode: "immediate" } },
    });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, { stream: "ops.fleet" });
      host.sing(2, { stream: "ops.deploy" });
      h.timers.advance(10_000);
      assert.deepEqual(
        records(shim)
          .flatMap((push) => order(push.content))
          .sort(),
        ["ops:ops.deploy/2", "ops:ops.fleet/1"],
        "an off rule matching first doesn't lower a tuned stream",
      );
      assert.equal(appeared(shim).length, 0, "a tuned stream is never news");
      const guide = JSON.parse(
        (await h.call(shim, "canticle_guide", {})).text,
      ) as {
        rows: Array<{ station: string; stream: string; delivery: string }>;
      };
      assert.deepEqual(
        guide.rows
          .map((row) => `${row.station}:${row.stream}:${row.delivery}`)
          .sort(),
        ["ops:ops.deploy:immediate", "ops:ops.fleet:immediate"],
      );
    } finally {
      h.dispose();
    }
  }
  // Nor does a pushing rule widen it: the ear's `off` stands for its own tuned streams.
  {
    const { h, host } = rig({
      autoTune: [{ match: "*:ops.*", ears: ["scribe"], mode: "immediate" }],
      delivery: { scribe: { mode: "off" } },
    });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, { stream: "ops.deploy" });
      host.sing(2, { stream: "ops.other" });
      h.timers.advance(10_000);
      assert.deepEqual(
        records(shim).flatMap((push) => order(push.content)),
        ["ops:ops.other/2"],
        "only the auto-tuned stream goes in the rule's mode",
      );
      assert.equal(appeared(shim).length, 1);
      assert.match(appeared(shim)[0]!.content, /ops:ops\.other /u);
      assert.doesNotMatch(appeared(shim)[0]!.content, /ops:ops\.deploy/u);
    } finally {
      h.dispose();
    }
  }
});

test("autoTune: the same off-first stream not in canticle.tune is hear-only: no push, no appeared note, whatever the ear's mode", async () => {
  const { h, host } = rig({
    autoTune: [
      { match: "ops:quiet", ears: ["scribe"], mode: "off" },
      { match: "*:quiet", ears: ["scribe"], mode: "immediate" },
    ],
    delivery: { scribe: { mode: "immediate" } },
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "quiet", text: "ops quiet: hear only" });
    h.timers.advance(10_000);
    assert.match((await h.call(shim, "hear", {})).text, /> ops quiet/u);
    assert.equal(records(shim).length, 0);
    assert.equal(appeared(shim).length, 0);
  } finally {
    h.dispose();
  }
});

// --- the appeared note -----------------------------------------------------------------

test("appeared: the first matching rule decides; a stream an earlier off rule takes in is never announced", () => {
  const { h, host } = rig({ autoTune: OPS_OFF_FIRST });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "emergency" });
    host.sing(2, { station: "alpha", stream: "emergency" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 1);
    const note = appeared(shim)[0]!;
    assert.equal(note.meta.count, "1", "only alpha:emergency is news");
    assert.match(note.content, /\[canticle:appeared\] alpha:emergency /u);
    assert.doesNotMatch(note.content, /ops:emergency/u);
  } finally {
    h.dispose();
  }
});

test("appeared: notes and record pushes share maxPushesPerHour, whichever goes first", () => {
  // A note spends the hour's one push: a second stream's note and the digest report wait.
  {
    const { h, host } = rig({
      autoTune: [{ ...EMERGENCY, mode: "digest" }],
      delivery: { scribe: { mode: "off", maxPushesPerHour: 1 } },
    });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, { stream: "emergency", ttlMs: 3_600_000 });
      h.timers.advance(10_000);
      assert.equal(appeared(shim).length, 1, "the first note goes");
      assert.equal(status(h).pushesLastHour, 1, "and spends a push");
      host.sing(2, {
        station: "alpha",
        stream: "emergency",
        ttlMs: 3_600_000,
      });
      h.timers.advance(120_000);
      assert.equal(appeared(shim).length, 1, "the second note waits");
      assert.equal(records(shim).length, 0, "the report waits");
      assert.equal(status(h).autoTune!.appeared.held, "push_budget");
      assert.equal(status(h).pushesLastHour, 1);
    } finally {
      h.dispose();
    }
  }
  // A record push spends it: the note for its stream waits.
  {
    const { h, host } = rig({
      autoTune: [EMERGENCY],
      delivery: { scribe: { mode: "off", maxPushesPerHour: 1 } },
    });
    try {
      const shim = h.attach("scribe", { sessionId: SESSION });
      h.timers.advance(1_000);
      host.sing(1, { station: "alpha", stream: "emergency" });
      h.timers.advance(10_000);
      assert.equal(records(shim).length, 1);
      assert.equal(appeared(shim).length, 0, "no push left for the note");
      assert.equal(status(h).autoTune!.appeared.held, "push_budget");
      host.sing(2, { stream: "emergency" });
      h.timers.advance(60_000);
      assert.equal(records(shim).length + appeared(shim).length, 1);
    } finally {
      h.dispose();
    }
  }
});

test("appeared: a revert gives back the record push it reverts, never a note's spend", () => {
  const { h, host } = rig({
    autoTune: [EMERGENCY],
    delivery: { scribe: { mode: "off", maxPushesPerHour: 2 } },
  });
  try {
    const first = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 600_000 });
    h.timers.advance(10_000);
    assert.equal(records(first).length, 1, "pushed, never confirmed");
    assert.equal(appeared(first).length, 1);
    assert.equal(status(h).pushesLastHour, 2);
    first.close(); // the unconfirmed record push is reverted
    const again = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(10_000);
    assert.equal(records(again).length, 1, "the reverted record goes again");
    assert.equal(status(h).pushesLastHour, 2, "the note's push stays spent");
    host.sing(2, { stream: "emergency" });
    h.timers.advance(60_000);
    assert.equal(records(again).length + appeared(again).length, 1);
  } finally {
    h.dispose();
  }
});

test("appeared: a stream no record of which could be pushed (relayed, wake-derived, a class that may not wake) is never announced", () => {
  const { h, host } = rig({
    autoTune: [{ match: "*:*", ears: ["scribe"], mode: "immediate" }],
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "relayed", hop: 1 });
    host.sing(2, { stream: "derived", flags: { wake_derived: true } });
    host.sing(3, { stream: "ambient", class: "ambient" });
    host.sing(4, { stream: "ok" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 1);
    const note = appeared(shim)[0]!;
    assert.equal(note.meta.count, "1", "only the stream a push could carry");
    assert.match(note.content, /\[canticle:appeared\] ops:ok /u);
    for (const stream of ["relayed", "derived", "ambient"]) {
      assert.doesNotMatch(note.content, new RegExp(`ops:${stream}`, "u"));
    }
    const { counts } = status(h);
    assert.equal(counts.appeared_relayed, 1);
    assert.equal(counts.appeared_wake_derived, 1);
    assert.equal(counts["appeared_wake_withheld:ambient"], 1);
  } finally {
    h.dispose();
  }
});

test("appeared: one metadata-only note per new matching stream, coalesced, never for a stream already on air when the rule came", async () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    host.sing(1, { stream: "emergency", text: "already on air" });
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(2, { stream: "emergency", text: "same stream again" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 0, "on air before: no appeared note");
    host.sing(3, { station: "alpha", stream: "emergency", text: "secret" });
    h.timers.advance(1_000);
    assert.equal(appeared(shim).length, 0, "coalesced over debounceMs");
    h.timers.advance(5_000);
    assert.equal(appeared(shim).length, 1);
    const note = appeared(shim)[0]!;
    assert.equal(note.batchId, null, "nothing to ack");
    assert.equal(note.meta.count, "1");
    assert.match(
      note.content,
      /^\[canticle:appeared\] alpha:emergency rule=\*:emergency mode=immediate classes=advisory items=1 first=\S+ key=0a1b2c3d4e5f6071$/mu,
    );
    assert.doesNotMatch(note.content, /secret/u, "metadata only");
    host.sing(4, { station: "alpha", stream: "emergency" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 1, "once per stream");
    assert.equal(status(h).autoTune!.appeared.notes, 1);
  } finally {
    h.dispose();
  }
});

test("appeared: a stream that goes off air before its note is due is passed over (appeared_expired); one still on air is announced", () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 2_000 });
    host.sing(2, { stream: "emergency", ttlMs: 600_000 });
    h.timers.advance(1_000);
    assert.equal(status(h).autoTune!.appeared.pending, 2, "both found");
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 1);
    const note = appeared(shim)[0]!;
    assert.equal(note.meta.count, "1", "only the stream still on air");
    assert.match(note.content, /\[canticle:appeared\] ops:emergency /u);
    assert.doesNotMatch(note.content, /alpha:emergency/u);
    assert.equal(status(h).counts.appeared_expired, 1);
  } finally {
    h.dispose();
  }
});

test("appeared: a pending note holds while the host is blind (view_incomplete), and goes once a complete view shows its stream on air", () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 600_000 });
    h.timers.advance(1_000);
    assert.equal(status(h).autoTune!.appeared.pending, 1, "found");
    host.health(["no_datagrams"]); // blind
    h.timers.advance(20_000);
    assert.equal(appeared(shim).length, 0, "no note while blind");
    assert.equal(status(h).autoTune!.appeared.held, "view_incomplete");
    assert.equal(status(h).autoTune!.appeared.pending, 1, "held, not dropped");
    host.health([]); // seeing again
    h.timers.advance(2_000);
    assert.equal(appeared(shim).length, 1, "on air at a complete pass: sent");
    assert.match(
      appeared(shim)[0]!.content,
      /\[canticle:appeared\] alpha:emergency /u,
    );
  } finally {
    h.dispose();
  }
});

test("appeared: held is read afresh each pass: view_incomplete only while the view is, debounce while a found stream waits its debounceMs, cleared once sent", () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 600_000 });
    h.timers.advance(1_000); // found: its debounce runs 5 s from here
    assert.equal(status(h).autoTune!.appeared.held, "debounce");
    host.health(["no_datagrams"]); // blind
    h.timers.advance(1_000);
    assert.equal(status(h).autoTune!.appeared.held, "view_incomplete");
    host.health([]); // seeing again, inside the debounce
    h.timers.advance(1_000);
    assert.equal(appeared(shim).length, 0, "the debounce still runs");
    assert.equal(
      status(h).autoTune!.appeared.held,
      "debounce",
      "the view is complete again: no longer view_incomplete",
    );
    h.timers.advance(3_000);
    assert.equal(appeared(shim).length, 1, "sent at the debounce's end");
    assert.equal(status(h).autoTune!.appeared.held, null, "cleared");
  } finally {
    h.dispose();
  }
});

test("appeared: through an incomplete rejoin a pending note holds; gone at the next complete view, it is appeared_expired, never sent", () => {
  const { h, host, over } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 20_000 });
    h.timers.advance(1_000);
    assert.equal(status(h).autoTune!.appeared.pending, 1, "found");
    over.view = { listening: false }; // the link went
    h.timers.advance(5_000);
    over.view = { joinedLate: { snapshot: "pending" } }; // rejoined, snapshot due
    h.timers.advance(30_000); // the stream's records go off air meanwhile
    assert.equal(
      appeared(shim).length,
      0,
      "no note while the view is incomplete",
    );
    assert.equal(status(h).autoTune!.appeared.held, "view_incomplete");
    assert.equal(status(h).autoTune!.appeared.pending, 1, "held, not dropped");
    assert.equal(status(h).counts.appeared_expired, undefined);
    delete over.view; // the snapshot completes: the whole air again
    h.timers.advance(2_000);
    assert.equal(status(h).counts.appeared_expired, 1);
    assert.equal(status(h).autoTune!.appeared.pending, 0);
    h.timers.advance(60_000);
    assert.equal(appeared(shim).length, 0);
  } finally {
    h.dispose();
  }
});

test("appeared: a stream off air and back before its note is new again, with its own debounce", () => {
  const { h, host } = rig({ autoTune: [EMERGENCY] });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { station: "alpha", stream: "emergency", ttlMs: 2_000 });
    h.timers.advance(4_000);
    assert.equal(status(h).counts.appeared_expired, 1, "gone: passed over");
    assert.equal(status(h).autoTune!.appeared.pending, 0);
    host.sing(2, { station: "alpha", stream: "emergency", ttlMs: 600_000 });
    h.timers.advance(3_000);
    assert.equal(appeared(shim).length, 0, "back: its debounce starts again");
    h.timers.advance(5_000);
    assert.equal(appeared(shim).length, 1, "then one note");
    assert.match(
      appeared(shim)[0]!.content,
      /\[canticle:appeared\] alpha:emergency /u,
    );
    h.timers.advance(60_000);
    assert.equal(appeared(shim).length, 1, "once");
  } finally {
    h.dispose();
  }
});

test("appeared: rate-limited per ear and per stream; a burst is one note naming each stream", () => {
  const { h, host } = rig({
    autoTune: [{ match: "ops:wake.*", ears: ["scribe"], mode: "digest" }],
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    for (let n = 1; n <= 3; n++) {
      host.sing(n, { stream: `wake.s${n}`, ttlMs: 20_000 });
    }
    h.timers.advance(6_000);
    assert.equal(appeared(shim).length, 1, "a burst is one note");
    assert.equal(appeared(shim)[0]!.meta.count, "3");
    // Gone and back within the hour: not news again.
    h.timers.advance(30_000);
    host.sing(10, { stream: "wake.s1" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 1, "a stream once an hour at most");
    // A new stream every 10 s: the ear's hourly budget of notes holds the rest. They stay
    // on air through the hour: one gone off air before its note is never announced.
    for (let n = 20; n < 40; n++) {
      host.sing(n, { stream: `wake.t${n}`, ttlMs: 7_200_000 });
      h.timers.advance(10_000);
    }
    const cap = status(h).autoTune!.appeared.maxPerHour;
    assert.equal(appeared(shim).length, cap);
    assert.equal(status(h).autoTune!.appeared.held, "appeared_budget");
    assert.ok(status(h).autoTune!.appeared.pending > 0);
    // Once the hour frees a note, what waited goes, together.
    h.timers.advance(3_600_000);
    assert.equal(appeared(shim).length, cap + 1);
  } finally {
    h.dispose();
  }
});

test("appeared: a mute passes over it for good; a rule in mode off tunes for hear only and pushes nothing", async () => {
  const { h, host } = rig({
    muted: true,
    autoTune: [EMERGENCY],
  });
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "emergency" });
    h.timers.advance(10_000);
    h.daemon.reloadConfig(canticleConfig(undefined, { autoTune: [EMERGENCY] }));
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 0, "not pushed after the mute lifts");
    h.daemon.reloadConfig(
      canticleConfig(undefined, {
        autoTune: [{ ...EMERGENCY, match: "*:quiet", mode: "off" }],
      }),
    );
    h.timers.advance(1_000);
    host.sing(2, { stream: "quiet", text: "hear only" });
    h.timers.advance(10_000);
    assert.equal(appeared(shim).length, 0);
    assert.equal(records(shim).length, 0);
    assert.match((await h.call(shim, "hear", {})).text, /> hear only/u);
  } finally {
    h.dispose();
  }
});

// --- hot reload ------------------------------------------------------------------------

test("hot reload: a rule added by reload tunes at once; one removed stops tuning and pushing", async () => {
  const { h, host } = rig({});
  try {
    const shim = h.attach("scribe", { sessionId: SESSION });
    h.timers.advance(1_000);
    host.sing(1, { stream: "emergency", text: "before the rule" });
    h.timers.advance(10_000);
    assert.doesNotMatch(
      (await h.call(shim, "hear", {})).text,
      /before the rule/u,
    );
    h.daemon.reloadConfig(canticleConfig(undefined, { autoTune: [EMERGENCY] }));
    assert.match((await h.call(shim, "hear", {})).text, /> before the rule/u);
    h.timers.advance(6_000);
    assert.deepEqual(
      records(shim).flatMap((push) => order(push.content)),
      ["ops:emergency/1"],
      "what was on air goes in the rule's mode",
    );
    assert.equal(appeared(shim).length, 0, "it was on air before the rule");
    host.sing(2, { station: "alpha", stream: "emergency" });
    h.timers.advance(6_000);
    assert.equal(appeared(shim).length, 1, "a new stream appears");
    h.daemon.reloadConfig(canticleConfig(undefined, {}));
    host.sing(3, { stream: "emergency", text: "after the rule" });
    host.sing(4, { station: "alpha", stream: "emergency.x" });
    h.timers.advance(10_000);
    assert.doesNotMatch(
      (await h.call(shim, "hear", {})).text,
      /after the rule/u,
    );
    assert.equal(
      records(shim).flatMap((push) => order(push.content)).length,
      2,
      "nothing more pushed",
    );
    assert.equal(appeared(shim).length, 1);
  } finally {
    h.dispose();
  }
});
