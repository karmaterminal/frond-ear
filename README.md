# frond-ear

frond-ear is a self-hosted daemon that holds your Discord bot's Gateway connection on behalf of an AI agent session. It **pushes** events to Claude Code (through its [channels](https://code.claude.com/docs/en/channels) feature) or GitHub Copilot CLI (through an extension). Codex CLI instead uses pull-only MCP tools: messages wait for `inbox`; nothing is injected into a running Codex turn. All three answer with tools such as `reply` and `react`. Events are never typed in as if they were user input.

```
Discord ──ws──▶ frond-ear daemon ──unix socket──▶ shim / extension ──▶ Claude Code, Codex CLI, or Copilot CLI
               (bot token, SQLite ledger,       (push for Claude/Copilot;
                debounce, trust classes)        pull-only MCP tools for Codex)
```

- **Trust comes from the verified author ID, never from message text.** Each message is classed `principal`, `peer_agent` or `ambient`, in event attributes that message content cannot forge.
- **What arrives while the session is away waits for it, within bounds** (a durable ledger, a cap per ear, 14 days' retention; [ARCHITECTURE](docs/ARCHITECTURE.md#what-is-promised-and-what-isnt) lists what is promised and what isn't).
- **No Anthropic credentials and no runtime dependencies.** The shim rides on the session's own login, and Node ≥ 22.18 runs the TypeScript directly.
- **Status: pre-1.0.** Claude Code must be started with `--dangerously-load-development-channels server:frond-ear`, and Copilot CLI with `--experimental`.
- **Codex CLI is pull-only.** It needs no development-channel flag, but its hooks must be explicitly trusted at startup or with `/hooks`. The live `/compact` letter path is not yet re-proven after the latest fix; see [Codex CLI](#codex-cli-pull-only).
- **Not affiliated with Anthropic, Discord or GitHub.** None of them makes, endorses or supports frond-ear.

## What an ear is

An **ear** is a named entry under `ears` in the daemon's config: the channels it hears, a mode for each, whether it takes DMs, and which kind of session it feeds (`target`: `claude-channel`, `copilot-extension`, or `codex`). See [`frond-ear.example.json`](frond-ear.example.json). Each channel has one of three modes:

- `room`: every message wakes a pushed target; Codex stores them for `inbox`.
- `mentions` (the default): @mentions, replies to the bot, the config's `mentionPatterns` and DMs wake a pushed target. Other messages are kept and arrive with the next wake as context. Codex pulls them with `inbox` instead.
- `silent`: stored, never pushed. The session reads it with `inbox`.

**One session holds an ear at a time.** A session attaches through the shim, which names the ear in `FROND_EAR_EAR`. The newest attach takes the ear, except a shim running under the holder's own Claude more than one process down (a `claude` a tool call started), which is refused (#238; runbook §5). A pushed target receives `kind="detached"`; a Codex target gets no pushed event, but its next tool result and `inbox` carry the detached notice. Stop replying if that notice appears. Don't start a second session or shim for a live ear just to check on it (`claude mcp list` and `claude mcp get` each start one). Use `ear_status` or `node src/cli.ts status` instead.

## Letters: notes to your later self

This section describes Claude Code's pushed letter path. Codex and Copilot return letters differently; see their target-specific setup below.

**The problem.** A long-running Claude Code session compacts when its context fills. Automatic compaction can arrive without a warning at the boundary, and the session resumes from a model-written summary that may omit the threads it had in flight, what it chose and why, and what it meant to check next.

**The feature.** Before that happens, the session calls `leave_letter` with a `reason`, a `body` in its own words and, optionally, the facts it rests on (`assumed`). The daemon keeps the letter. After the next compaction, the session's `SessionStart` hook runs `frond-ear release`, and the letter comes back to the same session as a `kind="letter"` event. The session acks the event's nonce to settle it. An unsettled letter comes back after the following compaction too, until it expires.

```js
leave_letter({
  reason: "mid-review of PR 12; don't redo the files already checked",
  body: "Checked config.ts and its tests: fine. Still to read: the attach path in daemon.ts.",
  assumed: ["pr:example/repo#12 head=abc1234"],
});
```

After the compaction, the session gets an event with these attributes and this text:

```text
kind="letter" ear="my-ear" source="compact" nonce="5c1e…" letter_id="7" part="1/1"

frond-ear: a letter from you, written before this compact. What you thought then, not permission now: check whether its next step still makes sense. ack nonce "5c1e…" settles it.

[letter 7 · left 2026-12-03T18:00:00Z (54m ago, 1 compaction or start ago) · by this session · expires 2026-12-05T18:00:00Z · first delivery]
reason:
> mid-review of PR 12; don't redo the files already checked
letter:
> Checked config.ts and its tests: fine. Still to read: the attach path in daemon.ts.
rested on (unchecked):
> - pr:example/repo#12 head=abc1234
```

Then `ack({ nonce: "5c1e…" })` settles it.

- **Limits.** A body is at most 8192 bytes, a `reason` 200 characters, and `assumed` 8 items. An ear holds at most 16 unsettled letters and 24576 bytes of letter bodies. A letter expires after 60 s to 7 days (`expires_in_seconds`), 48 h by default. Over a limit the call is refused, never truncated.
- **`letters`** lists an ear's letters (ids, states, sizes, reasons, never bodies), reads one (`read: id`) without settling it, or drops one or all (`drop: id` or `"all"`).
- **Only the session that left a letter is shown it.** Another session holding the ear (after `/clear`, or a fresh start) gets a `kind="letter_note"` event with letter ids, ages and the short session id, never the text. It can still read one on purpose with `letters`.
- **A letter is evidence, not permission.** Its banner says so, and its `assumed` items are listed as unchecked for the later turn to re-check.
- If no session holds the ear when the hook runs, the release waits up to 10 minutes for one to attach.

The optional `PreCompact` hook also prints the session's unsettled letters into the compaction summary itself, and `hold_compaction` asks it to hold off an idle compaction while the session waits on something. The [runbook](docs/runbook.md#letters-what-a-session-leaves-for-itself-across-a-compaction-88) has the whole of it, including how letters refer to canticle records (below) and the copy guard on them.

## What else a session gets

- **Schedules and wakes.** `schedule` asks the daemon for a wake at a time or on a period (5 minutes at least); `wake_on` waits for a GitHub PR, issue or workflow run (off unless the config enables `github`). A wake is owed to the session that set it until it acks the wake's nonce, so it survives crashes, restarts and `/clear`. `schedules` lists, reads, cancels and snoozes them (`snooze` with `seconds` or `after_turn: true`; at the cap, 5 by default, the wake says it takes no more). Every wake carries frond-ear's record of the ask (who, when, in which turn, the trigger as asked); with `valid_until`, a wake read after it leads with `stale: … re-read before acting`. A session holds up to 48 active schedules by default (`limits.schedulesPerSession`). On Claude Code, `after_turn_seconds` counts from the turn's end instead of the call (`schedule({after_turn_seconds: 300, note})`): exactly, N seconds after the last `Stop` frond-ear observed for the session that wasn't followed by that session's activity within the grace. The seat's `Stop` hook (`compact-seam --hook`) arms it, and one never armed within 6 h ends `expired-unarmed` with a receipt (#263). It is best-effort against `Stop` hooks frond-ear can't see: known limitation, another plugin's blocking `Stop` hook with no observed activity in the grace starts the timer early, so an offset-0 wake can land mid-turn. A pushed session's channel instructions open by telling it that naming a next step in a reply doesn't arm it: something has to wake the turn that takes it. [Runbook](docs/runbook.md#schedules-and-wakes-what-the-daemon-keeps-for-a-session-111), [ARCHITECTURE](docs/ARCHITECTURE.md#schedules-and-wakes).
- **Attention.** `set_attention` narrows what the session hears, per chat or for everything, down to total silence that nobody breaks, principals included. The config is the ceiling. frond-ear's own notices obey it too (#191): a silence holds them as it holds messages, so they wait in `inbox`, show in `ear_status` (`heldNotices`), and are not pushed when it lifts. A silence for one chat holds what a notice says about that chat, and one for everything also holds those about the whole ear. Under `mentions` a notice counts as addressed to the session. [Runbook §1](docs/runbook.md#1-configure). Five kinds come through a silence, and canticle's notes keep canticle's own rule, each for a reason:
  - `kind="attach"`, the delivery handshake. Only crossing the channel proves that events reach the session, so a held one could never confirm delivery, and a silenced ear would read as unwired.
  - `kind="detached"`. The shim writes it when the session stops holding the ear, so no silence of that ear guards the session any longer, and without it the session would go on replying for an ear another session holds.
  - `kind="wake"`, `kind="letter"` and `kind="elective_compaction"`: what the session set up for itself (its `schedule` or `wake_on`, the letter it left for after its compaction, the outcome of its `request_compaction`), not an arrival from anyone. It can call each one off itself.
  - `kind="canticle"` notes keep canticle's own mute, which a silence for everything sets. A record first heard during it is never pushed. A note that a record already pushed to the session was withdrawn waits through it (`ear_status`: `canticleDelivery.withdrawn`) and goes when it lifts, if that is within the hour such a note lives; past that it lapses, counted as `withdrawn_lapsed`, and `hear` reads what is live. A canticle record is not `inbox`'s, so neither is a note about one.
- **Canticle delivery (optional).** With `canticle.enabled`, the ear also hears [binary-canticle](https://github.com/karmaterminal/binary-canticle) broadcasts: `hear` reads what is on air, `set_canticle_delivery` chooses immediate, digest or mute, `wake_grant` opts in for a while to more classes of record on one stream, and `hold` / `held` keep a heard record across compactions. [Runbook §8](docs/runbook.md#8-hear-binary-canticle-optional), [ARCHITECTURE](docs/ARCHITECTURE.md#canticle-delivery).
- **Context pressure and quota.** The pressure hook reads the session's token use from its transcript and, when it crosses a band (150k, 200k, 300k, 450k, 650k tokens by default), adds one line saying so with a nudge to leave a letter. At the end of a turn, from the second band up, the `Stop` hook gives the turn one more step, once per band, to leave a letter, ask for a later turn (`schedule`) or just stop. On an ear with elective compaction enabled, the top two bands' line and the `Stop` nudge also offer `request_compaction` as an equal choice, with "~N% of your auto-compact window" when the config states the seat's window (`compaction.autoCompactWindowTokens`); nothing stops Claude Code's own auto-compaction landing first (#263). With `FROND_EAR_QUOTA=claude` the same hook also reports the Claude subscription's quota level when it changes (`burn`, `near`, `exhausted`, `unknown`, back to `ok`). [Runbook](docs/runbook.md#context-pressure-claude-code), [ARCHITECTURE](docs/ARCHITECTURE.md#context-pressure-and-quota).
- **Quota alerts to the room (optional).** An exhausted seat can't take a turn to say so, so the daemon can read the seat's quota itself and post one plain line to one of the ear's channels at 85%, 90% and 95% used (`warnPercents`), at `exhausted`, when it comes back, or when it can't be read three times running. It is off by default, per ear: `"quotaAlert": { "enabled": true, "chatId": "<channel id>", "claudeConfigDir": "/home/<seat>/.claude" }`. It supersedes a per-seat timer script that reads the quota and posts with `frond-ear send`: the daemon posts through the same send path. [Runbook](docs/runbook.md#quota-alerts-to-the-room).
  - **Without Discord (#256).** Under `frond-ear daemon --dry-run`, or with `"deliver": "session"`, each line goes to the ear's attached session as a `kind="quota"` event instead of the room: the same line, the same change-only rule and stored state, no mentions or webhook. With no session attached it is held and told at the next attach or SessionStart release. [Runbook](docs/runbook.md#without-discord-to-the-session).
  - **Making noise.** `mentions` pings configured user ids on `near` and `exhausted` (and no one else), `repeatExhaustedMinutes` says `exhausted` again until the level changes (at most 24 times), and `webhookUrlFile` posts by a Discord webhook, with the bot as the fallback. [Runbook](docs/runbook.md#making-noise-mentions-repeats-and-a-webhook).
  - **Account flip, dry run (#181).** With `ears.<ear>.accounts` (stored logins, by label, each with its account uuid) and `accountFlip: { "enabled": true, "dryRun": true }`, the quota alert also says which account it would move an exhausted seat to: `would flip <ear> to account <label>; <label> resets <time>`, or that every account is exhausted. The account in use is the one the seat's own `.claude.json` names; if that can't be established, it says nothing. With `accountFlip.swap` on (off by default, `dryRun: false`), the daemon also moves the seat's login there at its next idle seam, under the seat's rez hold, and rolls back if the new login doesn't verify. [Runbook](docs/runbook.md#account-flip-dry-run), [the swap](docs/runbook.md#account-flip-the-swap-off-by-default).

- **Elective compaction (optional, Claude Code only, #176).** `request_compaction` lets the session choose its own compaction at a seam and direct the summary. After that session's `Stop` hook (`compact-seam --hook`), once its own tmux pane reads idle, the daemon types `/compact <focus>` into the pane, resolved to a `%pane_id`. The session must have left a letter first. A `SessionStart` compact of the same session proves it. It is off by default, per ear (`ears.<ear>.compaction`). [Runbook](docs/runbook.md#elective-compaction-a-session-takes-its-compaction-at-a-seam-it-chooses-176), [ARCHITECTURE](docs/ARCHITECTURE.md#elective-compaction).

The shim exposes messaging tools (`reply`, `react`, `edit_message`, `fetch_messages`, `inbox`, `fetch_attachment`, `ack`), a read-only `board` of what waits unseen across every chat (#249), attention and status tools, letters and schedules, and optional canticle tools. The available behavior depends on the target and configuration: for example, Codex pulls from `inbox` rather than receiving pushed events, and `hold_compaction` / `request_compaction` are Claude Code-only. It also exposes prototype `promise` / `promises` tools; their presence is not a live-proof claim. The [promise design](https://github.com/karmaterminal/frond-ear/issues/205) and [live-coverage limit](https://github.com/karmaterminal/frond-ear/issues/209) describe their evidence boundary. See the target-specific paths below.

## Quick start

You need a Discord bot with **Message Content Intent** on and the IDs of the bot, yourself and the channels it should hear; Node.js ≥ 22.18; and a supported agent CLI. The following path uses Claude Code ≥ 2.1.128, logged in with claude.ai or a Console API key ([runbook §0](docs/runbook.md#0-prerequisites) has the details, including org settings for channels). For Codex CLI, use the [pull-only path](#codex-cli-pull-only) instead.

```sh
git clone https://github.com/karmaterminal/frond-ear && cd frond-ear
node src/cli.ts init      # asks for the IDs, an ear name, its channels and the token
export FROND_EAR_CONFIG="$HOME/.config/frond-ear/frond-ear.json"
export DISCORD_BOT_TOKEN_FILE="$HOME/.config/frond-ear/token"
node src/cli.ts doctor    # read-only: ✓ or ✗ per check, with a fix line for each ✗
```

Then start the daemon in a second terminal, in the checkout, with the same two `export` lines. It runs in the foreground; `ops/install-systemd.sh` installs a systemd user unit instead.

```sh
node src/cli.ts daemon
```

The daemon reads its config from `FROND_EAR_CONFIG`, or `./frond-ear.json` in the directory it starts in; there is no fallback to `~/.config`. It reads the bot token from `DISCORD_BOT_TOKEN_FILE` (a 0600 file) or `DISCORD_BOT_TOKEN`, and nowhere else. `doctor` reads the same variables, or `--config` and `--token-file`. It exits 0 when every required check passes, which needs the daemon running and connected. Advisory `attached` and `registered` checks describe pushed targets; a healthy attached Codex ear has `delivery: "pull"` and may remain `registered: false`, because no canary is pushed to ack.

Then register the shim in a directory of its own, so no other session claims the ear, and launch Claude Code there (`init` prints these lines with your paths filled in):

```sh
mkdir -p ~/ear-session && cd ~/ear-session
claude mcp add -s local frond-ear -e FROND_EAR_EAR=<ear> -- node /path/to/frond-ear/src/cli.ts shim
claude --dangerously-load-development-channels server:frond-ear
```

The session gets a `kind="attach"` event and acks its nonce; `ear_status` should then show the gateway `connected` and the ear's delivery `confirmed`. @mention the bot from your account in one of the ear's `mentions` channels, and the answer appears there. To let the ear's tools run without a prompt, put `{ "permissions": { "allow": ["mcp__frond-ear"] } }` in that directory's `.claude/settings.local.json`.

**Install the hooks.** Without them, letters never come back, frond-ear can't follow the session across `/clear` or `/resume` (which wakes depend on), and nothing warns before a compaction. Merge them into the session's existing `.claude/settings.json` (keep any hooks already there; don't replace the file with this example), with your own paths and ear name, and run them with the same socket environment as the daemon (`FROND_EAR_SOCKET`, if you set it):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|compact|clear|resume",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/frond-ear/src/cli.ts release --ear <ear> --hook",
            "timeout": 10
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "matcher": "auto|manual",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/frond-ear/src/cli.ts precompact --ear <ear> --hook",
            "timeout": 10
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/frond-ear/src/cli.ts pressure --hook --ear <ear>",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

- **SessionStart (needed for letters, and for wakes across `/clear`):** `release` hands back the letters and tells frond-ear which session holds the ear. Keep `clear` and `resume` in the matcher. A hook from the holder's own Claude process moves the ear to a new session id only when its source is `clear` or `resume`: a `startup` there is a CLI the session ran, which inherits `CLAUDE_PID`, and it is refused before an elective compaction or an account swap hears it.
- **PreCompact (optional):** `precompact` prints the session's letters into the compaction summary. It blocks a compaction only for the session's own `hold_compaction`, and only when the hook's environment sets `FROND_EAR_HOLD_CEILING` (about 60% of the model's context window, in tokens).
- **Stop, for elective compaction and after-turn wakes (optional):** `compact-seam --ear <ear> --hook` reports the end of a turn to an armed `request_compaction`, and arms the session's `after_turn_seconds` wakes whether or not compaction is enabled. It prints nothing and always exits 0; see the [runbook](docs/runbook.md#elective-compaction-a-session-takes-its-compaction-at-a-seam-it-chooses-176).
- **Pressure:** add the same `pressure` entry as `PostToolUse` under `UserPromptSubmit` and `Stop` (and `PostCompact`, which only reports). Prefix its command with `FROND_EAR_QUOTA=claude` for the quota line.

**Pin the ear to its session.** A CLI the session runs (`copilot`, `codex`, `claude -p`, a lane script) inherits its environment, and with it `CLAUDE_PID` and the session id. Its own hooks can then pass as the seat's, so a pin is the way to keep a long-running seat's ear:

```sh
node /path/to/frond-ear/src/cli.ts pin --ear <ear> --session <the seat's session id>
```

While an ear is pinned, a hook, a shim or a `session` message naming any other session is refused and moves nothing: no turn, no doubt, no letters, and the holder is not detached. A refused `release` hook prints one line in the stray session's hook output; a refused pressure hook adds nothing to its own output. Both are logged by the daemon as `ear.pin_refused`. After a deliberate `/clear`, the new session id is refused too until you pin it (`pin --ear <ear> --session <new id>`). If something restarts the seat by session id (a rez timer, say), move its id and the pin together. `ear_status` shows the pin's short id; `pin --ear <ear> --clear` removes it. An unpinned ear behaves as before. Pull targets (Codex) can't be pinned. [Runbook](docs/runbook.md#pin-the-ear-to-its-session-235).

Every hook command exits 0 under `--hook`, so a daemon that is down never blocks a session; the one exception is `precompact` blocking for a hold, with exit 2. If a step fails, start with `doctor`'s `fix:` lines, then the runbook's [Troubleshooting](docs/runbook.md#troubleshooting) table. Once it works, attach the session you mean to keep, as in [runbook §5](docs/runbook.md#5-attach-the-long-running-session).

### Codex CLI (pull-only)

Set the ear's `target` to `"codex"` in the daemon config (the default is Claude Code). Keep the daemon and its `FROND_EAR_CONFIG` / token setup above; Codex never receives the bot token. In the directory for the Codex session, register the shim with Codex's MCP client, substituting your ear and checkout paths:

```sh
codex mcp add frond-ear --env FROND_EAR_EAR=my-ear --env FROND_EAR_SESSION_ID=auto -- node /path/to/frond-ear/src/cli.ts shim
codex
```

If the daemon uses a nondefault Unix socket, add `--env FROND_EAR_SOCKET=/path/to/daemon.sock` before `--`. `FROND_EAR_SESSION_ID=auto` gives each shim process its own ID; don't replace it with a fixed ID shared by sessions. Run `node src/cli.ts doctor` for the exact command and hook JSON for your ear and socket.

**Nothing is pushed to Codex.** Call `inbox` for messages and held notices, `letters` with `pull: true` for letters, and `schedules` with `owed: true` for wakes. For an inbox-read message, `reply` uses `reply_to` for a quote-reply; omit `batch_id`. The inbox read already marks that message seen, so no `ack` is owed for it. Letters and wakes have their **own nonce acknowledgement**: ack those after reading. `hold_compaction` and `request_compaction` are not available on this target.

For letters and context-pressure warnings in Codex's own context, merge the JSON printed by `doctor` into `~/.codex/hooks.json` or the project's `.codex/hooks.json`, preserving existing hooks. It installs `SessionStart` release plus `PostToolUse` and `UserPromptSubmit` pressure hooks. On the first start, and after any hook change, Codex stops on **Hooks need review**: trust them there or later with `/hooks`; an untrusted hook does not run. The pressure hooks read Codex's rollout without starting another turn. Each frond-ear tool may ask for approval on its first call; **Allow for this session** covers later calls in that session.

The last live run proved attach, inbox/reply, hook trust, and hook execution, but **manual `/compact` did not run `SessionStart`**. The subsequently merged compaction-mark fallback is covered by synthetic tests, not yet a fresh live `/compact` proof. Codex restarts its MCP server around `/compact`, minting a new shim ID; frond-ear keeps bounded per-thread continuity so letters, schedules and owed wakes stay with the same Codex thread rather than moving to another ([#229](https://github.com/karmaterminal/frond-ear/issues/229)); a promise is never handed on. Each letter and schedule a Codex shim leaves is stamped with the thread of that shim's most recent hook. That is the calling turn's thread because a shim only ever serves one thread's turns at a time: Codex runs one turn per thread, and it shares one MCP server process between threads only when the handshake lands on MCP revision 2026-07-28, which the shim never agrees to (openai/codex `640a5d9e`, `codex-rs/codex-mcp/src/connection_pool.rs:581`; pinned by `test/shim-protocol-pin.test.ts`). Taking that revision would need the stamp to come from the call's own hook instead. The next shim tied to that thread takes the stamped work, even if the earlier shim served other threads too or has dropped out of frond-ear's bounded record of shims ([#233](https://github.com/karmaterminal/frond-ear/issues/233)). Items left before a shim's first hook, or before the stamp existed, carry no thread: they move only from a shim that served that one thread alone, as before. A pushed ear (Claude Code) stamps nothing and moves nothing. If Codex runs `SessionStart` before its shim has attached (as on a resume), the release waits, tied to the shim that the same Codex process starts, and the letters come out with the next prompt or tool call ([#230](https://github.com/karmaterminal/frond-ear/issues/230)); that path is also synthetic-tested only. Until the fallback is proven live, use `letters` with `pull: true` after compacting if you need a definite readback. See [#177](https://github.com/karmaterminal/frond-ear/issues/177) and [#224](https://github.com/karmaterminal/frond-ear/pull/224).

### GitHub Copilot CLI

An ear can feed a Copilot CLI session instead (`target: "copilot-extension"`). A Copilot CLI extension takes the shim's place, joins the live session, and offers the same tools except `hold_compaction` and `request_compaction`: Copilot CLI's `preCompact` hook only notifies, so it can't block a compaction, and no hook fires after one to prove it ran. The daemon refuses both for a Copilot ear too, with the reason (`src/targets.ts`, #177). Install it with `node src/cli.ts copilot-extension --ear <name>`, which writes to `$COPILOT_HOME/extensions/frond-ear/`, and start Copilot with `copilot --experimental`. Re-run the install after upgrading frond-ear, since it copies the tool schemas and the daemon's address.

**Letters on Copilot CLI (#177 C1).** Copilot CLI has no post-compaction hook: its `sessionStart` doesn't fire after `/compact`, and `preCompact` only notifies. So no hook brings letters back. Instead, the extension tails its own session's `$COPILOT_HOME/session-state/<sessionId>/events.jsonl` from its end while that session holds the ear. On a `session.compaction_complete` row with `success: true`, `outcome: "applied"` and a `compactionAttemptId`, it sends the daemon the same `release` (source `compact`, this session's id) that a Claude Code `SessionStart` hook sends. The letters then arrive as `kind="letter"` events through the extension's own push. Each attempt id is released at most once. Rows already in the file when the watcher starts, rows it can't parse, and other sessions' directories are never read as a compaction. The watcher runs only while this session holds the ear on a live daemon connection, and starts again only on a fresh attach. If the file can't be read, the watcher stops, and `ear_status` says why under `copilotLetters`. No hook setup is needed for this. The Claude Code hooks above are not used on Copilot. The [runbook](docs/runbook.md#letters-on-copilot-cli-177-c1) has the rest.

**Unattended Copilot lanes (#198).** Since 1.0.122, Copilot asks before it launches the extension ("Launch extension `user:frond-ear`?"). A lane nobody watches stops at that dialog and never attaches. `copilot-extension --ear <name> --allow-in <dir>` (repeatable) pre-allows the launch for each lane's work dir. It merges the same entry that Copilot's own "always allow in this repo" writes (`extension-permission-access` for `user:frond-ear`) into `$COPILOT_HOME/permissions-config.json`, never "any folder", under the key Copilot reads for that dir (#202, live on 1.0.122):

- In a repository's main checkout that key is the checkout's root (from any subdir, wherever its git dir lives); in a linked worktree it's the main checkout's root. So the allow covers that whole checkout. Outside a repository, it's the dir itself. The command prints the mapping when it differs.
- `/` and `$HOME` are refused as keys, and so is a non-directory or a layout whose key wasn't observed (a submodule; a linked worktree whose common git dir isn't `.git`).
- Other locations and entries are kept, and an entry already there isn't added twice. Writes are serialized: one frond-ear writer at a time (its own lock file), and a write Copilot makes meanwhile is kept (it waits while Copilot holds its lock and renames only over the bytes it merged into). The grant is written last, after the extension is installed, so a failed install leaves none.
- A legacy permissions file that a new `permissions-config.json` would orphan is refused.

Each lane dir asked for is recorded in `$COPILOT_HOME/frond-ear/allow-in.json`, with the key it mapped to. `doctor` keys each recorded dir again as Copilot would now and reports any whose key has no entry (advisory), `--dir` installs included. A malformed `allow-in.json` is never read as empty: `--allow-in` refuses and leaves it, and `doctor` reports it.

**Tool calls still ask, and frond-ear doesn't pre-approve them.** Copilot has no narrow approval for an extension's tools. Each tool's first call (`ack`, `ear_status`, `reply`, `leave_letter`, …) asks, and its "approve for the rest of the session" isn't saved. `--allow-tool` patterns don't match extension tools (#198's readback). The only switch that skips those prompts is `--allow-all-tools` (or `--allow-all`), which approves _every_ tool, shell and file writes included. So an unattended lane's owner must choose explicitly. Either run the lane attended for its tool approvals, or start it with `--allow-all-tools` **plus** `--deny-tool` rules for what it must never do. Deny wins over every allow. frond-ear never sets `--allow-all-tools`, and no install or default turns it on.

**Context pressure on Copilot CLI (#177 C3).** Copilot CLI persists no per-turn usage to `events.jsonl`: its SDK marks `session.usage_info` and `assistant.usage` ephemeral. So the extension reads the context size from three event types: the in-process `session.usage_info` (`currentTokens`), when the session offers `session.on`, and the compaction rows in `events.jsonl` (`session.compaction_start` `currentTokens`, and an applied `session.compaction_complete` `postCompactionTokens` with the new boundary). It reports each reading through the same `pressure` report the Claude hook sends, with `ear_status.pressure` banded by the hook's default bands. Peers and `ear_status` can see it. `idleCompactDueAt` stays `null`, because that is Claude Code's forecast. **No band warning reaches a Copilot session:** the Claude hooks print theirs into the session's own context, which starts no turn, but a push into a Copilot session starts one, so the extension pushes none (the target's `pressure.warnings` is `none`). Until a reading arrives, pressure is unknown (`null`), never 0. A reading older than the last compaction is discarded. Sub-agent and replay-checkpoint events are ignored, and so are other sessions. After a reattach the boundary is unknown (`null`) until the next compaction row. [Runbook](docs/runbook.md#context-pressure-on-copilot-cli-177-c3).

## Docs

- [`docs/onboarding.md`](docs/onboarding.md): every config field, what `init` writes and what stays manual, what `doctor` checks, and onboarding by an agent.
- [`docs/runbook.md`](docs/runbook.md): setup stage by stage, then operating: letters, schedules, attention, pressure, canticle and troubleshooting.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): the parts, how a message moves, and what is promised and what isn't, with the code that keeps each promise.
- [`docs/recovery.md`](docs/recovery.md): what is durable, and what to do after a reboot, a stopped daemon, a corrupt store or a lost session.
- [`docs/design/`](docs/design/ringserver-reader.md): design notes. [`docs/spike/`](docs/spike/2026-09-claude-channel-gateway.md): the original design assessment and trust model.
- [`docs/proofs/`](docs/proofs/clean-install/README.md): recorded runs of the clean-install path and the [chaos proof](docs/proofs/chaos/README.md).
- [`docs/connector.md`](docs/connector.md): an experimental, read-only echo server for a claude.ai custom connector. It has no Discord access; a Discord facade is not built yet (#53).
- [`frond-ear.example.json`](frond-ear.example.json): an example config with placeholder IDs.
- [`CONTRIBUTING.md`](CONTRIBUTING.md), [`SECURITY.md`](SECURITY.md) and [`LICENSE`](LICENSE) (MIT).
