# Promise wakes (#205): a prototype, and what enforces each rule

> **A trigger grants permission to look again; it transfers neither custody nor authority to act.**

This is the first build of #205's design (revision 1, with 🕯's four custody separations). It is a
prototype: the tests use frond-ear's in-process daemon and fakes, and nothing here has run on a live
seat yet.

## What a promise is

A promise is three things frond-ear already has, linked by one new row:

- **A letter** in `letters` holds the reason, the body and each claim's text. `parseLeave` checks them
  under the same rules, limits and copy guard as `leave_letter`.
- **A one-shot `at` schedule** in `schedules` is the trigger. Its occurrences, deliveries, nonces,
  acks and re-pushes are the wake ledger's own.
- **A row in `promises`** (`src/promise-store.ts`) holds only what a promise adds:
  - the owner, the issuer, the idempotency key and payload hash;
  - each claim's settle check and its baseline and fired observations;
  - the chain and its bounds;
  - the state, and the owner's answer.

The promise's letter is not a compaction letter. The letters tools never list, release, settle or
drop it, and its only delivery is the promise's own wake.

Tools:

- `promise` makes one.
- `promises` lists, reads, settles (`settle: id, nonce, wanted`) or drops (`drop: id`) one.
- A plain `ack` of the wake's nonce marks it seen and records no answer.

## The two axes

| Axis              | Values                                 | Who answers                                                           | Where                                                  |
| ----------------- | -------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------ |
| **held?**         | satisfied · broken · changed · unknown | frond-ear, by reading each line's evidence when the promise comes due | `judge()` in `src/promises.ts`                         |
| **still wanted?** | keep · drop · revise                   | the owner only, by `promises settle` (or `drop` before it fires)      | `promisesTool` in `src/daemon.ts`; the `wanted` column |

`judge(observed, baseline, expect)`:

- the evidence can't be read now → **unknown**;
- it equals what was expected → **satisfied**;
- it moved since the baseline, but not to what was expected → **changed**;
- otherwise (nothing moved, or there was no readable baseline) → **broken**.

## Rule → code → mechanism

