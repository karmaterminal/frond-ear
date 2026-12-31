# frond-ear architecture

What runs, how a Discord message reaches a session and how its answer leaves, and what frond-ear
promises along the way, with what it doesn't. Each promise cites the code that keeps it, with line
numbers at `67751be`. Lines drift, so if one has moved, search for the function it names. The
[runbook](runbook.md) has the settings and procedures, and [onboarding](onboarding.md) has every
config field.

## The parts

| Part                                        | Runs as                                                                                                                 | Holds                                                                                                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon (`src/daemon.ts`)                    | `node src/cli.ts daemon`, one per bot. `ops/install-systemd.sh` makes it a systemd user unit.                           | The bot token, the Gateway connection and REST client, the SQLite ledger, every ear's state, and the canticle listener when it is on.                                                         |
| Shim (`src/shim.ts`)                        | `node src/cli.ts shim`, a stdio MCP server that Claude Code starts for one session.                                     | Nothing durable. It relays events in and tool calls out over the daemon's Unix socket (or TCP with a token).                                                                                  |
| Copilot extension (`copilot-extension/`)    | Installed by `node src/cli.ts copilot-extension --ear <name>`; runs inside a Copilot CLI session.                       | The same ear protocol and tools, for an ear whose `target` is `copilot-extension`.                                                                                                            |
| Hooks (`release`, `precompact`, `pressure`) | Commands Claude Code runs at `SessionStart`, `PreCompact`, `PostCompact`, `PostToolUse`, `UserPromptSubmit` and `Stop`. | `release` and `precompact` ask the daemon the way `status` does. `pressure` keeps small per-session state files, and reports to the daemon when it names an ear (`--ear` or `FROND_EAR_EAR`). |
| Connector (`src/connector/`)                | `node src/cli.ts connector-echo`, its own process.                                                                      | No Discord access: it is the echo step of #53.                                                                                                                                                |

An **ear** is a named delivery target in the config (`ears.<name>`): its channels and their modes,
whether it takes DMs, and its target. One session holds an ear at a time. A new attach supersedes
the one before, unless its hello is refused first: by the ear's pin (#235), or as a second shim
running under the holder's own Claude more than one process down (#238 item 4). An attach that
goes through (`src/daemon.ts:2318-2322`) gives back every batch the host never confirmed
(`src/daemon.ts:2323`), and starts a new attach generation.

## A message in

1. **Heard.** The Gateway connection (`src/gateway.ts`) hands each new message to the daemon.
2. **Classed** (`classify`, `src/policy.ts:129-215`). Trust comes from the author's ID and nothing
   else: `principal` and `peer_agent` from the config's lists, and `ambient` for anyone else
   (`trustOf`, `src/policy.ts:60-68`). A bot that is neither is refused, and so is an ambient DM.
   The channel's mode, narrowed by whatever the session asked for with `set_attention`, then sets
   the state:
   - `stored` in a `silent` channel;
   - `queued`, which wakes the session, for a mention, a reply to the bot or a DM, and for every
     message in a `room` channel except a bot's over its budget;
   - `context` for other room chatter.

   Wake budgets stop a bot from waking the session without end, and in a `mentions` channel stop
   an ambient user who keeps @mentioning the bot. In a `room` channel an ambient mention past its
   budget only loses its priority, and still wakes the session at the room's debounce
   (`src/policy.ts:163-195`).

3. **Admitted**, in one transaction with the chat's anchor (`src/daemon.ts:1004-1014`). The row
   goes in, the chat's flush time is set and the ear's bounds are applied (`admit`,
   `src/daemon.ts:1027-1105`). The debounce flushes a chat at the earliest of `quietWindowMs`
   after its latest wake-worthy message, `maxDelayMs` after its oldest, and `priorityQuietMs`
   after its oldest mention, reply or DM (`scheduleChat`, `src/store.ts:2940-2976`).
4. **Pushed.** At its flush time a chat's queued events and its buffered context become one batch
   (`takeBatch`, `src/store.ts:3098-3146`). The daemon writes each message's header (time, name,
   author ID, trust class) and quotes its text with `> ` (`renderEvent`, `src/render.ts:54-89`).
   The batch's `meta` carries the `trust` and `user_id` of its latest wake-worthy message
   (`src/render.ts:149-161`). A batch longer than `limits.maxNotificationChars` (6000) shows its
   newest messages and points to `inbox` for the rest (`src/render.ts:119-139`). The shim sends it
   as a `notifications/claude/channel` event and tells the daemon `offered` once the event is
   written (`src/shim.ts:683-696`). No batch is pushed while the config says `paused` or no session
   holds the ear (`tick`, `src/daemon.ts:1367-1390`).
