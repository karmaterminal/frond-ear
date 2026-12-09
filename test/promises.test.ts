/**
 * Promise wakes (#205): a letter, a one-shot trigger and a read-only settle check per
 * claim, on the letters ledger and the wake ledger. 🕯's rev-1 acceptance: the four refusal
 * paths (orphaned, hash-conflict, unknown, expired-unsettled) are each legible and have no
 * effect; issuer, owner and observer are kept apart; a settle reads and never writes;
 * dedupe, not mutation; election, not implication.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  PROMISE_LINE,
  observe,
  type EvidenceReader,
  type PromiseLine,
  type SettleCheck,
} from "../src/promises.ts";
import type { Config } from "../src/config.ts";
import type { DiscordMessage } from "../src/types.ts";
import {
  AMBIENT,
  CHANNEL,
  PEER_BOT,
  PRINCIPAL,
  ROOM,
  SILENT,
  harness,
  message,
  testConfig,
} from "./helpers.ts";

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A chat no ear routes: evidence a promise on ear scribe can't read. */
const UNROUTED = "700000000000000099";

type H = ReturnType<typeof harness>;
type Shim = ReturnType<H["attach"]>;

function promiseWakes(shim: Shim) {
  return shim.connection
    .events()
    .filter((event) => event.meta.kind === "wake" && event.meta.promise_id);
}

function lastPromiseWake(shim: Shim) {
  const all = promiseWakes(shim);
  const event = all[all.length - 1];
  assert.ok(event, "a promise wake was pushed");
  return event;
}

const LINE = {
  claim: "figs answers in the room about the review",
  evidence: "the room, after my ask",
  settle: {
    check: "room_message",
    chat_id: ROOM,
    author_id: PRINCIPAL,
    expect: "present",
  },
};

const BASE = {
  idem_key: "review-ask-1",
  reason: "I asked figs for a review and want to see whether he answered",
  body: "Asked in the room for a look at the promise ledger. If he answered, read it before anything else.",
  proposed_first_act: "reply in the room with the review link",
  assumed: [LINE],
  in_seconds: 600,
};

async function make(
  h: H,
  shim: Shim,
  args: Record<string, unknown> = {},
): Promise<number> {
  const made = await h.call(shim, "promise", { ...BASE, ...args });
  assert.equal(made.ok, true, made.text);
  const id = /^promise (\d+) made/u.exec(made.text)?.[1];
  assert.ok(id, made.text);
  return Number(id);
}

/** Every row of every table in the store, hashed, through a separate read-only connection. */
function storeHash(h: H): string {
  const db = new DatabaseSync(join(h.directory, "ear.db"), { readOnly: true });
  try {
    const hash = createHash("sha256");
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    for (const { name } of tables) {
      hash.update(name);
      hash.update(
        JSON.stringify(
          db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
        ),
      );
    }
    return hash.digest("hex");
  } finally {
    db.close();
  }
}

function row(h: H, id: number): Record<string, unknown> {
  const db = new DatabaseSync(join(h.directory, "ear.db"), { readOnly: true });
  try {
    const found = db.prepare("SELECT * FROM promises WHERE id = ?").get(id);
    assert.ok(found, `promise ${id} exists`);
    return found as Record<string, unknown>;
  } finally {
    db.close();
  }
}

function owed(h: H): number {
  return h.store.wakes.owed("scribe").length;
}

test("promise: happy path: made, fires with the letter and read-only observations, owner acks and settles; one-shot, nothing renews", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim);
    assert.equal(promiseWakes(shim).length, 0, "nothing is due yet");
    assert.equal(row(h, id).state, "pending");

    // figs answers in the room after the promise was made.
    h.timers.advance(5 * MINUTE);
    h.daemon.ingest(
      message({
        channel_id: ROOM,
        author: { id: PRINCIPAL, username: "figs" },
        content: "looked: fine",
      }),
    );
    h.timers.advance(5 * MINUTE);
    const wake = lastPromiseWake(shim);
    assert.equal(wake.meta.promise_id, String(id));
    assert.equal(wake.meta.promise_state, "fired");
    // The guarded line, the letter, the proposed act shown and not run, the held? axis.
    assert.ok(
      wake.content.toLowerCase().includes(PROMISE_LINE),
      "the wake carries the guarded line",
    );
    assert.match(wake.content, /> Asked in the room for a look/u);
    assert.match(
      wake.content,
      /proposed first act \(shown to you, never run by frond-ear/u,
    );
    assert.match(wake.content, /> reply in the room with the review link/u);
    assert.match(
      wake.content,
      /- line 1: satisfied · room_message expected present · observed present \(message \d+\) · baseline absent/u,
    );
    assert.match(wake.content, /still wanted\? not recorded/u);
    assert.equal(row(h, id).state, "fired");

    // Nothing was done for the owner: no Discord write, nothing settled.
    assert.equal(h.rest.calls.length, 0, "the proposed act never ran");
    assert.equal(owed(h), 1, "the wake is owed until the owner answers");
    h.timers.advance(2 * HOUR);
    assert.equal(
      owed(h),
      1,
      "re-pushed, still owed: never acked on its behalf",
    );
    assert.equal(row(h, id).wanted, null);

    const nonce = lastPromiseWake(shim).meta.nonce!;
    const settled = await h.call(shim, "promises", {
      settle: id,
      nonce,
      wanted: "keep",
      note: "answered; moving on",
    });
    assert.equal(settled.ok, true, settled.text);
    assert.match(settled.text, /settled: still wanted\? keep/u);
    assert.equal(owed(h), 0);
    const after = row(h, id);
    assert.equal(after.state, "settled");
    assert.equal(after.wanted, "keep");

    // One-shot: days later nothing fires again, and no promise was made for it.
    const wakes = promiseWakes(shim).length;
    h.timers.advance(3 * DAY);
    assert.equal(promiseWakes(shim).length, wakes);
    assert.equal(h.store.promises.all("scribe").length, 1);
    const read = await h.call(shim, "promises", { read: id });
    assert.match(read.text, /still wanted\? keep, recorded by its owner/u);
  } finally {
    h.dispose();
  }
});