| Rule                                                               | Code                                                                                                                                                                                                                                      | Mechanism (what refuses it)                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The guarded line**, in code and docs                             | `PROMISE_LINE` (`src/promises.ts`). It opens every promise wake (`renderPromiseWake`), ends the `promise` result, and is in the `promise` tool description (`src/shim.ts`) and here                                                       | The test asserts the wake carries it                                                                                                                                                                                                                 |
| **One-shot**: no `every`, nothing renews                           | `parsePromise` refuses `every`. The trigger is always `kind: "at"` (`promiseTool`). Firing ends the schedule `done` (`PromiseStore.fire`). Settling writes no new promise                                                                 | Refusal at parse. The schema trigger `promises_one_shot` refuses a promise row whose schedule isn't `at`                                                                                                                                             |
| **Chain bound** (`max_chain`, default and most 10)                 | `promiseTool`: `continues` gives hop = prior hop + 1, with the bounds taken from the chain's first promise                                                                                                                                | A continuation past it writes a `bound-reached` receipt row (no letter, no trigger) and is refused. `CHECK (state = 'bound-reached' OR hop <= max_chain …)` refuses a live row past its bound                                                        |
| **Cost bound** (`max_cost` evidence reads, default 64; 2 per line) | Same place, `chain.spent + cost`                                                                                                                                                                                                          | Same receipt. `CHECK (… chain_cost <= max_cost)`                                                                                                                                                                                                     |
| **One live promise per chain; a chain doesn't fork**               | `promiseTool` refuses continuing a live promise, and a second continuation                                                                                                                                                                | `UNIQUE (continues)`                                                                                                                                                                                                                                 |
| **Idempotent set: dedupe, not mutation**                           | `promiseTool`: the same `(ear, owner, idem_key)` with the same `payload_hash` returns `deduped: promise N` and writes nothing. A different hash is refused as **hash-conflict**                                                           | `UNIQUE (ear, owner, idem_key)`. The trigger `promises_payload_immutable` aborts any UPDATE of a payload column. The triggers `promises_letter_fixed` and `promises_letter_kept` stop the promise's letter being edited or deleted through `letters` |
| **The payload hash**                                               | `parsePromise` → `hashPayload`: sha256 over a fixed field order. Relative times are hashed as asked (`in_seconds`, `expires_in_seconds`), so a re-ask after a compaction dedupes instead of double-arming                                 | —                                                                                                                                                                                                                                                    |
| **Settle checks read; they never execute**                         | `BUILTIN_CHECKS` (`room_message`, `schedule_state`). A promise names a check and never carries code. Unknown keys in a spec are refused. `EvidenceReader` exposes reads only                                                              | `EventStore.readOnly()` runs every evaluation with `PRAGMA query_only = ON`, so any write a check attempts throws, and `observe()` turns that into **unknown**                                                                                       |
| **Capability scope**: a check reads only the owner's own ear       | `room_message` reads only a chat that routes to this ear (`earForChat`). `schedule_state` reads only the owner's own schedules                                                                                                            | Anything else is **unknown** ("not evidence this promise can read")                                                                                                                                                                                  |
| **Provenance on every result**                                     | Each `Observation` carries `source` and `at`. The wake prints the source line per claim                                                                                                                                                   | —                                                                                                                                                                                                                                                    |
| **unknown is never satisfied or broken**                           | `judge()` returns unknown first whenever `observed.ok` is false. A check that throws is unknown (`observe`)                                                                                                                               | —                                                                                                                                                                                                                                                    |
| **Issuer, owner and observer apart**                               | `owner` is the holder's pinned session id at issue. `issuer` is recorded (always the owner here; there are no offers yet). The daemon is the observer: it reads evidence and reaches only the terminal states that aren't answers         | `promisesTool`'s `ownerOnly` refuses settle or drop from any other session. A CLI client fails `requireHolder`. `read` from a non-owner gives metadata only. `deliverWakes` shows a wake only to its setter                                          |
| **Never routed to a successor; orphaned**                          | `promiseStep`: due while another known session holds the ear → **orphaned**, with a receipt owed to the owner alone. Due while nobody known holds it (detached, no session id, or in doubt) → it waits, and fires if the owner comes back | The owner's identity is the schedule's `setter`. The holder sees only the existing metadata note (`renderHeld`)                                                                                                                                      |
| **Election, not implication**                                      | Only `promises settle` or `drop` (owner) sets `wanted`. Expiry and orphaning never do                                                                                                                                                     | `CHECK ((wanted IS NULL) = (state NOT IN ('settled','dropped')))`: the schema refuses an expired or orphaned row with an answer                                                                                                                      |
| **expired-unsettled**                                              | `promiseStep`: at `expires_at`, a pending or fired promise without an answer ends **expired-unsettled**, with a receipt ("frond-ear infers neither keep nor drop")                                                                        | The `CHECK` above, and the trigger `promises_terminal_final` (a terminal state can't be left)                                                                                                                                                        |
| **`proposed_first_act` is never auto-run**                         | It is stored and rendered under "shown to you, never run by frond-ear"                                                                                                                                                                    | There is no code path that executes it. The test asserts no Discord call follows a fire (`rest.calls` is empty). This is the absence of a runner, not a guard that could be removed                                                                  |
| **No ack on the owner's behalf**                                   | Firing writes an owed occurrence. Only the owner's `ack` or `settle` (with that delivery's nonce, `PromiseStore.settle`) marks it seen                                                                                                    | The wake ledger's nonce rule. `settle` checks that the delivery is of this promise, to this session                                                                                                                                                  |
| **Durable across restart and compaction**                          | The letter, schedule and row are all in the store. The trigger is the daemon's own wake timer (`armWakes`)                                                                                                                                | The wake ledger's transactions. Fire, receipt and settle each write the occurrence, the schedule step and the state change in one transaction (`WakeStore.recordOccurrence` and `ack` with a `linked` write)                                         |

## The four refusal paths 🕯 asked for

Each one is legible (it says what happened and why) and has no effect beyond its own receipt. Where
a refusal must write nothing at all (a dedupe, a hash-conflict, a late settle, an observer's settle
or drop), the tests hash every table of the store before and after it.

1. **orphaned:** due while session B holds the ear. A's promise ends orphaned. B is never shown its
   text and can't settle it. A gets the receipt when it holds the ear again.
2. **hash-conflict:** the same key with a different body, trigger, act or check is refused with both
   hashes' prefixes. The store is unchanged.
3. **unknown:** a chat this ear doesn't route, or a check that fails at fire time, reads as unknown.
   The line says why, and nothing is inferred from it.
4. **expired-unsettled:** this covers both a fired promise that was seen but never answered and one
   that never fired because the owner was away. A late `settle` is refused and changes nothing.

## Defaults this prototype picked (open for review)

- **Orphaned is decided at the due time, not at the takeover.** A, then B, then A again before the
  due time still fires for A. A stray attach that holds the ear at the due time orphans the promise.
  That fails closed, but a stray `claude mcp list` attach could cause it.
- **No `replace` or `transfer`**, and so no offers or adoption. `issuer` is always the owner, and
  `revision` is always 1. To change a promise, drop it and make a new one under a new key.
- **`cancelled` is reserved.** Nothing reaches it yet. An owner's withdrawal is `dropped` (an answer).
  Revoking authority, such as an ear removed from config, leaves a promise waiting, as it leaves
  schedules.
- **A bound-reached continuation writes a receipt row**, so the chain's end is inspectable. A first
  promise over its own `max_cost` is simply refused.
- **Cost is evidence reads, not tokens.** frond-ear can't see a session's tokens. Each line costs 2:
  its baseline and its read at fire.
- **The trigger is time only.** Event triggers (fire when a `wake_on` fires) are the design's
  preferred cue but aren't built. `schedule_state` lets a time-bounded promise read a watch's
  outcome instead.
- **Two built-in checks only**, both reading frond-ear's own ledger. A GitHub check (reusing
  `wake_on`'s conditional requests) would be async, and `readOnly` can't span an await. It would
  need its own read-only guarantee: GET only, as `wake_on` already is.
- **A pending promise isn't mentioned after a compaction.** Its letter isn't released as a
  compaction letter; the promise's own wake is its one delivery.
- **No `ear_status` view of promises yet.** `schedules` shows the trigger as an `at` schedule with the
  note `promise: <reason>`.
- **`room_message` counts by admission time.** It counts messages frond-ear admitted after the
  promise was made. A read-back after a reconnect can admit an older message late, and that message
  counts.
- **Expiry defaults to the due time plus a day**, capped at a letter's 7 days.
