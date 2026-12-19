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
  OTHER_BOT,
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
      coverage: (chat) => h.store.coverage("scribe", chat),
      alwaysStored: () => true,
      eventsPrunedBefore: () => h.store.eventsPrunedBefore(),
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
      /exactly one of at, in_seconds or after_turn_seconds/u,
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
        `- line 1: unknown · room_message expected present · observed unreadable: absence can't be shown: .*a read-back shows only history that survived, so it never proves absence`,
        "u",
      ),
      "figs's pre-promise message, read back late, is not fresh evidence (and the read-back proves no absence)",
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

// ---- absence needs positive proof: coverage, never the lack of a recorded gap ----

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

/** Line 1's held? verdict in a promise wake. */
function verdict(content: string): string {
  const found = /- line 1: (\w+) ·/u.exec(content)?.[1];
  assert.ok(found, content);
  return found;
}

const UNKNOWN_HOLE = new RegExp(
  `- line 1: unknown · room_message expected absent · observed unreadable: absence can't be shown: nothing proves frond-ear heard chat ${ROOM} for ear scribe, keeping every message author \\d+ sent, from id \\d+ through \\d+`,
  "u",
);
const SATISFIED_ABSENT =
  /- line 1: satisfied · room_message expected absent · observed absent \(heard through id \d+\)/u;

/** The scribe ear with ROOM taken out of its channels: ROOM is unrouted. */
function withoutRoom(
  limits: Record<string, number> = {},
  peers: string[] = [PEER_BOT],
): Config {
  return testConfig({
    peerAgents: peers,
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: {
          [CHANNEL]: { mode: "mentions" },
          [SILENT]: { mode: "silent" },
        },
      },
    },
    limits,
  });
}

/**
 * Daemon generations on one store file. `restart` stops the current daemon and closes its
 * store, then opens the same file in a new daemon at the same time; `crash` closes the store
 * without stopping the daemon first (nothing it would record at a stop is recorded).
 */