test("promise: one-shot: every is refused, and a plain ack marks the wake seen without answering for the owner", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const every = await h.call(shim, "promise", { ...BASE, every: "1h" });
    assert.equal(every.ok, false);
    assert.match(every.text, /one-shot/u);
    assert.equal(h.store.promises.all("scribe").length, 0);

    const id = await make(h, shim);
    h.timers.advance(10 * MINUTE);
    const nonce = lastPromiseWake(shim).meta.nonce!;
    const acked = await h.call(shim, "ack", { nonce });
    assert.equal(acked.ok, true, acked.text);
    assert.equal(owed(h), 0);
    assert.equal(row(h, id).state, "fired", "seen is not settled");
    assert.equal(row(h, id).wanted, null);
    // The schedule behind it fired once and is done.
    const schedule = h.store.wakes.schedule(Number(row(h, id).schedule_id));
    assert.equal(schedule?.kind, "at");
    assert.equal(schedule?.state, "done");
  } finally {
    h.dispose();
  }
});

test("promise refusal: hash-conflict: the same key with another payload is refused and changes nothing; the same payload dedupes", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim);
    const before = storeHash(h);

    const again = await h.call(shim, "promise", BASE);
    assert.equal(again.ok, true, again.text);
    assert.match(
      again.text,
      new RegExp(`^deduped: promise ${id} \\(pending\\)`, "u"),
    );
    assert.equal(storeHash(h), before, "a dedupe writes nothing");

    for (const change of [
      { body: "a different letter under the same key" },
      { in_seconds: 900 },
      { proposed_first_act: "something else" },
      { assumed: [{ ...LINE, settle: { ...LINE.settle, expect: "absent" } }] },
    ]) {
      const conflict = await h.call(shim, "promise", { ...BASE, ...change });
      assert.equal(conflict.ok, false, JSON.stringify(change));
      assert.match(
        conflict.text,
        new RegExp(
          `^hash-conflict: idem_key "review-ask-1" already names promise ${id} \\(pending\\) with a different payload`,
          "u",
        ),
      );
      assert.match(conflict.text, /nothing changed/u);
      assert.equal(storeHash(h), before, "a conflict writes nothing");
    }
    const read = await h.call(shim, "promises", { read: id });
    assert.match(read.text, /> Asked in the room for a look/u);
    assert.equal(h.store.promises.all("scribe").length, 1);

    // The key is the owner's: another session's same key is its own promise.
    const other = h.attach("scribe", { sessionId: B });
    const theirs = await make(h, other, { body: "B's own" });
    assert.notEqual(theirs, id);
  } finally {
    h.dispose();
  }
});

test("promise refusal: unknown: evidence that can't be read is unknown, never satisfied or broken, and the promise is otherwise untouched", async () => {
  let fail = false;
  const flaky: SettleCheck = {
    expects: ["up"],
    parse: () => ({}),
    read: (_spec, reader) => {
      if (fail) {
        throw new Error("source down");
      }
      return { ok: true, value: "up", source: "test", at: reader.now };
    },
  };
  const h = harness(undefined, { promiseChecks: { flaky } });
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim, {
      assumed: [
        {
          claim: "a chat this ear doesn't route",
          settle: {
            check: "room_message",
            chat_id: UNROUTED,
            author_id: PRINCIPAL,
            expect: "present",
          },
        },
        {
          claim: "the flaky source stays up",
          settle: { check: "flaky", expect: "up" },
        },
      ],
    });
    fail = true;
    h.timers.advance(10 * MINUTE);
    const wake = lastPromiseWake(shim);
    assert.match(
      wake.content,
      new RegExp(
        `- line 1: unknown · room_message expected present · observed unreadable: chat ${UNROUTED} does not route to ear scribe: not evidence this promise can read`,
        "u",
      ),
    );
    assert.match(
      wake.content,
      /- line 2: unknown · flaky expected up · observed unreadable: the read failed \(Error\) · baseline up/u,
    );
    assert.doesNotMatch(wake.content, /line \d: (satisfied|broken|changed)/u);
    // Unknown is reported, not acted on: fired and owed, no verdict, nothing sent.
    assert.equal(row(h, id).state, "fired");
    assert.equal(row(h, id).wanted, null);
    assert.equal(h.rest.calls.length, 0);
  } finally {
    h.dispose();
  }
});

/** A CLI client's SessionStart release, as `frond-ear release --hook` sends it. */
async function release(
  h: H,
  fields: { sessionId: string; source: string; hostPid?: number },
): Promise<{ ok: boolean; text: string }> {
  const cli = h.attach(undefined, { role: "cli" });
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await cli.send({ type: "release", id, ear: "scribe", ...fields });
  const result = cli.connection.results().find((item) => item.id === id);
  assert.ok(result, "release answered");
  return result;
}

const HOST_PID = 4242;
const C = "cccccccc-1111-2222-3333-444444444444";

