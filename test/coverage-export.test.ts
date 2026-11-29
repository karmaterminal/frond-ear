// frond-ear#150 slice 1: `frond-ear coverage-export` and the daemon's coverage_export request,
// proven from fixtures (a recorder on a temp file, the daemon test harness), never a live
// daemon. house-export/0 is not touched by any of this.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { CliRequest } from "../src/client.ts";
import {
  offVocabulary,
  runCoverageExport,
} from "../src/canticle/coverage-cli.ts";
import {
  type CoverageCondition,
  CoverageRecorder,
  CoverageStore,
} from "../src/canticle/coverage.ts";
import { parseConfig } from "../src/config.ts";
import { harness } from "./helpers.ts";

type Row = Record<string, unknown>;
const OK: CoverageCondition = {
  source: "host-daemon",
  state: "connected",
  listener: "listening",
  landed: true,
  snapshot: "complete",
  health: "ok",
  reasons: [],
  muted: false,
  breaker: "closed",
  run: "run-a",
  conn: 1,
};

/** A recorder with `n` closed intervals for gloss's ops:a, and an open one. */
function recorder(n: number) {
  const path = join(mkdtempSync(join(tmpdir(), "fe-covx-")), "coverage.db");
  let at = 1_790_000_000_000;
  let mono = performance.now();
  const rec = new CoverageRecorder({
    store: new CoverageStore(path, "test-daemon"),
    contract: "host-daemon/1",
    ears: ["gloss"],
    bounds: { perSubject: 1_000, global: 2_000 },
    monotonic: () => mono,
  });
  let seq = 0;
  const step = (extra: Row = {}) => {
    at += 1_000;
    mono += 1_000;
    rec.step({
      seq: ++seq,
      at,
      mono,
      cause: "line",
      condition: OK,
      breaks: [],
      admissions: [],
      ...extra,
    } as never);
  };
  step({ cause: "tune", tune: { gloss: ["ops:a"] } });
  step({ progress: { recSeq: 1 }, baseline: true });
  for (let i = 0; i < n; i++) {
    step({
      progress: { recSeq: 2 + i },
      breaks: [{ reason: "live_overflow", station: "ops", stream: "a" }],
    });
    step({ progress: { recSeq: 2 + i } });
  }
  const request = async (message: CliRequest) => {
    assert.equal(message.type, "coverage_export");
    const m = message as Extract<CliRequest, { type: "coverage_export" }>;
    const r = rec.exportPage({
      ear: m.ear,
      ...(m.subject !== undefined ? { subject: m.subject } : {}),
      ...(m.cursor !== undefined ? { cursor: m.cursor } : {}),
    });
    return r.ok
      ? { ok: true, text: JSON.stringify(r.doc) }
      : { ok: false, text: r.text };
  };
  return { rec, request };
}

function io(
  request: (m: CliRequest) => Promise<{ ok: boolean; text: string }>,
) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: { write: (t: string) => out.push(t) },
      stderr: { write: (t: string) => err.push(t) },
      env: {},
      request,
    },
  };
}

test("coverage-export: pages through one captured view with its cursor; every page has the same cut T", async () => {
  const { request } = recorder(200);
  const first = io(request);
  assert.equal(await runCoverageExport(["--ear", "gloss"], first.io), 0);
  const p1 = JSON.parse(first.out.join("")) as Row & {
    page: Row;
    rows: Row[];
    cut: Row;
  };
  assert.equal(p1.kind, "coverage-export/0");
  assert.equal(p1.rows.length, 128);
  const pages = [p1];
  for (let next = p1.page.next; next !== undefined; ) {
    const more = io(request);
    assert.equal(
      await runCoverageExport(
        ["--ear", "gloss", "--cursor", String(next)],
        more.io,
      ),
      0,
    );
    const p = JSON.parse(more.out.join("")) as typeof p1;
    assert.deepEqual(p.cut, p1.cut);
    pages.push(p);
    next = p.page.next;
  }
  assert.equal(pages.flatMap((p) => p.rows).length, Number(p1.page.total));
  assert.ok(!/quiet/iu.test(pages.map((p) => JSON.stringify(p)).join("")));
});

test("coverage-export: a refused page prints nothing and says why", async () => {
  const { request } = recorder(1);
  const run = io(request);
  assert.equal(
    await runCoverageExport(
      ["--ear", "gloss", "--cursor", "v99:128:000000000000"],
      run.io,
    ),
    1,
  );
  assert.equal(run.out.length, 0);
  assert.match(run.err.join(""), /view_expired/u);
  const nobody = io(request);
  assert.equal(await runCoverageExport(["--ear", "nobody"], nobody.io), 1);
  assert.match(nobody.err.join(""), /unknown_ear/u);
});

