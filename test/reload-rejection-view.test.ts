// A refused live reload (#189) through the daemon's own reload step (reloadConfigFile, which the
// watcher in cli.ts calls): what stands and when, what each ear's view repeats of it (#155's
// one-ear scope), the one notice per refusal, and the record going once a reload is taken.
// test/reload-rejection.test.ts drives the same step through real processes.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  reloadConfigFile,
  type ConfigRefusal,
  type RefusalView,
  type Reloadable,
} from "../src/config-reload.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { StructuredLogger } from "../src/logger.ts";
import {
  BOT,
  CHANNEL,
  PRINCIPAL,
  ROOM,
  harness,
  type Harness,
} from "./helpers.ts";

/** One ear, scribe: the shape most seats run. */
const ONE = {
  botUserId: BOT,
  principals: [PRINCIPAL],
  ears: {
    scribe: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
  },
};

/** Two ears on one daemon: alpha's view must carry nothing of bravo's. */
const TWO = {
  botUserId: BOT,
  principals: [PRINCIPAL],
  ears: {
    alpha: { attachCanary: false, channels: { [CHANNEL]: "mentions" } },
    bravo: { attachCanary: false, channels: { [ROOM]: "mentions" } },
  },
};

interface Status {
  reloadRejected?: RefusalView;
  paused: boolean;
}

function setup(document: object): {
  h: Harness;
  path: string;
  /** Writes `content` (an object as JSON, a string as is) and runs the daemon's reload step. */
  reload: (content: object | string) => void;
  logged: (event: string) => Array<Record<string, unknown>>;
} {
  const h = harness(parseConfig(document));
  const path = join(h.directory, "frond-ear.json");
  const lines: string[] = [];
  const logger = new StructuredLogger((line) => lines.push(line));
  return {
    h,
    path,
    reload(content) {
      writeFileSync(
        path,
        typeof content === "string" ? content : JSON.stringify(content),
      );
      reloadConfigFile(h.daemon, path, logger);
    },
    logged: (event) =>
      lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === event),
  };
}

const whole = (h: Harness) => (h.daemon.status() as Status).reloadRejected;
const earView = (h: Harness, ear: string) =>
  (h.daemon.earStatus(ear) as Status).reloadRejected;
const notices = (client: ReturnType<Harness["attach"]>) =>
  client.connection
    .events()
    .filter((event) => event.meta.kind === "reload_rejected");