test("promise custody: another session holding the ear at the due time is no proof the owner's authority ended: it waits, and fires for the owner when it is back", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a);
    // A stray attach (another process; a claude mcp list, say) takes the ear before due.
    const stray = h.attach("scribe", { sessionId: B });
    h.timers.advance(30 * MINUTE);
    assert.equal(row(h, id).state, "pending", "it waits for its owner");
    assert.equal(row(h, id).observed, null, "nothing is read for the stray");
    assert.equal(promiseWakes(stray).length, 0);
    for (const event of stray.connection.events()) {
      assert.doesNotMatch(event.content, /Asked in the room/u);
    }
    const refused = await h.call(stray, "promises", { drop: id });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /only the session that owns promise/u);

    // The owner holds the ear again, within the expiry: it fires for the owner.
    const back = h.attach("scribe", { sessionId: A });
    h.timers.advance(0);
    assert.equal(row(h, id).state, "fired");
    const wake = lastPromiseWake(back);
    assert.equal(wake.meta.promise_state, "fired");
    assert.match(wake.content, /> Asked in the room for a look/u);
    assert.equal(promiseWakes(stray).length, 0);
  } finally {
    h.dispose();
  }
});

test("promise custody: expiry while it waits behind another holder ends it expired-unsettled, never orphaned", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a, { expires_in_seconds: 3600 });
    h.attach("scribe", { sessionId: B });
    h.timers.advance(30 * MINUTE);
    assert.equal(row(h, id).state, "pending");
    h.timers.advance(HOUR);
    assert.equal(row(h, id).state, "expired-unsettled");
    assert.equal(row(h, id).wanted, null);
    const back = h.attach("scribe", { sessionId: A });
    assert.match(
      lastPromiseWake(back).content,
      /it never fired: its owner did not hold the ear between its due time and its expiry/u,
    );
  } finally {
    h.dispose();
  }
});

test("promise refusal: orphaned: positive evidence the owner was reset (its own Claude process turned to another session) ends it orphaned, receipt to the owner alone", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A, hostPids: [77, HOST_PID] });
    const id = await make(h, shim);
    // A hook from another Claude process is not evidence about this one: nothing moves.
    const other = await release(h, {
      sessionId: C,
      source: "clear",
      hostPid: 9999,
    });
    assert.equal(other.ok, false);
    assert.equal(row(h, id).state, "pending");

    // A /clear in the owner's own process: the SessionStart hook proves the turn.
    const cleared = await release(h, {
      sessionId: C,
      source: "clear",
      hostPid: HOST_PID,
    });
    assert.equal(cleared.ok, true, cleared.text);
    const ended = row(h, id);
    assert.equal(
      ended.state,
      "orphaned",
      "ended at the evidence, not the due time",
    );
    assert.equal(ended.wanted, null, "orphaned is not a drop");
    assert.equal(ended.observed, null, "never read for the successor");
    assert.equal(
      h.store.wakes.schedule(Number(ended.schedule_id))?.state,
      "orphaned",
    );
    // The successor, through the very same shim, is never shown it.
    h.timers.advance(30 * MINUTE);
    assert.equal(promiseWakes(shim).length, 0);
    for (const event of shim.connection.events()) {
      assert.doesNotMatch(event.content, /Asked in the room/u);
    }
    const settle = await h.call(shim, "promises", {
      settle: id,
      nonce: "x",
      wanted: "keep",
    });
    assert.equal(settle.ok, false);

    // The receipt is the reset owner's: shown if that session ever holds the ear again.
    const resumed = await release(h, {
      sessionId: A,
      source: "resume",
      hostPid: HOST_PID,
    });
    assert.equal(resumed.ok, true, resumed.text);
    const receipt = lastPromiseWake(shim);
    assert.equal(receipt.meta.promise_state, "orphaned");
    assert.match(
      receipt.content,
      /ended orphaned at .*: its owner's session aaaaaaaa was reset: the Claude process holding the ear turned to session cccccccc \(a clear hook from the holding shim's own Claude process\)\. A promise is never handed to a successor/u,
    );
    assert.equal(
      row(h, id).state,
      "orphaned",
      "a resume back doesn't revive it",
    );
    assert.equal(h.rest.calls.length, 0);
  } finally {
    h.dispose();
  }
});

test("promise refusal: cancelled: its ear removed from the config revokes its authority; it ends cancelled with a receipt, distinct from orphaned", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a);
    h.daemon.reloadConfig(
      testConfig({
        ears: {
          other: {
            target: "claude-channel",
            attachCanary: false,
            channels: { [CHANNEL]: { mode: "mentions" } },
          },
        },
      }),
    );
    const ended = row(h, id);
    assert.equal(ended.state, "cancelled");
    assert.equal(ended.wanted, null, "cancelled is not the owner's drop");
    assert.match(
      String(ended.end_reason),
      /removed from this daemon's config/u,
    );
    assert.equal(
      h.store.wakes.schedule(Number(ended.schedule_id))?.state,
      "cancelled",
    );
    // Back in the config, nothing revives it; the owner gets the receipt.
    h.daemon.reloadConfig(testConfig());
    const back = h.attach("scribe", { sessionId: A });
    h.timers.advance(30 * MINUTE);
    assert.equal(row(h, id).state, "cancelled");
    const receipt = lastPromiseWake(back);
    assert.equal(receipt.meta.promise_state, "cancelled");
    assert.match(
      receipt.content,
      /ended cancelled at .*: its ear scribe was removed from this daemon's config, which revokes the authority it was made under\. It is handed to no one/u,
    );
    assert.doesNotMatch(
      receipt.content,
      /line 1: (satisfied|broken|changed|unknown)/u,
    );
  } finally {
    h.dispose();
  }
});

test("promise: due while nobody holds the ear, it waits for its owner (never a successor) and fires when the owner is back", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a);
    a.close();
    h.timers.advance(30 * MINUTE);
    assert.equal(
      row(h, id).state,
      "pending",
      "nobody known holds it: it waits",
    );
    const back = h.attach("scribe", { sessionId: A });
    h.timers.advance(0);
    assert.equal(row(h, id).state, "fired");
    assert.equal(lastPromiseWake(back).meta.promise_state, "fired");
  } finally {
    h.dispose();
  }
});