test("coverage-export: a document with a coverage word outside evidence/unknown (say, quiet) is refused whole", async () => {
  const fake = (doc: Row) => async () => ({
    ok: true,
    text: JSON.stringify(doc),
  });
  const base = {
    kind: "coverage-export/0",
    vocabulary: ["evidence", "unknown"],
    rows: [{ kind: "subject", subject: "ops:a", coverage: "evidence" }],
  };
  const good = io(fake(base));
  assert.equal(await runCoverageExport(["--ear", "gloss"], good.io), 0);
  for (const bad of [
    {
      ...base,
      rows: [{ kind: "subject", subject: "ops:a", coverage: "quiet" }],
    },
    { ...base, vocabulary: ["evidence", "unknown", "quiet"] },
    { ...base, rows: [{ kind: "subject", nested: { coverage: 1 } }] },
  ]) {
    const run = io(fake(bad));
    assert.equal(await runCoverageExport(["--ear", "gloss"], run.io), 1);
    assert.equal(run.out.length, 0);
    assert.match(run.err.join(""), /outside evidence\/unknown/u);
  }
  assert.equal(offVocabulary(base), null);
});

test("coverage-export: identity-shaped output (a key id, a long id) is refused whole; nothing is printed", async () => {
  for (const leak of [
    "f6eecf2f43082a97",
    "123456789012345678",
    "/home/x/state",
  ]) {
    const run = io(async () => ({
      ok: true,
      text: JSON.stringify({
        kind: "coverage-export/0",
        vocabulary: ["evidence", "unknown"],
        rows: [
          { kind: "subject", subject: `ops:${leak}`, coverage: "unknown" },
        ],
      }),
    }));
    assert.equal(await runCoverageExport(["--ear", "gloss"], run.io), 1, leak);
    assert.equal(run.out.length, 0);
    assert.match(run.err.join(""), /identity-shaped/u);
  }
  const notOurs = io(async () => ({
    ok: true,
    text: '{"kind":"frond-house-export/0"}',
  }));
  assert.equal(await runCoverageExport(["--ear", "gloss"], notOurs.io), 1);
  const usage = io(async () => ({ ok: true, text: "" }));
  assert.equal(await runCoverageExport([], usage.io), 2);
  const down = io(async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.equal(await runCoverageExport(["--ear", "gloss"], down.io), 1);
  assert.match(down.err.join(""), /daemon not reached/u);
});

test("daemon: coverage_export is answered from the recorder when coverage is on, and refused plainly when it is off", async () => {
  const off = harness();
  const cli = off.attach(undefined, { role: "cli" });
  await cli.send({ type: "coverage_export", id: 1, ear: "scribe" });
  const refused = cli.connection.results().find((r) => r.id === 1)!;
  assert.equal(refused.ok, false);
  assert.match(refused.text, /coverage recording is not enabled/u);
  off.dispose();

  const { rec } = recorder(2);
  const on = harness(undefined, {
    canticleCoverage: (request) => {
      const r = rec.exportPage(request);
      return r.ok
        ? { ok: true, text: JSON.stringify(r.doc) }
        : { ok: false, text: r.text };
    },
  });
  const c = on.attach(undefined, { role: "cli" });
  await c.send({ type: "coverage_export", id: 2, ear: "gloss" });
  const answer = c.connection.results().find((r) => r.id === 2)!;
  assert.equal(answer.ok, true);
  const doc = JSON.parse(answer.text) as Row & { rows: Row[] };
  assert.equal(doc.kind, "coverage-export/0");
  assert.equal(doc.rows.filter((x) => x.kind === "interval").length, 3);
  await c.send({
    type: "coverage_export",
    id: 3,
    ear: "gloss",
    cursor: "junk",
  });
  assert.match(
    c.connection.results().find((r) => r.id === 3)!.text,
    /cursor_malformed/u,
  );
  on.dispose();
});

test("config: canticle.coverage is off unless set; it takes enabled only", () => {
  const base = {
    botUserId: "1",
    ears: { gloss: { channels: { "2": "room" } } },
    canticle: {
      enabled: true,
      source: "host-daemon",
      tune: { gloss: ["*:x"] },
    },
  };
  assert.equal(parseConfig(base).canticle!.coverage, undefined);
  assert.deepEqual(
    parseConfig({
      ...base,
      canticle: { ...base.canticle, coverage: { enabled: true } },
    }).canticle!.coverage,
    { enabled: true },
  );
  assert.throws(
    () =>
      parseConfig({
        ...base,
        canticle: { ...base.canticle, coverage: { enabled: "yes" } },
      }),
    /coverage.enabled must be true or false/u,
  );
  assert.throws(
    () =>
      parseConfig({
        ...base,
        canticle: { ...base.canticle, coverage: { quiet: true } },
      }),
    /unknown key/u,
  );
});