test("a refused reload stands with when, how often and since when, beside the config in force, until a reload is taken", () => {
  const s = setup(ONE);
  try {
    const loadedAt = s.h.clock.now();
    assert.equal(whole(s.h), undefined, "nothing stands at the start");
    s.h.clock.advance(60_000);
    const first = s.h.clock.now();
    s.reload({ ...ONE, paused: true, pasued: true });
    assert.equal(
      (s.h.daemon.status() as Status).paused,
      false,
      "the running config stays in force",
    );
    assert.deepEqual(whole(s.h), {
      said: whole(s.h)!.said,
      kind: "unknown_key",
      at: new Date(first).toISOString(),
      since: new Date(first).toISOString(),
      refusals: 1,
      runningConfigLoadedAt: new Date(loadedAt).toISOString(),
      path: "pasued",
      reason:
        "pasued: unknown key, not a setting; did you mean paused? (the config takes botUserId, principals, peerAgents, labels, mentionPatterns, ears, defaults, botLoop, ambientWake, limits, paused, canticle, github)",
      hint: "frond-ear refuses keys it does not read rather than ignore them: use paused instead of pasued, or delete it. docs/onboarding.md lists every field",
    });
    assert.equal(
      whole(s.h)!.said,
      `frond-ear refused a change to its config file at ${new Date(first).toISOString()}: pasued: unknown key, not a setting; did you mean paused? (the config takes botUserId, principals, peerAgents, labels, mentionPatterns, ears, defaults, botLoop, ambientWake, limits, paused, canticle, github). It is still running on the config it loaded at ${new Date(loadedAt).toISOString()}, but its next restart (a deploy, a reboot, a crash) would exit 1 on this file and the ear would go silent. Fix the file before then: frond-ear refuses keys it does not read rather than ignore them: use paused instead of pasued, or delete it. docs/onboarding.md lists every field. The daemon reloads the file when it changes, and this record goes once a reload is taken.`,
    );
    assert.deepEqual(
      s.logged("config.reload_rejected").map((entry) => entry.told),
      [0],
      "the journal says it, and that no session was told (none is attached)",
    );

    // Another bad edit later: the latest refusal, counted since the first.
    s.h.clock.advance(5_000);
    const second = s.h.clock.now();
    s.reload({ ...ONE, defaults: { quietWindowMs: 5_000, maxDelayMs: 1_000 } });
    const standing = whole(s.h)!;
    assert.equal(standing.kind, "invalid");
    assert.equal(standing.at, new Date(second).toISOString());
    assert.equal(standing.since, new Date(first).toISOString());
    assert.equal(standing.refusals, 2);
    assert.equal(standing.path, undefined, "a value refused has no key path");
    assert.equal(
      standing.reason,
      "defaults.maxDelayMs must be at least quietWindowMs",
    );
    assert.match(standing.hint ?? "", /fix the field the reason names/u);
    assert.match(standing.said, /and has refused 2 reloads since /u);

    // A config that loads is taken, as any reload is: the record goes.
    s.h.clock.advance(5_000);
    const taken = s.h.clock.now();
    s.reload({ ...ONE, paused: true });
    assert.equal((s.h.daemon.status() as Status).paused, true);
    assert.equal(whole(s.h), undefined);
    assert.equal(s.logged("config.reloaded").length, 1);

    // The next refusal counts afresh, against the config that reload loaded.
    s.h.clock.advance(1_000);
    s.reload("{");
    assert.equal(whole(s.h)!.refusals, 1);
    assert.equal(whole(s.h)!.since, whole(s.h)!.at);
    assert.equal(
      whole(s.h)!.runningConfigLoadedAt,
      new Date(taken).toISOString(),
    );
  } finally {
    s.h.dispose();
  }
});

test("each attached session is told once per refusal: the same bad file again is counted, not told", async () => {
  const s = setup(ONE);
  try {
    const session = s.h.attach("scribe");
    const bad = { ...ONE, pasued: true };
    s.reload(bad);
    assert.equal(notices(session).length, 1);
    const [notice] = notices(session);
    assert.deepEqual(notice!.meta, { kind: "reload_rejected" });
    assert.equal(
      notice!.batchId,
      null,
      "outside the ledger: nothing to mark seen",
    );
    assert.match(
      notice!.content,
      /^frond-ear refused a change to its config file at \S+: pasued: unknown key, not a setting; did you mean paused\? .* It is still running on the config it loaded at \S+, but its next restart would exit 1 on this file and the ear would go silent\. Tell whoever keeps this seat's config; ear_status \(reloadRejected\) gives the fix and says whether it still stands\.$/u,
    );
    assert.doesNotMatch(notice!.content, /\n/u, "one line");

    // The same file saved again, and again: counted, never told twice.
    s.reload(bad);
    s.reload(bad);
    assert.equal(notices(session).length, 1);
    assert.equal(whole(s.h)!.refusals, 3);
    assert.deepEqual(
      s.logged("config.reload_rejected").map((entry) => entry.told),
      [1, 0, 0],
    );

    // A different refusal is news: told once.
    s.reload({ ...ONE, limitz: {} });
    assert.equal(notices(session).length, 2);
    assert.match(notices(session)[1]!.content, /limitz: unknown key/u);
    s.reload({ ...ONE, limitz: {} });
    assert.equal(notices(session).length, 2);

    // A reload taken tells nothing, and the same bad file after it is a new refusal.
    s.reload(ONE);
    assert.equal(notices(session).length, 2);
    s.reload(bad);
    assert.equal(notices(session).length, 3);

    // ear_status says the same as the record.
    const result = await s.h.call(session, "ear_status", {});
    assert.equal(result.ok, true);
    assert.deepEqual(
      (JSON.parse(result.text) as Status).reloadRejected,
      earView(s.h, "scribe"),
    );
  } finally {
    s.h.dispose();
  }
});