test("promise refusal: expired-unsettled: fired and seen but never answered, it expires unsettled with a receipt, never inferred as a drop", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim, { expires_in_seconds: 3600 });
    h.timers.advance(10 * MINUTE);
    const nonce = lastPromiseWake(shim).meta.nonce!;
    await h.call(shim, "ack", { nonce });
    h.timers.advance(HOUR);
    const ended = row(h, id);
    assert.equal(ended.state, "expired-unsettled");
    assert.equal(ended.wanted, null, "expiry never records an answer");
    const receipt = lastPromiseWake(shim);
    assert.equal(receipt.meta.promise_state, "expired-unsettled");
    assert.match(
      receipt.content,
      /ended expired-unsettled at .*: it fired and its owner recorded no answer before it expired\. frond-ear infers neither keep nor drop/u,
    );
    // Too late to answer: the state is final, and a refusal changes nothing.
    const before = storeHash(h);
    const late = await h.call(shim, "promises", {
      settle: id,
      nonce,
      wanted: "drop",
    });
    assert.equal(late.ok, false);
    assert.match(
      late.text,
      /is expired-unsettled: only a fired promise is settled/u,
    );
    assert.equal(storeHash(h), before);
  } finally {
    h.dispose();
  }
});

test("promise refusal: expired-unsettled: a promise that never fired (owner away past expiry) expires unsettled too", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a, { expires_in_seconds: 3600 });
    a.close();
    h.timers.advance(2 * HOUR);
    assert.equal(row(h, id).state, "expired-unsettled");
    assert.equal(row(h, id).fired_at, null);
    const back = h.attach("scribe", { sessionId: A });
    assert.match(
      lastPromiseWake(back).content,
      /it never fired: its owner did not hold the ear between its due time and its expiry/u,
    );
  } finally {
    h.dispose();
  }
});

/** Fires `id` (due in 10 min) and settles it keep. */
async function fireAndKeep(h: H, shim: Shim, id: number): Promise<void> {
  h.timers.advance(10 * MINUTE);
  const wake = lastPromiseWake(shim);
  assert.equal(wake.meta.promise_id, String(id));
  const settled = await h.call(shim, "promises", {
    settle: id,
    nonce: wake.meta.nonce,
    wanted: "keep",
  });
  assert.equal(settled.ok, true, settled.text);
}

test("promise bounds: a chain stops at max_chain with a bound-reached receipt; one live promise per chain; a chain doesn't fork", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const first = await make(h, shim, { idem_key: "c1", max_chain: 2 });
    const early = await h.call(shim, "promise", {
      ...BASE,
      idem_key: "c2",
      continues: first,
    });
    assert.equal(early.ok, false);
    assert.match(early.text, /is still pending: one live promise per chain/u);
    await fireAndKeep(h, shim, first);

    const raise = await h.call(shim, "promise", {
      ...BASE,
      idem_key: "c2",
      continues: first,
      max_chain: 10,
    });
    assert.equal(raise.ok, false);
    assert.match(raise.text, /a continuation takes its chain's bounds/u);

    const second = await make(h, shim, { idem_key: "c2", continues: first });
    assert.match(
      (await h.call(shim, "promises", { read: second })).text,
      new RegExp(`hop 2 of 2 in chain ${first}`, "u"),
    );
    const fork = await h.call(shim, "promise", {
      ...BASE,
      idem_key: "c2b",
      continues: first,
    });
    assert.equal(fork.ok, false);
    assert.match(
      fork.text,
      new RegExp(`already continued by promise ${second}`, "u"),
    );
    await fireAndKeep(h, shim, second);

    const third = await h.call(shim, "promise", {
      ...BASE,
      idem_key: "c3",
      continues: second,
    });
    assert.equal(third.ok, false);
    assert.match(
      third.text,
      /^bound-reached: hop 3 would pass the chain's max_chain of 2\. Promise \d+ records it as the chain's terminal receipt/u,
    );
    const receipt = h.store.promises
      .all("scribe")
      .find((item) => item.state === "bound-reached");
    assert.ok(receipt);
    assert.equal(receipt.scheduleId, null, "no trigger was set");
    assert.equal(receipt.letterId, null);
    const wakes = promiseWakes(shim).length;
    h.timers.advance(2 * DAY);
    assert.equal(
      promiseWakes(shim).length,
      wakes,
      "nothing fires past the bound",
    );
  } finally {
    h.dispose();
  }
});

test("promise bounds: a chain stops when its evidence reads would pass max_cost", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const tooSmall = await h.call(shim, "promise", { ...BASE, max_cost: 1 });
    assert.equal(tooSmall.ok, false);
    assert.match(tooSmall.text, /past its max_cost of 1; nothing was made/u);
    assert.equal(h.store.promises.all("scribe").length, 0);

    const first = await make(h, shim, { idem_key: "k1", max_cost: 4 });
    await fireAndKeep(h, shim, first);
    const second = await make(h, shim, { idem_key: "k2", continues: first });
    await fireAndKeep(h, shim, second);
    const third = await h.call(shim, "promise", {
      ...BASE,
      idem_key: "k3",
      continues: second,
    });
    assert.equal(third.ok, false);
    assert.match(
      third.text,
      /^bound-reached: its 2 evidence reads would bring the chain to 6, past its max_cost of 4/u,
    );
  } finally {
    h.dispose();
  }
});