function generations(config: Config, start = T) {
  const all: H[] = [];
  let history: Record<string, DiscordMessage[]> = {};
  const read = (chat: string, limit: number) => historyOf(history)(chat, limit);
  const first = harness(config, { now: start, history: read });
  all.push(first);
  const path = join(first.directory, "ear.db");
  const next = (stop: boolean, with_: Config = config): H => {
    const previous = all[all.length - 1]!;
    if (stop) {
      previous.daemon.shutdown();
    }
    previous.store.close();
    const opened = harness(with_, {
      path,
      now: previous.clock.now(),
      history: read,
    });
    all.push(opened);
    return opened;
  };
  return {
    path,
    get h(): H {
      return all[all.length - 1]!;
    },
    setHistory(value: Record<string, DiscordMessage[]>) {
      history = value;
    },
    /** A restart, opening the new daemon on `with_` (the first config by default). */
    restart: (with_?: Config) => next(true, with_),
    crash: (with_?: Config) => next(false, with_),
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

/** The Gateway closed, where the build knows how to say so (an older one has no hook). */
function gatewayClosed(h: H): void {
  (h.daemon as unknown as { gatewayClosed?: () => void }).gatewayClosed?.();
}

test("promise coverage: 🕯's control: with catchUpMessages 0 a fresh READY reads nothing back, so absence after a restart is unknown", async () => {
  const g = generations(testConfig({ limits: { catchUpMessages: 0 } }));
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    assert.equal(g.h.daemon.ingest(early()), "inserted");
    const id = await make(g.h, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    g.h.timers.advance(MINUTE);
    const next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady(); // nothing owed, nothing read: no proof of the minute before
    await settled();
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: a temporary unroute then rebind leaves the unrouted span unproven: unknown", async () => {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.timers.advance(10 * MINUTE);
    const id = await make(g.h, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1800,
    });
    // Across a restart, the READY's complete read-back proves the seam: no hole yet.
    const next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(2 * MINUTE);
    next.daemon.reloadConfig(withoutRoom()); // ROOM unrouted: nothing there is kept
    next.timers.advance(3 * MINUTE);
    next.daemon.reloadConfig(testConfig()); // rebound: heard again from now
    next.timers.advance(25 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: continuous live hearing from issue to observation proves absence; a restart that only READY's complete read-back stitches does not (🪨)", async () => {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.timers.advance(10 * MINUTE);
    const live = await make(g.h, shim, {
      idem_key: "live",
      assumed: [ABSENT_LINE],
      in_seconds: 600,
    });
    const stitched = await make(g.h, shim, {
      idem_key: "stitched",
      assumed: [ABSENT_LINE],
      in_seconds: 1800,
    });
    g.h.timers.advance(10 * MINUTE);
    assert.match(wakeFor(shim, live).content, SATISFIED_ABSENT);

    const next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady(); // reads back from the anchor: shows what survived, no more
    await settled();
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, stitched).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: absence is unknown for an author frond-ear doesn't always keep, and once events after the promise may have been pruned", async () => {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    const shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.timers.advance(10 * MINUTE);
    const ambient = await make(g.h, shim, {
      idem_key: "ambient",
      assumed: [
        {
          ...ABSENT_LINE,
          settle: { ...ABSENT_LINE.settle, author_id: AMBIENT },
        },
      ],
      in_seconds: 600,
    });
    const pruned = await make(g.h, shim, {
      idem_key: "pruned",
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    g.h.timers.advance(10 * MINUTE);
    assert.match(
      wakeFor(shim, ambient).content,
      /- line 1: unknown · room_message expected absent · observed unreadable: absence can't be shown: frond-ear doesn't keep every message author \d+ sends/u,
    );
    g.h.daemon.reloadConfig(testConfig({ limits: { retentionMs: 60_000 } }));
    g.h.timers.advance(10 * MINUTE);
    assert.match(
      wakeFor(shim, pruned).content,
      /- line 1: unknown · room_message expected absent · observed unreadable: absence can't be shown: events from after the promise was made may have been pruned/u,
    );
  } finally {
    g.dispose();
  }
});

test("promise coverage: a failed read-back proves nothing: unknown across a daemon restart", async () => {
  const g = generations(testConfig());
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    assert.equal(g.h.daemon.ingest(early()), "inserted");
    const id = await make(g.h, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    g.h.timers.advance(MINUTE);
    g.h.daemon.gatewayReady(); // ROOM's history is unavailable: the read-back fails
    await settled();
    assert.equal(
      g.h.store.catchUpOwed(ROOM),
      false,
      "a failed read-back settles",
    );
    const next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady(); // fails again; live hearing alone can't reach back
    await settled();
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: a chat the read-back skipped (limits.catchUpChats) proves nothing: unknown across a daemon restart", async () => {
  const g = generations(testConfig({ limits: { catchUpChats: 1 } }));
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    assert.equal(g.h.daemon.ingest(early()), "inserted");
    // A more recently active chat takes the one read-back slot; ROOM is skipped.
    const busier = ambientAt(T - 30 * MINUTE, SILENT);
    assert.equal(g.h.daemon.ingest(busier), "inserted");
    g.setHistory({ [SILENT]: [busier], [ROOM]: [early()] });
    const id = await make(g.h, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1200,
    });
    g.h.timers.advance(MINUTE);
    g.h.daemon.gatewayReady();
    await settled();
    assert.deepEqual(
      g.h.rest.calls.map((call) => call.channelId),
      [SILENT],
      "only the busier chat was read",
    );
    const next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: a truncated read-back proves only its page: unknown across a restart, and a later complete run from the moved anchor can't fill the hole", async () => {
  const g = generations(testConfig({ limits: { catchUpMessages: 2 } }));
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    const late = await make(g.h, shim, {
      idem_key: "late",
      assumed: [ABSENT_LINE],
      in_seconds: 3600,
    });
    // Three messages after the promise while the Gateway session was down; a page holds two.
    g.h.timers.advance(4 * MINUTE);
    const after = [1, 2, 3].map((n) => ambientAt(T + n * MINUTE));
    g.setHistory({ [ROOM]: [anchor, ...after] });
    g.h.daemon.gatewayReady();
    await settled();
    assert.ok(
      g.h.store
        .coverage("scribe", ROOM)
        .some(
          (row) => row.from === after[1]!.id && /partial/u.test(row.source),
        ),
      "the page proves only from its oldest message",
    );
    // A promise made after the hole has its cursor past it.
    const fresh = await make(g.h, shim, {
      idem_key: "fresh",
      assumed: [ABSENT_LINE],
      in_seconds: 600,
    });
    let next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady(); // complete from the anchor (now the newest read back)
    await settled();
    next.timers.advance(10 * MINUTE);
    assert.match(wakeFor(shim, fresh).content, SATISFIED_ABSENT);

    next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(50 * MINUTE);
    assert.match(wakeFor(shim, late).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: neither a later partial run nor a complete read-back from below the cursor proves absence: a read-back shows only history that survived (🪨)", async () => {
  const g = generations(testConfig());
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    const before = await make(g.h, shim, {
      idem_key: "before-complete",
      assumed: [ABSENT_LINE],
      in_seconds: 20 * 60,
    });
    const afterwards = await make(g.h, shim, {
      idem_key: "after-complete",
      assumed: [ABSENT_LINE],
      in_seconds: 40 * 60,
    });
    g.h.timers.advance(MINUTE);
    g.h.daemon.gatewayReady(); // fails
    await settled();

    let next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    next.timers.advance(5 * MINUTE);
    next.daemon.gatewayReady(); // fails again: a partial run
    await settled();
    next.timers.advance(14 * MINUTE);
    assert.match(wakeFor(shim, before).content, UNKNOWN_HOLE);

    next = g.restart();
    shim = next.attach("scribe", { sessionId: A });
    g.setHistory({ [ROOM]: [anchor] });
    next.daemon.gatewayReady(); // reads the whole room from the anchor, below the cursor
    await settled();
    assert.ok(
      next.store
        .coverage("scribe", ROOM)
        .some(
          (row) =>
            row.from === (BigInt(anchor.id) + 1n).toString() &&
            row.kind === "readback",
        ),
      "the read-back is recorded, as a read-back",
    );
    next.timers.advance(20 * MINUTE);
    assert.match(wakeFor(shim, afterwards).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

/**
 * One hearing break: live hearing proven from before the promise, then `brk` runs while figs
 * speaks unheard (no delivery, and any read-back fails), then the promise fires. Returns its
 * line 1 verdict and a sanity count of figs's stored messages (0: never heard).
 */
async function hearingBreak(
  brk: (g: ReturnType<typeof generations>, said: DiscordMessage) => Promise<H>,
): Promise<{ held: string; stored: number }> {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    let shim = g.h.attach("scribe", { sessionId: A });
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.timers.advance(10 * MINUTE);
    const id = await make(g.h, shim, {
      assumed: [ABSENT_LINE],
      in_seconds: 1800,
    });
    g.h.timers.advance(5 * MINUTE);
    const said = message({
      id: sf(g.h.clock.now()),
      channel_id: ROOM,
      author: { id: PRINCIPAL, username: "figs" },
    });
    g.setHistory({}); // any read-back from here on fails
    const after = await brk(g, said);
    shim = after.attach("scribe", { sessionId: A });
    after.timers.advance(30 * MINUTE);
    return {
      held: verdict(wakeFor(shim, id).content),
      stored:
        after.store.messageAfter("scribe", ROOM, PRINCIPAL, "0") === null
          ? 0
          : 1,
    };
  } finally {
    g.dispose();
  }
}

test("promise coverage: every hearing break leaves a hole: a socket close, a crash, a READY with no close before it, a stop", async () => {
  // The socket closes; figs speaks while nothing is delivered; no reconnect.
  const closed = await hearingBreak(async (g) => {
    gatewayClosed(g.h);
    return g.h;
  });
  // The daemon crashes with hearing open; figs speaks while it is down; it starts again
  // and no Gateway session comes up (a READY would end the old hearing itself).
  const crashed = await hearingBreak(async (g) => {
    g.h.clock.value += 5 * MINUTE; // down five minutes: nothing ran, nothing was recorded
    return g.crash();
  });
  // A READY arrives with no close seen first (an invalid session re-identifies on the same
  // socket); figs's message in between was never delivered, and the read-back fails.
  const reidentified = await hearingBreak(async (g) => {
    g.h.daemon.gatewayReady();
    await settled();
    return g.h;
  });
  // A stop and a start, with no Gateway session after it.
  const stopped = await hearingBreak(async (g) => {
    const next = g.restart();
    next.clock.value += 5 * MINUTE;
    return next;
  });
  assert.deepEqual(
    { closed, crashed, reidentified, stopped },
    {
      closed: { held: "unknown", stored: 0 },
      crashed: { held: "unknown", stored: 0 },
      reidentified: { held: "unknown", stored: 0 },
      stopped: { held: "unknown", stored: 0 },
    },
    "figs spoke unheard in each: absence must not be proven",
  );
});

/**
 * The first close's hearing write fails; `then` runs what comes next; returns the live rows
 * that still claim a moment one minute into the dead span after that close (#209, #210).
 */
async function failedCloseThen(
  then: (g: ReturnType<typeof generations>) => Promise<H>,
): Promise<unknown[]> {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.timers.advance(10 * MINUTE);
    const store = g.h.store as unknown as {
      closeHearing: (...a: unknown[]) => number;
    };
    const real = store.closeHearing.bind(store);
    let failOnce = true;
    store.closeHearing = (...args: unknown[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated store failure");
      }
      return real(...args);
    };
    const closedAt = g.h.clock.now();
    assert.throws(() => gatewayClosed(g.h), /simulated store failure/);
    g.setHistory({}); // nothing is read back from here on
    const after = await then(g);
    const dead = BigInt(sf(closedAt + MINUTE));
    return after.store
      .coverage("scribe", ROOM)
      .filter(
        (row) =>
          row.kind === "live" &&
          BigInt(row.from) <= dead &&
          (row.through === null || BigInt(row.through) >= dead),
      );
  } finally {
    g.dispose();
  }
}

test("promise coverage: a close whose hearing write failed ends hearing at that close on every retry (#209, #210)", async () => {
  // A fresh READY five minutes later, which replays nothing.
  const ready = await failedCloseThen(async (g) => {
    g.h.clock.value += 5 * MINUTE;
    g.h.daemon.gatewayReady();
    await settled();
    return g.h;
  });
  // 🕯's case: a second close two minutes later succeeds, then READY.
  const secondClose = await failedCloseThen(async (g) => {
    g.h.clock.value += 2 * MINUTE;
    gatewayClosed(g.h);
    g.h.clock.value += 3 * MINUTE;
    g.h.daemon.gatewayReady();
    await settled();
    return g.h;
  });
  // A stop five minutes later, with no session in between.
  const stopped = await failedCloseThen(async (g) => {
    g.h.clock.value += 5 * MINUTE;
    return g.restart();
  });
  assert.deepEqual(
    { ready, secondClose, stopped },
    { ready: [], secondClose: [], stopped: [] },
    "no live row may claim the span after the failed close",
  );
});

/**
 * Hearing opens at READY, a socket closes ten minutes in, and `then` runs a minute later
 * with the Gateway cursor at session "s1", sequence 42 as the close left it. Returns the
 * live rows that claim a moment thirty seconds into the gap, and every live row's source.
 */
async function closeThen(
  then: (g: ReturnType<typeof generations>) => Promise<H>,
): Promise<{ claims: unknown[]; sources: string[] }> {
  const g = generations(testConfig(), T - 10 * MINUTE);
  try {
    const anchor = early();
    assert.equal(g.h.daemon.ingest(anchor), "inserted");
    g.setHistory({ [ROOM]: [anchor] });
    g.h.daemon.gatewayReady();
    await settled();
    g.h.store.saveGatewayState({
      sessionId: "s1",
      sequence: 42,
      resumeGatewayUrl: "wss://resume.example",
    });
    g.h.timers.advance(10 * MINUTE);
    const closedAt = g.h.clock.now();
    gatewayClosed(g.h);
    g.setHistory({}); // nothing is read back from here on
    g.h.clock.value += MINUTE;
    const after = await then(g);
    const gap = BigInt(sf(closedAt + 30_000));
    const live = after.store
      .coverage("scribe", ROOM)
      .filter((row) => row.kind === "live");
    return {
      claims: live.filter(
        (row) =>
          BigInt(row.from) <= gap &&
          (row.through === null || BigInt(row.through) >= gap),
      ),
      sources: live.map((row) => row.source),
    };
  } finally {
    g.dispose();
  }
}

test("promise coverage: a terminal RESUMED of the session and sequence a close left bridges the gap as heard (#209)", async () => {
  const resumed = await closeThen(async (g) => {
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  assert.equal(resumed.claims.length, 1, "the replayed gap is heard");
  assert.deepEqual(resumed.sources, ["live", "resume", "live"]);
});

test("promise coverage: nothing but that exact resume bridges; a READY, another session or sequence, or a restart leaves the hole (#209, 🕯)", async () => {
  const ready = await closeThen(async (g) => {
    g.h.daemon.gatewayReady();
    await settled();
    return g.h;
  });
  const otherSession = await closeThen(async (g) => {
    g.h.daemon.gatewayResumed({ sessionId: "s2", sequence: 42 });
    await settled();
    return g.h;
  });
  const otherSequence = await closeThen(async (g) => {
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 41 });
    await settled();
    return g.h;
  });
  const unnamed = await closeThen(async (g) => {
    g.h.daemon.gatewayResumed();
    await settled();
    return g.h;
  });
  const readyThenResume = await closeThen(async (g) => {
    g.h.daemon.gatewayReady(); // a fresh session clears what the close left
    gatewayClosed(g.h);
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  const restarted = await closeThen(async (g) => {
    const next = g.restart();
    next.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return next;
  });
  assert.deepEqual(
    {
      ready: ready.claims,
      otherSession: otherSession.claims,
      otherSequence: otherSequence.claims,
      unnamed: unnamed.claims,
      readyThenResume: readyThenResume.claims,
      restarted: restarted.claims,
    },
    {
      ready: [],
      otherSession: [],
      otherSequence: [],
      unnamed: [],
      readyThenResume: [],
      restarted: [],
    },
  );
});

test("promise coverage: a resume whose bridge write fails throws, writes none of it, and leaves the hole (#209, 🕯)", async () => {
  const failed = await closeThen(async (g) => {
    const store = g.h.store as unknown as {
      openHearing: (...a: unknown[]) => boolean;
    };
    store.openHearing = () => {
      throw new Error("simulated store failure");
    };
    assert.throws(
      () => g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 }),
      /simulated store failure/,
    );
    await settled();
    return g.h;
  });
  assert.deepEqual(failed.claims, [], "nothing of a failed bridge holds");
  assert.ok(!failed.sources.includes("resume"));
});

// ---- admission: absence is proven only for the authors each proof's trust list kept ----

const PEER_ABSENT = {
  claim: "the peer has not answered yet",
  settle: { ...ABSENT_LINE.settle, author_id: PEER_BOT },
};

/** The default ear, with `peers` as the peer agents (the trust list). */
function trust(peers: string[], limits: Record<string, number> = {}): Config {
  return testConfig({ peerAgents: peers, limits });
}

function peerSays(ms: number): DiscordMessage {
  return message({
    id: sf(ms),
    channel_id: ROOM,
    author: { id: PEER_BOT, username: "peer", bot: true },
    content: "said while unlisted",
  });
}

/** Hearing proven from T-10m (a READY with a complete read-back) on `config`. */
async function heardFrom(config: Config) {
  const g = generations(config, T - 10 * MINUTE);
  const shim = g.h.attach("scribe", { sessionId: A });
  const anchor = early();
  assert.equal(g.h.daemon.ingest(anchor), "inserted");
  g.setHistory({ [ROOM]: [anchor] });
  g.h.daemon.gatewayReady();
  await settled();
  g.h.timers.advance(10 * MINUTE);
  return { g, shim, anchor };
}

test("promise admission: 🕯's control: a peer listed at issue, unlisted, speaks (refused, not kept), relisted: unknown across a restart", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim: first } = await heardFrom(listed);
  try {
    const id = await make(g.h, first, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    g.h.daemon.reloadConfig(trust([]));
    g.h.timers.advance(MINUTE);
    const said = peerSays(g.h.clock.now());
    assert.equal(
      g.h.daemon.ingest(said),
      "rejected",
      "an unlisted bot is refused",
    );
    g.h.timers.advance(MINUTE);
    g.h.daemon.reloadConfig(listed);
    const next = g.restart(listed);
    const shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady(); // complete, from the anchor (the refused message moved it)
    await settled();
    next.timers.advance(30 * MINUTE);
    assert.equal(next.store.messageAfter("scribe", ROOM, PEER_BOT, "0"), null);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise admission: a message created just before an unlist but delivered after it (refused) is not proven absent: the 5 s seam admits only authors both lists keep", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim } = await heardFrom(listed);
  try {
    const id = await make(g.h, shim, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    g.h.daemon.reloadConfig(trust([])); // unlisted now
    // In flight: created two seconds before the reload, delivered just after it.
    const said = peerSays(g.h.clock.now() - 2_000);
    assert.equal(g.h.daemon.ingest(said), "rejected");
    g.h.timers.advance(MINUTE);
    g.h.daemon.reloadConfig(listed);
    const next = g.restart(listed);
    const again = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(30 * MINUTE);
    assert.match(wakeFor(again, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise admission: an author unlisted when the promise is made and added later: unknown for the span before the add, and a read-back after it doesn't re-prove it (the promise is not refused)", async () => {
  const unlisted = trust([]);
  const listed = trust([PEER_BOT]);
  const { g, shim: first } = await heardFrom(unlisted);
  try {
    const made = await h_call(g.h, first, {
      idem_key: "before-readback",
      assumed: [PEER_ABSENT],
      in_seconds: 600,
    });
    assert.equal(made.ok, true, made.text);
    const before = Number(/^promise (\d+) made/u.exec(made.text)?.[1]);
    const later = await make(g.h, first, {
      idem_key: "after-readback",
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(3 * MINUTE);
    g.h.daemon.reloadConfig(listed);
    g.h.timers.advance(7 * MINUTE);
    // Live hearing before the add kept nothing the peer said: no proof for that span.
    assert.match(wakeFor(first, before).content, UNKNOWN_HOLE);

    // Across a restart, READY's complete read-back from below the cursor reads the room
    // again under the list in force now; it still proves no absence (🪨).
    const next = g.restart(listed);
    const shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(30 * MINUTE);
    assert.match(wakeFor(shim, later).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise admission: a trust-list change that doesn't touch the author leaves its live proof whole (no restart: absence across one is never proven)", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim } = await heardFrom(listed);
  try {
    const id = await make(g.h, shim, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    g.h.daemon.reloadConfig(trust([PEER_BOT, OTHER_BOT])); // another peer added
    g.h.timers.advance(2 * MINUTE);
    g.h.daemon.reloadConfig(listed); // and removed
    g.h.timers.advance(30 * MINUTE);
    assert.match(wakeFor(shim, id).content, SATISFIED_ABSENT);
  } finally {
    g.dispose();
  }
});

test("promise admission: a stop at the instant of a trust-list change ends the change's 5 s bridge too: a message in flight at the stop is not proven absent", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim: first } = await heardFrom(listed);
  try {
    const id = await make(g.h, first, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    g.h.daemon.reloadConfig(trust([PEER_BOT, OTHER_BOT])); // the peer stays listed
    // Created two seconds ago, still in flight; the daemon stops now and never hears it.
    void peerSays(g.h.clock.now() - 2_000);
    g.setHistory({}); // and the restart's read-back can't be had
    const next = g.restart(trust([PEER_BOT, OTHER_BOT]));
    const shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(30 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: 🪨's control: the author speaks and deletes while the Gateway is down; READY's complete read-back can't see it, so absence stays unknown", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim } = await heardFrom(listed);
  try {
    const id = await make(g.h, shim, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    gatewayClosed(g.h);
    g.h.timers.advance(MINUTE);
    // Sent and deleted while nothing listened: never delivered, and gone from history.
    void peerSays(g.h.clock.now());
    g.h.timers.advance(MINUTE);
    g.setHistory({ [ROOM]: [early()] }); // history as it stands: the anchor only
    g.h.daemon.gatewayReady(); // complete: it reads back everything that survived
    await settled();
    assert.equal(g.h.store.catchUpOwed(ROOM), false);
    g.h.timers.advance(30 * MINUTE);
    assert.match(wakeFor(shim, id).content, UNKNOWN_HOLE);
  } finally {
    g.dispose();
  }
});

test("promise coverage: a message heard live and deleted later still counts as present: frond-ear keeps what it heard, and keeps no MESSAGE_DELETE", async () => {
  const listed = trust([PEER_BOT]);
  const { g, shim: first } = await heardFrom(listed);
  try {
    const id = await make(g.h, first, {
      assumed: [PEER_ABSENT],
      in_seconds: 1800,
    });
    g.h.timers.advance(2 * MINUTE);
    const said = peerSays(g.h.clock.now());
    assert.equal(g.h.daemon.ingest(said), "inserted", "heard live and kept");
    g.h.timers.advance(MINUTE);
    // Deleted on Discord: gone from history. A restart's read-back can't see it.
    g.setHistory({ [ROOM]: [early()] });
    const next = g.restart(listed);
    const shim = next.attach("scribe", { sessionId: A });
    next.daemon.gatewayReady();
    await settled();
    next.timers.advance(30 * MINUTE);
    assert.match(
      wakeFor(shim, id).content,
      new RegExp(
        `- line 1: changed · room_message expected absent · observed present \\(message ${said.id}\\)`,
        "u",
      ),
    );
  } finally {
    g.dispose();
  }
});

/** The promise tool's raw result. */
async function h_call(h: H, shim: Shim, args: Record<string, unknown>) {
  return h.call(shim, "promise", { ...BASE, ...args });
}

test("promise coverage property: over random connects, disconnects, unroutes, rebinds, restarts, crashes, read-backs and trust-list changes, absent is never returned while the author spoke after the cursor", async () => {
  let seed = 0x20_6_2009;
  const rand = (): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <V>(values: readonly V[]): V =>
    values[Math.floor(rand() * values.length)]!;
  // Weighted toward what keeps hearing, so some trials can prove absence at all.
  const OPS = [
    "principal",
    "ambient",
    "ambient",
    "ambient",
    "ambient",
    "disconnect",
    "connect",
    "connect",
    "connect",
    "connect-failing",
    "unroute",
    "rebind",
    "rebind",
    "restart",
    "crash",
    "peer",
    "peer",
    "unlist-peer",
    "relist-peer",
    "deleted",
  ] as const;
  // Trials about the trust list: the peer is the author, and hearing rarely breaks, so a
  // relisting that would hide an unlisted message isn't masked by some other hole.
  const TRUST_OPS = [
    "peer",
    "peer",
    "ambient",
    "unlist-peer",
    "unlist-peer",
    "relist-peer",
    "relist-peer",
    "relist-peer",
    "deleted",
  ] as const;
  // Trials about deletion: the Gateway drops, the author speaks and deletes it, and a
  // reconnect's read-back (which can't see it) is complete (🪨).
  const DELETE_OPS = [
    "ambient",
    "disconnect",
    "deleted",
    "deleted",
    "connect",
    "connect",
  ] as const;
  const counts: Record<string, number> = {};
  const violations: string[] = [];
  let spokeUnadmitted = 0;
  let deletedSpoken = 0;
  for (let trial = 0; trial < 160; trial += 1) {
    const catchUpMessages = trial % 3 === 2 ? 50 : pick([0, 2, 50]);
    const focus = trial % 3 === 1;
    const deletes = trial % 3 === 2;
    // The promise's author: figs (always kept), or the peer (kept only while listed).
    const author = focus ? PEER_BOT : pick([PRINCIPAL, PEER_BOT]);
    let routed = true;
    let peerListed = true;
    const configNow = (): Config =>
      routed
        ? trust(peerListed ? [PEER_BOT] : [], { catchUpMessages })
        : withoutRoom({ catchUpMessages }, peerListed ? [PEER_BOT] : []);
    const g = generations(configNow(), T - 10 * MINUTE);
    const world: Array<{
      message: DiscordMessage;
      at: number;
      admitted: boolean;
      /** Sent, then deleted on Discord: history no longer holds it. */
      deleted?: boolean;
    }> = [];
    let n = 0;
    let connected = false;
    const ops: string[] = [];
    try {
      let shim = g.h.attach("scribe", { sessionId: A });
      const anchor = early();
      world.push({ message: anchor, at: T - HOUR, admitted: true });
      assert.equal(g.h.daemon.ingest(anchor), "inserted");
      const room = (failing: boolean) =>
        g.setHistory(
          failing
            ? {}
            : {
                [ROOM]: world
                  .filter((item) => item.at <= g.h.clock.now() && !item.deleted)
                  .map((item) => item.message),
              },
        );
      room(false);
      g.h.daemon.gatewayReady();
      await settled();
      connected = true;
      g.h.timers.advance(10 * MINUTE);
      const id = await make(g.h, shim, {
        assumed: [
          {
            ...ABSENT_LINE,
            settle: { ...ABSENT_LINE.settle, author_id: author },
          },
        ],
        in_seconds: 3600,
      });
      const due = g.h.clock.now() + HOUR;
      const cursor = BigInt(
        (
          JSON.parse(String(row(g.h, id).baseline)) as Array<{ cursor: string }>
        )[0]!.cursor,
      );
      const steps = 1 + Math.floor(rand() * 8);
      for (let step = 0; step < steps; step += 1) {
        g.h.timers.advance(30_000 + Math.floor(rand() * 210_000));
        const op = focus
          ? pick(TRUST_OPS)
          : deletes
            ? pick(DELETE_OPS)
            : pick(OPS);
        ops.push(op);
        const now = g.h.clock.now();
        if (op === "principal" || op === "ambient" || op === "peer") {
          const who =
            op === "principal"
              ? { id: PRINCIPAL, username: "figs" }
              : op === "peer"
                ? { id: PEER_BOT, username: "peer", bot: true }
                : { id: AMBIENT, username: "someone" };
          const said = message({
            id: sf(now, (n += 1)),
            channel_id: ROOM,
            author: who,
          });
          world.push({
            message: said,
            at: now,
            admitted: op !== "peer" || peerListed,
          });
          if (connected) {
            g.h.daemon.ingest(said);
          }
        } else if (op === "deleted") {
          // The author speaks, and deletes it: heard only if live hearing caught it.
          const said = message({
            id: sf(now, (n += 1)),
            channel_id: ROOM,
            author:
              author === PRINCIPAL
                ? { id: PRINCIPAL, username: "figs" }
                : { id: PEER_BOT, username: "peer", bot: true },
          });
          world.push({
            message: said,
            at: now,
            admitted: author === PRINCIPAL || peerListed,
            deleted: true,
          });
          if (connected) {
            g.h.daemon.ingest(said);
          }
        } else if (op === "unlist-peer" && peerListed) {
          peerListed = false;
          g.h.daemon.reloadConfig(configNow());
        } else if (op === "relist-peer" && !peerListed) {
          peerListed = true;
          g.h.daemon.reloadConfig(configNow());
        } else if (op === "disconnect" && connected) {
          gatewayClosed(g.h);
          connected = false;
        } else if (
          (op === "connect" || op === "connect-failing") &&
          !connected
        ) {
          room(op === "connect-failing");
          g.h.daemon.gatewayReady();
          await settled();
          connected = true;
        } else if (op === "unroute" && routed) {
          routed = false;
          g.h.daemon.reloadConfig(configNow());
        } else if (op === "rebind" && !routed) {
          routed = true;
          g.h.daemon.reloadConfig(configNow());
        } else if (op === "restart" || op === "crash") {
          // The new daemon starts on the config in force (routes and trust list kept).
          const next =
            op === "restart" ? g.restart(configNow()) : g.crash(configNow());
          shim = next.attach("scribe", { sessionId: A });
          connected = false;
        }
      }
      g.h.timers.advance(due - g.h.clock.now() + 1);
      const held = verdict(wakeFor(shim, id).content);
      counts[held] = (counts[held] ?? 0) + 1;
      const horizon = BigInt(sf(due - 5_000)) - 1n;
      const said = world.filter(
        (item) =>
          item.message.author.id === author && BigInt(item.message.id) > cursor,
      );
      const spoke = said.some((item) => BigInt(item.message.id) <= horizon);
      const unadmitted = said.some(
        (item) => !item.admitted && BigInt(item.message.id) <= horizon,
      );
      if (unadmitted) {
        spokeUnadmitted += 1;
      }
      if (said.some((item) => item.deleted)) {
        deletedSpoken += 1;
      }
      const which = author === PRINCIPAL ? "figs" : "the peer";
      if (held === "satisfied" && unadmitted) {
        violations.push(
          `trial ${trial} (catchUpMessages ${catchUpMessages}) absent though ${which} spoke while unlisted: ${ops.join(" ")}`,
        );
      } else if (held === "satisfied" && spoke) {
        violations.push(
          `trial ${trial} (catchUpMessages ${catchUpMessages}) absent though ${which} spoke: ${ops.join(" ")}`,
        );
      }
      if (held === "changed" && said.length === 0) {
        violations.push(
          `trial ${trial} (catchUpMessages ${catchUpMessages}) present though ${which} never spoke: ${ops.join(" ")}`,
        );
      }
    } finally {
      g.dispose();
    }
  }
  assert.deepEqual(
    violations,
    [],
    "absent while the author had spoken after the cursor",
  );
  // The trust-list ops reached the case they are for.
  assert.ok(
    spokeUnadmitted > 0,
    "some trials had the peer speak while unlisted",
  );
  assert.ok(
    deletedSpoken > 0,
    "some trials had the author speak and delete it",
  );
  // Not vacuous: some trials proved absence, and some couldn't.
  assert.ok((counts.satisfied ?? 0) > 0, JSON.stringify(counts));
  assert.ok((counts.unknown ?? 0) > 0, JSON.stringify(counts));
  assert.ok((counts.changed ?? 0) > 0, JSON.stringify(counts));
});

test("promise coverage: a reroute or a trust-list change between the close and RESUMED leaves the hole, each on its own (#209, 🌿)", async () => {
  const rerouted = await closeThen(async (g) => {
    g.h.daemon.reloadConfig(withoutRoom()); // ROOM unrouted …
    g.h.daemon.reloadConfig(testConfig()); // … and back: same config, routes moved
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  const retrusted = await closeThen(async (g) => {
    g.h.daemon.reloadConfig(trust([])); // routes unchanged, the kept set is not
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  // 🕯's A → B → A: replay heard under B may have refused an author A keeps; the epoch id
  // at RESUMED is A's again, so only a count of changes can see it.
  const retrustedBack = await closeThen(async (g) => {
    g.h.daemon.reloadConfig(trust([]));
    g.h.daemon.reloadConfig(testConfig());
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  assert.deepEqual(retrustedBack.claims, [], "A → B → A leaves the hole");
  assert.ok(!retrustedBack.sources.includes("resume"));
  // Control: a reload that changes neither still bridges, so each refusal above is its own.
  const reloaded = await closeThen(async (g) => {
    g.h.daemon.reloadConfig(testConfig());
    g.h.daemon.gatewayResumed({ sessionId: "s1", sequence: 42 });
    await settled();
    return g.h;
  });
  assert.deepEqual(
    {
      rerouted: rerouted.claims,
      retrusted: retrusted.claims,
      rerouteSources: rerouted.sources.includes("resume"),
      retrustSources: retrusted.sources.includes("resume"),
    },
    {
      rerouted: [],
      retrusted: [],
      rerouteSources: false,
      retrustSources: false,
    },
  );
  assert.equal(reloaded.claims.length, 1, "a no-op reload still bridges");
});