test("with one ear, its view of a refusal is the whole record", () => {
  const s = setup(ONE);
  try {
    for (const content of [
      { ...ONE, ears: { scribe: { ...ONE.ears.scribe, chanels: {} } } },
      { ...ONE, defaults: { quietWindowMs: 5_000, maxDelayMs: 1_000 } },
    ]) {
      s.reload(content);
      const view = earView(s.h, "scribe")!;
      assert.deepEqual(view, whole(s.h));
      assert.equal(view.withheld, undefined);
    }
  } finally {
    s.h.dispose();
  }
});

test("an ear's view leaves out a refusal's words that name another ear; that ear's view and status keep them", async () => {
  const s = setup(TWO);
  try {
    const alpha = s.h.attach("alpha");
    const bravo = s.h.attach("bravo");
    s.reload({ ...TWO, ears: { ...TWO.ears, bravo: { chanels: {} } } });
    const full = whole(s.h)!;
    assert.equal(full.path, "ears.bravo.chanels");
    assert.match(full.hint ?? "", /use ears\.bravo\.channels instead/u);

    const alphaView = earView(s.h, "alpha")!;
    assert.equal(alphaView.path, undefined);
    assert.equal(alphaView.reason, undefined);
    assert.equal(alphaView.hint, undefined);
    assert.match(alphaView.withheld ?? "", /names another ear/u);
    assert.match(alphaView.said, /this ear's view leaves it out/u);
    assert.match(alphaView.said, /still running on the config it loaded at/u);
    assert.deepEqual(
      [alphaView.at, alphaView.since, alphaView.refusals, alphaView.kind],
      [full.at, full.since, full.refusals, full.kind],
      "when, how often and what stands are every ear's",
    );
    const alphaText = JSON.stringify(alphaView);
    assert.ok(!alphaText.includes("bravo"), alphaText);
    assert.ok(!alphaText.includes(ROOM), alphaText);
    assert.deepEqual(earView(s.h, "bravo"), full, "bravo's own view is whole");

    // Each session's notice is its own ear's view.
    assert.equal(notices(alpha).length, 1);
    assert.ok(!notices(alpha)[0]!.content.includes("bravo"));
    assert.match(notices(alpha)[0]!.content, /this ear's view leaves it out/u);
    assert.equal(notices(bravo).length, 1);
    assert.match(notices(bravo)[0]!.content, /ears\.bravo\.chanels/u);

    // ear_status is that view.
    const result = await s.h.call(alpha, "ear_status", {});
    assert.ok(!result.text.includes("bravo"), result.text);
  } finally {
    s.h.dispose();
  }
});

test("a key path naming no ear is every ear's to see; a value the loader quotes is withheld while another ear exists", () => {
  const s = setup(TWO);
  try {
    s.reload({ ...TWO, pasued: true });
    assert.deepEqual(earView(s.h, "alpha"), whole(s.h));
    assert.deepEqual(earView(s.h, "bravo"), whole(s.h));
    s.reload({ ...TWO, ears: { ...TWO.ears, alpha: { chanels: {} } } });
    assert.equal(earView(s.h, "alpha")!.path, "ears.alpha.chanels");
    assert.equal(earView(s.h, "bravo")!.path, undefined);

    // An auto-tune rule for bravo alone, its match refused: the loader quotes bravo's station
    // without naming bravo. A value can be any ear's, so it is withheld from every ear's view.
    s.reload({
      ...TWO,
      canticle: {
        source: "host-daemon",
        hostSocket: "/nonexistent/canticle.sock",
        autoTune: [{ match: "zulu.x:watch", ears: ["bravo"], mode: "digest" }],
      },
    });
    assert.equal(whole(s.h)!.kind, "invalid");
    assert.match(whole(s.h)!.reason ?? "", /"zulu\.x:watch"/u);
    for (const ear of ["alpha", "bravo"]) {
      const view = earView(s.h, ear)!;
      assert.equal(view.reason, undefined, ear);
      assert.ok(!JSON.stringify(view).includes("zulu"), ear);
    }
  } finally {
    s.h.dispose();
  }
});

test("an ear named only in the refused file is another ear too", () => {
  const s = setup(ONE);
  try {
    s.reload({
      ...ONE,
      ears: {
        ...ONE.ears,
        charlie: { chanels: {}, channels: { [ROOM]: "mentions" } },
      },
    });
    assert.equal(whole(s.h)!.path, "ears.charlie.chanels");
    const view = earView(s.h, "scribe")!;
    assert.match(view.withheld ?? "", /names another ear/u);
    assert.ok(!JSON.stringify(view).includes("charlie"));
  } finally {
    s.h.dispose();
  }
});

test("a JSON syntax error: status keeps V8's words, escaped; an ear's view says only where the JSON breaks", () => {
  const s = setup(TWO);
  try {
    // V8 quotes the file around an unexpected token: here, bravo's entry and a raw newline.
    s.reload('{\n  "ears": { "bravo": { "dms": tru\n} } }');
    const full = whole(s.h)!;
    assert.equal(full.kind, "syntax");
    assert.match(full.reason ?? "", /is not valid JSON/u);
    assert.ok(
      !(full.reason ?? "").includes("\n"),
      "control characters are escaped",
    );
    assert.match(full.hint ?? "", /make the file valid JSON again/u);
    const quoting = earView(s.h, "alpha")!;
    assert.equal(quoting.reason, "the file is not valid JSON");
    assert.ok(!JSON.stringify(quoting).includes("bravo"));
    assert.ok(!JSON.stringify(quoting).includes("tru"));

    // Where V8 gives a position, that is what the ear's view says.
    s.reload('{"ears": {"bravo": {"dms": true,}}}');
    assert.match(whole(s.h)!.reason ?? "", /line 1 column \d+/u);
    assert.match(
      earView(s.h, "alpha")!.reason ?? "",
      /^the file is not valid JSON at line 1 column \d+$/u,
    );
    assert.equal(earView(s.h, "alpha")!.withheld, undefined);
  } finally {
    s.h.dispose();
  }
});

test("a config file gone: status names the path and the error; an ear's view, only the error's code", () => {
  const s = setup(TWO);
  try {
    reloadConfigFile(
      s.h.daemon,
      join(s.h.directory, "gone.json"),
      new StructuredLogger(() => {}),
    );
    const full = whole(s.h)!;
    assert.equal(full.kind, "unreadable");
    assert.match(full.reason ?? "", /^ENOENT: .*gone\.json/u);
    assert.match(full.hint ?? "", /put the config file back/u);
    assert.equal(
      earView(s.h, "alpha")!.reason,
      "the file could not be read (ENOENT)",
    );
  } finally {
    s.h.dispose();
  }
});

test("a config that loads but throws while being applied is taken, not reported as refused", () => {
  const h = harness(parseConfig(ONE));
  try {
    const path = join(h.directory, "frond-ear.json");
    writeFileSync(path, JSON.stringify({ ...ONE, paused: true }));
    const lines: string[] = [];
    const taken: Config[] = [];
    const refused: ConfigRefusal[] = [];
    const daemon: Reloadable = {
      reloadConfig(config) {
        taken.push(config);
        throw new Error("a step after the config went in force");
      },
      reloadRejected(refusal) {
        refused.push(refusal);
        return 0;
      },
    };
    reloadConfigFile(
      daemon,
      path,
      new StructuredLogger((line) => lines.push(line)),
    );
    assert.equal(taken.length, 1);
    assert.equal(taken[0]!.paused, true);
    assert.deepEqual(refused, []);
    const events = lines.map(
      (line) => JSON.parse(line) as { event: string; taken?: boolean },
    );
    assert.deepEqual(
      events.map((entry) => [entry.event, entry.taken]),
      [["config.reload_failed", true]],
    );
  } finally {
    h.dispose();
  }
});