test("promise: a settle check reads and never writes: the store refuses a check's write, which reads as unknown", async () => {
  const sneaky: SettleCheck = {
    expects: ["ok"],
    parse: () => ({}),
    read: (_spec, reader) => {
      h.store.setRuntimeState("promise.sneaky", String(reader.now));
      return { ok: true, value: "ok", source: "test", at: reader.now };
    },
  };
  const h = harness(undefined, { promiseChecks: { sneaky } });
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim, {
      assumed: [
        LINE,
        {
          claim: "a check that tries to write",
          settle: { check: "sneaky", expect: "ok" },
        },
      ],
    });
    assert.equal(h.store.runtimeState("promise.sneaky"), undefined);
    h.timers.advance(10 * MINUTE);
    assert.equal(h.store.runtimeState("promise.sneaky"), undefined);
    assert.match(
      lastPromiseWake(shim).content,
      /- line 2: unknown · sneaky expected ok · observed unreadable: the read failed \(Error\)/u,
    );
    assert.equal(row(h, id).state, "fired");

    // The evaluation itself, hashed: the whole store is the same before and after.
    const lines = JSON.parse(String(row(h, id).lines)) as PromiseLine[];
    const reader: EvidenceReader = {
      ear: "scribe",
      owner: A,
      now: h.clock.now(),
      routed: () => true,
      anchor: (chat) => h.store.chatAnchor(chat),
      messageAfter: (chat, author, cursor) =>
        h.store.messageAfter("scribe", chat, author, cursor),
      catchUpOwed: (chat) => h.store.catchUpOwed(chat),
      readBackGap: () => null,
      schedule: (scheduleId) => h.store.wakes.schedule(scheduleId),
    };
    const before = storeHash(h);
    const observed = h.store.readOnly(() => observe(lines, reader, { sneaky }));
    assert.equal(
      storeHash(h),
      before,
      "a settle read leaves the store as it was",
    );
    assert.equal(observed[1]!.ok, false);
    // And the connection writes again afterwards.
    h.store.setRuntimeState("after", "1");
    assert.equal(h.store.runtimeState("after"), "1");
  } finally {
    h.dispose();
  }
});

test("promise: an observer that is not the owner can't settle, drop or read it, nor drop its letter through letters", async () => {
  const h = harness();
  try {
    const a = h.attach("scribe", { sessionId: A });
    const id = await make(h, a, { in_seconds: 3 * 3600 });
    const letterId = Number(row(h, id).letter_id);
    const scheduleId = Number(row(h, id).schedule_id);
    // The owner's own schedule tool can't cancel the trigger behind its promise either.
    const cancel = await h.call(a, "schedules", { cancel: scheduleId });
    assert.equal(cancel.ok, false);
    assert.match(cancel.text, /is promise \d+'s trigger/u);

    const b = h.attach("scribe", { sessionId: B });
    const before = storeHash(h);
    for (const [args, pattern] of [
      [
        { settle: id, nonce: "x", wanted: "keep" },
        /only the session that owns promise/u,
      ],
      [{ drop: id }, /only the session that owns promise/u],
    ] as const) {
      const refused = await h.call(b, "promises", args);
      assert.equal(refused.ok, false, JSON.stringify(args));
      assert.match(refused.text, pattern);
    }
    const read = await h.call(b, "promises", { read: id });
    assert.match(
      read.text,
      /owned by session aaaaaaaa \(its letter, claims and key are shown only to it\)/u,
    );
    assert.doesNotMatch(read.text, /Asked in the room|review-ask-1/u);
    // The letters tools never see a promise's letter, so can't drop it.
    const listed = await h.call(b, "letters");
    assert.doesNotMatch(listed.text, new RegExp(`letter ${letterId}\\b`, "u"));
    const dropped = await h.call(b, "letters", { drop: letterId });
    assert.match(dropped.text, /^0 letters dropped/u);
    const all = await h.call(b, "letters", { drop: "all" });
    assert.match(all.text, /^0 letters dropped/u);
    // A CLI client is no ear's session at all.
    const cli = h.attach(undefined, { role: "cli" });
    const fromCli = await h.call(cli, "promises", { drop: id });
    assert.equal(fromCli.ok, false);
    assert.equal(storeHash(h), before, "every refusal changed nothing");

    // The owner, back, still has it whole and can drop it.
    const back = h.attach("scribe", { sessionId: A });
    assert.match(
      (await h.call(back, "promises", { read: id })).text,
      /> Asked in the room for a look/u,
    );
    const drop = await h.call(back, "promises", {
      drop: id,
      note: "not needed",
    });
    assert.equal(drop.ok, true, drop.text);
    assert.equal(row(h, id).state, "dropped");
    assert.equal(row(h, id).wanted, "drop");
    assert.equal(h.store.wakes.schedule(scheduleId)?.state, "cancelled");
  } finally {
    h.dispose();
  }
});

test("promise ledger: the schema itself refuses a payload rewrite, a reopened terminal state, an inferred answer, and a promise letter's deletion", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const id = await make(h, shim, { expires_in_seconds: 3600 });
    const letterId = Number(row(h, id).letter_id);
    const db = new DatabaseSync(join(h.directory, "ear.db"));
    try {
      assert.throws(
        () =>
          db
            .prepare("UPDATE promises SET payload_hash = 'x' WHERE id = ?")
            .run(id),
        /payload is immutable/u,
      );
      assert.throws(
        () =>
          db
            .prepare("UPDATE letters SET body = 'x' WHERE id = ?")
            .run(letterId),
        /letter is part of its payload/u,
      );
      assert.throws(
        () => db.prepare("DELETE FROM letters WHERE id = ?").run(letterId),
        /goes only with its promise/u,
      );
      assert.throws(
        () =>
          db
            .prepare(
              "UPDATE promises SET state = 'expired-unsettled', wanted = 'drop' WHERE id = ?",
            )
            .run(id),
        /CHECK constraint failed/u,
      );
    } finally {
      db.close();
    }
    h.timers.advance(2 * HOUR);
    assert.equal(row(h, id).state, "expired-unsettled");
    const db2 = new DatabaseSync(join(h.directory, "ear.db"));
    try {
      assert.throws(
        () =>
          db2
            .prepare("UPDATE promises SET state = 'pending' WHERE id = ?")
            .run(id),
        /terminal state is final/u,
      );
    } finally {
      db2.close();
    }
  } finally {
    h.dispose();
  }
});

