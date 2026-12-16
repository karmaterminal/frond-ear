import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  PROV_NAMESPACE,
  PROV_RECOMMENDATION,
  PROV_TIMES,
  PROV_TYPING,
  provDocument,
  readProvInput,
} from "../src/prov.ts";
import { runProvExport } from "../src/prov-cli.ts";
import { EventStore } from "../src/store.ts";

const EAR = "gloss";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const HOUR = 3600_000;

// Every PROV-O class and property the 2013 Recommendation defines that this export may
// use (§4.1 starting-point terms, §4.2 expanded terms). A term outside it is a typo or an
// invention, not PROV-O.
const PROV_TERMS = new Set([
  "prov:Entity",
  "prov:Activity",
  "prov:Agent",
  "prov:SoftwareAgent",
  "prov:wasGeneratedBy",
  "prov:used",
  "prov:wasAttributedTo",
  "prov:wasAssociatedWith",
  "prov:actedOnBehalfOf",
  "prov:wasDerivedFrom",
  "prov:generatedAtTime",
  "prov:invalidatedAtTime",
  "prov:startedAtTime",
  "prov:endedAtTime",
  "prov:value",
]);
// prov:SoftwareAgent is a subclass of prov:Agent (§4.2).
const SUPER: Record<string, string> = { "prov:SoftwareAgent": "prov:Agent" };

type Node = Record<string, unknown> & {
  "@id": string;
  "@type": string | string[];
};

/** A store written only by frond-ear's own writers, then the path to it. */
function populated(directory: string): string {
  const path = join(directory, "ear.db");
  const store = new EventStore(path);
  const letter = (
    n: number,
    sessionId: string | null,
    leftAt: number,
    assumed: string[],
  ) =>
    store.leaveLetter({
      ear: EAR,
      sessionId,
      reason: `reason ${n}`,
      body: `body ${n}: the private why`,
      bytes: 20,
      assumed,
      heard:
        n === 1
          ? [{ station: "silas", stream: "chatter", epoch: 7, seq: "42" }]
          : [],
      leftAt,
      expiresAt: leftAt + 48 * HOUR,
      releasesAtLeave: 0,
      copyUnchecked: null,
    });
  const first = letter(1, S1, 1_000, ["#1957 head dc8d9e70", "rev 2 live"]);
  letter(2, S1, 2_000, []);
  letter(3, null, 3_000, []);
  store.deliverLetters([first], "nonce-letter-1", 5_000);
  store.ackLetters(EAR, "nonce-letter-1", 6_000);

  const id = store.wakes.addSchedule({
    ear: EAR,
    setter: S1,
    kind: "at",
    note: "the 01:50Z landing check",
    periodMs: null,
    firstDue: 10_000,
    nextDue: 10_000,
    target: null,
    cursor: null,
    createdAt: 4_000,
    expiresAt: 100 * HOUR,
  });
  const schedule = store.wakes.schedule(id);
  assert.ok(schedule);
  const wakeId = store.wakes.recordOccurrence(
    schedule,
    "tick",
    "{}",
    { end: "done", reason: "a one-shot" },
    10_000,
    () => {},
  );
  store.wakes.deliver(
    {
      nonce: "nonce-wake-1",
      ear: EAR,
      sessionId: S2,
      scheduleId: id,
      throughWakeId: wakeId,
    },
    11_000,
  );
  store.wakes.ack("nonce-wake-1", 12_000);

  // A repeating schedule: its first occurrence is pushed and settled before the second
  // fires, so the second push shows only what was still owed.
  const every = store.wakes.addSchedule({
    ear: EAR,
    setter: S1,
    kind: "every",
    note: "the hourly sweep",
    periodMs: HOUR,
    firstDue: 20_000,
    nextDue: 20_000,
    target: null,
    cursor: null,
    createdAt: 4_000,
    expiresAt: 100 * HOUR,
  });
  const fire = (at: number) => {
    const current = store.wakes.schedule(every);
    assert.ok(current);
    return store.wakes.recordOccurrence(
      current,
      "tick",
      "{}",
      { next: at + HOUR },
      at,
      () => {},
    );
  };
  const a = fire(20_000);
  store.wakes.deliver(
    {
      nonce: "nonce-every-1",
      ear: EAR,
      sessionId: S2,
      scheduleId: every,
      throughWakeId: a,
    },
    21_000,
  );
  store.wakes.ack("nonce-every-1", 22_000);
  const b = fire(30_000);
  store.wakes.deliver(
    {
      nonce: "nonce-every-2",
      ear: EAR,
      sessionId: S2,
      scheduleId: every,
      throughWakeId: b,
    },
    31_000,
  );

  // A promise: its letter and its trigger schedule belong to the promise, so neither,
  // nor the trigger's wake and push, may reach the export.
  const promised = store.issuePromise(
    {
      ear: EAR,
      sessionId: S1,
      reason: "promise reason",
      body: "promise body",
      bytes: 12,
      assumed: [],
      heard: [],
      leftAt: 40_000,
      expiresAt: 100 * HOUR,
      releasesAtLeave: 0,
      copyUnchecked: null,
    },
    {
      ear: EAR,
      setter: S1,
      kind: "at",
      note: "promise: promise reason",
      periodMs: null,
      firstDue: 50_000,
      nextDue: 50_000,
      target: null,
      cursor: null,
      createdAt: 40_000,
      expiresAt: 100 * HOUR,
    },
    {
      ear: EAR,
      owner: S1,
      issuer: S1,
      idemKey: "promise-1",
      payloadHash: "0".repeat(64),
      proposedFirstAct: null,
      lines: "[]",
      baseline: "[]",
      dueAt: 50_000,
      expiresAt: 100 * HOUR,
      chainId: null,
      hop: 1,
      maxChain: 3,
      maxCost: 3,
      chainCost: 0,
      continues: null,
      state: "pending",
      createdAt: 40_000,
    },
  );
  const trigger = store.wakes.schedule(promised.scheduleId);
  assert.ok(trigger);
  const promisedWake = store.wakes.recordOccurrence(
    trigger,
    "tick",
    "{}",
    { end: "done", reason: "a one-shot" },
    50_000,
    () => {},
  );
  store.wakes.deliver(
    {
      nonce: "nonce-promise-1",
      ear: EAR,
      sessionId: S2,
      scheduleId: promised.scheduleId,
      throughWakeId: promisedWake,
    },
    51_000,
  );
  store.close();
  return path;
}