5. **Seen.** Only tool activity by the session that holds the ear marks events seen. A call in a
   chat that names a `batch_id` settles that chat's confirmed batches up to that one. A call that
   names none settles up to the latest batch confirmed when it starts, so a batch offered after
   that stays unseen; `ack` without a `chat_id` does this for the whole ear (`seenHorizon`,
   `src/daemon.ts:4334-4393`; `markSeenThrough`, `src/store.ts:4255-4271`). `inbox` marks seen
   exactly what it returns (`src/daemon.ts:4624-4629`), offered events of a batch the host hasn't
   confirmed included. The read settles those events, not their batch (#196): `inbox` is not the
   host's word that the push arrived, so the batch stays unconfirmed, and what the read didn't
   return goes back with it if it is given back.

## After a gap

**A session away.** The ledger is SQLite, so what waits outlives the session and the daemon.
Queued, context and stored rows have no time limit; their bounds are under "Not promised". Offered
events nobody acted on are deleted `limits.retentionMs` (14 days) after they were offered (`prune`,
`src/store.ts:4332-4342`). When a session attaches (`hello`, `src/daemon.ts:2239-2434`):

- every batch the host never confirmed goes back to waiting: wake-worthy events as `queued`,
  context as `context` (`revertUnconfirmed`, `src/store.ts:4136-4150`). What was settled before
  the give-back stays settled and leaves the batch: an event `inbox` read stays seen and isn't
  pushed again, and one an overflow dropped stays dropped (#196). Such events still naming their
  batch, which a crash before the give-back leaves, are cleared as the daemon starts
  (`repairUnconfirmedSettled`, `src/store.ts:4164-4183`) and logged as
  `ear.repaired_unconfirmed_batches` with how many batches and events; a build before #196 failed
  every give-back on them, and so every attach. A detach or a shutdown may have given it back
  already, and a detach narrows it at once by the chat's choice when it has no ttl, since that
  stands until the attach (`narrowStanding`); the config is left to the attach.
  Each event is marked given back, so an overflow drops it before any of its kind nobody was
  offered (#194);
- what waits is narrowed to each chat's mode now, as `set_attention` narrows it, before anything
  flushes (`narrowWaiting`): a silence chosen since the push holds a given-back batch `stored`,
  and mentions keeps its unaddressed messages as `context` (#193);
- what an earlier attach was offered but never acted on isn't pushed again. One `digest` event
  counts it per chat (`src/daemon.ts:2372-2376`; `renderDigest`, `src/render.ts:169-180`), and
  `inbox` reads it until the session's next tool call in that chat settles it with the rest;
- what is queued and due flushes (`src/daemon.ts:2432`).

**A Gateway outage.** When Discord can't resume the session and the daemon starts a fresh one,
nothing sent in between is replayed. On READY, before the new session's first dispatch, every chat
with an anchor owes a read-back from it, the anchor being the newest message heard there
(`gatewayReady`, `src/daemon.ts:1109-1124`). The prune keeps the 1,000 most recently active anchors
(`src/store.ts:3449-3459`), and `limits.catchUpMessages: 0` turns read-back off. The read-back takes one
page of `limits.catchUpMessages` (50) for each of the `limits.catchUpChats` (25) most recently
active chats, counted across all ears, and admits what is newer than the anchor as if it were heard
live (`catchUp`, `src/daemon.ts:1161-1274`). A chat is settled once a read-back that began after
the latest READY reads it, fails to read it, or skips it past `catchUpChats`
(`src/daemon.ts:1218-1256`).

What it couldn't read goes into a `catch_up` notice, with the `fetch_messages` call that reads
each gap: every full page that never reached the anchor, every chat whose history couldn't be read,
and the chats past `catchUpChats` (the first five named, the rest counted; `renderCatchUp`,
`src/render.ts:196-244`). The notice is sent once and has nothing to confirm. If no session holds
the ear it is saved until one attaches, keeping the last 100 chats (`reportCatchUp`, `src/daemon.ts:1316-1340`), and
`status` shows the last run until the daemon restarts (`src/daemon.ts:5298-5313`).

**A silence the session chose (#191).** frond-ear's own notices (`digest`, `send_check`,
`catch_up`, `reload_rejected`, `wake_note`, `letter_note`) obey a `set_attention` silence as a
message does (`notify` and `silenced`, `src/daemon.ts`): one the silence covers is held in the
store, per ear, instead of pushed, `inbox` reads it and `ear_status` lists it, and nothing pushes
it once the silence lifts (`src/held-notices.ts`). A silence for one chat holds what a notice says
about that chat; only one for everything holds a notice about the whole ear. `attach`, `wake`,
`letter` and `elective_compaction` come through (`PIERCES_SILENCE`, `src/held-notices.ts:25-30`),
and `detached` is the shim's own. A held notice goes once what it says no longer holds
(`heldStillTrue`, `dropOtherSessionNotes`). Canticle's notes keep canticle's mute: a withdrawal note
for a record already pushed waits it out, for the hour it lives, and goes when it lifts.

## A message out

- `reply`, `react` and `edit_message` post. Each goes through one egress gate, which records what
  canticle the speaking session had echoed at that moment. It refuses only under
  `canticle.roomPolicy: "strict-fresh"`; `observe`, the default, refuses nothing
  (`src/egress.ts:1-23`; `src/config.ts:402-403`).
- Every Discord ID from a tool must be a snowflake (`src/daemon.ts:396`; `snowflakeArg`,
  `434-455`), and every REST path segment is URL-encoded (`src/rest.ts:104-108`).
- A tool reaches only chats an ear serves: configured channels, their threads and known DMs
  (`requireChat`, `src/daemon.ts:3544-3556`).
- `edit_message` edits only a message that frond-ear sent in that same chat
  (`src/daemon.ts:3787-3792`).
- Only the daemon uses the bot token, read from `DISCORD_BOT_TOKEN_FILE` or `DISCORD_BOT_TOKEN`
  (`readBotToken`, `src/config.ts:1027-1036`), and its logger redacts it (`src/cli.ts:122-125`).
  `init` writes a pasted token to its 0600 file, and `init` and `doctor` check the file isn't
  empty; neither connects with it (`src/onboard.ts:505-518`, `770`). The shim never has it.

## Letters

A session can leave text for itself before a compaction with `leave_letter`. For Claude Code, the
`SessionStart` hook's `release --hook` hands it back as `kind="letter"` events under one nonce, which
`ack` settles (`releaseLetters`, `src/letters.ts:233-327`; runbook, "Letters"). Codex is pull-only:
its trusted hook prints the letter into its own context, the compaction-mark fallback can release
it on the next prompt/tool call, or `letters` with `pull: true` reads it explicitly. Codex gets no
letter event, and the fallback has synthetic but not yet renewed live `/compact` proof (#224). On Copilot CLI,
which has no post-compaction hook, the extension sends the same release when its session's
`events.jsonl` gets a `session.compaction_complete` row (`watchCompactions`,
`copilot-extension/core.mjs`; the target's `letters` row, `src/targets.ts`; runbook, "Letters on
Copilot CLI").

- Each letter holds at most 8192 bytes, and each ear 16 unsettled letters and 24576 bytes. A
  letter lasts 48 h by default and 7 days at most (`LETTER_LIMITS`, `src/letters.ts:13-30`). Over
  a limit the call is refused, never truncated (`parseLeave`, `src/letters.ts:40-98`;
  `leaveLetter`, `188-201`).
- A release pushes a letter's text only to the session that left it. Both sessions must be known
  and the same; otherwise the letter is held and only named (`src/letters.ts:246-254`, `285-300`).
  Another session holding the ear sees the text only if it asks for it with `letters` (`read: id`)
  (`src/daemon.ts:3968-3986`).
- An unsettled letter comes back at each release until it expires (`src/letters.ts:243-255`). An
  expired one is reported at the next release, and its text is deleted (`src/letters.ts:301-311`).
  One still unsettled 7 days after it expired is pruned without a report (`pruneLetters`,
  `src/letters.ts:161-178`).
- A letter is the session's own evidence from an earlier turn, never permission, and its banner
  says so (`src/letters.ts:1-8`, `267`).
- `precompact --hook` also prints the session's own letters into the compaction summary,
  read-only (runbook, "Letters into the compaction summary", #102).

## Elective compaction

A session can ask for its own compaction with `request_compaction`, and direct its summary with
`focus` (#176; runbook, "Elective compaction"). The daemon arms the request and types
`/compact <focus>` into the ear's configured tmux pane, but only after that session's `Stop` hook
(`compact-seam --hook`) reports a seam and the pane reads idle (`ElectiveCompaction`,
`src/elective.ts`).

- **Off by default, per ear.** `ears.<ear>.compaction.enabled` with an explicit `tmuxTarget`
  (`parseCompaction`). The tool works on `claude-channel` ears only. Copilot CLI has `/compact` but
  no post-compaction hook to prove a compaction ran (#177).
- **Preconditions**: the session holds the ear, has left an unsettled letter since the last
  release (`freshLetter`, `src/letters.ts`), and has no hold standing. One request is in flight per
  ear, with a cooldown after it settles (`ELECTIVE_LIMITS`). The focus is one line of at most 500
  characters, with no control characters and no leading `/` (`normalizeFocus`).
- **Never mid-turn.** Only after that session's `Stop`, and only when the pane runs the shim's own
  Claude process (its `pane_pid` is among the shim's ancestor pids) and `paneIdle` finds an empty
  prompt and no busy marker. The idle check fails closed: a pane that isn't idle stays armed.
  Discord batches for the ear wait while it types.
- **Revocable until the first key.** While the pane is read, the request is still armed. A
  takeover, a hold, a compaction or a cancel settles it, and every condition is checked again just
  before the text. A proof that lands while `Enter` is still returning is kept. Owed outcomes are
  kept per session (#178).
- **One pane, by id.** The target is resolved once per seam to its `%pane_id` and `pane_pid`, and
  every later tmux command names only that id. The id and the pid are checked again right before
  the text and before `Enter` (#178). A change before the text sends nothing. A change after it
  sends no `Enter` and fails as `possible-stranded-draft`, and the session is told.
- **Target read at attach.** Each attach reads the configured target once (one
  `display-message`) and keeps what it names for `ear_status` (`targetCheck`), so a stale
  `%pane_id` or a wrong pane shows before a compaction is needed (#241). An answer that comes
  after another attach is dropped. It is a forecast: it never arms, skips or fails a request.
- **Literal keys, argv only**: `send-keys -l`, then a separate `Enter`.
- **Proof**: done only on a `SessionStart` with `source=compact` for the same session (the
  release hook); otherwise failed, with no retry. The outcome goes to the session as a
  `kind="elective_compaction"` event, at once or at its next attach.
- In memory only, like a hold. `ear_status` shows the state under `compaction`, never the focus.
- **Offered, never ordered (#263).** On an enabled ear, only while `request_compaction` would
  accept (nothing in flight, no cooldown, no standing hold of the session, no account swap;
  `ElectiveCompaction.offer`, `withCompactionOffer`), the daemon's answer to a kept pressure report carries
  `compaction`, and the hook's top-two-band line and its `Stop` nudge add "or choose the seam"
  (`SEAM_OFFER`, `src/pressure.ts`). With `compaction.autoCompactWindowTokens` stated, those lines
  also give "~N% of your auto-compact window"; frond-ear never reads or guesses the seat's window.
  Nothing stops Claude Code's own auto-compaction landing first.

## Schedules and wakes

- `schedule` (a time, or every N minutes, 5 at least) and `wake_on` (one GitHub target, off by
  default) leave the daemon a wake. It is owed to the session that set it, and only to that
  session, until that session acks the exact delivery. The daemon outlives the session, so a wake
  survives a crash, a restart and `/clear` (`src/wakes.ts:1-8`). After a `/clear` the new session
  is told which wakes are held, never their notes (runbook, "Whose wake it is, across `/clear`").
- On pushed targets, while its setter holds the ear, an owed wake is pushed again after an hour,
  then after twice as long each time, up to a day (`repushAt`, `src/wakes.ts:41-47`, `236-245`).
  Codex gets no wake push or re-push; `schedules` with `owed: true` reads what remains owed.
- **After this turn (#263).** The anchor: N seconds after the last `Stop` frond-ear observed for
  the session that wasn't followed by that session's activity within the grace; best-effort
  against `Stop` hooks frond-ear can't see. Known limitation: a foreign blocking hook with no
  observed activity in the grace starts the timer early (a false `Stop`), so an offset-0 wake can
  land mid-turn; a gap, not intended. `after_turn_seconds`
  on `schedule` and `promise` stores the wake unarmed (`after_turn_ms`, `armed_at` on `schedules` and `promises`). The holder's own `Stop`
  report (`compact_seam`) arms it, due at the report's time plus N
  (`PromiseStore.armAfterTurn`, one transaction), whether or not compaction is enabled. Another
  session's report or a compaction never arms it. Unarmed after 6 h (`AFTER_TURN_LIMITS`), it
  ends `expired-unarmed` through the normal end receipt (a schedule's ended wake, a promise's
  receipt) and never fires. `claude-channel` only (`afterTurn` in `src/targets.ts`). A `Stop`
  waits `limits.afterTurnGraceMs` (`stopArms`) and is dropped if the pressure hook reports it
  continued that `Stop` (`blocksStop`, `stopContinued`), in either hook order. Order is the
  store's `arm_marks` AUTOINCREMENT sequence (`nextArmMark`), not the wall clock. The row's
  setter is the authority: its `Stop` arms its wakes before its shim re-attaches. Kept `Stop`s
  and early continuations are durable (`pending_stops`); shutdown arms none, and start discards
  every kept `Stop` (`resumePendingStops`): a restart during a grace defers arming to the
  session's next `Stop`. Never armed by a `Stop` frond-ear knows was continued; late rather than
  early across restarts. Another plugin's continuation shows as the
  session's main-thread activity before its next `UserPromptSubmit` (a `PostToolUse` pressure
  report without Claude Code's subagent `agent_id`; `sessionActive`): a waiting `Stop` is
  dropped and what the latest `Stop` armed and hasn't fired goes back to unarmed
  (`unarmAfterTurn`, at most `maxDeferrals` times per wake, its arm window restarted). A
  main-thread `UserPromptSubmit` arms a waiting `Stop` at once (`turnStarted`); it can also fire
  mid-turn when a queued channel event joins a running turn, so after a false `Stop` this arms
  early (a known limitation, in the runbook). Shim tool calls
  aren't counted: a subagent's come through the same shim.
- **Provenance and snooze (#263).** Each schedule stores a record of its ask (`prov`: asker,
  time, the turn as far as the daemon knows it, the trigger as asked, `valid_from`/`valid_until`,
  `assumed`), rendered into every wake (`provenanceLines`, `renderWake`). Past `valid_until` the
  wake leads with `stale:`. `schedules` snooze settles a one-shot's owed wake and re-arms the same
  row (`WakeStore.snooze`, one transaction: `snoozes`, `snooze_log`, `unarmed_since` for an
  after-turn snooze); at `limits.maxSnoozes` the wake says so and further snoozes are refused.
- An ear holds at most 96 active schedules, and a session 48, by default (`limits.schedulesPerEar`,
  `limits.schedulesPerSession`; `SCHEDULE_CAPS`, `src/config.ts`). A schedule whose setter hasn't
  held the ear for 7 days retires, and what it already owes stays owed. An occurrence nobody
  settles is dropped after 30 days, and counted (`WAKE_LIMITS`, `src/wakes.ts`).
- `wake_on` only reads: GET only, to the configured API origin, no redirects, and only
  repositories the ear's config allows. Text it brings back is quoted as untrusted evidence
  (`src/github.ts:1-10`).

## Canticle delivery

frond-ear can hear binary-canticle stations. `hear` reads what is on air. The push is opt-in twice:
an ear's `canticle.delivery` (default `off`), and only records from a station key on
`canticle.wakeKeys`, sung at hop 0 and not wake-derived (`src/canticle/delivery.ts:1-7`). The class
is a third gate (binary-canticle#176), checked after those (`src/canticle/delivery.ts:1332-1339`).
An entry on `wakeKeys` is either a bare key id, which wakes for `alarm` alone, or
`{ "key": "<id>", "classes": [...] }`, which wakes for exactly the classes it names, `alarm` only if
named. A class frond-ear doesn't know fails config load (`src/config.ts:444-451`, `463-498`).
`canticle.wakeClasses` is not a setting: `parseCanticle` derives it from `wakeKeys`. A key the
config doesn't take fails load, at every depth (#154, `src/config-keys.ts`), so a `wakeClasses`
written into it is refused with a pointer to `canticle.wakeKeys[].classes`, where it once was
ignored and its keys stayed alarm-only.

The config's classes are where the gate starts; two things move it
(`src/canticle/delivery.ts:950-962`). A session's own `wake_grant` widens it: the classes it names,
on one `station:stream` of a listed key, until it lapses, at most 24 h
(`src/canticle/delivery.ts:124-125`, `919-928`). The manifest narrows it, ahead of the config and
any grant: where frond-ear runs its own listener, a record whose key the manifest doesn't grant its
class is passed over as `not_capable` (`src/canticle/delivery.ts:956-958`,
`src/canticle/receptor.ts:150-156`). Over the host socket (record v1) frond-ear has no manifest to
read, and the host admits as `verified` only a class the key is granted. Either decision is for
good: the record is settled and never pushed later (`src/canticle/delivery.ts:136-143`). A record
the manifest allows but neither the config nor a grant lets wake is delivered without a wake: `hear`
reads it while it is live, `ear_status` counts it `wake_withheld:<class>`, and the next push names
it as a local omission (`src/canticle/delivery.ts:381-382`, `2091-2103`). A `not_capable` one is
only counted (`src/canticle/delivery.ts:2095`). The runbook has the whole of it (runbook, "Which
classes wake (binary-canticle#176 decision 1)").

- `immediate` coalesces a burst over at least 5 s into one push. `digest` sends one report per
  window. The session can narrow either, down to mute, with `set_canticle_delivery`, and a mute
  always wins (`src/canticle/delivery.ts:8-17`).
- Dedupe is by record identity, never text. A durable tombstone keeps it until the record's local
  expiry plus 5 s, so a retransmission or a restart in that time pushes nothing twice
  (`src/canticle/delivery.ts:17-21`). A push the host never confirmed gives its claim back, and its
  records go out again while they are on air: at most once holds for what was offered, not for what
  was only claimed (`src/canticle/delivery.ts:58-67`).
- Caps bound every push, every wait and the rate (`maxPushesPerHour`, 360 at most;
  `src/config.ts:244`). Nothing is pushed while the daemon is paused, the ear has no session, or
  the receptor's breaker isn't closed (`src/canticle/delivery.ts:25-29`).
- What frond-ear withheld is said in the next push's coverage note, never left silent
  (`src/canticle/delivery.ts:31-35`).
- A push alone is never heard. A push is echoed only when the session names its whole `batch_id`,
  delivery token and all (`src/canticle/delivery.ts:65-67`; `src/daemon.ts:3610-3630`). Custody
  keeps each exposure in three steps, claimed, offered and echoed, and `canticle_custody` reports
  them (`src/canticle/custody.ts:3-14`; runbook, "Custody and confirmation").

## Context pressure and quota

These come from the pressure hook, not the daemon, and a seat opts in by installing it. A Copilot
CLI session has no such hook: its extension reads the size from the compaction rows in
`events.jsonl` and the in-process `session.usage_info`, and sends the same report (#177 C3;
`contextReading`, `copilot-extension/core.mjs`; the target's `pressure` row, `src/targets.ts`).
That is the report and `ear_status.pressure`'s bands only. No band warning reaches a Copilot
session, because a push there starts a turn (`pressure.warnings: "none"`).

- **Context pressure.** `pressure --hook` on `PostToolUse` and `UserPromptSubmit` reads the
  session's token use from its transcript. When the count crosses up into a band (150k, 200k,
  300k, 450k and 650k tokens by default), it says so once in the session's context. A compaction
  starts the bands again. They are absolute counts because one long session compacted anywhere
  from 200k to 970k tokens (`src/pressure.ts:1-15`; `DEFAULT_BANDS`, `src/pressure.ts:27`). On
  `Stop` it can continue a turn, once per band from the second band up (`stopStep`,
  `src/pressure.ts:340-366`). On an ear with elective compaction enabled, the top two bands' line
  and the `Stop` nudge also offer `request_compaction` (#263, "Elective compaction" above).
- **Quota** (#129; opt-in with `FROND_EAR_QUOTA=claude`). The same hook reads the seat's Claude
  subscription usage when its last reading is 30 minutes old (hooks running at once can each read
  then; `src/quota.ts:384-392`), and says the level when it changes:
  - `burn`: the weekly reset is at most 2 days away, with at most 50% used;
  - `near`: 85% or more of the weekly or the five-hour window used;
  - `exhausted`: 100% of either window, or the week locked;
  - `unknown`;
  - back to `ok`.

  A first reading that is `ok` says nothing (`src/quota.ts:35-45`, `95-111`; `quotaStep`,
  `src/quota.ts:157-166`). The line goes out on `PostToolUse` and `UserPromptSubmit` only, never on
  `Stop` (`src/pressure.ts:742-751`, `768-778`). The access token goes only to api.anthropic.com
  and is never printed, logged or stored. The refresh token is never used (`src/quota.ts:17-20`).

- **Quota alerts to the room** (off by default, `ears.<ear>.quotaAlert`). This one is the
  daemon's, because an exhausted seat takes no turn to run a hook. `QuotaAlert`
  (`src/quota-alert.ts`) reads the seat's usage with the same `readQuota`, every 10 minutes (2
  while `near` or `exhausted`, one read in flight per ear), and posts one line to the configured
  channel on a change to `exhausted`, back, or after 3 unknown reads that follow a known
  level. Below exhausted it posts a `warn` line each time the highest step of `warnPercents`
  (default 85, 90, 95) reached by either window rises; `warnPercents: []` posts one `near` line
  at 85 instead. The steps live in this module alone: `quota.ts`'s levels are unchanged, and the
  step last posted is kept as `lastPostedStep` beside `lastPostedLevel`. It posts through the daemon's reply path (egress gate, send ledger), and keeps what the
  room last heard in `runtime_state`, so a restart doesn't repeat it (runbook, "Quota alerts to
  the room"). Optionally it makes noise: configured user ids are put in front of `near` and
  `exhausted` lines (a warn line takes the `near` ids, its highest step the `exhausted` ids) and are the only users `allowed_mentions` lets ping (the reply's
  `RoomOutput.allowedUsers`, bound to its permit); `exhausted` is repeated every
  `repeatExhaustedMinutes`, at most 24 times an episode; and with `webhookUrlFile` the line goes
  by a Discord webhook (`src/quota-webhook.ts`, through the same egress gate) with the bot's send
  as the fallback. Before each webhook POST the daemon reads the webhook's own `channel_id` (a GET
  of it) and posts only when it is the alert's chat; the URL file is judged at its resolved path.
  The webhook's write goes through `RoomPermit.deliver`, so its egress row is `sent` (with the
  message id), `error` (stopped by a check, or a 4xx/5xx), or `unconfirmed` (handed to fetch,
  no answer), like the bot's own unanswered writes. One of those ends as unconfirmed after 20 s
  without a full answer, or after 45 s in all with the waits a rate limit asks for (with files: 2 and
  4 minutes; `src/rest.ts`), so the session can read the room and retry. Under a dry-run daemon, or with
  `deliver: "session"` (#256), the same line goes instead to the ear's attached session as a
  `kind="quota"` notice (`tell`, through the daemon's `notify`/`pushNotice`, so a session's
  silence or a pull target keeps it for `inbox`). With no session attached `tell` returns false
  before `notify`, which would otherwise put it in `inbox` for nobody, so it stays in the
  state's `pending`, marked `held`, and `QuotaAlert.release` tells it from the attach and the
  accepted SessionStart release, only while the config still names the seat directory and chat
  it was read for (the pending records its `claudeConfigDir`; one without it is dropped). A held
  line was certainly not delivered, so unlike an unconfirmed room post it never calls for a
  `back`, and dropping it is safe: the next read says it again if it is still true.

- **Account flip, dry run** (off by default, `ears.<ear>.accounts` + `accountFlip`, #181).
  `AccountFlip` (`src/account-flip.ts`) runs inside each quota alert read (`afterRead`). When the
  account in use (the one whose `accountUuid` the seat's `.claude.json` names; otherwise nothing
  is said) reads at the trigger level, it reads the other stored accounts in order after it with
  `readAccountQuota` (their own 0600 file, opened without following symlinks and refused if it is
  the live file by device and inode, never refreshed) and posts once through the same path
  which account it would move to, or that every account is exhausted. With the swap on, it hands
  the flip decision to the daemon, which arms the swap; only labels leave the config (runbook,
  "Account flip, dry run").
- **Account flip, the swap** (off by default, `accountFlip.swap`, #181). `AccountSwap`
  (`src/account-swap.ts`) is the per-ear phase machine (armed, stopping, stopped, writing,
  written; or abandoned, rolled back, halted), written ahead to `runtime_state` and settled by
  `recover` after a restart. It stops the seat with `SIGTERM` at a seam under the seat's rez
  hold, replaces the live `.credentials.json` by temp + fsync + rename + dir fsync under a
  kernel-released lock, and rolls back from its backup once. The daemon drives it: `arm` on the
  dry run's flip decision, `seam` from the holder's Stop hook (`compact_seam`, with the hook's
  `CLAUDE_PID`), `sessionStart` from the SessionStart release, `expire`, `resume` and `rollback`
  from one poll timer per ear, `recover` at start, and `liveTrusted` gating the dry run's
  in-use account. Its steps for one ear run one at a time, and never beside an elective
  compaction. `ear_status` shows it as `swap` (runbook, "Account flip, the swap").

## What is promised, and what isn't

| Promised                                                                                                                | Kept by                                                                   |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Trust comes from the verified author ID, never from message text.                                                       | `src/policy.ts:60-68`, `src/render.ts:54-89`                              |
| Events reach Claude Code as channel events, never as user input.                                                        | `src/shim.ts:683-696`                                                     |
| The shim agrees only to MCP revisions that keep channel registration; 2026-07-28 breaks it.                             | `src/shim.ts:12-20`, `793-805`                                            |
| Admission, the anchor, the flush time and the bounds are one transaction.                                               | `src/daemon.ts:1004-1014`, `1027-1105`                                    |
| Only the holding session's tool activity marks events seen, and never a batch offered after the call began.             | `src/daemon.ts:4334-4393`, `src/store.ts:4255-4271`                       |
| A batch the host never confirmed goes out again, all but what `inbox` read or an overflow dropped meanwhile.            | `src/store.ts:4136-4150`, `src/daemon.ts:2323`                            |
| A read-back that couldn't read everything says so in a `catch_up` notice, sent once.                                    | `src/daemon.ts:1161-1274`, `src/render.ts:196-244`                        |
| A silence the session chose holds frond-ear's own notices too, all but the five kinds the README names and canticle's.  | `src/held-notices.ts:25-30`, `notify` in `src/daemon.ts`                  |
| Outbound IDs are snowflakes, path segments are encoded, and an edit touches only frond-ear's own message.               | `src/daemon.ts:434-455`, `src/rest.ts:104-108`, `src/daemon.ts:3787-3792` |
| The bot token stays in the daemon and out of its logs.                                                                  | `src/config.ts:1027-1036`, `src/cli.ts:122-125`                           |
| A release pushes a letter's text only to the session that left it.                                                      | `src/letters.ts:246-254`                                                  |
| A wake is owed to its setter until that session acks it, for at most 30 days.                                           | `src/wakes.ts:1-8`, `22-53`                                               |
| A canticle record the host confirmed isn't pushed again while its tombstone lasts, and what frond-ear withheld is told. | `src/canticle/delivery.ts:17-21`, `31-35`, `58-67`                        |
| The quota store never goes back to an older reading, and every line says when its reading was taken.                    | `src/quota.ts:8-16`                                                       |

Not promised:

- **Every message.** Past `limits.maxPendingPerEar` (500) unseen events, an ear drops its oldest:
  room context first, then offered events nobody acted on, then silent-channel rows, then queued
  ones (`capPending`, `src/store.ts:3916-3948`). An event given back when its session let go goes
  before any of its kind nobody was offered: waiting or held, with the offered events; as context,
  before the rest of the context (#194). The drop is counted (`overflow_dropped` in
  `status`) and logged as `ear.overflow`, but the session gets no event about it
  (`src/daemon.ts:1516-1523`). A chat keeps `historyLimit` (20) context rows, and older ones expire
  (`src/daemon.ts:1506-1515`). Offered events nobody acted on are deleted `retentionMs` (14 days)
  after they were offered (`src/store.ts:4332-4342`). A message's text is cut at `limits.maxMessageChars` (4000)
  (`messageText`, `src/components.ts:178-187`).
- **That seen means shown.** A call that settles a batch also settles what the batch didn't show
  for length, and what an earlier attach was offered in that chat; after that `inbox` no longer
  lists them, and `fetch_messages` reads them from Discord.
- **Through a config change.** A reload that unbinds a chat or moves it to another ear drops its
  waiting events (`routing_revoked`; `src/daemon.ts:917-932`, `src/store.ts:2989-3002`). One that
  makes it `silent` keeps them for `inbox` only (`src/store.ts:3004-3014`).
- **Exactly once.** A batch the host never confirmed goes out again, so a session can see a message
  twice; what `inbox` returned from it before the give-back doesn't go again (#196). A confirmed
  batch the session never acted on isn't pushed again; the reattach digest only counts it.
- **Order after an outage.** Messages read back are admitted after the chat's page comes back, so
  they can arrive in a later batch than newer messages heard live meanwhile. Each carries the time
  it was sent.
- **Quota lines in order.** Under concurrent hooks a level can be said twice, and a line from an
  older reading can arrive after a newer one, because Claude Code orders hook output itself.
  Believe the latest reading time (`src/quota.ts:8-16`).
- **A warning before a compaction.** Claude Code gives none. The pressure bands and
  `hold_compaction` are what a session has (runbook, "Context pressure").
- **Room writes outside frond-ear.** Bash, `gh`, files and other MCP servers reach rooms without
  the egress gate, and nothing here vouches for them (`src/egress.ts:12-14`).
- **Copilot CLI parity.** The extension is covered by tests against a fake session, and a live
  attach was proved once, on 2026-11-08, with every tool call approved by hand
  ([#92](https://github.com/karmaterminal/frond-ear/issues/92#issuecomment-6728770048)). Copilot CLI
  has no post-compaction hook, so letters come back by the extension's tail of the session's
  `events.jsonl` (#177 C1, runbook "Letters on Copilot CLI"). That file's format is undocumented:
  a changed row shape releases nothing rather than something wrong.
- **The connector's Discord facade.** The echo step listens on loopback only and has no Discord
  access (`src/connector/echo.ts:1-5`, `177-184`). The facade is a later PR.