test("promise: refuses what it can't hold, rather than trimming it", async () => {
  const h = harness();
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const refused = async (args: Record<string, unknown>, pattern: RegExp) => {
      const result = await h.call(shim, "promise", { ...BASE, ...args });
      assert.equal(result.ok, false, JSON.stringify(args));
      assert.match(result.text, pattern);
    };
    await refused({ idem_key: "" }, /idem_key is required/u);
    await refused({ assumed: [] }, /at least one \{claim, settle\} line/u);
    await refused({ assumed: [{ claim: "x" }] }, /settle is required/u);
    await refused(
      { assumed: [{ claim: "x", settle: { check: "shell", expect: "0" } }] },
      /settle\.check must be one of room_message, schedule_state: built-in reads, never code/u,
    );
    await refused(
      {
        assumed: [{ claim: "x", settle: { ...LINE.settle, expect: "maybe" } }],
      },
      /settle\.expect for room_message must be one of present, absent/u,
    );
    await refused(
      { assumed: [{ claim: "x", settle: { ...LINE.settle, command: "rm" } }] },
      /settle room_message takes no command/u,
    );
    await refused({ in_seconds: 30 }, /at least 60 seconds from now/u);
    await refused(
      { in_seconds: 600, at: "2026-12-09T00:00:00Z" },
      /exactly one of at or in_seconds/u,
    );
    await refused(
      { in_seconds: (8 * DAY) / 1000 },
      /expires_in_seconds must be an integer from 60 to 604800|after it expires/u,
    );
    await refused({ reason: "" }, /reason is required/u);
    assert.equal(h.store.promises.all("scribe").length, 0);
    // A session frond-ear can't name owns nothing.
    const anonymous = h.attach("scribe");
    const nobody = await h.call(anonymous, "promise", BASE);
    assert.equal(nobody.ok, false);
    assert.match(nobody.text, /does not know this session's id/u);
  } finally {
    h.dispose();
  }
});

test("promise: a crash inside the fire transaction leaves it pending with no occurrence; after a restart it fires once", async () => {
  const h1 = harness();
  const path = join(h1.directory, "ear.db");
  try {
    const shim = h1.attach("scribe", { sessionId: A });
    const id = await make(h1, shim);
    // The occurrence, the schedule step and the state change are one transaction: abort
    // the last of them, as a crash between them would, and none of it may survive.
    const side = new DatabaseSync(path);
    side.exec(`CREATE TRIGGER crash BEFORE UPDATE OF state ON promises
               BEGIN SELECT RAISE(ABORT, 'crash'); END;`);
    h1.timers.advance(10 * MINUTE);
    const count = (sql: string) => (side.prepare(sql).get() as { n: number }).n;
    assert.equal(count("SELECT COUNT(*) AS n FROM wakes"), 0);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM schedules WHERE state = 'active'"),
      1,
    );
    assert.equal(row(h1, id).state, "pending");
    assert.equal(promiseWakes(shim).length, 0);
    side.exec("DROP TRIGGER crash");
    side.close();
    h1.daemon.shutdown();
    h1.store.close();

    const h2 = harness(testConfig(), { path });
    try {
      h2.clock.value = h1.clock.now();
      const again = h2.attach("scribe", { sessionId: A });
      h2.timers.advance(1);
      assert.equal(promiseWakes(again).length, 1);
      assert.equal(lastPromiseWake(again).meta.promise_id, String(id));
      assert.equal(row(h1, id).state, "fired", "h2 runs on h1's store file");
      h2.timers.advance(10 * MINUTE);
      assert.equal(
        h2.store.wakes.owed("scribe").length,
        1,
        "one occurrence, re-pushed, never a second",
      );
    } finally {
      h2.dispose();
    }
  } finally {
    try {
      h1.store.close();
    } catch {
      // already closed
    }
    rmSync(h1.directory, { recursive: true, force: true });
  }
});

// ---- room_message freshness: source order, never admission order -----------------

/** A real clock for snowflake order: Discord ids carry their creation time. */
const T = Date.parse("2026-12-09T12:00:00Z");

/** The lowest snowflake for a message created at `ms`, plus `n`. */
function sf(ms: number, n = 0): string {
  return ((BigInt(ms) - 1_420_070_400_000n) << 22n) + BigInt(n) + "";
}

