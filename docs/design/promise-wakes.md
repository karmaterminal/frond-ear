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

| Rule                                                               | Code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Mechanism (what refuses it)                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The guarded line**, in code and docs                             | `PROMISE_LINE` (`src/promises.ts`). It opens every promise wake (`renderPromiseWake`), ends the `promise` result, and is in the `promise` tool description (`src/shim.ts`) and here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The test asserts the wake carries it                                                                                                                                                                                                                                                                                                        |
| **One-shot**: no `every`, nothing renews                           | `parsePromise` refuses `every`. The trigger is always `kind: "at"` (`promiseTool`). Firing ends the schedule `done` (`PromiseStore.fire`). Settling writes no new promise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Refusal at parse. The schema trigger `promises_one_shot` refuses a promise row whose schedule isn't `at`                                                                                                                                                                                                                                    |
| **Chain bound** (`max_chain`, default and most 10)                 | `promiseTool`: `continues` gives hop = prior hop + 1, with the bounds taken from the chain's first promise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | A continuation past it writes a `bound-reached` receipt row (no letter, no trigger) and is refused. `CHECK (state = 'bound-reached' OR hop <= max_chain …)` refuses a live row past its bound                                                                                                                                               |
| **Cost bound** (`max_cost` evidence reads, default 64; 2 per line) | Same place, `chain.spent + cost`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Same receipt. `CHECK (… chain_cost <= max_cost)`                                                                                                                                                                                                                                                                                            |
| **One live promise per chain; a chain doesn't fork**               | `promiseTool` refuses continuing a live promise, and a second continuation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `UNIQUE (continues)`                                                                                                                                                                                                                                                                                                                        |
| **Idempotent set: dedupe, not mutation**                           | `promiseTool`: the same `(ear, owner, idem_key)` with the same `payload_hash` returns `deduped: promise N` and writes nothing. A different hash is refused as **hash-conflict**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `UNIQUE (ear, owner, idem_key)`. The trigger `promises_payload_immutable` aborts any UPDATE of a payload column. The triggers `promises_letter_fixed` and `promises_letter_kept` stop the promise's letter being edited or deleted through `letters`                                                                                        |
| **The payload hash**                                               | `parsePromise` → `hashPayload`: sha256 over a fixed field order. Relative times are hashed as asked (`in_seconds`, `expires_in_seconds`), so a re-ask after a compaction dedupes instead of double-arming                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | —                                                                                                                                                                                                                                                                                                                                           |
| **Settle checks read; they never execute**                         | `BUILTIN_CHECKS` (`room_message`, `schedule_state`). A promise names a check and never carries code. Unknown keys in a spec are refused. `EvidenceReader` exposes reads only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `EventStore.readOnly()` runs every evaluation with `PRAGMA query_only = ON`, so any write a check attempts throws, and `observe()` turns that into **unknown**                                                                                                                                                                              |
| **Capability scope**: a check reads only the owner's own ear       | `room_message` reads only a chat that routes to this ear (`earForChat`). `schedule_state` reads only the owner's own schedules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Anything else is **unknown** ("not evidence this promise can read")                                                                                                                                                                                                                                                                         |
| **`room_message` freshness: source order, never admission order**  | At issue, `room_message` pins a cursor in its baseline: the later of the chat's anchor (`chat_anchors`, the newest message heard there, forward-only) and `snowflakeAt(issue time)`, the lowest id Discord could give a message created then. Later reads count only messages whose ids come after the cursor (`EventStore.messageAfter`, snowflake order). A pre-promise message a reconnect's read-back admits late has an id before the cursor and is **excluded**                                                                                                                                                                                                                                    | A message found after the cursor shows **present**                                                                                                                                                                                                                                                                                          |
| **Absence needs positive proof** (#206)                            | `proveAbsence` (`src/promises.ts`): **absent** only if every condition holds: the daemon's clock is past Discord's epoch; the author is one frond-ear always keeps (a principal or peer agent: it refuses its own and unlisted bots' messages); no event prune has cut past the promise's issue (`events.pruned_before`, written by every prune); and the union of the chat's proven coverage (`chat_coverage`) spans every id from just after the cursor through the horizon (now less `LIVE_TAIL_MS`, 5 s) with no hole (`firstHole`). Anything else is **unknown**                                                                                                                                    | Nothing records a gap: only proofs are written, so any path that proves nothing (a read-back that failed, was skipped or is turned off with `catchUpMessages: 0`, an unrouted span, a restart or crash, a path nobody listed) leaves a hole and fails closed. Rows past 64 per chat drop oldest first, which loses proof and never gains it |
| **Proof 1: live hearing**                                          | `startHearing` at READY or RESUMED opens a `live` row for each configured channel routed to its ear, once the chat has an anchor (proof the bot can read it), from the later of the session's start and when the route began. A chat first heard later opens when its first message arrives (`heardFirst`). The row closes at the horizon on a socket close (`gatewayClosed`, from the gateway's new `onClosed`), on an unroute or rebind (`rerouteHearing` on every reload), at `shutdown`, and at a new READY (`startHearing` ends any open hearing first). A crash leaves it open, and the next start closes it at the chat's anchor (`closeStaleHearing`)                                            | Attention (`set_attention`) and `paused` change pushes, not admission (`classify` accepts the same messages), so neither ends hearing                                                                                                                                                                                                       |
| **Proof 2: read-back**                                             | `catchUp`: a complete page proves from just after the anchor it read from to just before it was requested. A full page that stopped short proves only from its oldest message to that point. A failed, skipped, turned-off or unrouted read-back writes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                          | The READY's complete read-back stitches a restart's seam: it proves up to its request, and live hearing starts at the session's start, which is before it                                                                                                                                                                                   |
| **Proof is per author: admission epochs** (#206)                   | Every coverage row names a durable admission epoch (`admission_epochs`: the sorted set of principals and peer agents, the bot excluded, that `classify` keeps every message of). A row proves absence only for authors in its epoch (`proveAbsence` filters rows by `admits` before `firstHole`). On a reload that changes the set, `rerouteHearing` splits each open row (`splitHearing`), which keeps an author the change didn't touch covered without a seam: the old row ends 5 s before the change; a bridge row covers those 5 s under the intersection of the old and new sets; a new row opens at the change under the new set. A read-back row takes the epoch in force when it was classified | A span where the author was unlisted is a hole for that author alone. Rows from before epochs (a store from 9e8879d or a961bb2) name none and admit no one                                                                                                                                                                                  |
| **Provenance on every result**                                     | Each `Observation` carries `source` and `at`. The wake prints the source line per claim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                                                                           |
| **unknown is never satisfied or broken**                           | `judge()` returns unknown first whenever `observed.ok` is false. A check that throws is unknown (`observe`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                                                                                                                                                                                           |
| **Issuer, owner and observer apart**                               | `owner` is the holder's pinned session id at issue. `issuer` is recorded (always the owner here; there are no offers yet). The daemon is the observer: it reads evidence and reaches only the terminal states that aren't answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `promisesTool`'s `ownerOnly` refuses settle or drop from any other session. A CLI client fails `requireHolder`. `read` from a non-owner gives metadata only. `deliverWakes` shows a wake only to its setter                                                                                                                                 |
| **Custody: another holder is not proof of lost authority**         | `promiseStep`: due while anyone but the owner holds the ear (a stray attach, another process, nobody, or a holder in doubt) → it **waits**, owed to the owner, and fires when the owner holds the ear again before expiry. `armWakes` arms the due time only while the owner holds the ear, so a waiting promise doesn't spin                                                                                                                                                                                                                                                                                                                                                                            | The owner's identity is the schedule's `setter`. `deliverWakes` shows a wake only to it. The holder sees only the existing metadata note (`renderHeld`)                                                                                                                                                                                     |
| **Positive evidence of a reset → orphaned**                        | `turnSession` → `orphanOwnedBy`: the holding shim's own Claude process turned to another session, either because a SessionStart hook proved it came from that process (`hookNamesSession`'s `turned`, which `CLAUDE_PID` ties to the shim's ancestors) or because the shim sent its own `session` message. Each live promise the previous session owned ends **orphaned**, with a receipt owed to that session alone                                                                                                                                                                                                                                                                                     | A hook from another process moves nothing (`other-process`). One frond-ear can't tie to the shim puts it in doubt, and the promise waits                                                                                                                                                                                                    |
| **Positive evidence of revocation → cancelled**                    | `promiseStep`: the promise's ear is no longer in the daemon's config (removed on reload, or missing at start) → **cancelled**, with a receipt owed to the owner. `armWakes` arms a removed ear's promise at once, and `reloadConfig` ends with a wake tick                                                                                                                                                                                                                                                                                                                                                                                                                                               | Distinct from orphaned (the owner was reset) and from dropped (the owner's own answer). Putting the ear back doesn't revive the promise                                                                                                                                                                                                     |
| **Election, not implication**                                      | Only `promises settle` or `drop` (owner) sets `wanted`. Expiry, orphaning and cancelling never do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `CHECK ((wanted IS NULL) = (state NOT IN ('settled','dropped')))`: the schema refuses an expired, orphaned or cancelled row with an answer                                                                                                                                                                                                  |
| **expired-unsettled**                                              | `promiseStep`: at `expires_at`, a pending or fired promise without an answer ends **expired-unsettled**, with a receipt ("frond-ear infers neither keep nor drop")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The `CHECK` above, and the trigger `promises_terminal_final` (a terminal state can't be left)                                                                                                                                                                                                                                               |
| **`proposed_first_act` is never auto-run**                         | It is stored and rendered under "shown to you, never run by frond-ear"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | There is no code path that executes it. The test asserts no Discord call follows a fire (`rest.calls` is empty). This is the absence of a runner, not a guard that could be removed                                                                                                                                                         |
| **No ack on the owner's behalf**                                   | Firing writes an owed occurrence. Only the owner's `ack` or `settle` (with that delivery's nonce, `PromiseStore.settle`) marks it seen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The wake ledger's nonce rule. `settle` checks that the delivery is of this promise, to this session                                                                                                                                                                                                                                         |
| **Durable across restart and compaction**                          | The letter, schedule and row are all in the store. The trigger is the daemon's own wake timer (`armWakes`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | The wake ledger's transactions. Fire, receipt and settle each write the occurrence, the schedule step and the state change in one transaction (`WakeStore.recordOccurrence` and `ack` with a `linked` write)                                                                                                                                |

## The four refusal paths 🕯 asked for

Each one is legible (it says what happened and why) and has no effect beyond its own receipt. Where
a refusal must write nothing at all (a dedupe, a hash-conflict, a late settle, an observer's settle
or drop), the tests hash every table of the store before and after it.

1. **orphaned / cancelled:** these end a promise only on positive evidence that the owner's
   authority ended:
   - **orphaned:** the owner's own Claude process turned to another session (a proven `/clear`,
     for example).
   - **cancelled:** the ear was removed from the config.

   The receipt is owed to the owner alone, and the successor is never shown the promise's text and
   can't settle it. A stray attach holding the ear at the due time ends nothing: the promise waits
   and fires for the owner when it returns, or expires unsettled.

2. **hash-conflict:** the same key with a different body, trigger, act or check is refused with both
   hashes' prefixes. The store is unchanged.
3. **unknown:** a chat this ear doesn't route, or a check that fails at fire time, reads as unknown.
   The line says why, and nothing is inferred from it.
4. **expired-unsettled:** this covers both a fired promise that was seen but never answered and one
   that never fired because the owner was away. A late `settle` is refused and changes nothing.

## Defaults this prototype picked (open for review)

- **Authority ends only on positive evidence**, and frond-ear has two kinds:
  - the holding process's proven session turn ends it **orphaned**;
  - the ear's removal from config ends it **cancelled**.

  There is no explicit takeover in frond-ear (#22 was retired), so nothing else ends a promise. A
  newer attach from another process is not evidence, and the promise waits.

- **A proven turn of any source counts.** Both `clear` and a `resume` to another session count, and
  a later `/resume` back to the owner doesn't revive the promise. This fails closed, and the owner
  gets the receipt when it holds the ear again.
- **The schedules' 7-day orphan rule (`orphanAfterDays`, `retiredOrphaned`) doesn't apply.** A
  promise lives at most 7 days and its owner held the ear when it made it, so expiry always comes
  first. A promise that waits for an absent owner ends **expired-unsettled**.
- **`room_message` excludes, rather than marks unknown, a message from before the cursor.** Its
  snowflake places it before the promise, whenever it was admitted.
  - Messages created within the skew between the daemon's clock and Discord's at the instant of
    issue are ordered by those two clocks.
  - The anchor half of the cursor guards one direction of that skew (a message heard live before
    issue).
- **A hole fills only when a complete read-back starts below it.** frond-ear reads back from a
  chat's anchor. Once messages move the anchor past a hole, no later catch-up can prove those ids,
  and a promise whose cursor the hole reaches reads **unknown** until it expires.
- **Live hearing trusts Discord's Gateway.** It assumes that while a session is READY, every
  message created in a routed channel the bot can read is delivered. Two cases break that:
  - a RESUMED session's replay is not trusted (hearing restarts at RESUMED, and nothing proves the
    span before it);
  - the bot's read access is proven once, by the chat's anchor, and a permission revoked later is
    not noticed.
- **Live hearing is proven only for configured channels.** A thread or a DM has no hearing row, so
  its absence rests on a complete read-back alone, and is usually **unknown**.
- **Clocks meet at two seams.** Both trust the daemon's clock against Discord's, as the cursor
  already does; 🕯 accepted that skew limit as bounded:
  - a read-back's proof ends at its request time;
  - live hearing begins at the session's start.

  The horizon trails `now` by 5 s for messages still in flight. A closed hearing ends 5 s before
  the close.

- **The test coverage:**
  - Across a daemon restart:
    - 🕯's `catchUpMessages: 0` control;
    - an unroute then rebind;
    - failed, skipped and truncated read-backs;
    - a later failed run;
    - a complete run from below that proves the span (only then `absent`);
    - a restart stitched by READY's read-back.
  - Continuous live hearing proves absence.
  - An ambient author, and a prune past the issue, read **unknown**.
  - A targeted test breaks hearing each way while figs speaks unheard: a socket close, a crash
    with no session after it, a READY with no close seen first, and a stop. Absence must stay
    unproven in each. A stop is covered twice: the stop's own close, and the crash close at the
    next start.
  - A property test runs 160 seeded trials of random connects, disconnects, unroutes, rebinds,
    restarts, crashes, trust-list changes, messages and failing or working read-backs, with the
    author (figs, or a peer that can be unlisted) picked per trial. Half the trials are about the
    trust list: the peer is the author, and hearing rarely breaks, so a hole from another cause
    can't hide an unlisted message. It checks two things:
    `absent` never while the author spoke after the cursor, listed or not, and `present` never
    when it didn't. It also checks that some trials prove absence and some had the peer speak
    while unlisted, so neither check is vacuous.
  - The gateway calls `onClosed` on every close.
- **Admission: epochs on rows, plus a split at each change.** Two options were weighed:
  - Ending all hearing on every trust-list change would also break proof for authors the change
    didn't touch.
  - An epoch on each row alone is not enough: an open row would outlive its list.

  So rows carry epochs, and an open row is split at a change. The only loss is a 5 s window for
  the authors the change added or removed, where a message in flight may be classified under
  either list.

- **A promise about an author who isn't listed when it is made is not refused.** The span before
  the author is listed reads **unknown**, unless a later complete read-back from below the cursor
  re-reads the room under a list that keeps the author. That is real proof: a message the author
  sent while unlisted was refused but heard, so it moved the anchor past itself, and no read-back
  covers it.
- **Admission tests,** across a restart:
  - 🕯's control: listed, unlisted, speaks (refused), relisted reads **unknown**;
  - unlisted at issue, added later: **unknown** before a read-back, proven after a complete one;
  - a change to another peer leaves the author's proof whole.

  The property test adds random unlist and relist events and peer messages, picks the author
  (figs or the peer) per trial, and never accepts **absent** if the author spoke, listed or not.

- **`chat_gaps` is gone,** replaced by `chat_coverage`. A gap record added nothing a missing
  proof doesn't, and every path that forgot to record one failed open. It was only ever on this
  branch, so no store holds it to migrate.
- **No `replace` or `transfer`**, and so no offers or adoption. `issuer` is always the owner, and
  `revision` is always 1. To change a promise, drop it and make a new one under a new key.
- **An owner's withdrawal is `dropped`** (an answer). `cancelled` is used only for revocation.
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
- **Expiry defaults to the due time plus a day**, capped at a letter's 7 days.