function read(path: string, now: number, withBody = false) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return provDocument({
      ear: EAR,
      now,
      withBody,
      ...readProvInput(database, EAR),
    });
  } finally {
    database.close();
  }
}

function graph(document: Record<string, unknown>): Map<string, Node> {
  return new Map(
    (document["@graph"] as Node[]).map((node) => [node["@id"], node]),
  );
}

const types = (node: Node | undefined): string[] =>
  node === undefined
    ? []
    : Array.isArray(node["@type"])
      ? node["@type"]
      : [node["@type"]];
const isA = (node: Node | undefined, cls: string): boolean =>
  types(node).some((t) => t === cls || SUPER[t] === cls);
const refs = (value: unknown): string[] =>
  value === undefined
    ? []
    : (Array.isArray(value) ? value : [value]).map(
        (v) => (v as { "@id": string })["@id"],
      );

function withStore<T>(work: (path: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-prov-"));
  try {
    return work(populated(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("prov: every relation keeps the 2013 Recommendation's domain and range", () => {
  withStore((path) => {
    const document = read(path, 7_000);
    assert.equal(
      (document["@context"] as Record<string, string>).prov,
      PROV_NAMESPACE,
    );
    assert.equal(PROV_NAMESPACE, "http://www.w3.org/ns/prov#");
    assert.equal(document["frond:recommendation"], PROV_RECOMMENDATION);
    const nodes = graph(document);
    let checked = 0;
    for (const node of nodes.values()) {
      for (const t of types(node)) {
        if (t.startsWith("prov:"))
          assert.ok(PROV_TERMS.has(t), `${t} is not a PROV-O class`);
      }
      for (const [key, value] of Object.entries(node)) {
        if (!key.startsWith("prov:")) continue;
        assert.ok(PROV_TERMS.has(key), `${key} is not a PROV-O property`);
        const typing = PROV_TYPING[key];
        if (typing !== undefined) {
          const [domain, range] = typing;
          assert.ok(
            isA(node, domain),
            `${node["@id"]} uses ${key} but is not a ${domain}`,
          );
          for (const target of refs(value)) {
            assert.ok(
              isA(nodes.get(target), range),
              `${key} from ${node["@id"]} to ${target}: not a ${range}`,
            );
            checked += 1;
          }
        } else if (PROV_TIMES[key] !== undefined) {
          const owner = PROV_TIMES[key];
          assert.ok(
            isA(node, owner),
            `${key} on ${node["@id"]}, not a ${owner}`,
          );
          assert.equal((value as { "@type": string })["@type"], "xsd:dateTime");
        }
      }
    }
    assert.ok(checked >= 15, `only ${checked} typed links checked`);
  });
});

test("prov: a letter is attributed to the seat, held by its session, derived from what it rested on, and used by its delivery and settling", () => {
  withStore((path) => {
    const nodes = graph(read(path, 7_000));
    const base = `urn:frond-ear:${EAR}`;
    const letter = nodes.get(`_:letter-1`);
    assert.ok(letter);
    assert.deepEqual(refs(letter["prov:wasGeneratedBy"]), [`_:letter-1-leave`]);
    // session_id is rewritten on reownership, so it is the holder, not the author.
    assert.deepEqual(refs(letter["prov:wasAttributedTo"]), [base]);
    assert.deepEqual(refs(letter["frond:heldBy"]), [`${base}:session:${S1}`]);
    assert.deepEqual(
      refs(nodes.get(`_:letter-1-leave`)?.["prov:wasAssociatedWith"]),
      [base],
    );
    assert.deepEqual(
      refs(nodes.get(`${base}:session:${S1}`)?.["prov:actedOnBehalfOf"]),
      [base],
    );
    assert.deepEqual(refs(letter["prov:wasDerivedFrom"]), [
      `_:letter-1-assumed-1`,
      `_:letter-1-assumed-2`,
      `${base}:heard:silas:chatter:7:42`,
    ]);
    assert.equal(
      nodes.get(`_:letter-1-assumed-1`)?.["prov:value"],
      "#1957 head dc8d9e70",
    );
    assert.deepEqual(refs(nodes.get(`_:letter-1-delivery-1`)?.["prov:used"]), [
      `_:letter-1`,
    ]);
    const settle = nodes.get(`_:letter-1-settle`);
    assert.deepEqual(refs(settle?.["prov:used"]), [`_:letter-1`]);
    // The store doesn't record which session acked: no agent is invented for it.
    assert.equal(settle?.["prov:wasAssociatedWith"], undefined);
    // Undelivered letters have no delivery; a letter left with no session names none.
    assert.equal(nodes.get(`_:letter-2-delivery-0`), undefined);
    assert.equal(nodes.get(`_:letter-3`)?.["frond:heldBy"], undefined);
  });
});

test("prov: bodies are hashed unless asked for; reasons are the why and are kept", () => {
  withStore((path) => {
    const hashed = graph(read(path, 7_000)).get(`_:letter-1`);
    assert.equal(hashed?.["frond:reason"], "reason 1");
    assert.equal(hashed?.["frond:body"], undefined);
    assert.equal(
      hashed?.["frond:bodySha256"],
      createHash("sha256").update("body 1: the private why").digest("hex"),
    );
    assert.ok(!JSON.stringify(read(path, 7_000)).includes("the private why"));
    assert.equal(
      graph(read(path, 7_000, true)).get(`_:letter-1`)?.["frond:body"],
      "body 1: the private why",
    );
  });
});

test("prov: letter expiry is deliverability, not invalidation; ended schedules are invalidated", () => {
  withStore((path) => {
    const live = graph(read(path, 7_000));
    const later = graph(read(path, 1_000 + 48 * HOUR));
    for (const nodes of [live, later]) {
      assert.equal(
        nodes.get(`_:letter-1`)?.["prov:invalidatedAtTime"],
        undefined,
      );
      assert.deepEqual(nodes.get(`_:letter-1`)?.["frond:deliverableUntil"], {
        "@value": new Date(1_000 + 48 * HOUR).toISOString(),
        "@type": "xsd:dateTime",
      });
    }
    const schedule = live.get(`_:schedule-1`);
    assert.equal(schedule?.["frond:state"], "done");
    assert.ok(schedule?.["prov:invalidatedAtTime"]);
    assert.equal(schedule?.["frond:note"], "the 01:50Z landing check");
  });
});

test("prov: a wake is generated by a firing that used its schedule, and the push that showed it names the session it went to", () => {
  withStore((path) => {
    const base = `urn:frond-ear:${EAR}`;
    const nodes = graph(read(path, 20_000));
    const wake = nodes.get(`_:wake-1`);
    assert.ok(wake);
    assert.deepEqual(
      refs(
        nodes.get(refs(wake["prov:wasGeneratedBy"])[0] ?? "")?.["prov:used"],
      ),
      [`_:schedule-1`],
    );
    assert.deepEqual(refs(wake["prov:wasDerivedFrom"]), [`_:schedule-1`]);
    const push = nodes.get(`_:push-nonce-wake-1`);
    assert.deepEqual(refs(push?.["prov:wasAssociatedWith"]), [
      `${base}:session:${S2}`,
    ]);
    assert.deepEqual(refs(push?.["prov:used"]), [`_:wake-1`]);
    assert.deepEqual(refs(nodes.get(`_:wake-1-settle`)?.["prov:used"]), [
      `_:wake-1`,
    ]);
    // A push shows only what was still owed: the first occurrence, settled before the
    // second push, is not in it.
    assert.deepEqual(refs(nodes.get(`_:push-nonce-every-1`)?.["prov:used"]), [
      `_:wake-2`,
    ]);
    assert.deepEqual(refs(nodes.get(`_:push-nonce-every-2`)?.["prov:used"]), [
      `_:wake-3`,
    ]);
    // The schedule is attributed to its setter, not to the session the push reached.
    assert.deepEqual(refs(nodes.get(`_:schedule-1`)?.["frond:heldBy"]), [
      `${base}:session:${S1}`,
    ]);
  });
});

test("prov: the CLI reads the store read-only and changes no row", async () => {
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-prov-cli-"));
  try {
    const path = populated(directory);
    const before = createHash("sha256")
      .update(readFileSync(path))
      .digest("hex");
    let out = "";
    let err = "";
    const code = await runProvExport(
      ["--ear", EAR],
      {
        stdout: { write: (t: string) => (out += t) },
        stderr: { write: (t: string) => (err += t) },
        env: { FROND_EAR_DATABASE: path },
      },
      () => 7_000,
    );
    assert.equal(code, 0, err);
    const document = JSON.parse(out) as Record<string, unknown>;
    assert.ok(graph(document).has(`_:letter-1`));
    assert.equal(
      createHash("sha256").update(readFileSync(path)).digest("hex"),
      before,
    );
    assert.equal(
      await runProvExport([], {
        stdout: { write: () => 0 },
        stderr: { write: (t: string) => (err = t) },
        env: {},
      }),
      1,
    );
    assert.match(err, /--ear is required/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prov: a promise's letter, trigger schedule, wake and push stay out", () => {
  withStore((path) => {
    const nodes = graph(read(path, 60_000));
    const text = JSON.stringify([...nodes.values()]);
    assert.equal(text.includes("promise reason"), false);
    assert.equal(text.includes("nonce-promise-1"), false);
    // Only the fixture's own schedules (1, 2) and wakes (1, 2, 3) remain.
    const kinds = (prefix: string) =>
      [...nodes.keys()]
        .filter((id) => new RegExp(`^_:${prefix}-\\d+$`).test(id))
        .sort();
    assert.deepEqual(kinds("schedule"), ["_:schedule-1", "_:schedule-2"]);
    assert.deepEqual(kinds("wake"), ["_:wake-1", "_:wake-2", "_:wake-3"]);
    assert.deepEqual(kinds("letter"), [
      "_:letter-1",
      "_:letter-2",
      "_:letter-3",
    ]);
  });
});

test("prov: reownership moves the holder, never the authorship", () => {
  withStore((path) => {
    const store = new EventStore(path);
    assert.deepEqual(store.reownLetters(EAR, S1, S2, 7_000, 0, []), [2]);
    store.close();
    const base = `urn:frond-ear:${EAR}`;
    const nodes = graph(read(path, 7_000));
    const letter = nodes.get(`_:letter-2`);
    assert.deepEqual(refs(letter?.["frond:heldBy"]), [`${base}:session:${S2}`]);
    assert.deepEqual(refs(letter?.["prov:wasAttributedTo"]), [base]);
    assert.deepEqual(
      refs(nodes.get(`_:letter-2-leave`)?.["prov:wasAssociatedWith"]),
      [base],
    );
    // No PROV relation anywhere names a session as the one that left or set something.
    for (const node of nodes.values()) {
      for (const key of ["prov:wasAttributedTo", "prov:wasAssociatedWith"]) {
        if (String(node["@id"]).startsWith("_:push-")) continue;
        for (const target of refs(node[key])) {
          assert.equal(
            target.includes(":session:"),
            false,
            `${node["@id"]} ${key}`,
          );
        }
      }
    }
  });
});

test("prov: an ack in the same millisecond as a push is may-have-used, not used", () => {
  withStore((path) => {
    const store = new EventStore(path);
    // Schedule 2's second occurrence (the fixture's wake 3) was pushed by
    // nonce-every-2 and is still owed. Ack it, fire again and push, all at t=41_000.
    store.wakes.ack("nonce-every-2", 41_000);
    const every = store.wakes.schedule(2);
    assert.ok(every);
    const c = store.wakes.recordOccurrence(
      every,
      "tick",
      "{}",
      { next: 41_000 + HOUR },
      41_000,
      () => {},
    );
    store.wakes.deliver(
      {
        nonce: "nonce-every-3",
        ear: EAR,
        sessionId: S2,
        scheduleId: 2,
        throughWakeId: c,
      },
      41_000,
    );
    store.close();
    const push = graph(read(path, 42_000)).get(`_:push-nonce-every-3`);
    assert.deepEqual(refs(push?.["prov:used"]), [`_:wake-${c}`]);
    assert.deepEqual(refs(push?.["frond:mayHaveUsed"]), [`_:wake-3`]);
  });
});

test("prov: the store is read under one snapshot", () => {
  withStore((path) => {
    const database = new DatabaseSync(path, { readOnly: true });
    let wrote = false;
    // After the wakes SELECT returns, another connection fires and pushes a new wake.
    const racing = new Proxy(database, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("FROM wakes WHERE") || wrote) return statement;
            return {
              all: (...args: Array<string | number>) => {
                const rows = statement.all(...args);
                wrote = true;
                const writer = new EventStore(path);
                const every = writer.wakes.schedule(2);
                assert.ok(every);
                const late = writer.wakes.recordOccurrence(
                  every,
                  "tick",
                  "{}",
                  { next: 50_000 + HOUR },
                  50_000,
                  () => {},
                );
                writer.wakes.deliver(
                  {
                    nonce: "nonce-late",
                    ear: EAR,
                    sessionId: S2,
                    scheduleId: 2,
                    throughWakeId: late,
                  },
                  50_000,
                );
                writer.close();
                return rows;
              },
            };
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const input = readProvInput(racing, EAR);
      assert.ok(wrote);
      // The push written after the snapshot began is not seen without its wake.
      assert.equal(
        input.deliveries.some((d) => d.nonce === "nonce-late"),
        false,
      );
    } finally {
      database.close();
    }
  });
});