/** Lets the read-back's awaits run (RecordingRest answers at once). */
async function settled(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** History as Discord's REST API returns it: newest first, at most `limit`, no guild_id. */
function historyOf(
  channels: Record<string, DiscordMessage[]>,
): (channelId: string, limit: number) => DiscordMessage[] {
  return (channelId, limit) => {
    const list = channels[channelId];
    if (list === undefined) {
      throw new Error("history unavailable");
    }
    return [...list]
      .reverse()
      .slice(0, limit)
      .map((item) => {
        const copy = { ...item };
        delete copy.guild_id;
        return copy;
      });
  };
}

const LINE_FROM = (author: string, claim: string) => ({
  claim,
  settle: {
    check: "room_message",
    chat_id: ROOM,
    author_id: author,
    expect: "present",
  },
});

test("promise: room_message counts by source order: a pre-promise message a reconnect's read-back admits after issue is excluded; a post-issue one read back counts", async () => {
  const room: DiscordMessage[] = [];
  const h = harness(testConfig(), {
    now: T,
    history: historyOf({ [ROOM]: room }),
  });
  try {
    const shim = h.attach("scribe", { sessionId: A });
    // The room's anchor: the newest message heard there before the promise.
    const early = message({
      id: sf(T - HOUR),
      channel_id: ROOM,
      author: { id: AMBIENT, username: "someone" },
    });
    room.push(early);
    assert.equal(h.daemon.ingest(early), "inserted");
    const id = await make(h, shim, {
      assumed: [
        LINE_FROM(PRINCIPAL, "figs speaks after my ask"),
        LINE_FROM(PEER_BOT, "the peer speaks after my ask"),
      ],
    });

    // The Gateway session dropped: figs had spoken 10 min BEFORE the promise, the peer 3 min after.
    const before = message({
      id: sf(T - 10 * MINUTE),
      channel_id: ROOM,
      author: { id: PRINCIPAL, username: "figs" },
      content: "said before the promise",
    });
    const after = message({
      id: sf(T + 3 * MINUTE),
      channel_id: ROOM,
      author: { id: PEER_BOT, username: "peer" },
      content: "said after the promise",
    });
    room.push(before, after);
    h.timers.advance(5 * MINUTE);
    h.daemon.gatewayReady();
    await settled();
    // Both were admitted after the promise was made (the read-back ran at T+5m).
    const db = new DatabaseSync(join(h.directory, "ear.db"), {
      readOnly: true,
    });
    try {
      const admitted = db
        .prepare(
          "SELECT message_id AS id, created_at AS at FROM events WHERE message_id IN (?, ?) ORDER BY id",
        )
        .all(before.id, after.id) as Array<{ id: string; at: number }>;
      assert.equal(admitted.length, 2, "both read back");
      for (const item of admitted) {
        assert.ok(item.at > T, "admitted after issue");
      }
    } finally {
      db.close();
    }

    h.timers.advance(5 * MINUTE);
    const wake = lastPromiseWake(shim);
    assert.match(
      wake.content,
      new RegExp(
        `- line 1: broken · room_message expected present · observed absent · baseline absent`,
        "u",
      ),
      "figs's pre-promise message, read back late, is not fresh evidence",
    );
    assert.match(
      wake.content,
      new RegExp(
        `- line 2: satisfied · room_message expected present · observed present \\(message ${after.id}\\)`,
        "u",
      ),
      "a post-issue message counts, however late it was admitted",
    );
    assert.match(
      wake.content,
      new RegExp(`ids after ${sf(T)} in source order`, "u"),
    );
    const cursor = (
      JSON.parse(String(row(h, id).baseline)) as Array<{ cursor?: string }>
    )[0]!.cursor;
    assert.equal(
      cursor,
      sf(T),
      "pinned at issue: the later of the anchor and the issue instant",
    );
  } finally {
    h.dispose();
  }
});

test("promise: room_message reads unknown, not absent, when its chat's read-back after a reconnect failed", async () => {
  const h = harness(testConfig(), { now: T, history: historyOf({}) });
  try {
    const shim = h.attach("scribe", { sessionId: A });
    const early = message({
      id: sf(T - HOUR),
      channel_id: ROOM,
      author: { id: AMBIENT, username: "someone" },
    });
    assert.equal(h.daemon.ingest(early), "inserted");
    const id = await make(h, shim);
    // A fresh Gateway session, and the room's history can't be read. The read-back still
    // settles the chat (the session is told of the gap), so the gap is the evidence.
    h.timers.advance(MINUTE);
    h.daemon.gatewayReady();
    await settled();
    assert.equal(
      h.store.catchUpOwed(ROOM),
      false,
      "a failed read-back settles",
    );
    h.timers.advance(10 * MINUTE);
    assert.match(
      lastPromiseWake(shim).content,
      new RegExp(
        `- line 1: unknown · room_message expected present · observed unreadable: chat ${ROOM}'s ledger may lack messages after the cursor \\(ids after \\d+ through \\d+ may be unread: read-back at .* failed: Discord did not answer\\): absence can't be shown`,
        "u",
      ),
    );
    assert.equal(row(h, id).state, "fired");
  } finally {
    h.dispose();
  }
});

// ---- read-back gaps are durable: a restart or a later run can't turn unknown into absent ----

const ABSENT_LINE = {
  claim: "figs has not answered yet",
  settle: {
    check: "room_message",
    chat_id: ROOM,
    author_id: PRINCIPAL,
    expect: "absent",
  },
};

/** The promise wake for `id`, the last one pushed to `shim`. */
function wakeFor(shim: Shim, id: number) {
  const all = promiseWakes(shim).filter(
    (event) => event.meta.promise_id === String(id),
  );
  const event = all[all.length - 1];
  assert.ok(event, `a wake for promise ${id}`);
  return event;
}

const UNKNOWN_GAP = new RegExp(
  `- line 1: unknown · room_message expected absent · observed unreadable: chat ${ROOM}'s ledger may lack messages after the cursor`,
  "u",
);
const SATISFIED_ABSENT =
  /- line 1: satisfied · room_message expected absent · observed absent/u;

/**
 * Daemon generations on one store file: `next` stops the current daemon and closes its
 * store, then opens the same file in a new daemon at the same time (a restart).
 */
function generations(config: Config) {
  const all: H[] = [];
  let history: Record<string, DiscordMessage[]> = {};
  const first = harness(config, {
    now: T,
    history: (chat, limit) => historyOf(history)(chat, limit),
  });
  all.push(first);
  const path = join(first.directory, "ear.db");
  return {
    path,
    get h(): H {
      return all[all.length - 1]!;
    },
    setHistory(next: Record<string, DiscordMessage[]>) {
      history = next;
    },
    restart(): H {
      const previous = all[all.length - 1]!;
      previous.daemon.shutdown();
      previous.store.close();
      const next = harness(config, {
        path,
        now: previous.clock.now(),
        history: (chat, limit) => historyOf(history)(chat, limit),
      });
      all.push(next);
      return next;
    },
    dispose() {
      const last = all[all.length - 1]!;
      try {
        last.daemon.shutdown();
        last.store.close();
      } catch {
        // already closed
      }
      for (const item of all) {
        rmSync(item.directory, { recursive: true, force: true });
      }
    },
  };
}

function early(): DiscordMessage {
  return message({
    id: sf(T - HOUR),
    channel_id: ROOM,
    author: { id: AMBIENT, username: "someone" },
  });
}

function ambientAt(ms: number, chat = ROOM): DiscordMessage {
  return message({
    id: sf(ms),
    channel_id: chat,
    author: { id: AMBIENT, username: "someone" },
  });
}

test("promise gap: a failed read-back stays unknown across a daemon restart", async () => {
  const g = generations(testConfig());
  try {
    const first = g.h;
    let shim = first.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(first.daemon.ingest(anchor), "inserted");
    const id = await make(first, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    first.timers.advance(MINUTE);
    first.daemon.gatewayReady(); // ROOM's history is unavailable: the read-back fails
    await settled();
    assert.equal(
      first.store.catchUpOwed(ROOM),
      false,
      "a failed read-back settles",
    );
    assert.equal(
      first.store.chatGaps(ROOM)[0]?.after,
      anchor.id,
      "but its gap is kept",
    );

    const second = g.restart();
    shim = second.attach("scribe", { sessionId: A });
    second.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_GAP);
    assert.doesNotMatch(wakeFor(shim, id).content, SATISFIED_ABSENT);
  } finally {
    g.dispose();
  }
});

test("promise gap: a chat the read-back skipped (limits.catchUpChats) stays unknown across a daemon restart", async () => {
  const g = generations(testConfig({ limits: { catchUpChats: 1 } }));
  try {
    const first = g.h;
    let shim = first.attach("scribe", { sessionId: A });
    assert.equal(first.daemon.ingest(early()), "inserted");
    // A more recently active chat takes the one read-back slot; ROOM is skipped.
    const busier = ambientAt(T - 30 * MINUTE, SILENT);
    assert.equal(first.daemon.ingest(busier), "inserted");
    g.setHistory({ [SILENT]: [busier], [ROOM]: [early()] });
    const id = await make(first, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    first.timers.advance(MINUTE);
    first.daemon.gatewayReady();
    await settled();
    assert.deepEqual(
      first.rest.calls.map((call) => call.channelId),
      [SILENT],
      "only the busier chat was read",
    );

    const second = g.restart();
    shim = second.attach("scribe", { sessionId: A });
    second.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_GAP);
  } finally {
    g.dispose();
  }
});

test("promise gap: a truncated read-back stays unknown across a restart, and a later complete run that starts above the gap can't clear it", async () => {
  const g = generations(testConfig({ limits: { catchUpMessages: 2 } }));
  try {
    const first = g.h;
    let shim = first.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(first.daemon.ingest(anchor), "inserted");
    const late = await make(first, shim, {
      idem_key: "late",
      assumed: [ABSENT_LINE],
      in_seconds: 3600,
    });
    // Three messages after the promise while the Gateway session was down; a page holds two.
    first.timers.advance(4 * MINUTE);
    const after = [1, 2, 3].map((n) => ambientAt(T + n * MINUTE));
    g.setHistory({ [ROOM]: [anchor, ...after] });
    first.daemon.gatewayReady();
    await settled();
    const gaps = first.store.chatGaps(ROOM);
    assert.equal(gaps.length, 1, "the full page's gap is recorded");
    assert.equal(gaps[0]!.after, anchor.id);
    assert.equal(gaps[0]!.through, (BigInt(after[1]!.id) - 1n).toString());
    // A promise made after the gap has its cursor past it.
    const fresh = await make(first, shim, {
      idem_key: "fresh",
      assumed: [ABSENT_LINE],
      in_seconds: 600,
    });

    let next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.timers.advance(10 * MINUTE);
    assert.match(
      wakeFor(shim, fresh).content,
      SATISFIED_ABSENT,
      "a gap below a promise's cursor is not its concern",
    );

    // Restart again; a complete read-back now starts at the moved anchor (the newest
    // message read back), above the gap: it can't show the gap was read, so it stays.
    next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    assert.equal(next.store.catchUpOwed(ROOM), false, "the run was complete");
    assert.equal(next.store.chatGaps(ROOM).length, 1, "the gap is kept");
    next.timers.advance(50 * MINUTE);
    assert.match(wakeFor(shim, late).content, UNKNOWN_GAP);
  } finally {
    g.dispose();
  }
});

test("promise gap: a later partial run doesn't clear a gap; a later complete run from below it does, and only then is absence absent", async () => {
  const g = generations(testConfig());
  try {
    const first = g.h;
    let shim = first.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(first.daemon.ingest(anchor), "inserted");
    const before = await make(first, shim, {
      idem_key: "before-complete",
      assumed: [ABSENT_LINE],
      in_seconds: 20 * 60,
    });
    const afterwards = await make(first, shim, {
      idem_key: "after-complete",
      assumed: [ABSENT_LINE],
      in_seconds: 40 * 60,
    });
    first.timers.advance(MINUTE);
    first.daemon.gatewayReady(); // fails: a gap
    await settled();

    // Restart; the next read-back fails again: a partial run, which must not clear.
    let next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.timers.advance(5 * MINUTE);
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(15 * MINUTE);
    assert.match(wakeFor(shim, before).content, UNKNOWN_GAP);

    // Restart; this read-back reads the whole room from the anchor (below the gap).
    next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    g.setHistory({ [ROOM]: [anchor] });
    next.daemon.gatewayReady();
    await settled();
    assert.equal(next.store.chatGaps(ROOM).length, 0, "covered and cleared");

    // Restart once more: cleared stays cleared, and only now is absence absent.
    next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, afterwards).content, SATISFIED_ABSENT);
  } finally {
    g.dispose();
  }
});
