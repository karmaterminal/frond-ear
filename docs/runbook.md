# frond-ear runbook

This runbook takes a Claude Code session from polling Discord to having Discord events pushed to it. Work through the stages in order, and don't point frond-ear at a long-running session (such as your main agent) until stage 2 passes on a throwaway session. For Codex CLI, use the same daemon preparation but the [pull-only Codex setup](../README.md#codex-cli-pull-only), not the Claude channel/hook instructions below. For Copilot CLI, use its [extension path](../README.md#github-copilot-cli).

## 0. Prerequisites

- **Node.js ≥ 22.18.** CI covers 22, 24 and 26. frond-ear runs its TypeScript directly, so there is no build step.
- **pnpm.** Only needed to install the dev tooling for tests. The daemon and shim have no runtime dependencies.
- **Claude Code ≥ 2.1.128**, logged in with claude.ai (Pro/Max/Team/Enterprise) or a Console API key. Check with `claude --version` and `claude auth status`.
  - Channels don't work on Bedrock, Vertex or Foundry.
  - Team and Enterprise orgs: an Owner must enable channels first.
  - frond-ear never needs your Anthropic credentials. The shim runs inside your already logged-in Claude Code session.
- **A Discord bot application**:
  - **Message Content Intent** turned on under _Bot → Privileged Gateway Intents_. Without it the daemon exits with close code 4014.
  - Invited with _View Channels_, _Send Messages_, _Send Messages in Threads_, _Read Message History_ and _Add Reactions_.

```sh
git clone https://github.com/karmaterminal/frond-ear && cd frond-ear
pnpm install          # dev tooling only
pnpm check            # format, typecheck, tests, credential scan
```

## 1. Configure

The short way is `node src/cli.ts init`, which asks for the IDs, the ear and the token, validates
the result and writes `~/.config/frond-ear/frond-ear.json` plus the 0600 token file. Then point
the daemon and `doctor` at those two files, which they do not look for on their own, and check
the install:

```sh
export FROND_EAR_CONFIG="$HOME/.config/frond-ear/frond-ear.json"
export DISCORD_BOT_TOKEN_FILE="$HOME/.config/frond-ear/token"
node src/cli.ts doctor
```

[`docs/onboarding.md`](onboarding.md) is the contract for both. The manual path: copy `frond-ear.example.json` to `frond-ear.json` (that
filename is git-ignored) and fill in the fields below. A key the config doesn't take is refused, at start and on a live reload,
naming its path and the setting it was likely meant to be (#154): a misspelt or misplaced setting never silently does nothing. A
refused live reload keeps the running config, and its next restart would exit 1 on that file, so until a reload is taken the
refusal stands in `ear_status` and `status` (`reloadRejected`) and fails a required `doctor` check (#189; the journal has
`config.reload_rejected`). The session holding each ear gets one `kind="reload_rejected"` event, when the refusal comes or when it
arrives while one stands (an attach, or a `/clear`'s SessionStart hook turning the ear to it; a session already told is not told
again), and another only for a refusal its ear's view says differently. The same bad file saved again tells no one, and neither does a file still being edited that breaks the JSON at a
new place each save. Like a read-back report, it is about the ear itself, so it goes out even while `paused`.

**Identity and trust**

| Field             | Meaning                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `botUserId`       | The bot's own user ID. Its own messages are always ignored.                                                                                                             |
| `principals`      | Your operators, the people this ear answers to. Their messages have `trust="principal"` and they may DM the bot. Being a principal does not by itself wake the session. |
| `peerAgents`      | OpenClaw or other agent bots allowed through, with `trust="peer_agent"`. Any other bot is dropped.                                                                      |
| `labels`          | Optional friendly names for IDs, shown in headers and in the channel instructions.                                                                                      |
| `mentionPatterns` | Regexes that count as addressing the bot, e.g. `\bmy-ear\b`.                                                                                                            |

**Ears**

| Field                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ears.<name>`               | One ear per session.                                                                                                                                                                                                                                                                                                                                                                                                |
| `ears.<name>.target`        | `claude-channel` (the default, which `init` writes) or `copilot-extension`. This runbook attaches Claude Code; the [README](../README.md#github-copilot-cli) has the Copilot CLI steps.                                                                                                                                                                                                                             |
| `ears.<name>.channels`      | Channel IDs to modes: `silent`, `mentions` (the default) or `room`. Per-channel `quietWindowMs`, `maxDelayMs` and `historyLimit` are optional. Threads inherit their parent channel's settings.                                                                                                                                                                                                                     |
| `ears.<name>.dms`           | Whether this ear receives DMs from principals and peers.                                                                                                                                                                                                                                                                                                                                                            |
| `ears.<name>.dmMode`        | `mentions` (the default: every DM wakes the session) or `silent` (DMs are stored for `inbox` only).                                                                                                                                                                                                                                                                                                                 |
| `ears.<name>.attachCanary`  | Asks Claude to `ack` a nonce each time a session attaches. This proves the channel is actually registered, because a notification can otherwise be dropped with no error.                                                                                                                                                                                                                                           |
| `ears.<name>.instructions`  | Extra text you write, placed after frond-ear's trust rules and before its tool guidance. Claude Code cuts the instructions past 4,096 characters: keep it within about 600, and check with `doctor`.                                                                                                                                                                                                                |
| `ears.<name>.sendFileRoots` | Absolute directories a `reply`'s `files` may come from. Empty (the default): this ear sends no files. See **Sending files** below.                                                                                                                                                                                                                                                                                  |
| `ears.<name>.quotaAlert`    | `{ enabled, chatId, claudeConfigDir, warnPercents?, mentions?, repeatExhaustedMinutes?, webhookUrlFile?, deliver? }`: posts the seat's quota level to `chatId` on a change, with a warn line at each step of `warnPercents` (default `[85, 90, 95]`), pinging `mentions`, by a webhook when set; to the session instead with `deliver: "session"` or `--dry-run`. Off by default. See **Quota alerts to the room**. |
| `ears.<name>.accounts`      | `[{ label, credentialsFile, accountUuid }]`: the seat's stored logins, in order; the one in use is recognised by its uuid. Only labels are ever shown. See **Account flip, dry run** below.                                                                                                                                                                                                                         |
| `ears.<name>.accountFlip`   | `{ enabled, dryRun, on, swap }`: says in the quota alert's chat which account an exhausted seat would move to; with `swap` on (and `dryRun: false`), moves it there at a seam. Off by default. See **Account flip, dry run** and **Account flip, the swap** below.                                                                                                                                                  |

**Modes**

- `silent`: store only. Claude reads these with `inbox` or `fetch_messages`.
- `mentions`: wakes the session on an @mention, a reply to the bot, a `mentionPatterns` match, or a DM. Principal messages that do not address the bot are context too: trust decides who may command, not who may interrupt. Other room messages are kept as context and delivered with the next wake.
- `room`: every message wakes the session, debounced.

**Timing, loops and limits**

| Field         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaults`    | `quietWindowMs` sets how long the room must be quiet before a flush. `maxDelayMs` caps how long continuous chatter can delay one. `priorityQuietMs` is the short wait after a mention. `historyLimit` caps how much context is kept.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `botLoop`     | If more than `maxEvents` bot messages arrive within `windowMs` in one chat, bot messages stop waking the session for `cooldownMs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ambientWake` | If more than `maxEvents` mention- or reply-driven wakes from ambient (non-principal, non-peer) users arrive within `windowMs` in one chat, further ones stop waking the session for `cooldownMs`. They are kept as context.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `limits`      | Per-message and per-notification size caps, the per-ear pending cap, retention time, and how much is read back after an outage too long for Discord to resume the session: `catchUpMessages` per chat (50; 0 turns it off) in the `catchUpChats` most recently active chats (25). `schedulesPerSession` (48) and `schedulesPerEar` (96) cap active schedules and watches; `maxSnoozes` (5, at least 1) caps snoozes of one wake; `afterTurnGraceMs` (2000) is how long a `Stop` waits for the pressure hook before it arms after-turn wakes (#263). `maxAttachmentBytes` caps one `fetch_attachment` download (8 MiB); `maxSendFileBytes` caps the files one `reply` carries, in total (10 MiB, Discord's own limit for a bot without a boosted server). |
| `paused`      | Kill switch. Messages are still ingested, but nothing is pushed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Most config changes take effect without a restart. Canticle's source and `tune` are exceptions: restart the daemon after changing them ([§8](#8-hear-binary-canticle-optional)).

**Sending files** (frond-ear#99). `reply` takes `files`, up to 10 absolute paths, and
`frond-ear send` takes `--file` (repeatable). The daemon reads the files, so it decides what may
leave the host, and refuses the whole reply, posting nothing, unless every file:

- resolves, symlinks followed, under one of the ear's `sendFileRoots`;
- has no dot-named file or directory between that root and itself (`.ssh`, `.env`, `.config`);
- is not the daemon's own config, database (with its `-wal`, `-shm` and `.lock`) or token file;
- is not a seat credential the config names: any ear's `accounts[].credentialsFile`, or a
  `quotaAlert.claudeConfigDir`'s `.credentials.json` and `.claude.json`, whether or not the quota
  alert or the flip is on, nor a symlink or hard link to one;
- is a regular file, and together they fit `limits.maxSendFileBytes`.

The files ride on the last message of the reply, after the text, which may be empty. Their
sha256 digests are part of the reply's identity: retrying the same text with the same files
resumes a part-sent reply as before, while other files make a new reply with fresh nonces. The
receipt names each file with its size and digest prefix. Give a seat only the roots it needs, such
as its scratch and working directories; the dot rule is a backstop, not the boundary.

**The session's own attention.** Configured modes are a _ceiling_. The attached session can narrow what it hears with the `set_attention` tool:

- It can narrow one chat or everything, down to `silent`, with an optional `ttl_seconds`.
- A silence it chooses holds against everyone, principals included. Held messages stay in `inbox`.
  So does a batch pushed before it and never confirmed, given back when a session lets go of the
  ear: each attach, whichever session's, narrows what waits to the attention then, before anything
  is pushed, so a silence chosen after the push holds it and one that lapsed first doesn't (#193).
  A choice without a ttl, which stands until the attach, narrows it as soon as the session lets go.
  Until the attach, an overflow (`limits.maxPendingPerEar`) drops it before any message of its kind
  nobody was offered: waiting or held, with the rows still offered; as context, before other
  context. Context nobody was offered still goes before a given-back row that waits or is held
  (#194).
- frond-ear's own notices obey it the same way (#191). A held notice isn't pushed: `inbox` shows it
  first (with `chat_id`, those about that chat), under a header with its kind, its chats and the
  session it was held for, and stops holding it once the session holding the ear has read it, and `ear_status` lists it under `heldNotices` (kind, when, chats). A silence for
  one chat holds what a notice says about that chat, so a read-back over a silenced chat and a
  heard one is told in two parts; a silence for everything also holds the notices about the whole
  ear, such as `reload_rejected`. A chat's own choice beats one for everything, as for its
  messages. The config's modes are the seat's routing, not the session's choice, and hold no notice.
- Under `mentions` a notice counts as addressed to the session, so it is pushed.
- When the silence ends (`ttl_seconds` lapses, or `mode: "configured"`), nothing it held is pushed,
  as with held messages: `inbox` reads it. A notice told afresh replaces its held copy (`digest`
  and `send_check` at each attach, `wake_note` at each attach or session change, `reload_rejected`
  for a new refusal or a new session, and at each release a `letter_note` that only named held
  letters). `catch_up`, and a `letter_note` that told a letter expired, are kept, at most 10 of a
  kind, the oldest going first (counted in `notices_held_dropped.<ear>`).
- A held notice goes once what it says no longer holds: a `digest` or `send_check` once nothing it
  names is left unacted or unconfirmed, a `reload_rejected` once a reload is taken (or at a
  restart, which takes the config whole), and a `wake_note`, or a `letter_note` that only named
  held letters, held for one session once another takes or turns to the ear. Held notices outlast a restart and go after
  `limits.retentionMs`, as messages do. `notices_held.<ear>` counts each time a notice is held, a
  kind told afresh again included. A session holding another ear reads none of them through
  `inbox` with `ear`.
- Five kinds come through a silence, for the reasons the README gives: `attach` (the delivery
  handshake), `detached` (the shim's, when the session stops holding the ear), and what the session
  set up for itself, `wake`, `letter` and `elective_compaction`. Canticle's notes keep canticle's
  own mute ([§8](#8-hear-binary-canticle-optional)): a record first heard during a silence for
  everything is never pushed, and a note that a record already pushed was withdrawn waits through
  it (`ear_status`: `canticleDelivery.withdrawn`, `held: "muted"`) and goes when it lifts, if
  within the hour such a note lives; past that it lapses (`withdrawn_lapsed`).
- It can never widen past the configured mode.
- On a pull target (Codex) nothing is pushed, canticle records included, so a silence holds back
  no push: `inbox` reads every message whatever the mode, and `hear` reads what stations broadcast.
  Its `set_attention` description says so in place of the push text (#238).
- `mode: "configured"` clears its choice.
- The effective mode and any active choice for each chat appear in `ear_status` and `frond-ear status`.

The operator's levers are unchanged: edit the config, stop the daemon, or talk to the session at its terminal.

**Environment**

| Variable                                | Default                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `FROND_EAR_CONFIG`                      | `./frond-ear.json`                                                                                                  |
| `FROND_EAR_DATABASE`                    | `$XDG_STATE_HOME/frond-ear/frond-ear.db`                                                                            |
| `FROND_EAR_SOCKET`                      | `$XDG_RUNTIME_DIR/frond-ear/daemon.sock`, or `~/.frond-ear/daemon.sock`. The directory is 0700 and the socket 0600. |
| `DISCORD_BOT_TOKEN_FILE`                | A file holding the bot token, mode 0600. `DISCORD_BOT_TOKEN` also works.                                            |
| `FROND_EAR_TCP`, `FROND_EAR_TOKEN_FILE` | TCP mode for containers. Every client must present the token.                                                       |

## 2. Prove channel delivery on a throwaway session (no Discord)

Start the daemon in dry-run mode. It makes no Discord connection, prints the outbound calls it would have made to stderr, and accepts `inject`:

```sh
node src/cli.ts daemon --dry-run
```

One daemon per database. A daemon locks `<database>.lock` before it opens the database, and a
second one pointed at the same database (dry-run included, whatever its socket) exits with
"another frond-ear daemon already holds the database …; nothing was written". Give a dry-run
beside a live daemon its own `FROND_EAR_DATABASE` and `FROND_EAR_SOCKET`. The lock is SQLite's
advisory lock on that empty file, held by the running process; the kernel drops it when the
process exits, however it exits, so the file left behind never blocks a restart. Don't delete it
while a daemon runs: a daemon started after that would lock a new file and share the database.
The lock sits beside the database's real path, so a symlink to the file or to a directory on the
way is the same database and the same lock, and the store is opened at that real path. A
hard-linked database (more than one name for the file) is refused before anything opens: SQLite
keeps a `-wal` per name, so a second name is a second ledger. Give the daemon a database with one
name.

Register the shim for a throwaway directory only, with `local` scope, so no other session claims the ear.
`<ear>` is the ear's name in the config, the one you gave `init` (which prints this line filled in):

```sh
mkdir -p /tmp/ear-trial && cd /tmp/ear-trial
claude mcp add -s local frond-ear -e FROND_EAR_EAR=<ear> -- node /abs/path/to/frond-ear/src/cli.ts shim
claude --dangerously-load-development-channels server:frond-ear
```

Claude Code asks you to confirm the development-channel flag. Then:

1. **Canary.** Claude receives a `<channel … kind="attach">` event and calls `ack` with the nonce. Running `node src/cli.ts status` should show `"attached": true, "registered": true`. If `registered` stays `false`, the channel was not registered; see Troubleshooting. A session whose canary was lost also registers the first time it passes a pushed `batch_id` to a tool: that id carries a delivery token only the push has. The bare id `frond-ear tap` prints works in tools but proves nothing.
2. **Idle wake.** From another terminal, inject a mention from a principal:
   ```sh
   FROND_EAR_BOT_USER_ID=<botUserId> node src/cli.ts inject \
     --chat <a mentions channel id> --guild <guild id> --author <principal id> --name your-principal \
     --mention "are you there?"
   ```
   The idle session should wake, and its `reply` should appear on the daemon's stderr as `dry-run send → …`.
3. **Busy, no interrupt.** Give Claude a long task, inject again, and confirm the event is picked up at the next turn without interrupting the current one.
4. **Debounce.** Inject several messages into a `room` channel in quick succession. They should arrive as **one** notification.

## 3. Let the tools run unattended

A long-running session stalls on permission prompts. Allow frond-ear's tools in that project's `.claude/settings.local.json`, or in `~/.claude/settings.json`:

```json
{ "permissions": { "allow": ["mcp__frond-ear"] } }
```

## 4. Connect Discord

Stop the dry-run daemon and start it for real. Skip the first line if `init` already wrote the
token (§1). It creates the token file and refuses one that already exists: on a host shared with
another agent's ear, that file may be the other ear's token.

```sh
sh -c 'umask 077; set -C; : > "$1"' sh ~/.config/frond-ear/token && $EDITOR ~/.config/frond-ear/token
DISCORD_BOT_TOKEN_FILE=~/.config/frond-ear/token node src/cli.ts daemon
```

Check that `node src/cli.ts status` shows `"gateway": {"state": "connected"}`. Then, still using the throwaway session:

- post an @mention in a `mentions` channel;
- post a `<@!id>`-style mention;
- post a reply to one of the bot's messages;
- post a message from an OpenClaw peer bot.

## 5. Attach the long-running session

Only one Claude session should claim an ear. In that session's working directory, run:

```sh
claude mcp add -s local frond-ear -e FROND_EAR_EAR=<ear> -- node /abs/path/to/frond-ear/src/cli.ts shim
claude --resume <session id> --dangerously-load-development-channels server:frond-ear
```

- **Why `--resume`:** it keeps the session's full history. The development-channel flag only has to be present when the process launches.
- **Takeover:** if another session attaches to the same ear, the newer one takes over and the older one is told it has been detached.
- **Missed messages:** anything that arrived while the ear was detached is delivered when it reattaches. Anything that was delivered but never acted on arrives as a single digest, not a replay.

### Pin the ear to its session (#235)

A process the session starts (a CLI run from its shell tool: `copilot`, `codex`, `claude -p`, a
lane script) inherits the session's environment: `CLAUDE_PID` and `CLAUDE_CODE_SESSION_ID`. If that
CLI runs the same `.claude` hooks, its `SessionStart` hook names its own new session id with the
seat's `CLAUDE_PID`, which is how a `/clear` looks (#111). Unpinned, frond-ear moves the ear to it
only when the hook's source is `clear` or `resume`, never on `startup` or any other source. Such a
start is refused before anything reads it, so an elective compaction in flight and an account
swap's resume wait never hear it either (#238 item 2); a start from another Claude process still
reaches both. That catches a stray CLI's start, but not everything. Before the pressure hook turned it back, the
stray session would hold the ear: the real session's live promises orphaned, other sessions' wake
grants dropped, and an elective compaction or an account swap in flight disturbed.

Pin a long-running seat's ear to its session:

```sh
node src/cli.ts pin --ear <ear> --session <session id>   # pin, or move the pin
node src/cli.ts pin --ear <ear> --clear                  # any session may take it again
```

- **What a pin refuses.** A `SessionStart` (`release`) or pressure hook, a shim's `hello`, or a
  client's `session` message (protocol only; no shim sends one) that names any session but the
  pin. The release is refused before anything else reads it: no elective-compaction proof, no
  account-swap resume wait, no letters armed for the next attach. Nothing turns and nothing falls
  in doubt; a refused hello gets `attached: false` and the holder
  is not detached. A stray `release` hook prints one line (`ear <ear> is pinned to <id>; session <id>
not taken; …`) and exits 0, with no letter hint; without `--hook`, `release` exits 1. A refused
  pressure hook adds nothing to its own output (its own band line and any quota line still print), and a
  refused `session` message gets no answer: the refusal shows only in the daemon's log. The daemon logs `ear.pin_refused` with the ear, `via` (`release`,
  `pressure`, `hello` or `session`) and the hook's or message's source, short ids only.
- **What passes.** The pinned session itself: its compactions (letters come back), a
  `claude --resume <id>` in a new process (a new shim with the same id), and the same shim
  reconnecting after a turn to the pinned id.
- **After a deliberate `/clear`,** the new session id is refused like any other. Pin it on purpose,
  `pin --ear <ear> --session <new id>`, and the session's next pressure hook (its next tool call)
  moves the ear, as a `clear` or `resume` hook would; a `compact` hook alone does not. The refusal
  line and the daemon's `ear.pin_refused` log give the new id's first 8 characters; the whole id is
  the session's transcript's file name (Claude Code doesn't change `CLAUDE_CODE_SESSION_ID` for its
  MCP servers across a `/clear`).
- **A restart after a re-pin is fine.** A pin set while a shim holds the ear is bound to that shim:
  its spawn-time id and its parent process (the Claude Code process, when it launches the shim
  directly). If the daemon restarts, or the shim reconnects, before any hook has moved the ear,
  that shim's hello is taken for the pinned session. A CLI the session ran has its own process as
  its parent, so it is still refused. The binding holds only within the boot it was made in (the
  host's boot id), since after a reboot the pid may be another process's; a seat resumed after a
  reboot by the pinned id attaches as that id. Where the host has no boot id to read (off Linux),
  nothing bounds the binding, so a pin binds no shim there: let a hook move the ear before a
  restart, or pin again after it (#238). A shim launched through a wrapper has the wrapper as
  its parent, which a restarted shim doesn't share: there, let a hook move the ear before a
  restart, or pin again. A pin set with no shim attached binds nothing, and the binding is
  dropped once the pinned session's own shim attaches under the pinned id (#238), so the old
  process can't take the ear back.
- **If `pin` can't confirm.** A daemon that was never reached pinned nothing, and `pin` says so.
  A timeout or a dropped connection after the request went out is an **unknown outcome**: the
  daemon may have applied it. Read `frond-ear status --ear <ear>` before trying again, or before
  moving the seat's restart id.
- **Moved with the seat's restart id.** A seat that a timer resumes by session id (seat-rez's
  `SEAT_SESSION_ID`, for one) should move that id and the pin together: a seat resumed under one
  id while the ear is pinned to another can't take its ear.
- **Where it lives.** The daemon's store (runtime state `ear.pin.<ear>`, and `ear.pin_host.<ear>`
  for the binding above), so it outlasts a daemon
  restart; it is not in the config. Setting it moves no holder. `ear_status` and
  `frond-ear status` show `pin` (the first 8 characters, or `null`). Any CLI client of the daemon's
  socket can set it, as any can send a `release`.
- **Not caught by a pin:** a stray shim whose `hello` carries the pinned id itself (a CLI that
  inherited `CLAUDE_CODE_SESSION_ID` and starts frond-ear's shim), and hooks of a session that
  reports no id. Pull targets (Codex) can't be pinned: the shim's id is minted per process and the
  hooks name the thread. The second-shim guard below still refuses that stray shim when it runs
  under the holder's own Claude process.

### A second shim under the holder (#238 item 4)

A `claude` that a tool call of the holding session starts (`claude mcp list`, `claude -p`) starts
its own frond-ear shim, and before this guard the newest hello took the ear. Pinned or not, the
daemon now reads the hello's ancestor pids (`hostPids`: the shim's parent first, at most 6). If
they hold the holder's Claude process **deeper than index 1**, the hello is refused: it gets
`attached: false` with an error that names the holder, the holder is told nothing, and the daemon logs `ear.second_shim_refused` with the ear, `depth`,
and the first 8 characters of both session ids.

- **The holder's Claude.** The holder's own hooks name it: a release or pressure report the
  daemon **accepted** for the session the holder holds, with a `CLAUDE_PID` at index 0 or 1 of
  the holding shim's `hostPids`. It is taken once per attach, so a refused hook (another
  session, the pin, bad fields, stale evidence) or a later report never moves it. Until one has, the daemon
  takes the shim's parent (`hostPids[0]`). For a shim launched through a wrapper, that parent is
  the wrapper, so in that window a stray goes uncaught (🪨 on #248). The first release or
  pressure report from the holder after it attaches closes the window.
- **Why index 1.** The holder's own shim has its Claude at index 0 (measured on two seats:
  `node-MainThread` → `claude` → `tmux: server` → `systemd`), or at index 1 if the MCP config
  launches the shim through one wrapper (`sh -c`, `npx`). A Claude a tool call started sits under
  the tool's shell, which puts the holder at index 2 or deeper.
- **Not caught:** a second `claude` started anywhere else (another pane or terminal, a timer), whose
  ancestors don't hold the holder's process. There the newest attach still takes the ear: don't run
  `claude mcp list` or `get` beside a live session. Also not caught: a seat whose MCP launch nests
  two or more wrappers. Its hooks' `CLAUDE_PID` sits deeper than index 1, so the daemon never
  takes it as the holder's Claude, and a stray under that seat attaches as before. Launch the
  shim directly or through one wrapper to be covered.
- **Also not caught: a `claude` the holder's Claude spawns directly**, with no shell between. Its
  shim sees the holder at index 1, the same place one launch wrapper puts it, so it attaches as
  before. Claude Code's own tool calls run through a shell, which is what puts a stray at index 2.
- **Nothing to configure.** A holder whose shim sent no `hostPids` places nothing under it, and with no
  holder every hello attaches as before.

## 6. Operating

| Task                         | How                                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Status                       | `node src/cli.ts status`, or ask Claude to call `ear_status`                                                                     |
| Pause pushes                 | Set `"paused": true` in the config; it reloads live                                                                              |
| Read what Claude missed      | Claude calls `inbox`; everything stays in SQLite until the retention window expires                                              |
| See what waits, at a glance  | Claude calls `board`: per chat, what waits and what is retained, how old, who from; marks nothing seen (below)                   |
| Logs                         | JSON lines on the daemon's stderr. Message text and tokens are redacted.                                                         |
| Post from a script           | `node src/cli.ts send --chat <id> "<text>"`, below                                                                               |
| Letters across a compaction  | `leave_letter`, then a `SessionStart` hook running `release --hook` (and a `PreCompact` hook running `precompact --hook`), below |
| Letters on Copilot CLI       | no hook: the extension releases on the compaction's `events.jsonl` row, below                                                    |
| Pressure on Copilot CLI      | the extension reports it from `events.jsonl` and `session.usage_info`, below                                                     |
| Wakes that outlive a session | `schedule`, `wake_on`, `schedules`; the same `SessionStart` hook with `clear` in its matcher, below                              |
| Choose a compaction          | `request_compaction`, a `Stop` hook running `compact-seam --hook`, and `ears.<ear>.compaction` (off by default), below           |
| Keep the ear on one session  | `node src/cli.ts pin --ear <ear> --session <id>`; re-pin after a deliberate `/clear` (§5)                                        |

**One ear's status.** `frond-ear status --ear <name>` (#151) prints only what a reader asking
about that ear needs, for a watcher that reads one ear: `ear` (the scope), that ear's row in
`ears` (the same row `status` shows), and the daemon-wide fields that are not about another ear.
`paused`, `gateway` and `catchUp.running` are kept whole. `reloadRejected` (#189) is every ear's too, as one config file
serves them all: its times, count and `said` line are kept, and the loader's own words (`path`, `reason`, `hint`) only where they
cannot be another ear's. A JSON syntax error says only where the file breaks, and an unreadable file only its error code. With no
other ear, in the running config or the refused file, the rest is kept whole. Otherwise an unknown key is kept only when it is a
misspelt or misplaced setting (the loader names the real one), names no other ear, and any id in it is one of this ear's own
channels, and a value the loader quotes is never kept. Where they are left out, `withheld` says so. In `canticle`, the source's own state
and receive health (`state`, `receiveHealth`, `reasons`, `lastFailure`, `joinSnapshot`, `mute`,
`breaker` and the like) are kept whole. Of `counts`, only the source's own link, protocol and
durability health is kept (`saveFailures`, `malformed_record`, `records_lost`, the bootstrap and
snapshot errors, …). No ear's view shows a number that moves with another ear's traffic. So
every count that adds up records from every station (`datagrams`, `items`, `evidence`,
`expired_on_arrival`, `not_deliverable_*`, `snapshot_frames`, `live_overflow`,
`live_overflow_tuned`, …) is left out. For the same reason, so are the embedded `onAir`,
`journal` and `evidence`, and the host-daemon `joinSnapshotFrames` and `joinSnapshotOmitted`.
What the source keeps for every ear together is cut to this ear's tune:

- `appliedTune` holds only this ear's tune.
- `stations` holds only the stations that tune admits (a `*:` pattern admits every station).
- `liveSet` keeps `max`, and in `shares` and `omitted` only this ear's tuned `station:stream` and
  the `untuned` share. That share holds what no ear tunes; every ear's `hear` shows its drops too.
- `liveSet.size` (the sum over every share) and the `other` share are left out. `hear` shows
  `other` only to the ears whose streams went into it.

Any other canticle field is left out. `ambiguousSends` keeps only sends made by this ear's
sessions, so a script's send shows only in plain `status`. `catchUp.owed`, `botLoopCooling` and
`ambientWakeCooling` count only chats routed to this ear. `counters` keeps only this ear's own
(`<counter>.<ear>`): each daemon total sums every ear's traffic, so it is left out. An ear the
daemon doesn't serve, an unknown or extra argument, or a daemon older than #151 (it ignores
`--ear` and would send everything) refuses with exit 1 and nothing on stdout. The refusal names no
ear. Plain `status` is unchanged.

`--ear` is a presentation scope, not an access boundary. The daemon has no caller identity for
`status`: anyone who can reach its socket (or its TCP port with the shared token) can ask for any
ear's view with `--ear <that ear>`, or for every ear's with plain `status`. It narrows what a
reader is handed, so a well-behaved reader such as the absence watcher receives only the ear it
reads. It does not keep any ear's view from a caller who asks for it.

**`ear_status` is the same one-ear view** (#155): the session is shown the ear it holds, as
`status --ear` prints it, and nothing of another ear's that `status --ear` leaves out. A session
that holds no ear is shown the ear it names with `ear`, or else the ear it last held (superseded,
or its ear dropped), so it can see who holds that ear now. With no ear to show, or a name that is
no ear the daemon serves, the tool refuses and names no ear. The whole daemon is `frond-ear status`
on its host. Like `--ear`, this narrows what a session is handed and is no access boundary: a
session that holds no ear can name any ear, and the daemon's socket answers plain `status`.

**Posting from a script.** `frond-ear send --chat <id> <text…>` posts the text as the daemon's
bot, for scripts such as a watchdog that posts an outage alert when a host goes down. It finds
the daemon the way `status` does: `FROND_EAR_SOCKET` (default
`$XDG_RUNTIME_DIR/frond-ear/daemon.sock`), or `FROND_EAR_TCP` with `FROND_EAR_TOKEN_FILE`, never
`FROND_EAR_CONFIG`. It goes through the daemon's `reply` tool, so the daemon keeps the token, sends
only to chats an ear serves, and splits text longer than 2000 characters into several messages. A
script is never the ear's session, so a send marks nothing seen. It exits 0 once Discord has
confirmed every message; 1 when the daemon refused the send, Discord failed it or never confirmed
it, or the daemon could not be reached or gave no answer within 30 seconds; and 2 for bad usage.
The reason goes to stderr, and for a long text it names the parts already sent. After an
unconfirmed send or a timeout the message may still post. Retrying the identical text within 5
minutes of the first try at the unconfirmed message cannot post anything twice: the daemon skips
the parts Discord confirmed and reuses the unconfirmed message's nonce. An unconfirmed send's error
says how much of the 5 minutes is left, and retrying again does not restart them. A later retry,
such as the watchdog's next pulse 10 minutes on, posts every part again. Text that starts with `-`
goes after `--`.

An unconfirmed send stays in `status` under `ambiguousSends` until the prune drops it, once it is
older than `limits.retentionMs` (14 days by default). Each entry's `sessionEar` names the ear whose
session made it, or is `null` for a script (and for a send recorded before frond-ear kept track).
Its `part` and `parts` say which message of the reply it was (`part` counts from 0; both are `null`
for a send recorded before frond-ear tracked replies, whose nonce a retry never reuses, so retrying
one sends a new message). A session is never asked to check a script's send: the `send_check`
notice at an ear's next attach lists only unconfirmed replies made by that ear's sessions,
including one it has since replaced.

### The board: what waits, at a glance (#249)

`board` is a departures board of what you have not let wake you. It is one read across every chat the ear serves:

- **per chat:** its id and name, its attention (the effective `set_attention` mode), then two counts kept apart:
  - **waiting:** messages queued, stored or offered that this session hasn't read yet;
  - **retained:** context the ear keeps so the next answer has the talk around it, up to each chat's `historyLimit`. A mentions chat retains the talk that names nobody, so a quiet channel can show `15 retained` and nothing waiting. Retained isn't owed an answer, and a row that ages out of the history limit is no longer counted. Eviction isn't a reading or a dismissal.

  Each count has its own oldest time (how long the ear has held that row; a read-back row counts from when it was read back) and its own authors, for example `2 waiting (oldest 13m: [rune] 2) · 15 retained (oldest 19d: [silas] 15)`.

- **authors:** grouped by Discord user id, never by display name. Each shows under the config `labels` entry for that id, else the name they last spoke under, by message order, so a read-back of older messages can't undo a rename. Most messages come first, four names, then `+N more`. Two people whose names clean to the same text are told apart by the end of their ids, as long an end as that group needs and the whole id at worst (`[rune …0012] 2, [rune …0004] 1`); one person renamed stays one row. Each name is cleaned as event headers clean it (one line, no brackets, 64 characters) and shown in brackets, so a display name can't pose as a field of the board.
- **chat names:** the name Discord last sent for a channel or thread: GUILD_CREATE's channels and threads, CHANNEL_CREATE/UPDATE and THREAD_CREATE/UPDATE. It is cleaned the same way and shown as `#name`. A DM shows as `dm with <name>`. Names cost no REST call, and none is fetched on a read. A chat whose name the Gateway hasn't sent since this build shows its id alone. A resumed Gateway session replays no GUILD_CREATE, so names fill in at the next fresh identify, or as channels and threads change.
- **unconfigured chats:** a chat that isn't configured but has rows gets its own line, with the mode ingest gives it. A thread shows its parent channel's mode narrowed by any choice for the thread itself, as `room (thread of #parent)`. A DM shows the DM mode, as `mentions (dm)`.
- **then:** the held notices count (`inbox` shows them), the compaction hold, and the next wake with the owed count.

It is a read. It marks nothing seen, takes no held notice, and writes no custody: `inbox` is what reads and marks.

The board and `inbox` read the ear the session holds, as `ear_status` does. A session holding one ear that names another with `ear` is refused, so no session reads who waits, or what they said, on someone else's ear. A session that holds none (the CLI) can name one with `ear`; `inbox` then only reads, and the board counts held notices as `inbox` reads them.

Not on the board yet: canticle stations (`hear` and `canticle_guide` read them), and the heard / let-go states (a dismissal needs a durable intent id bound to the reader, the exact rows and the policy revision; 🌊 and 🌫 on #249) and PROV-O receipts that #249 goes on to add. The board shows no gist of a message: a one-line summary would need an elected summary profile, not an inference run on every glance (🌫 on #249).

### Letters: what a session leaves for itself across a compaction (#88)

A long-running session loses its working memory at each compaction: it wakes to a model-written
summary. A **letter** is text the session chooses before that, in its own words, and gets back
after it. Use it for threads in flight, what it chose and why, and what to check first.

- The session calls **`leave_letter`** with a `reason`, a `body` (≤ 8192 bytes), an optional
  `assumed` list (what it rests on, ≤ 8), an optional `heard` list (canticle records it points
  at, ≤ 16, below) and `expires_in_seconds` (60 s to 7 days, default 48 h).
  Each ear holds at most 16 unsettled letters and 24576 bytes. Over a limit, the call is
  refused, never truncated. Only the session holding the ear can leave one.
- The seat's **`SessionStart` hook** runs `frond-ear release --hook`. The daemon then pushes each
  letter as its own `kind="letter"` channel event, all under one `nonce`. The header is written by
  the daemon, never by the letter: letter id, when it was left and how long ago, how many
  compactions or starts ago, which session left it, its expiry, a `copy check:` field when the
  copy guard didn't compare it in full (below), and how many times it was delivered before. Below it come the reason, the body, and the `assumed` items, all quoted with
  `> `. The banner says that a letter is evidence from an earlier turn, never permission.
- **`ack` with the nonce** settles the letters. An unsettled letter is released again at the next
  compaction, marked "delivered N times before", until it expires. An expired letter comes back
  once, as a one-line `letter_note` that gives its age only, and its text is deleted.
- **Only the session that left a letter is shown it.** A different session (after `/clear`, or a
  fresh start) gets a `letter_note` with ids, ages and the short session id, never the text. It
  can still read one on purpose with `letters` (`read: id`). A release whose hook names another
  session than the one holding the ear releases nothing.
- **Heard canticle records go in by reference, not by their words** (Deep Dive No. 2 §06).
  `leave_letter` takes an optional `heard` list, at most 16 of `{station, stream, epoch, seq}`
  (as a hear banner names a record: `station=`, `stream=`, `item=epoch/seq`; a `seq` past 2^53 as
  a string of digits). A reference carries those four fields and nothing else. The release, a
  `letters` read and the `letters` listing show each one as `station:stream epoch/seq`, under
  "heard (references, not words)". The later turn re-reads the record with `hear` while it is
  live.
- **A literal-copy guard** refuses a letter whose `body`, `reason` or an `assumed` item copies
  canticle text this session was already shown. It compares only against records **released to
  that session**, per custody: a push the host confirmed it handed to that session, or the
  session's own `hear` return, shown whole. It never compares against the held buffer, a push
  only claimed, a record cut to fit, a record shown to another session, or the rest of the live
  set: otherwise a leave's success or refusal would tell the session text it hasn't elected to
  receive. A match is a shared run of at least **40 characters holding at least 4 spaces**
  after normalization (the payload cleaned as a banner shows it, NFC, `> ` quote markers at line
  starts dropped, every whitespace run one space). 40 is about seven words: longer than short
  stock phrases ("There is a room."), short enough to catch a copied sentence and to mean
  something against the 200-character `reason` and `assumed` caps. The 4 spaces make it words:
  a run with fewer is an identifier (a full commit SHA, a hash, a path, a URL or a shared
  repository prefix), and citing the same identifier as a record is never a copy. Prose clears
  it easily (90% of this runbook's 40-character windows do). Two halves of one seat's work log,
  written weeks apart, share two 40-character runs with three spaces (a stock phrase around an
  issue ref) and none with four; five would miss nearly twice as many copied sentences. Three
  identical words beside a shared SHA (`to silas at <sha>`) still match. The
  refusal names, for each field, every released record it copies, as
  `station:stream epoch/seq` (two records with the same text: both are named), and offers
  their `heard` references instead. Each suggested reference is one `leave_letter` takes
  back as it is. A record's names come from its station's frame, which the reference grammar
  doesn't bind, so a record named outside it (`Ops_Fleet`, a 40-character station, an epoch
  past u32) is named but not suggested, and the refusal says `heard can't carry` it. It never
  echoes the matched text.
- **The comparison's memory is bounded by the letter, not by what was released.** It indexes
  the letter's own windows (its fields are capped, so about 10,000 at most) and reads each
  released record once with a rolling hash. Time is linear in the released text: about 0.6 s
  for 3,000 records of 5,800 characters on silas. (The first build indexed every record's
  windows and threw past about 2,900 such records, refusing the letter.)
- **The guard's limit, plainly: it is literal-copy detection, not provenance enforcement.** A
  paraphrase passes. So does a fragment under 40 characters, a record shorter than that, a record
  that was only shown cut, and a record gone from the live set and not held (custody keeps
  digests, never text, so once the record expires there's nothing to compare unless the ear
  holds it, below), and an identifier, however
  long. **The guard fails open, and says so.** Letters don't depend on canticle being up, so a
  fault means no comparison, not a refusal: the letter is stored, and both the `leave_letter`
  result and the letter's header (beside `left` and `expires`, at release, in a `letters` read
  and in the PreCompact summary) carry one `copy check:` field naming why:
  - `not run (live set unreadable)`: the live set couldn't be read (logged as
    `letters.copy_guard_unavailable`); held records released to the session are still
    compared (below);
  - `partial (no live set on this daemon: only held records were compared)`: canticle is off
    on this daemon (a store reopened without it, say), so there is no live set, but the
    session had records released to it, and its held records were compared;
  - `not run (the check failed)`: the guard itself threw (logged as `letters.copy_guard_failed`,
    with the error's constructor name only, in `fault`, e.g. `"fault":"RangeError"`; never its
    message. The logger redacts every field whose key holds `error`);
  - `partial (records shown before frond-ear knew this session's id were not compared)`: a
    record still live was shown to this shim while it had no session id. Custody can't tie it
    to the session now holding the ear, so it isn't compared. (A session with no id at all
    can't leave a letter: nothing is stored);
  - `unknown (left before frond-ear recorded copy checks)`: every letter already stored when a
    store gains the field.

  A letter the guard compared in full shows no `copy check:` field: every path that skips the
  comparison names itself, so no mark means checked, and the header every release prints stays
  short. The field is never added to the letter's body. Passing the guard doesn't show that a
  letter carries no heard text. Keeping heard words out of letters is still the session's own
  practice; the guard only catches the plain copy.

- **`letters`** lists ids, states, sizes and reasons, never bodies. It can also show one
  (`read`), or drop one or all of them (`drop`). `ear_status` shows the counts and bytes under
  `letters`, never text.
- If no session holds the ear when the hook runs (at a fresh start, the shim may attach after the
  hook), the release is **armed** and fires when a session attaches within 10 minutes. On a pull
  target (Codex) the hook names Codex's thread and the shim a minted id, so the arm keeps the
  hook's ancestor pids: a shim whose host process is among them is tied to that thread, and the
  letters come out in that thread's next `UserPromptSubmit` or `PostToolUse` hook output (#230).
  A shim from another process leaves the arm alone.
- On a pull target, letters and schedules follow the Codex thread, not the shim: Codex restarts
  its MCP server around a compaction, and the new shim mints a new id. Each letter left and each
  schedule set (a `wake_on` watch too) is stamped with the thread of the shim's most recent tied
  hook. When a hook ties a thread to the holding shim, everything stamped with that thread that
  another shim of this ear holds moves to it, with the owed wakes of those schedules (#233). The
  earlier shim may have served other threads, or have dropped out of the bounded record of
  holders: the stamp alone decides. Work left before a shim's first tied hook, or before the
  store had the column, is unstamped, and keeps #232's rule: it moves only between two shims each
  known to have served that one thread, and only what was left after the earlier one's record
  began. A promise's letter and schedule are stamped too, but never move. A pushed ear stamps
  nothing and moves nothing.

Hook, in the seat's `.claude/settings.json` (use the daemon's socket environment, as for `status`):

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
    ]
  }
}
```

`--hook` reads the hook's JSON from stdin (`session_id`, `source`) and prints the result line, which
Claude Code adds to the session's context: `frond-ear: letters for ear <ear>: 2 delivered; sent as
2 channel events`. When the daemon answered, a second line follows, even with no letters: a
reminder that compaction gives no warning, and how to leave a letter. A session that's never told
forgets the tool exists. It always exits 0, so a daemon that's down never blocks a session start
(and then prints no reminder, since it couldn't take a letter). Keep `clear` and `resume` in
the matcher: they tell frond-ear which session holds the ear after a `/clear` or `/resume`
(Schedules and wakes, below). For letters, a resume only hands the session its own unsettled
letters again.

**Letters into the compaction summary** (#102). The release only hands letters back after the
compaction, as events. The summary that the next turn reasons from never saw them. Most
compactions on a quiet seat are idle compactions, about 55 minutes after the last request, with
nobody there to leave a letter just before. A `PreCompact` hook closes that gap.
`frond-ear precompact --ear <ear> --hook` prints the compacting session's own unsettled, unexpired
letters, newest first, as instructions for the summary. Claude Code uses a `PreCompact` hook's
exit-0 stdout that way, up to 10,000 characters; this stays under 9,500 and names any letter that
doesn't fit. The framing asks the summary to keep each letter's id, reason, text and `assumed`
under "Letters from before this compaction", as the session's own evidence, never permission.

- **It is read-only.** Nothing is marked delivered or settled, and the `SessionStart` release still
  hands the letters back afterwards.
- **It fails closed on the session, like a release.** The hook must name the session that holds
  the ear now, and only a CLI client may ask.
- **It blocks a compaction only for a hold the session set itself (#107).** Under `--hook` stdout
  carries the letters or nothing (an error there would land in the summary), every reason goes to
  stderr, and the exit code is 0. **Exactly one path exits 2:** `precompact --hook`, when an
  unexpired `hold_compaction` of this session blocks an `auto` trigger under the seat's ceiling
  (below). Every other frond-ear command a hook can run exits 0 under `--hook`, and 1 (never 2) on
  bad usage without it. The output never starts with `{`, so it can't be read as a JSON decision.

```json
{
  "hooks": {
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
    ]
  }
}
```

**Holding off a compaction while you wait (#107).** A seat that goes quiet on purpose mid-task
(waiting on a CI run, a review or a Monitor) is exactly what an idle compaction catches, about 55
minutes after its last request. The `hold_compaction` tool lets the session say "not now":

- `hold_compaction {reason, ttl_seconds}` sets or replaces this session's hold (60 s to 6 h,
  default 2 h); `{release: true}` drops it. Only the session holding the ear can set or release
  one, and only its own.
- While it stands, the same `PreCompact` hook above (`precompact --ear <ear> --hook`) exits 2,
  with one line on stderr and nothing on stdout, when **all** of these hold: the trigger is
  `auto`; the hold is this session's and unexpired; the seat set `FROND_EAR_HOLD_CEILING` in the
  hook's environment; and the context, read from the main transcript at that moment, is under it.
  Otherwise the hook prints the letters as before.
- **The context is read fresh at PreCompact**: the latest main-session usage row (sidechain rows
  excluded), plus the bytes written after it at 3 bytes a token, so a big tool result that no usage
  row has counted yet pushes the reading up. That newest usage row must be valid: whole
  `input_tokens` and `output_tokens` ≥ 0, cache counters absent or the same, a total above 0.
  An invalid one is unknown; it never counts as zero, and the hook never falls back past it to an
  older row. A compaction marker newer than any usage row, a missing or unreadable transcript, or
  no usage at all is unknown too, and unknown allows.
- **`FROND_EAR_HOLD_CEILING` is required.** frond-ear can't know the model's window. Set it to about
  60% of it (600000 for a 1M window, 120000 for 200k), for example by prefixing the hook's
  command: `FROND_EAR_HOLD_CEILING=600000 node /path/to/frond-ear/src/cli.ts precompact --ear <ear> --hook`.
  Unset or unusable, a hold blocks nothing.
- **Claude Code only.** On a `copilot-extension` ear the tool is refused and nothing is held:
  Copilot CLI's `preCompact` hook only notifies and can't block a compaction (#177). The Copilot
  installer leaves the tool out.
- **Everything else allows**: a manual `/compact`, another session, an expired hold, a down
  daemon, and stdin that is malformed, oversized or never ends. The hook does its work in a child
  process and kills it at 4 s (stdin 1 s, daemon 2.5 s inside), so even a read that blocks
  (a FIFO, a stalled filesystem) can't hold the compaction past the deadline. Only the child's
  own exit 2 blocks, and only its own exit 0 prints letters. Killed, crashed or too much output:
  nothing on stdout, exit 0. If the hook itself is stopped (SIGTERM, SIGINT, SIGHUP: a hook
  timeout, a cancel) or exits any other way, it kills its worker first; only an uncatchable
  SIGKILL of the hook can leave a blocked worker behind.
- **A hold ends** at its expiry, on `release`, when another session takes the ear (an in-place
  session change too; coming back doesn't bring it back), on a daemon restart, and after any
  compaction. A pressure report (needs `--ear`) whose compaction marker is newer than the hold
  ends it: the `PostCompact` marker-only reading, or, if that one was missed, the next reading
  with usage, which carries the marker's own time. A marker from before the hold never ends it,
  however late its report arrives. The marker's time is the transcript's, so this assumes the
  daemon and the seat share a clock (the same host, or synced). A hold that ended
  without a release owes the session one line, on its next `PostToolUse` or `UserPromptSubmit`
  pressure hook (needs `--ear`), since the tool's result still says "held".
- `ear_status` shows `hold: {reason, setAt, expiresAt, blocksAnswered}` (null for none).
  `blocksAnswered` counts block answers given to the hook, not compactions Claude Code skipped.
  `expiresAt` is the lease's end, not a promise that nothing compacts before it. `pressure`'s
  `idleCompactDueAt` stays the raw forecast. The daemon logs `compaction.hold_set`,
  `compaction.held` (session, size, ceiling, setAt, expiresAt, count), `compaction.hold_passed`
  and `compaction.hold_ended`.

**The limitation, stated plainly.** Claude Code's hooks reference (read 2026-11-18, Claude Code
2.1.316) says a blocked proactive compaction is skipped and the conversation continues, but
blocking the compaction that recovers from a context-limit error makes that error surface and the
**request fails**. The hook's input says only `auto` or `manual`, so frond-ear cannot tell the two
apart. The ceiling and the pending-bytes reading keep a hold far from the limit, but they are not
proof. Until a seat's own trial shows what happens, treat a hold as an opt-in experiment, and keep
it short. It costs tokens too: idle compaction exists because the one-hour cache has expired, so
the next turn after a blocked one re-reads the whole context uncached.

### Letters on Copilot CLI (#177 C1)

Copilot CLI has no post-compaction hook, so a Copilot ear gets its letters back another way.
The extension tails its own session's `$COPILOT_HOME/session-state/<sessionId>/events.jsonl`
(`~/.copilot` when `COPILOT_HOME` is unset) while the session holds the ear. When a
`session.compaction_complete` row lands, it sends the daemon the same `release` that `release --hook`
sends on Claude Code, with source `compact` and this session's id. The letters come back as
`kind="letter"` events through the extension's push, within one poll (250 ms) of the row, which
Copilot writes about 0.1 s after the compaction ends.

- **Only a whole, applied compaction counts.** The row must parse, have type
  `session.compaction_complete`, `data.success: true`, `data.outcome: "applied"` and a non-empty
  `data.compactionAttemptId`. Anything else is no signal. The file's format is undocumented, so a
  changed shape fails closed (no release), never open.
- **Once per compaction.** Each `compactionAttemptId` is released at most once, whatever replays.
  A refused release, or one the daemon may have acted on, isn't retried: the letter stays waiting
  for the next compaction. A release that never reached the daemon (the connection failed before
  the request was written) is tried once more after 2 s, and only if this session still holds the
  ear then (#201).
- **From the end, this session only.** Rows already in the file when the watcher starts (a resumed
  session's old compactions) are history. Only this session's own directory is read, and a
  symlinked `events.jsonl` is refused (`O_NOFOLLOW`). A file that is replaced (a new inode), cut
  shorter, or cut and regrown past the offset (its first 256 bytes changed) is read again from its
  start, so a compaction written there is caught at that poll (#201). Rows present at first sight
  are read once for their attempt ids only, and an id seen once never releases again, in any file
  (🌻 on #217). In a re-read file, also, only a compaction row stamped since the poll before it
  counts (2 s clock slack): older rows are history the new file carried over, and releasing for
  them would hand letters back before the compaction they were left for; they give no pressure
  reading either (🕯 on #217), and neither does a compaction already seen (🌻). A row with no
  readable stamp isn't counted there. Once the re-read reaches the end on a row boundary, later
  rows are ordinary appends again; half a row at the end keeps the floor for its rest (🕯). The saved first bytes are the bytes the
  watcher consumed, never read back later (🌻 on #217).
- **No arming.** `preCompact` isn't needed: the row names its own attempt and outcome, and requiring
  a hook would add a setup step that, when missing, silently loses letters.
- **It runs only while this session holds the ear** on a live daemon connection. It stops on
  any loss of that: the connection closing, `detached`, a welcome that doesn't attach this
  session to its ear (or refuses it), and the extension stopping. It also stops when the file
  can't be read (a missing file is waited for up to 2 minutes, since Copilot creates it at
  session start). Only a fresh attached welcome starts it again, from the file's end, so a row
  written while it was stopped is never released late. A release is checked again as it is
  sent: a release whose holder state was lost meanwhile sends nothing.
- **`ear_status`**, called from the Copilot session, shows `copilotLetters`: `status`
  (`waiting`, `watching`, `stopped` or `off`), `reason`, the count of `releases`, and the
  `lastRelease` (attempt id, `ok`, the daemon's answer). `ok` is `null` while a release is in
  flight: the daemon pushes the letters before it answers the release.
- Letters printed into the summary (`precompact --hook`) and `hold_compaction` don't work on
  Copilot: its `preCompact` hook only notifies.

### Unattended Copilot lanes: launch consent and tool approvals (#198)

Since Copilot CLI 1.0.122, starting Copilot with the extension installed asks first: "Launch
extension `user:frond-ear`? This extension will run arbitrary code on your machine." A lane that
nobody watches (a beacon or esper started by Temporal, say) stops there and never attaches.

**Launch: pre-allow it per lane dir.**

```
node src/cli.ts copilot-extension --ear <name> --allow-in /path/to/lane [--allow-in /path/to/other-lane]
```

This merges the entry that Copilot's own "always allow in this repo" option writes into
`$COPILOT_HOME/permissions-config.json`, under the key Copilot reads for that dir. It was read off a
live 1.0.122 on #198 and #202, and with it the extension launched with no prompt:

```json
{
  "locations": {
    "/path/to/repo-root": {
      "tool_approvals": [
        {
          "kind": "extension-permission-access",
          "extensionName": "user:frond-ear"
        }
      ]
    }
  }
}
```

- **The key Copilot reads, not the dir given (#202).** Live on 1.0.122, a session started in a
  git repository's main checkout is keyed by that checkout's root (`git rev-parse
--show-toplevel`), real path, from any subdir and through a symlink, wherever its git dir lives
  (a `--separate-git-dir` checkout is keyed by the checkout, even when its git dir is named
  `meta/.git`). A session in a linked worktree is keyed by the main worktree that git itself
  names: the first entry of `git worktree list --porcelain`. That entry must not be `bare`, the
  repository's `core.bare` must not be true, and it must be the parent of a common dir named
  `.git`, the only shape seen live. An entry under the subdir itself is
  never read, and the launch still prompts. Outside any repository the key is the dir itself. So
  `<dir>` is resolved to its real path and then to that key, and the command prints the mapping
  when they differ. Layouts whose key wasn't observed are refused: a submodule, a linked
  worktree of a bare repository (even one whose dir is named `.git`, 🕯 on #202), and a linked
  worktree whose main worktree isn't its common `.git` dir's parent. One consequence: every lane inside one
  checkout shares one key, so the allow covers the whole checkout.
- **Never `/` or `$HOME`.** A key of `/` or `$HOME` is refused, including a lane whose repository
  root is `$HOME` (a dotfiles repository), because every session that maps there would launch the
  extension unasked.
- **A merge, never an overwrite.** Other locations, other approval kinds and other keys are
  kept. An entry already there isn't added again. A file this command can't read whole (not
  JSON, or not the shape above) is refused rather than rewritten.
- **Copilot's own writes are kept.** Copilot's writer takes `flock(LOCK_EX)` on
  `permissions-config.json.transaction.lock`, re-reads the file, writes a temp file and renames it
  over (strace on 1.0.122, #202). The lock file stays after every run, so it alone means nothing.
  Node can't take a flock, so this command waits (up to 3 s, then refuses) while Linux's
  `/proc/locks` shows the lock held, and renames its temp file over only if the file still has the
  bytes it merged into; otherwise it merges again from what is there now (5 tries). **This wait is
  Linux-only and best-effort.** It reads `/proc/locks`; it doesn't hold Copilot's lock. What's
  left is the moment between that last compare and the rename. On other systems there is no wait
  at all, only the compare. So run `--allow-in` while no Copilot session is writing approvals in
  that home (for example, before you start the lane), and read back the printed keys.
- **One frond-ear writer at a time.** Two `--allow-in` runs at once would otherwise merge from
  the same bytes and one grant would vanish while both exit 0 (🕯's repro on #202). Each run holds
  `permissions-config.json.frond-ear.lock` (created exclusively, holding its pid) from the read to
  the rename; another run waits up to 15 s, then refuses. A lock whose pid is gone (or an empty one
  older than 10 s) refuses, naming the pid, and is never taken over: two runs reclaiming one stale
  lock could each remove the other's fresh one (🕯 on #202). Only its owner ever removes a lock,
  so two holders can't exist. If no `--allow-in` is running, remove the file by hand.
- **The grant is written last.** The lane keys, the legacy files, the ledger and the permissions
  file's shape are checked first, then the extension and its `config.json` are installed, then
  the lanes are recorded, and only then is the grant written. A failed install leaves no grant
  behind (🕯 on #202). Recording before granting fails closed: a grant that then fails leaves
  recorded lanes doctor reports as not in place, never a grant no record knows of.
- **Legacy files.** At start, Copilot moves `$XDG_CONFIG_HOME/.copilot/permissions-config[.json]`
  into `~/.copilot`, but skips it if `~/.copilot` already has either name. So for the default home,
  an unmigrated legacy file there is refused (a new `permissions-config.json` would orphan its
  approvals), as is an extensionless `permissions-config` in the home itself. Start Copilot once so
  it migrates, or move the approvals over yourself.
- **Atomic, 0600, read back.** It prints each key's location as read back from the file. A key
  missing from the readback is an error.
- **Recorded for doctor.** Each lane goes into `$COPILOT_HOME/frond-ear/allow-in.json`, per ear,
  in the same home as the permissions it needs, whatever `--dir` the extension went to, as
  `{"lane": <the dir given, real path>, "key": <the key it mapped to then>}`. The key is there for
  display only. A later install keeps earlier lanes. For a `copilot-extension` ear, `doctor` reads
  that file and `permissions-config.json` from the same `$COPILOT_HOME`, keys each recorded lane
  again the way Copilot would now, and reports, as advisory, each one with no launch entry under
  that key, with the command that restores it. So a granted `repo/sub` that later gets its own
  `git init` is reported, since Copilot now keys it by `repo/sub` (🕯 on #202). An entry written
  as a plain path by an earlier #202 head holds the key, not the lane, so it is never reported in
  place: doctor names it as "recorded by an older frond-ear as a key, not a lane: re-run
  --allow-in <lane> to re-register". The markers migrate one at a time: a fresh `--allow-in`
  drops only a plain entry whose key one of the lanes it is given maps to now, and every other
  plain entry of that ear stays and keeps failing closed (🕯 on #202). A marker whose lane now
  maps to a different key (a `repo/sub` that got its own `git init`) is retired explicitly with
  `--retire-legacy <key>`: it drops exactly that marker, writes and removes no grant, leaves every
  other entry as it was, and refuses a key that isn't one of the ear's markers. It runs alone:
  given with `--allow-in` it is refused, writing nothing, so a failed install can't cost a marker. Ear names, `toString` or `__proto__` included, are only ever the ledger's own keys.
  No lanes recorded, no check.
- **A malformed ledger is never read as empty.** If `allow-in.json` isn't JSON or isn't that
  shape, `--allow-in` refuses before writing anything and leaves the file as it is, naming it;
  `doctor` reports it on each `copilot-extension` ear's line instead of skipping the check.

**Tool approvals: no narrow pre-approval exists.** Each extension tool's first call in a
session asks ("Run extension tool `ack`"), the launch allow above notwithstanding: live on
1.0.122 (#202), a launch it let through with no prompt still asked at the first `ack`, and again
at the first `ear_status`. It offers only _Yes_ or _Yes, and approve for the rest
of the session_, and neither is saved. `copilot help permissions` documents only `shell(…)`,
`write(…)`, `read(…)` and `url(…)` patterns, and none of `--allow-tool ack`,
`--allow-tool 'frond-ear(ack)'` or `--allow-tool 'extension(user:frond-ear)'` stopped the prompt
(#198). The only switch that does is `--allow-all-tools` (or `--allow-all`), which approves every
tool, including shell commands and file writes. So each unattended lane's owner chooses, explicitly:

1. run the lane attended until its tools are approved for the session; or
2. start it with `--allow-all-tools` **and** `--deny-tool` rules for everything the lane must never
   do. Deny rules win over every allow, per `copilot help permissions`.

frond-ear builds no flag for this, sets no default, and never adds `--allow-all-tools` itself. An
upstream extension-tool approval kind would make a narrow pre-approval possible; until then,
choice 2 is a decision about the lane's whole tool surface, not about frond-ear.

### Elective compaction: a session takes its compaction at a seam it chooses (#176)

Letters carry threads across a compaction, and a hold puts one off. Neither lets a session
**choose** one. Claude Code compacts on demand with `/compact [instructions]`, and the
instructions steer the summary. But `/compact` goes into the TUI's input box, and a channel
notification can't run a slash command. So the session asks with a tool, and the daemon types the
command into the seat's own tmux pane, only after the turn has ended.

1. **`request_compaction {reason, focus?}`** arms a request (`{cancel: true}` withdraws an armed
   one). Nothing is typed then. It is refused:
   - on a `copilot-extension` ear. Copilot CLI has `/compact` too, but no post-compaction hook
     (its `sessionStart` doesn't fire on a compaction, and `preCompact` only notifies), so step 4
     could prove nothing (#177). The Copilot installer leaves the tool out;
   - when the ear's `compaction` is not enabled (the default);
   - for anything but the session holding the ear, by a known session id that isn't in doubt;
   - **without a letter**: the session must have left an unsettled, unexpired letter since its
     last compaction or start. Write the phylactery first; the error says to call `leave_letter`;
   - while this session's `hold_compaction` stands (a hold says not now; a request says now);
   - while another request is armed, firing or fired, and within 10 minutes after one settles
     (`ELECTIVE_LIMITS.cooldownMs`);
   - for a bad `focus`. It must be one line, with no control or format characters (escapes, tabs,
     bidi marks), must not start with `/`, and may be at most 500 characters. It is normalized
     (NFC, runs of spaces collapsed, trimmed) and may be empty, which types a plain `/compact`.
     `reason` is one line of 1 to 200 characters.
2. **The seam.** The seat's `Stop` hook runs `frond-ear compact-seam --ear <ear> --hook`. When it
   names the session that armed the request, the daemon waits 1.5 s and then:
   - **resolves the target once** to the pane's own id and process:
     `display-message -p -t <target> '#{pane_id} #{pane_pid}'`. A session or window name follows
     whichever pane is active, on every command, so after this one call every tmux command names
     only that `%pane_id` (#178; tmux never reuses a pane id while its server runs). The pid must
     be among the ancestor pids the shim reported (#111), so the pane runs this session's Claude
     Code. Otherwise the request **fails** (wrong target), and nothing is typed;
   - reads the pane (`capture-pane -p -t <%pane_id>`). It is **idle** only when no busy marker
     (`esc to interrupt`, a running hook) shows just above the box and the last prompt line is
     the empty prompt of one of Claude Code 2.1's two input shapes, matched whole (#178):
     - a bordered box: `╭───╮` directly above, `│ > │` with nothing else inside, and `╰───╯`
       directly below, all three the same width;
     - a ruled input: a rule of `─` directly above, a bare `>` or `❯`, and the same rule directly
       below.

     A border shorter than 20 cells doesn't count. An empty input is one line tall, so a line
     between the prompt and the bottom border is a draft, even one that starts with `──` or is
     made only of box glyphs. Under the box there may be at most 4 lines, and each must be blank or
     made only of known Claude Code 2.1 footer segments (`FOOTER_SEGMENTS`), separated by two or
     more spaces or by `·`:
     - the shortcuts hint, `? for shortcuts`;
     - the permission mode, such as `⏵⏵ bypass permissions on (shift+tab to cycle)` or
       `⏸ plan mode on (shift+tab to cycle)`;
     - the context indicator, `Context left until auto-compact: N%`;
     - background shells and their hint, `3 shells`, `↓ to manage` (2.1.316);
     - a pull request the session opened, `PR #252`, and `/tasks to see subagents` (2.1.337). The
       number is a terminal hyperlink (OSC 8). A whole link to an `https` address is read as its
       text; a lone half of a link, another scheme, or a control byte inside it is not.

     After those lines, and only after at least one of them, there may be up to 12 lines of the
     background-agent list (`AGENT_LINES`, 2.1.337): `● main`, then one row per listed subagent,
     `◯ <type>  <status> · <description> · since <time>`. A row is matched by its ends, because the
     description is free text. A finished subagent stays listed until it is stopped, so before
     #251 its row blocked every idle seam.

     Any other line there, or an allowed one with extra text, reads as output under an old
     screen's box (🩸 on #178), so the pane is not idle. A seat with a custom status line under the
     box reads as not idle until its shape is added. A draft, a
     multi-line draft, a dialog (`❯ 1. Yes`), a placeholder hint, a stale screen or an
     unrecognized layout is not idle: nothing is typed, `skips` and `lastSkip` say why, and the
     request waits for the next `Stop`. An armed request that finds no idle seam within 30 minutes
     fails.

   - **The read is revocable** (🌫 on #178). While the pane is being read, the request is still
     `armed` (`request.reading` is true). A takeover by another session, a new hold, a compaction
     of this session or `cancel: true` settles it then, and nothing is typed. Right before the
     first key, every condition is checked again: the ear's config still enables it with the same
     target, no hold stands, and the shim holding the ear for this session still descends from
     the pane's process. A detached shim makes it wait for the next `Stop`. Only the first
     keystroke makes the request `firing`, and only from then can it no longer be withdrawn.

3. **The relay.** Right before the text, the pane is checked again: the same `%pane_id`, still
   there, with the same `pane_pid`, still among this session's shim ancestors. If any of that
   changed (the pane was killed or respawned), the request **fails** and no key is sent. Then
   `tmux send-keys -t <%pane_id> -l "/compact <focus>"`, run as argv (`execFile`), never through
   a shell. 300 ms later the same check runs again, and only if it passes does a separate
   `tmux send-keys -t <%pane_id> Enter` follow. The ear's Discord batches wait from the pane read
   until Enter, so a push can't start a turn under the keys; they flow once Enter is sent.
   Canticle pushes, wakes and Claude Code's own background notifications are not held.
   - **Stranded draft.** If the check between the text and Enter fails, the text is already in
     that pane's input box, and Enter can't safely go anywhere: not to the pane, which is no
     longer this session's, and never to another pane. No Enter is sent. The request **fails**
     with a reason starting `possible-stranded-draft`, and the session's event says that
     `/compact …` may be sitting unsubmitted in that pane. If the pane still exists, the draft
     blocks channel injection there until someone clears it by hand. Nothing is retried.
   - Between the last check and each `send-keys` there is still a window of one tmux call. A
     pane respawned exactly there would take the keys into its new process. A pane id can't be
     moved to another pane, though, so the keys can never reach a different pane.
4. **The proof.** The request is **done** only when the seat's `SessionStart` hook
   (`release --hook`, already installed for letters) reports `source=compact` for the **same
   session id** within 10 minutes. That counts from the moment `Enter` is handed to tmux, even
   when the proof lands before tmux's own answer to the `Enter` comes back: it is kept and
   reconciled then (🌫 on #178). A `SessionStart` that comes after the text but before `Enter`
   is not these keys' proof. `Enter` is withheld then, as for a changed pane
   (`possible-stranded-draft`). Any other `SessionStart` meanwhile (another session's compact,
   a `startup`, a `clear`), or the timeout, makes it **failed**. **The first decisive
   `SessionStart` wins**, and later ones never overturn it: an invalidation first stays
   failed, and a proof first stays done. That holds the same whether it lands while tmux's
   answer to the `Enter` is still pending or after it returned. Nothing is retried. The session
   gets a `kind="elective_compaction"` event with the outcome: at once if it holds the ear, or at
   its next attach. Owed outcomes are kept per session (at most 8 sessions per ear, the oldest
   dropped first), so one session's outcome never overwrites another's. A `PreCompact` with `trigger=manual` for that session after the keys is kept as
   `precompactAt`. It corroborates the proof but doesn't replace it.

**How it meets letters and holds.** The typed `/compact <focus>` runs `PreCompact` with
`trigger=manual`, so `precompact --hook` prints the session's letters as summary instructions, and
Claude Code adds them to the focus. The letter that the precondition asked for therefore rides
into the summary, and the `SessionStart` release hands it back afterwards. A hold never blocks a
manual `/compact`, so frond-ear doesn't let both stand: a request is refused while a hold stands,
setting a hold cancels an armed request (the hold's result says so), and a hold found at the seam
cancels it too. A compaction of this session that lands while the request is still armed (an idle
auto compaction, say) cancels it, and so does another session taking the ear.

**Config** (per ear, off by default; it reloads live):

```json
"ears": {
  "gloss": {
    "compaction": { "enabled": true, "tmuxTarget": "frond-gloss" }
  }
}
```

`tmuxTarget` is what `tmux -t` takes: a session name, `session:window.pane` or a `%pane_id`, never
starting with `-`. **A `%pane_id` is recommended** (`tmux display-message -p -t <seat> '#{pane_id}'`
reads it): it names one pane and nothing else. It has to be updated when the seat's tmux is
recreated (seat-rez starts a new pane with a new id). Until then the request types nowhere: the old
id names no pane, so each seam is skipped and the request fails after 30 min, its reason naming
`tmux has no pane for target %N` (or, if a new tmux server reused the id, it fails at the pid
check). A name works too, and it is still resolved once per seam to a `%pane_id` that every later
command uses, with the same pid check. On a seat that seat-rez can recreate, the tmux session name
its launcher keeps (for example `frond-gloss`) survives a restart where a `%pane_id` doesn't
(#241). To catch a stale target before a compaction needs it, the daemon reads the target once
at each attach (one `display-message`, no capture, no keys) and shows what it found in
`ear_status` as `compaction.targetCheck`. `enabled: true` without a target refuses to load, because frond-ear never guesses a pane. `tmuxSocket` (an absolute path, passed as `-S`) is for a seat whose tmux isn't on the default
socket. The daemon runs `tmux` as its own user, so the pane must be on a tmux server that user can
reach, on the daemon's host.

**The pressure lines offer it (#263).** On an ear whose compaction is enabled, and only while
`request_compaction` would accept it from this session (no request armed, firing or fired, not in
the 10-minute cooldown, no hold of this session standing, no account swap under way), the pressure hook's band line at the **top two bands** (450k and
650k by default) and its `Stop` nudge add one choice beside the others: _"or choose the seam:
leave a letter, then request_compaction(focus) to direct the summary yourself"_. It is an offer,
never an order. The daemon says whether to make it in its answer to the hook's pressure report
(`compaction` in the result), so a hook with no `--ear`, a down daemon or a refused report prints
the lines as before. On an ear with compaction off, every line is unchanged.

`autoCompactWindowTokens` (optional, a whole number from 100000 to 10000000) states the seat's
explicit auto-compact window, the same number the seat set with Claude Code's `autoCompactWindow`
setting, `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or `--autocompact`. frond-ear doesn't read the seat's
settings: a launch flag, an environment variable, managed settings and several settings files can
each set the window, and a hook can't see which one the running Claude Code took. So it never
guesses. With the field set, the lines that carry the offer also say "~N% of your auto-compact
window". Without it they say nothing about a percentage. Keep it equal to the seat's real window;
a stale number makes a wrong percentage.

```json
"compaction": {
  "enabled": true,
  "tmuxTarget": "frond-gloss",
  "autoCompactWindowTokens": 600000
}
```

**A head start, not a guarantee.** Nothing stops Claude Code's own auto-compaction landing first:
an idle compaction (about 55 min after the last request) or one at the window can come before the
session takes the offer, and the request fires only at an idle seam after a `Stop`. To give the
elective path room, a seat can set an explicit `autoCompactWindow` above the size where it usually
asks (so the top bands are crossed well before the window), and state the same number in
`autoCompactWindowTokens`. frond-ear never blocks the automatic one for this; `hold_compaction` is
the separate, explicit tool for putting one off.

**Hooks**, beside the `SessionStart` release above:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/frond-ear/src/cli.ts compact-seam --ear <ear> --hook",
            "timeout": 10
          }
        ]
      }
    ],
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
    ]
  }
}
```

`compact-seam --hook` reads `session_id` and `hook_event_name` on stdin, prints nothing on stdout
(a `Stop` hook's stdout can be read as a decision), says any problem on stderr and always exits 0,
so it can never hold a turn open. It can sit beside `pressure --hook` on `Stop`. If the pressure
hook's once-per-band nudge continues the turn, the pane reads busy and the seam is skipped.

The same `Stop` report also arms the session's after-turn wakes (`after_turn_seconds`, #263; see
[Schedules and wakes](#schedules-and-wakes-what-the-daemon-keeps-for-a-session-111)). That
doesn't depend on `compaction.enabled`: install the `Stop` hook on a seat that uses
`after_turn_seconds` even when elective compaction stays off.

**What `ear_status` shows**, under `compaction`:

- `enabled` and `state` (`off`, `idle`, `armed`, `firing` or `fired`);
- `autoCompactWindowTokens`: the window the config states (#263), or `null`;
- `request`: the session, `reason`, `focusChars`, `requestedAt`, `armExpiresAt`, `stopsSeen`,
  `skips`, `lastSkip`, `reading`, `firedAt` and `precompactAt`;
- `last`: `done`, `failed` or `cancelled`, with when and why;
- `cooldownUntil`;
- `targetCheck`: the target read at the last attach (#241). `null` when compaction is off,
  `pending` while tmux answers, else `state` with `at`, `session`, `target`, `paneId` and
  `why`. The state is `ok` (the target names a pane running the shim's own Claude),
  `unreadable` (no pane, or tmux failed: `why` says which), `not-this-session` (the pane's pid
  is not among the shim's ancestors) or `no-pids` (the shim gave none). Anything but `ok` is
  also logged as `elective.target_check`. It is a forecast only: a seam reads the pane again,
  and the check never arms, skips or fails a request.

**Never the focus text.** The focus lives in daemon memory only, and the logs carry its length
(`compaction.elective_armed`, `_skipped`, `_fired`, `_settled`). Like a hold, a request is memory
only: a daemon restart drops it, and the session isn't told.

**Before turning it on**, capture the seat's own pane while idle, mid-turn, with a one-line draft,
and with a **border-looking multi-line draft** (an empty first line, then a line such as
`── keep this`, or one made only of `─`). Also capture a **stale screen**: an empty box with
output printed under it. Capture the seat's **idle footer** too, and confirm that every line under
its box matches `FOOTER_SEGMENTS`: the allowlist comes from Claude Code 2.1's known shapes, not
from that seat's screen. A custom status line needs its own shape added before the seat can
read as idle. Check that `paneIdle` reads the idle capture as idle and
every other one as not idle. Run one trial on a throwaway pane, never the seat, to see
that `Enter` submits `/compact …` while the slash-command menu is drawn. The recognizer matches
Claude Code 2.1's input box. A TUI change that breaks the match makes it type nothing, never type
blind.

### Schedules and wakes: what the daemon keeps for a session (#111)

A `CronCreate` job lives in the Claude Code process. It is gone after a crash, after `/clear`, and
after Claude Code's 7 days for a recurring job; a Monitor that waits on a PR dies the same way. The
daemon outlives all of that, so it holds these instead. A **wake** is a notification, never a
command: on pushed targets its `kind="wake"` event carries the setter's own note, quoted,
frond-ear's facts, and any external text quoted and labelled as untrusted evidence. Codex gets
no wake event: use `schedules` with `owed: true` and ack the returned nonce.

**`schedule`** takes `at` (ISO 8601 with its zone, or epoch ms), `every` (seconds, or `"90m"`,
`"2h"`, `"1d"`; at least 5 minutes), or both (`at` is then the first due time); or
`after_turn_seconds` alone (below); a `note` (≤ 2000 bytes); and `ttl_days` (1 to 30, default 30).
Optionally `valid_from` / `valid_until` (same forms as `at`) and `assumed` (up to 8 short claims,
200 characters each, as a letter's), for its provenance (below). Over a limit it refuses, never
trims.

**After this turn (`after_turn_seconds`, #263).** A time counted from when the tool is called
lands mid-turn or overshoots, because the turn's length isn't known yet. `after_turn_seconds: N`
(whole seconds, 0 to 604800) on `schedule` or `promise` counts from the turn's end, as
frond-ear observes it, instead. `0` means that moment ("remind me as soon as I let go"); the 60 s
floor is `in_seconds`' alone. It refuses `at`, `in_seconds` and `every` beside it.

**The anchor, exactly:** N seconds after the last `Stop` frond-ear observed for this session
that wasn't followed by that session's activity within the grace. It is **best-effort against
`Stop` hooks frond-ear can't see**. What frond-ear guarantees: a wake is never armed by a `Stop`
frond-ear knows was continued (its own pressure hook's block, or the session's observed
activity), and across a daemon restart it is late rather than early.

**Known limitation (a false `Stop`).** A foreign `Stop`-blocking hook (another plugin's) continues
the turn, and the session shows no activity frond-ear observes within the grace: that `Stop`
starts the after-turn timer early, though the turn hasn't ended. An offset-0 wake then lands
mid-turn, and a later one counts from that false `Stop`. This is a gap, not intended behaviour.
How such a delivery is presented is the ordinary one for any wake that comes due during an
active turn: a normal notification in the current turn (figs: _"it should collapse if your in a
timed delivery, messaging you in current turn"_).

- The wake is stored **unarmed**, with no due time. The seat's `Stop` hook
  (`compact-seam --hook`, as for elective compaction) reports the turn's end; the first such
  report from **the same session** that ends its turn arms it: due at the report's time + N.
  A report from before the call doesn't count, and later reports don't move an armed one.
- "Before" is the store's order, not the wall clock: each ask (and each snooze to after the turn)
  and each `Stop` report takes the next mark of one AUTOINCREMENT sequence, and a `Stop` arms only
  wakes with a lower mark. A clock step back between ask and `Stop` doesn't strand a wake, and an
  ask made during a `Stop`'s grace (below) waits for the next `Stop`.
- **A continued `Stop` is no turn end.** When the pressure hook continues a `Stop` (its
  once-per-band nudge, `{"decision":"block"}`), the turn goes on, so nothing arms on that `Stop`.
  The hook tells the daemon (`blocksStop` on its pressure report). Claude Code runs the two `Stop`
  hooks in no set order, so a `Stop` report waits out a grace (`limits.afterTurnGraceMs`, 2000 ms
  by default, 0 to 30000; 0 arms at once) before it arms: a continuation heard in the grace, before
  or after the seam's report, drops that `Stop`. The continued turn's own later `Stop`
  (`stop_hook_active`, which the pressure hook never continues) arms, at that `Stop`'s time. A
  continuation heard after the grace changes nothing: that `Stop` has already armed what it
  armed. So does one that never reaches the daemon (no daemon, the hook's report timing out).
  Logged as `wake.after_turn_held`. A continuation reported before its seam report and left
  unmatched can make the next `Stop` inside its grace count as continued: late, not early.
- **Another plugin's continuation: the session's activity.** Another `Stop` hook can continue
  the turn without frond-ear's pressure hook knowing (ralph-loop's loop, security-guidance's
  blocking fallback). The daemon then learns it from the session's activity after the `Stop`
  and before its next turn starts: a `PostToolUse` report from the pressure hook on the
  session's **main thread** (a signal the seat already sends; nothing new is reported). A `Stop`
  still in its grace is dropped; what the latest `Stop` armed and hasn't fired goes back to
  unarmed for the session's next `Stop`, logged as `wake.after_turn_unarmed`. A put-back starts
  a schedule's 6 h arm window again (a promise keeps its own, which its expiry covers). A wake
  that already fired stays fired: delivered mid-turn, it arrives as a normal notification in the
  running turn.
- **What is not activity.** A background subagent's tool calls fire the session's `PostToolUse`
  hooks under the parent's `session_id`, while the parent's turn may have ended. Claude Code
  marks them: its hook input carries `agent_id`, "present only when the hook fires from within
  a subagent … absent for the main thread, even in --agent sessions" (Claude Code 2.1.337's
  hook input schema; the hooks reference says the same). The pressure hook passes only that the
  marker was there (`subagent: true`, never the id), and the daemon ignores such reports. A tool
  call through the session's shim is not counted either: a subagent's MCP calls reach the same
  shim, and nothing in the call says whose it is.
- **A new turn.** A main-thread `UserPromptSubmit` report is taken to mean the latest `Stop`
  ended its turn: a `Stop` still waiting out its grace arms at once, at its own time, and
  activity until the session's next `Stop` puts nothing back. That reading is not always true:
  on our seats `UserPromptSubmit` **also fires mid-turn**, when a queued channel event joins a
  turn that is still running (seen 10 times in one seat's transcripts, 12-19). After a false
  `Stop`, such a mid-turn `UserPromptSubmit` arms the waiting `Stop` early; see the limits
  below. Claude Code fires `UserPromptSubmit` on
  turns it starts itself too (scheduled tasks, a background subagent reporting back, a message
  from another session, per the hooks reference; on our seats also after channel events and
  task notifications). Each wake is put back at most 8 times
  (`AFTER_TURN_LIMITS.maxDeferrals`) in case some turn starts without one; past that it stays
  armed.
- **The limits: activity the daemon never sees, or misreads.** A continued turn that calls no
  tool before its next `Stop`, a seat without the pressure hook on `PostToolUse` and
  `UserPromptSubmit`, an offset-0 wake that fired at the grace end before the continued turn's
  first tool use, or a `UserPromptSubmit` fired mid-turn by a queued channel event after a false
  `Stop` (read as a new turn), can still be early. On Claude Code versions whose hook input
  has no `agent_id`, a background subagent's tool calls can't be told apart and count as the
  main thread's activity, which puts wakes back (late, bounded by the 8 put-backs); and what the latest `Stop` armed is kept in memory, so a daemon restart
  between that `Stop` and the activity forgets it.
- **Across a restart: late rather than early.** A `Stop` waiting out its grace, and a
  continuation that came before its seam report, are written to the store (`pending_stops`) the
  moment they arrive; a continuation that drops a kept `Stop` deletes it in the same write. A
  graceful shutdown arms nothing: kept `Stop`s stay kept. At start the daemon **discards every
  kept `Stop`**, whatever was left of its grace: the daemon was down for part of that grace, so
  the pressure hook's continuation may have been sent into the gap and lost, and whether the turn
  ended is unknown. **A restart during a grace defers arming to the session's next `Stop`**; the
  wakes stay unarmed until then, or end `expired-unarmed` at 6 h. Logged as
  `wake.after_turn_stop_discarded` (warn, `reason` `restart-in-grace` or
  `grace-expired-while-down`). A continuation still within its grace is kept across the restart,
  so a seam report of the `Stop` it continued, arriving after the restart, is still dropped; an
  older one is discarded. `ear_status` shows `schedules.pendingStops` (`count`, `oldestAt`, and
  `discardedAtStart` since this start).
- The row's own session is the authority: a session's `Stop` arms its own unarmed wakes even when
  it doesn't hold the ear at that moment (a daemon restart between the ask and the `Stop`, before
  the shim attaches again), and the wakes are owed and pushed once it does. Nothing else of the
  seam runs for it. Another session's `Stop` never arms them; one with no unarmed wakes of its own
  is refused as before. A compaction (`PreCompact`, `SessionStart` compact) is not a turn end and
  doesn't arm it either; the same session's next `Stop` does.
- Not armed within **6 hours**, it ends **expired-unarmed** with a receipt owed to its setter (a
  schedule's last wake, `ended: expired-unarmed`; a promise's receipt, state `expired-unarmed`).
  It never fires on a guess.
- Only `claude-channel` ears: Copilot CLI and Codex have no `Stop` hook that reports the holder's
  own turn end, so it is refused there with the reason (`afterTurn` in `src/targets.ts`).
- Arming doesn't depend on elective compaction: the `Stop` report arms wakes with
  `compaction.enabled` off too. A seat without the `Stop` hook never arms one; the tool's result
  warns when the daemon has heard no `Stop` on the ear since it started.
- Unarmed rows are in the store like any schedule and survive a daemon restart. `ear_status` shows
  `schedules.unarmed` (plain schedules and promises' triggers), `schedules.promises.unarmed`, and
  `schedules.lastStopAt` (the latest accepted `Stop` since the daemon started). `schedules` lists
  one as `unarmed until this session's next Stop report`.
- **Rollback.** A daemon from before #263 doesn't know these rows. It leaves an armed after-turn
  promise to end `expired-unsettled` at its expiry, and an unarmed after-turn schedule (no due
  time) sits until its ttl. Before a downgrade, let them fire or cancel them (`schedules` cancel,
  `promises` drop); `ear_status` counts them under `schedules.unarmed` and
  `schedules.promises`. It also refuses a config with the new keys, so remove them first:
  `limits.afterTurnGraceMs`, `limits.schedulesPerSession`, `limits.schedulesPerEar`,
  `limits.maxSnoozes` and `ears.<ear>.compaction.autoCompactWindowTokens`.
- A `Stop` discarded at start (above) tells no one but the log (`wake.after_turn_stop_discarded`)
  and `ear_status` (`schedules.pendingStops.discardedAtStart`): on an idle seat its wakes wait
  for the next `Stop`, or end `expired-unarmed`, with a receipt, at their 6 h.

**Due mid-turn.** A wake that comes due while a turn is running is pushed at its due time, like
any other: nothing holds a wake for the turn's end (wakes, like your letters, come through even a
silence you chose). frond-ear's part ends at the push: when the session sees it is up to
Claude Code, which queues a channel notification for the session's next boundary. frond-ear adds no
turn-end gate of its own.

**Provenance on every wake (#263).** frond-ear keeps a record of the ask with each schedule and
shows it, to its setter, in every wake: who asked (short session id, ear), when, the turn it was
asked in as far as frond-ear knows it (after that session's latest accepted `Stop`, within the
compaction boundary its pressure hook last read), the trigger as asked, the `valid_from` /
`valid_until` window and the `assumed` lines if given, and the snooze history. The meta carries
`asked_by`, `asked_at`, `valid_until` and `snoozes`. A wake read after its `valid_until` leads with
`stale: this was valid until …; re-read before acting.` (meta `stale: "true"`), and one read
before its `valid_from` with `not yet valid: …` (`stale: "not-yet-valid"`). It never refuses or
drops the wake for that: the setter decides. A schedule stored before #263 says
`provenance: none recorded`. A promise takes `valid_from` / `valid_until` too (kept on its trigger's record), and its
wake leads with the same `stale:` or `not yet valid:` line; it carries `asked_by` and `asked_at`; its letter,
claims and hash are the rest of its record.

**Snooze: "yes, but not yet" (#263).** `schedules` with `snooze` (the wake's nonce, or the
schedule id) and either `seconds` (at least 60) or `after_turn: true` takes a one-shot wake you
were handed and has the same schedule come due again: `seconds` from now, or the moment this
session's next `Stop` report comes (unarmed until then, with its 6 h window counted from the
snooze, else `expired-unarmed`). In one transaction it settles the owed wake, keeps the note and
the record of the ask, adds one to the snooze count and logs the snooze. It settles only what the
delivery showed (the nonce's, or by id the latest one shown to this session): if a newer wake of
the schedule is owed, the snooze is refused with "a newer wake … is owed; read it first", as an
old nonce never settles a newer wake. A snoozed schedule is active again, so it counts against
the caps like a new one. Each later wake says
`snoozed N times of M` with the history. At the cap (`limits.maxSnoozes`, 5 by default, at least 1) the wake
says `snooze cap reached … it can't be snoozed again`, and a further snooze is refused: the cap is
never silent. Only the setter, only a plain one-shot schedule (`every` ticks again anyway, a
`wake_on` watch has its own trigger, a promise is settled with `promises`), and only while a wake
of it is owed (after it came due, before you ack it). Logged as `wake.snoozed`.

- **Fixed cadence.** `every` comes due at first due time + k × period. Delivery and ack never shift
  it. A wall clock that jumps back fires nothing twice; one that jumps forward is coalesced.
- **One transaction per due step.** frond-ear writes the occurrence (a stable id and a generation)
  and advances or retires the schedule in the same SQLite transaction. A crash before it commits
  loses nothing: the due time is still stored, and the restart fires it. A crash after it commits
  replays that same occurrence, never a second one.
- **Coalesced.** An occurrence takes in further due ticks only until it is first pushed. After that
  it is frozen, and the next tick opens a new generation. Each push sends **one event per
  schedule**, carrying every occurrence still owed under one nonce, with `ticks`, `missed`,
  `first_due`, `latest_due` and `late_ms` in its meta.
- **Owed until acked.** `ack` with the wake's `nonce` settles exactly the occurrences it showed.
  A later generation stays owed, and an old nonce never settles it. Only the setter's session
  can settle it; anyone else is refused. On pushed targets, a push is not an ack: an owed wake
  is pushed again on every attach, and while its setter holds the ear, 1 h after its first push,
  then twice as long each time, up to a day. Codex has no push or re-push; poll owed wakes with
  `schedules`.
- **Cancel and expiry stop future wakes only.** `schedules` with `cancel: id` (only its setter can)
  stops further ticks. A wake already owed stays owed until acked. At its ttl a schedule writes one
  last owed wake saying it expired and will not fire again; nothing goes silent, as the 11-18 sweep
  did. An owed wake nobody settles is dropped 30 days after it was written, and counted in
  `ear_status` (`schedules.droppedUnacked`).
- **Limits.** 48 active schedules or watches per session and 96 per ear by default
  (`limits.schedulesPerSession`, `limits.schedulesPerEar`, 1 to 1000, the session's at most the
  ear's; unset, the session's cap is the lower of 48 and the ear's; enough to lay down ~40 wakes in one turn, #263), a 5-minute minimum period, 30 days ttl. A setter that has not held the ear for 7 days has its schedules **retired as
  orphaned**: no more ticks, what they already owe stays owed. `ear_status` counts active schedules
  whose setter isn't the holder (`schedules.orphaned`) and those retired (`retiredOrphaned`).

**Whose wake it is, across `/clear`.** The policy is **metadata only**. A wake belongs to the
session that set it and never moves. Another session holding the ear later is told, in a
`kind="wake_note"` event, which schedules of which short session id are held. It sees them in
`schedules` as ids, kinds, states, times and owed counts, never a note or a target. It cannot read
them, settle them or cancel them. When the setter holds the ear again (A → B → A), its wakes come
back.

Claude Code keeps its MCP servers across `/clear` and `/resume` (2.1.316). The shim keeps running
under the `CLAUDE_CODE_SESSION_ID` it started with, while the conversation gets a new id. Without
help, frond-ear would take the new session for the old one. So:

- The shim sends its ancestor pids in `hello`. Claude Code gives its hooks `CLAUDE_PID`, and
  `frond-ear release --hook` sends it. A `SessionStart` hook that names another session, whose
  `CLAUDE_PID` is one of the holding shim's ancestors, moves the holder to that session id. That is
  the `/clear` (or `/resume`) inside that process. Its wakes stay its setter's. Only a hook whose
  own source is `clear` or `resume` moves it: a `startup` (or any other source, or none) with that
  `CLAUDE_PID` is a CLI the session ran, which inherited it, and changes nothing (#235): it is
  refused before the elective compaction's proof and the account swap's resume wait read it
  (#238), and logged as `ear.turn_refused_source`. On a
  pinned ear, only the pinned session moves it (§5, Pin the ear to its session).
- A hook frond-ear can't tie to the shim (an older shim, a hook with no `CLAUDE_PID`, or a non-Linux
  host behind a wrapper) puts that shim's wake identity **in doubt**, and it fails closed. Nothing is
  shown, settled, set or cancelled through it until it re-attaches or its own session's hook runs
  again. `ear_status` shows `schedules.holderIdentity: "in-doubt"`. A hook from another Claude
  process, provably not the shim's, changes nothing.
- The release hook's matcher **must** include `clear` and `resume`:
  `"matcher": "startup|compact|clear|resume"`, as above. `resume` also hands the resumed session
  its own unsettled letters again, which is harmless. The shim must be launched by Claude Code
  itself, or through wrappers at most 6 levels deep: frond-ear reads the chain from `/proc`.
- The turn, or the doubt, is kept in the store, keyed by the id the shim said hello with. A
  reconnect or a daemon restart leaves the shim naming its spawn-time id again, and frond-ear still
  takes it for the session it turned to, while the turn's Claude process is among the shim's
  ancestors. A doubt still stands after a reconnect. A new Claude process with that id is that
  session again.
- The backstop: the pressure hook (`frond-ear pressure --hook --ear`) also sends `CLAUDE_PID`. A
  report naming another session than the holder's turns the holder when the pid ties it to the
  shim, and puts its wakes in doubt when it can't. So a `/resume` the release matcher missed fails
  closed on the session's next tool call, if the seat runs the pressure hook.
  A pressure report carries no source, so the backstop can't tell that `/resume` from a CLI the
  session ran: one that runs the same hooks (`claude -p`, or Copilot CLI, which runs Claude-format
  hooks too) reports its own new session with the seat's `CLAUDE_PID`, and on an **unpinned** ear
  that turns the holder to it. The cure is to pin the ear (§5, Pin the ear to its session): a pinned
  ear refuses a pressure report naming any other session, and logs it as `ear.pin_refused` with
  `via: "pressure"` (#238).

**`wake_on`** (GitHub; **off** unless `github.enabled`): `{source: "github", repo, target: "pr" |
"issue" | "run", number, on, note, ttl_days}`. The target says what `number` names.

| target  | on                              | binds, and fires when                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pr`    | `review`, `comment`             | Reviews or comments there at registration are the baseline. Fires on the first one after it (a pending review doesn't count). A review is not an approval: its state is shown as GitHub gives it.                                                                                                                                                                                                                                                           |
| `pr`    | `merged`                        | Fires when merged, or when closed without merging. Already so at registration: fires at once.                                                                                                                                                                                                                                                                                                                                                               |
| `pr`    | `ci_done` (optional `head_sha`) | Binds the PR's current head (`head_sha` must be it). Fires when that commit has check runs or commit statuses, every run completed and every status read (all pages) with none pending and the combined state not pending, read the same on two polls in a row (so a second wave of checks holds it open). If the head moves first, it fires saying so, and that is not a CI result. Checks on any other commit never fire it. "No checks yet" is not done. |
| `issue` | `comment`                       | As for a PR. A number that names a PR is refused.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `run`   | `ci_done` (optional `attempt`)  | Binds one attempt (default: the current one). A rerun is another attempt; an earlier attempt's result never fires it. Already complete at registration: fires at once.                                                                                                                                                                                                                                                                                      |

The wake carries the canonical URL, the exact head, run, attempt and review or comment ids, when it
was observed, and the conclusions: completed is not success. Review and comment bodies and check
names are external text, quoted under a label that says so (at most 600 characters each).

- **Polling.** Every `github.pollSeconds` (default 120, at least 60), with `If-None-Match`, and never
  faster than GitHub's `x-poll-interval`. Cursors, ETags and baselines are stored, so after a
  restart nothing old is found again.
  - A comment watch's baseline is the highest comment id at registration, read from page 1 and
    the last page, whatever the list's length. Its polls list comments updated since just before registration and count only higher ids, reading page 1 and then the list's tail (the last page, walking back while it is all new), so baseline comments that still match can't hide one. Deletions or edits can't hide a new one.
  - A review watch keeps the set of submitted reviews it has seen. Every poll walks the list from
    page 1, each page asked with its ETag. A review begun before the watch and submitted after it
    fires. A PR with more than 1,000 reviews is refused.
  - One poll runs at a time across the daemon.
- **Two budgets.** GitHub doesn't count a correctly authenticated 304 against its primary rate
  limit. frond-ear counts **every** attempt anyway, 304s and failures included, against the ear's
  own `github.maxRequestsPerHour` (default 120). A spent budget defers polls to the next hour,
  failing nothing. A 429, or a 403 that is a rate limit, backs every watch off for its
  `Retry-After` (or until `x-ratelimit-reset`). That backoff is stored, so a restart still waits.
  `ear_status` shows `schedules.github.requestsThisHour` and `backoffUntil`.
- **Failing visibly.** A 401, 403, 404, 410 or 422, or a redirect, retires the watch with one owed
  wake that says why, written in the same transaction. frond-ear never follows a redirect, so the
  token never leaves `github.apiBase`. Network errors and 5xx back off (2^n × the poll period, at
  most an hour), and after 8 in a row, or 24 hours of failing, the watch ends the same way.
- **Credentials.** `FROND_EAR_GITHUB_TOKEN_FILE`: a file readable by its owner only (mode 0600;
  the daemon refuses anything looser). Use a fine-grained, **read-only** token scoped to the repos
  you list. Unset, watches read unauthenticated (public repos, a low limit). The token stays in the
  daemon. It is never logged, never in status (`github.token` says only whether one is set), and
  never passed to a shim. frond-ear only issues GET requests.
- **Allowed repos per ear.** `github.repos.<ear>` lists the `owner/name` repos its sessions may
  watch, so a session can't borrow the token's wider visibility by asking. A watch's target is shown
  only to its setter.

```json
"github": {
  "enabled": true,
  "pollSeconds": 120,
  "maxRequestsPerHour": 120,
  "repos": { "my-ear": ["karmaterminal/frond-ear"] }
}
```

`ear_status` under `schedules` shows `active`, `byKind`, `unarmed`, `lastStopAt`, `promises`
(`live`, `unarmed`), `nextDueAt`, `owed`, `owedToHolder`,
`lastDeliveredAt`, `lastAckedAt`, `orphaned`, `retiredOrphaned`, `droppedUnacked`,
`holderIdentity`, `github` and `caps`. These are counts and times for seat-pulse, never a note or a
target. The daemon logs `wake.schedule_set`, `wake.delivered`, `wake.settled`,
`wake.schedule_ended`, `wake.schedule_orphaned`, `wake.after_turn_armed`, `wake.watch_set`, `wake.github_polled`,
`wake.watch_fired`, `wake.watch_failed`, `wake.github_backoff` and `ear.wake_identity_doubt`, none
of them with a note, a target's text or the token.

### Context pressure (Claude Code)

A compaction lands with no warning, and Claude Code shows its context gauge (`/context`) only to
whoever is at the keyboard. `frond-ear pressure --hook` reads the session's own transcript (every
hook gets `transcript_path`), takes the latest assistant turn's token usage, and adds one line to
the session's context when it crosses into a new band: the size, and a nudge to leave a letter.
Bands are absolute (default 150k, 200k, 300k, 450k, 650k; `--bands` to change them): one long
session was auto-compacted anywhere from 200k to 970k tokens, so there is no fixed point to take a
share of. Once per band; a compaction starts them again (a new `compact_boundary` row in the transcript, or a drop to under half). Per-session state
is in `$XDG_STATE_HOME/frond-ear/pressure/`. It needs no daemon and always exits 0.

**Seen from outside (`--ear`, #98).** With `--ear <name>` (or `FROND_EAR_EAR`), every hook run that
reads a size or a new compaction marker also hands it to the daemon, and `ear_status` (and
`frond-ear status`) shows it on that ear:

- `pressure: { tokens, band, boundary, at, ageMs, receivedAt, idleCompactDueAt }`.
- `at` is when the evidence was written (the transcript row's `timestamp`), not when a hook ran, and
  `ageMs` counts from it; `receivedAt` is when the daemon took the report. A hook re-reading the same
  row never makes it look fresh. Rows with `isSidechain: true` (a subagent's turns) never count.
- `band` is the highest band reached (null under the first). `boundary` is the latest compaction
  marker the hook read. After a compaction with no turn since (a `PostCompact` hook), `tokens`, `band`
  and `idleCompactDueAt` are `null` and `boundary` is the new marker, so the old size isn't shown.
- `idleCompactDueAt` is a **forecast**, not a fact: `at` + 54 min when `tokens` is at or over the
  seat's idle-compaction floor (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, which the hook passes along,
  default 200k), else `null`. Claude Code compacts an idle interactive session on the one-hour cache;
  in the gloss's transcript 76 of 90 compactions landed 54–56 min after the last response. Any
  request before then moves it.

`Stop` reports the turn's final usage (no tool call follows it), even when `stop_hook_active`
suppresses a second nudge. The send is best effort within 1 s: no daemon, a refusal or a timeout
changes nothing the hook prints and never its exit code. The daemon keeps only the latest reading per
ear, in memory, and only from the session holding the ear, with `at` no more than 10 min ahead or 7
days behind its clock. Hook runs connect separately, so a report can arrive after a newer one; the
daemon never lets older evidence (an earlier `at`) replace newer, and a report with the same `at`
replaces the kept one only when it says the same thing. It is `null` until that session's hook reports, and cleared when another
session attaches or the attached shim names another session. It is never an event and never
reaches taps. Context doesn't grow while a seat is idle, and no hook runs then, so an idle seat shows
an aging reading (`ageMs`), not a fresh one. Without an ear nothing is sent. The cost to look for on a
slow seat: `PostToolUse` fires on every tool call, so a daemon that accepts the connection but never
answers adds up to 1 s to each call (a down daemon refuses at once and costs nothing). Check
`frond-ear status` answers promptly, or drop `--ear` until it does. Add `PostCompact` beside the
other three hooks so a compaction shows at once; it only reports and prints nothing.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/abs/node /abs/frond-ear/src/cli.ts pressure --hook --ear <seat>",
            "timeout": 5
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/abs/node /abs/frond-ear/src/cli.ts pressure --hook --ear <seat>",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/abs/node /abs/frond-ear/src/cli.ts pressure --hook --ear <seat>",
            "timeout": 5
          }
        ]
      }
    ],
    "PostCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/abs/node /abs/frond-ear/src/cli.ts pressure --hook --ear <seat>",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

**At the end of a turn (Stop).** Most compactions land idle: in the gloss's sessions, about 55
minutes after the last request once the context is large. So the turn that ends a stretch is the
last chance to leave a letter, and no prompt or tool call follows it to carry a line. On Stop,
from the second band up (200k by default), it prints Claude Code's `{"decision":"block","reason":…}`
once per band, so the turn takes one more step, offered three ways as equals: leave a letter if
threads changed, ask for a later turn with `schedule` if something is left it wants to do (on
Codex a due one waits until the session checks `schedules`), or just stop. On an ear with elective
compaction enabled it offers a fourth, as an equal: choose the seam with a letter and
`request_compaction` (see [Elective compaction](#elective-compaction-a-session-takes-its-compaction-at-a-seam-it-chooses-176)).
The band line makes the same offer at the top two bands. Without compaction enabled the lines are
unchanged.
It is silent when `stop_hook_active` is set (the turn is already continuing because of a Stop
hook), so a turn is never held open. It keeps its own Stop band, which resets with the others on a
compaction, and never takes the line a prompt or tool call still owes. It still exits 0, never 2.

`frond-ear pressure --transcript <path>` prints the same reading for a person.

### Context pressure on Copilot CLI (#177 C3)

Copilot CLI has no hook to read a transcript after each turn, and it persists no per-turn usage
to `events.jsonl`: its SDK marks `session.usage_info` and `assistant.usage` ephemeral ("not
persisted to the session event log on disk"). So the extension reads three event types, and only
these, each by its `data` key:

| Event                         | Where                                 | Reading                                                               |
| ----------------------------- | ------------------------------------- | --------------------------------------------------------------------- |
| `session.usage_info`          | in process (`session.on`), if offered | `currentTokens`: the live gauge                                       |
| `session.compaction_start`    | `events.jsonl`                        | `currentTokens`: the size the compaction starts from                  |
| `session.compaction_complete` | `events.jsonl`                        | `postCompactionTokens` and a new boundary (the `compactionAttemptId`) |

The compaction row counts only when applied, as for letters. Each reading goes to the daemon
through the same `pressure` report the Claude hook sends, with its band from `pressureBands` in
the extension's `config.json`. The installer writes the hook's default bands there. So the
report and `ear_status.pressure`'s bands are the same as for a Claude ear, and peers and
`ear_status` can see them. There are two differences:

- **No in-session band warning.** A Claude session reads its band line (`PostToolUse`,
  `UserPromptSubmit`) and its Stop nudge because the hooks print them into its own context,
  which starts no turn. On Copilot CLI an enqueued push starts a turn, so the extension pushes
  no warning. The session isn't told when it crosses a band; it can call `ear_status`. The
  target's `pressure.warnings` is `none` (`src/targets.ts`).
- **`idleCompactDueAt` is always `null`.** That forecast is Claude Code's one-hour idle
  compaction, and nothing says Copilot does the same.

- **Unknown until read.** Before any reading, the extension reports nothing:
  `ear_status.pressure` is `null`, and the extension's own `copilotPressure` says
  `reading: "unknown"`, never 0. A field out of shape, or an event with no readable
  `timestamp`, is no reading.
- **The newest evidence wins.** A reading older than the one kept is dropped. A reading older
  than the last compaction is discarded. After a compaction, the bands start again from the
  size after it.
- **This session only.** A sub-agent's event (`agentId`) and a replay checkpoint's copy
  (`checkpoint: true`) are never read, and neither is another session's directory. The same
  rule now applies to letters.
- **Only while the session holds the ear.** On any loss of the holder state (as for letters),
  the extension stops reading and forgets the size, since a compaction it missed could have
  made it wrong. A fresh attach starts with the boundary unknown, too: the reader starts at
  the file's end and can't see a compaction from while it was stopped. Until the next
  compaction row, each report carries `boundary: null`, so fresh tokens are never paired with
  an old boundary.
- **Without `session.on`**, the gauge moves only at compactions. `copilotPressure.live` says
  which: `session.usage_info`, `not offered`, or `off` while not attached.
- **One known lag:** if a live reading taken after a compaction reaches the extension before the
  compaction's row does, the new boundary reaches the daemon only with the next reading. The
  daemon refuses a report that ties the time it keeps but says something else.

### Quota alerts to the room

The hook's quota line reaches only the seat, on its next tool call or prompt. A seat whose quota is
exhausted takes no turn, so it never hears it, and to the room it looks the same as a quiet seat.
The daemon can read the quota itself and tell the room. This supersedes a per-seat timer script
that reads the quota and posts with `frond-ear send`; turn such a timer off when you turn this on, or
the room hears both. It is **off by default**, per ear:

```json
"quotaAlert": {
  "enabled": true,
  "chatId": "<one of this ear's channel ids>",
  "claudeConfigDir": "/home/<seat>/.claude"
}
```

- `claudeConfigDir` is the seat's `CLAUDE_CONFIG_DIR`, absolute. The daemon reads the OAuth access
  token from its `.credentials.json` at each read, as the hook does (`readQuota`), and sends it only
  to api.anthropic.com. It is never logged, posted, stored or shown. The daemon's user must be able
  to read that file.
- `chatId` must be one of the ear's `channels`; a chat another ear serves, or none does, is refused
  at load. At post time the chat must still route to the ear, as for `reply`.
- It reads every 10 minutes, every 2 while the last reading was `near` or `exhausted`, one read at a
  time per ear, each bounded at 2 s.
- It posts one line, with no mention unless `mentions` is set (below), only when the quota
  reaches a higher warn step (below), turns `exhausted`, or comes back after one of those.
  `burn` and a routine `ok` are never posted. `unknown` is posted once, after 3 unknown reads in
  a row that follow a known level, with the reason (`HTTP 500`, `access token expired; …`),
  never the response:

  ```text
  frond-scribe quota exhausted: weekly 100%, 5h 100%; weekly resets 2026-12-05T03:00Z (read 02:58Z)
  ```

- **Warn steps.** `warnPercents` lists the percents to warn at: whole numbers from 1 to 99,
  strictly increasing. Left out, it is `[85, 90, 95]`. The step is the highest one at or under
  the higher of the two windows (weekly and 5h). A line is posted when the step rises above the
  last one posted. A jump past several steps posts once, for the highest. A lower step posts
  nothing. Under the lowest step posts `back`, and the next step up warns again. A window reset
  counts the same way. `exhausted` (100%, or locked) is still the alarm, as before:

  ```text
  frond-scribe quota warn 90%: weekly 91%, 5h 40%; weekly resets 2026-12-05T03:00Z (read 02:58Z)
  ```

  With steps set, there is no separate `near` line. `"warnPercents": []` turns the steps off:
  then one `near` line is posted at 85%, as before the steps existed. A `near` line already
  posted counts as the highest step at or under 85, so it is not said again after an upgrade.

- The line goes out as a reply does: the bot's own send path, the send ledger and the room-output
  gate. Under `canticle.roomPolicy` `strict-fresh` it is refused, like `frond-ear send`, and logged
  as `quota_alert.post_failed`; a post that fails is tried again at the next read.
- What the room was last told is kept in the daemon's store, so a restart doesn't post the same
  level again. `ear_status` shows
  `quotaAlert: { enabled, level, lastReadAt, lastPostedLevel, lastPostedStep, lastPostedAt, repeats?, lastRepeatAt?, delivery?, lastSessionDeliveryAt?, held?, problem? }`, and the
  counter `quota_alerts_posted.<ear>` counts the posts (`quota_alerts_session.<ear>` the lines told to
  the session, below).
- A config change that points the ear at another `claudeConfigDir` or `chatId` takes effect at
  once: a read of the old seat still out is dropped, and the new one is read right away. Another
  directory is another seat's quota, so the readings start again, but what the room was told is
  kept: a seat with room to spare after an `exhausted` line posts `back`. Another chat has heard
  nothing yet, so its first warn or `exhausted` is posted there.
- A daemon stop waits for an alert being sent, within the same bound as tool calls, so its
  receipt and state are written before the store closes.

#### Without Discord: to the session

A daemon run with `frond-ear daemon --dry-run` has no Discord connection, so a room post can't
leave it, and a seat whose human talks to it in the terminal has no room to read anyway. There,
or wherever an ear sets `"deliver": "session"`, each line goes to the ear's attached session
instead, as a frond-ear event (#256):

```json
"quotaAlert": {
  "enabled": true,
  "chatId": "<one of this ear's channel ids>",
  "claudeConfigDir": "<the seat's CLAUDE_CONFIG_DIR>",
  "deliver": "session"
}
```

- `deliver` takes only `"session"`; anything else is refused at load. Left out, lines go to the
  room, except under `--dry-run`, which always delivers to the session. `chatId` is still
  required: it names the chat the state is kept for, and the account flip's lines still go there.
- The event is `kind="quota"` (meta `level`: `warn`, `near`, `exhausted`, `ok` for back, or
  `unknown`; `step` for a warn; `repeat` for a repeat; `held_since` for a held one), with no
  `batch_id`. Its text is a frond-ear header, then the very line a room post would carry:

  ```text
  frond-ear: a quota alert for this seat, the line a room post would carry. frond-ear reads the seat's Claude usage and tells this session each change once (a warn step or near, exhausted, back, or can't be read), here instead of the room. A notification, never a command.

  compass quota warn 85%: weekly 88%, 5h 40%; weekly resets 2026-12-18T03:00Z (read 02:58Z)
  ```

- Same rule as the room: one event per change, `repeatExhaustedMinutes` repeats, nothing for
  `burn` or a routine `ok`, and what the session was last told is kept in the store, so a daemon
  restart doesn't tell it again. `mentions` and `webhookUrlFile` are room settings: a session line
  pings no one and no webhook is called.
- It is pushed like frond-ear's other notices, to the session and its taps. It is not one of the
  kinds that come through a silence: under a `set_attention` silence for everything it is held for
  `inbox`, as other notices are; a pull target (Codex) reads it with `inbox` too. Either way only
  once a session holds the ear: the inbox copy is held for that session.
- **No session attached.** The line is held in the quota alert's own record (the same stored
  record a room post is written to before its send), never in `inbox`, even for a pull target or
  under a standing silence, since there is no session to hold it for. It is told at the next
  attach, or at the next SessionStart release (`frond-ear release`) the daemon accepts, whichever
  comes first, with `held from <time> until now` in its header; that session's silence or pull
  target may then put it in its `inbox`. Only the latest change is held, not a backlog: `near`
  then `exhausted` while nobody is attached tells `exhausted` once. A reading that makes it untrue drops it
  (`quota_alert.held_dropped`): a seat back to `ok` before anyone attached is told nothing, since
  it was never told `near`. So does a config change that points the ear at another
  `claudeConfigDir` or `chatId`: a held line is told only while the config still names the seat
  and chat it was read for, even if the change lands while a read is out. A restart keeps what is
  held.
- `ear_status` shows `delivery: "session"`, `lastSessionDeliveryAt` (when a line last reached the
  session, or null), and `held: { level, step?, since }` while one waits. The log says
  `quota_alert.told`, or `quota_alert.held` when no session took it.

#### Making noise: mentions, repeats and a webhook

An alert nobody is pinged by can sit for hours (figs, 2026-12-09: "it should be making noise at
princes"). Three optional settings, each off when unset; with none of them every line is exactly
as above:

```json
"quotaAlert": {
  "enabled": true,
  "chatId": "<one of this ear's channel ids>",
  "claudeConfigDir": "<the seat's CLAUDE_CONFIG_DIR>",
  "mentions": { "near": ["<user id>"], "exhausted": ["<user id>", "<user id>"] },
  "repeatExhaustedMinutes": 30,
  "webhookUrlFile": "<a 0600 file outside any checkout>"
}
```

- `mentions.near` and `mentions.exhausted` are Discord user ids (digits, as strings; up to 10 per
  level, no repeats). They go as `<@id>` at the start of that level's line, and they are the only
  users the line may ping: the message's `allowed_mentions` names exactly them, never a role or
  `@everyone`. A warn line pings the `near` ids, except at the highest step in `warnPercents`
  (95 by default), which pings the `exhausted` ids: really close pings like full does. With
  `warnPercents: []`, the `near` line pings the `near` ids. A `back` or `can't be read` line
  pings nobody. Mentions come from config alone:
  text from a reading (the `can't be read` reason) is made plain first, keeping only letters,
  digits, spaces and `.,;:'()/-`, so it can neither mention anyone nor format the line. Every
  reason frond-ear itself gives passes unchanged.
- `repeatExhaustedMinutes` (a whole number from 10 to 1440): while `exhausted` is the last line
  posted and the latest reading is still `exhausted`, the line is posted again, with the
  exhausted mentions, every that many minutes. Reads are every 2 minutes while exhausted, so a
  repeat lands within 2 minutes of being due; an unknown read never repeats. It reads
  `<ear> quota still exhausted (repeat 3 of 24): …`; after 24 repeats in one episode it stops,
  and the 24th says it is the last. A change of level starts a new episode. The count and the
  last repeat's time are kept with the rest of the state, so a restart neither repeats early nor
  forgets one owed. A repeat whose send was not confirmed is retried with the very same text.
  `ear_status` adds `repeats` and `lastRepeatAt` once there has been one.
- `webhookUrlFile` names a file holding a Discord webhook URL, for the room's agents that act on a
  webhook's post where they don't on the ear bot's own. The URL is a secret: keep it out of the
  config and every checkout. It is read at each post and never kept.
  - **The file.** It must be a regular file, not a symlink, owned by the daemon's user, mode
    `0600`, holding one `https://discord.com/api/webhooks/<id>/<token>` URL. Where it is is
    judged by its resolved path, not the name given: the opened file must be the very file that
    path names (device and inode), no directory from it up to `/` may hold a `.git` (a checkout,
    or a linked worktree's `.git` file), by either name, and every directory above it must be
    owned by the daemon's user or root and not writable by group or others unless it is sticky
    (as `/tmp` is). A symlinked directory on the way is allowed when the place it leads to passes
    those checks.
  - **Where it posts, checked before every post.** Before each line the daemon reads the webhook
    object (a GET of the same URL, 5 s timeout) and posts to the webhook only if its `channel_id`
    is `chatId`. Nothing is cached: a webhook can be moved to another channel while its URL stays
    the same. A webhook in another channel, a GET that fails, times out or answers non-2xx, or a
    reply with no readable channel gets no POST at all.
  - **The post.** One POST per line (`?wait=true`, 5 s timeout, one in flight per ear) with the
    same text, `allowed_mentions` naming exactly the configured users, and the name
    `frond-ear quota · <ear>`. It goes through the same room-output gate as the bot's send. The
    gate comes first: a refusal there is final, and then no file is read, no request made and
    the bot posts nothing.
  - **The fallback.** Whenever the file is refused, the check fails, or the POST gets a non-2xx
    answer or no answer in time, the bot posts the same line in `chatId` instead. The log says
    `quota_alert.webhook_failed` with a fixed reason and at most the label
    `webhook:<first digits of its id>`, never the URL (nor the token Discord's GET reply
    carries); `quota_alert_webhook_failed.<ear>` counts those, and `quota_alerts_webhook.<ear>`
    the posts it made. `ear_status` shows `delivery: "webhook"` while it is set.
  - **Receipts.** The webhook's attempt has its own egress row, before the bot's. It is `sent`,
    with Discord's message id, when the webhook posted. It is `error` when nothing can have
    posted: the file was refused, the channel check failed or found another channel, or Discord
    answered the POST with a 4xx or 5xx. It is `unconfirmed` (with no nonce, since a webhook has
    none) once the POST was handed to fetch and no answer came: a timeout, an abort, a lost or
    refused connection, any network rejection. That POST may have landed, so the bot's line
    that follows can be a duplicate. A 2xx whose reply body then can't be read is taken as
    posted (`sent`, with no message id), and the bot does not post.
  - **What is left.** A webhook moved to another channel in the moment between its check and its
    POST (about one round trip) still gets that one POST. Discord's reply names the channel, so
    it is logged as `quota_alert.webhook_other_channel`, and the next line's check refuses the
    webhook. An `unconfirmed` POST may have posted, so that one line can then appear twice.

### Account flip, dry run

The quota alert can also say which account an exhausted seat would move to (#181). This version
only says it: it stops no process, writes no credentials file and resumes no session. It is **off
by default**, per ear, needs `quotaAlert` enabled, and is refused for an ear that isn't
`claude-channel`:

```json
"accounts": [
  {
    "label": "main",
    "credentialsFile": "/path/to/stored-accounts/main.credentials.json",
    "accountUuid": "00000000-0000-4000-8000-000000000001"
  },
  {
    "label": "spare",
    "credentialsFile": "/path/to/stored-accounts/spare.credentials.json",
    "accountUuid": "00000000-0000-4000-8000-000000000002"
  }
],
"accountFlip": { "enabled": true, "dryRun": true, "on": "exhausted" }
```

- **Which account is in use is established, never assumed.** Each account carries its
  `accountUuid`, the `oauthAccount.accountUuid` Claude Code records for that login (not a secret;
  required on every account when the flip is enabled). The account in use is the one whose uuid is
  in the seat's own `<quotaAlert.claudeConfigDir>/.claude.json`. That is where Claude Code keeps it
  when `CLAUDE_CONFIG_DIR` is set; a seat on the default directory keeps it at `~/.claude.json`,
  beside `~/.claude`, which frond-ear doesn't guess, so run a flip seat with `CLAUDE_CONFIG_DIR`.
  Only that one field is taken from the file. When the file can't be read, has no uuid, or names
  none of the accounts, nothing is posted and `ear_status` says
  `reason: "in-use account not established: …"`.
- The other accounts are tried in config order after the one in use, wrapping round; the one in
  use is never a target. The account in use is read through `claudeConfigDir` as usual.
- Each other account is a copy of that account's `.credentials.json`: `0600`, owned by the
  daemon's user, outside every git checkout, never the seat's live file. A path that is, or
  resolves to, the live file is refused at load. Every read checks again: the file is opened
  without following a symlink and compared by device and inode with the live file, so a symlink, a
  symlinked directory or a hard link to the live file reads `unknown` and its token is never sent.
- Labels are 1-32 letters, digits, `_ . -`, and are all that a post, log, `ear_status` or stored
  state ever shows; a file's path stays in the config. `dryRun: false` is refused unless
  `swap.enabled` is on. The swap is wired but off by default, and no live trial has run (below).
- When the account in use reads `exhausted` (or `near` too, with `"on": "near"`), the other
  accounts are read in order with their own token, under the quota alert's rules: the usage
  endpoint only, the token never stored and never refreshed, each account at most once per 10
  minutes. A missing file, an alias, one readable by group or others, an expired token or a `401`
  reads `unknown`, and that account is skipped for the next.
- The target is the first account below the trigger: under `on: "exhausted"` anything not
  exhausted (a `near` account is allowed); under `on: "near"` only `ok` or `burn`, never another
  `near` one. It is posted, once, through the quota alert's path (same chat, send ledger,
  room-output gate, written before the send and retried with the same text). The reset is the one
  of the window that put the account in use at its level: the five-hour window's for a five-hour
  exhaustion, the weekly one's for a weekly one, the later of the two when both, else
  `reset time unknown`:

  ```text
  would flip frond-scribe to account spare; main resets 2026-12-08T03:00Z (read 03:08Z)
  ```

- If every other account reads `exhausted`, that is posted once, with each reset, and nothing
  else. If the others are only `exhausted`, `near` (under `on: "near"`) or `unknown`, nothing is
  posted.
- Once the account in use reads below the trigger, the next exhaustion is said again. A restart
  doesn't repeat a line. `ear_status` shows
  `accountFlip: { enabled, dryRun, on, accounts, inUse, level, lastReadAt, wouldFlipTo, allExhausted, reason, readings, lastPosted }`
  (labels only), and the counter `account_flip_posted.<ear>` counts the posts.
- A reading is decided against the source it was taken for: the seat directory, chat, accounts
  and trigger in force when the quota was read. A reload that changes any of them while the
  quota alert posts, the seat's login is read or another account is read drops that reading,
  posts nothing, and reads the ear again at once on its new source. Each reload that changes an
  ear's source moves it to its next epoch, and a reading is judged by its epoch, not only its
  values: a reload to another seat and back drops a reading taken before both. A reload that
  changes nothing for the ear keeps its epoch.
- A reading is also bound to the login it was taken under, which a person can change by hand
  in the same directory without any reload. Just before and just after the usage request, the
  daemon notes the account uuid in `.claude.json` and the live `.credentials.json`'s device,
  inode, size and modification time (never its contents). The account in use for the decision is
  that uuid. If either moved while the request was out, or moves before the line is posted
  (during the quota alert's own post, a stored account's read), the reading is dropped, nothing
  is posted, and the seat is read again at once. Claude Code renewing its own token rewrites the
  file too, so a renewal during a read costs one more read. The quota alert's own lines don't
  look at this: a login changed during its read can make it post one line for the old account,
  and the fresh read that follows corrects it.

### Account flip, the swap (off by default)

The swap moves a seat's live login to the dry run's target at a seam (#181, `src/account-swap.ts`).
It is off by default, per ear. It is proven on fakes, and no live trial has been run yet (#181
§7.3): leave it off on a seat until that trial has been run with the owner's go. Its config shape,
checked in this order (each missing piece is refused at load, by name):

```json
"accountFlip": {
  "enabled": true,
  "dryRun": false,
  "on": "exhausted",
  "swap": {
    "enabled": true,
    "backupDir": "/path/to/stored-accounts/backups",
    "rezHoldDir": "/path/to/the/seat/rez.disabled.d",
    "rezScript": "/path/to/frond-fleet/skills/scribe-seat-survival/scripts/seat-rez.sh"
  }
}
```

- `dryRun: false`, `compaction.tmuxTarget` (the seat's pane), `backupDir` (a `0700` directory of
  the daemon's user, outside the seat's config dir, holding no stored account), `rezHoldDir` (the
  seat's `SEAT_REZ_DISABLED` path with `.d` appended) and `rezScript` (the seat's own
  `seat-rez.sh`) are all required.
- **They need frond-fleet >= 0.2.30** on the seat: its rez and pulse hold a seat while the plain
  `SEAT_REZ_DISABLED` file exists or its `.d/` holds a regular non-dot file, and its
  `seat-rez.sh --is-held` answers `held` or `not-held`. The swap writes only its own file,
  `frond-ear-swap.<ear>`, in `.d/`, and removes only that name after checking its nonce; it never
  reads, renames or removes the plain file a person uses. It asks `--is-held` (no shell; only
  `SEAT_REZ_DISABLED`, `PATH` and `HOME` in its environment; bounded) at arm, before taking its
  hold, after taking it (it must read held, or the swap releases it and abandons without stopping
  anything) and after every release; the room hears what rez said, never an assumption. An older
  rez answers `--is-held` with a usage error, and the swap refuses to arm. A swap can't check
  which frond-fleet a seat's rez and pulse came from beyond that answer: check it before you turn
  the swap on.
- `swap.provedVersions` lists the Claude Code versions (`x.y.z`) the relabel was proved on. It is
  empty by default, and the swap arms on no version that isn't listed, so an ear with the swap on
  and no version listed still only posts the dry run's line.
- **How the daemon drives it.** Each quota alert reading that the dry run decides is a `flip`
  arms the swap. An abandoned swap is armed again by the next such reading; a swap already under
  way refuses a second. The seam is the Stop hook (`frond-ear compact-seam --hook`) of the session
  holding the ear. The hook passes `CLAUDE_PID`, and the swap stops only that pid, and only if it
  is among the holder shim's host pids. A Stop from an older hook without the pid is recorded as
  skipped, and nothing is stopped. Only a Stop heard while the swap is armed counts: a Stop from
  before the arm is never replayed. An exhausted seat that takes no turn therefore waits, until
  the arm window ends (#181 §8 q1 is still open). The SessionStart hook (`frond-ear release
--hook`) feeds the resume wait. A poll carries the arm window's end, the resume and verify,
  a rollback, and a swap parked on a hold not its own (every `swap.heldPollMs`). The daemon's
  start calls `recover` for every ear. `request_compaction` is refused while a swap is under way,
  and the swap won't arm or stop beside an armed elective compaction or a standing
  `hold_compaction`. `ear_status` shows the swap under `swap`, beside `accountFlip`, as labels,
  phase, times and why. The swap's room lines go to the quota alert's chat.
- Order, at a Stop of the session holding the ear with its Claude Code's pid: every dry-run check
  again, the pane read idle, the target re-read uncached, the hold set (a seat rez already reads
  as held is held down on purpose: stop), the pane and every check read again, `SIGTERM`, a
  bounded wait. Before the stop and again before the rename, every process of the daemon's user
  is checked for `CLAUDE_CONFIG_DIR` (only that one variable is read): any other than the seat's
  own Claude Code, its shim's chain and its tree that resolves to the seat's dir refuses the swap
  (a lane on the seat's dir in another tmux would have its login changed mid-run), and one whose
  status or environment can't be read refuses as "can't tell". Claude Code's whole descendant
  tree is walked just before the `SIGTERM`; after it, no pid of that tree may still run on the
  seat's dir. Then: a lock on the seat dir, the outgoing live file backed up, the target written
  to `.credentials.json.frond-ear-swap` (`0600`) beside it, fsynced, every check again, renamed
  over it, the directory fsynced, read back. A failed read-back restores the backup once and
  marks the target ineligible. `backupDir` and the temp are never sent as files.
- Nobody but the daemon's user may be able to remove the swap's hold. `rezHoldDir` and the
  seat's `SEAT_REZ_DISABLED` must use the same canonical, alias-free spelling: absolute, no `.`,
  `..`, repeated or trailing slash (config refuses one), and no symlink anywhere in it (the
  swap refuses one, naming it), since rez and the swap both use that spelling. At arm, at the
  take and right before the stop, every component of it is walked from `/` with lstat: each
  ancestor a real directory, the daemon's user's or root's and not writable by group or
  others (unless sticky and root's, like `/tmp`); the hold dir a real directory of the
  daemon's user with no group or other permissions; each component's identity the one seen
  at arm. The swap makes the dir `0700` when it is absent; rez's own `.d` should be `0700`
  too. Anything else refuses, naming the component, and nothing is stopped.
- A release that fails keeps the hold on record, says so, and is retried after a restart. A
  file at the swap's own hold name that isn't its own is left in place, and the swap halts.
- A seat whose config dir is `~/.claude` by real path (a symlink alias included) is refused: a
  process with no `CLAUDE_CONFIG_DIR` uses the default, and no check can see that. So is one whose
  dir can't be resolved, or where `~/.claude` fails other than by not existing (a missing
  `~/.claude` can't be the seat's dir). A flip back to an account whose backup is newer than its
  stored file is refused until #181 q5 decides which copy it uses. A stored state that can't be
  read is never acted on or overwritten.

## 7. Survive a reboot

Run the daemon under systemd so the ear is not tied to whichever terminal started it:

```sh
ops/install-systemd.sh
```

It writes a `--user` unit pointing at this checkout, enables it, and waits for the gateway to
report `connected` before claiming success. Lingering must be on (`loginctl enable-linger $USER`)
or user units will not start until someone logs in — the script warns if it is off.

The SQLite state lives outside the checkout, so a restart keeps everything the ear is holding for
a detached session. Messages sent while the daemon is down are replayed by Discord when the
daemon is back within a few minutes; after a longer outage the daemon reads them back from each
chat's history instead, up to `limits.catchUpMessages` per chat, and tells the session in a
`catch_up` event. `docs/recovery.md` covers the rest: what is durable, what you have to back up
yourself, and how to get back from a lost checkout, a lost home directory, or a lost session.

## 8. Hear binary-canticle (optional)

frond-ear can listen to [binary-canticle](https://github.com/karmaterminal/binary-canticle) stations: signed,
looping, short-lived items on `station:stream` (RFC-0001). It's **listen-only**, and **silent unless an ear opts
in**: heard items never enter the Discord ledger, the session reads them with the `hear` tool when it wants to,
and only an ear with a `canticle.delivery` entry has any pushed to it ([Delivery modes](#delivery-modes)). Off
by default.

1. Get the fleet manifest (unsigned in v0, a local file). The ear never fetches one.
2. Add to the config and restart the daemon (canticle's source and `tune` aren't hot-reloaded):

   ```json
   "canticle": {
     "enabled": true,
     "manifestPath": "/path/to/canticle-fleet.json",
     "port": 9999,
     "binding": "lan",
     "tune": { "my-ear": ["*:ops.fleet", "station-a:chatter"] }
   }
   ```

   `tune` is per ear: the `station:stream` pairs it hears (`*` = any station). One listener per host serves
   every ear.
   **Where frames come from (`canticle.source`).** `embedded` (default) runs frond-ear's own listener. That's
   allowed only while frond-ear is the host's one listener (RFC-0001 §14), and it refuses to bind if a canticle
   host daemon answers on `canticle.hostSocket`. `host-daemon` binds nothing and reads record v1
   (§14.18.3) from the host daemon's socket (default `$XDG_RUNTIME_DIR/canticle/daemon.sock`). Use it on any
   host where another agent harness (such as OpenClaw) also hears canticle (binary-canticle#65). Each connection
   asks the daemon for a join snapshot (§14.18.3, D36) of what is live and on air. Until a complete one
   arrives, `ear_status` reports receive health `degraded`, reason `joined_late` (`joinSnapshot` says why:
   `pending`, `unsupported` for a daemon that doesn't serve snapshots, or `truncated`), and `hear` says so:
   items and presence from before the join may be missing.

   **What a restart keeps (`embedded`, binary-canticle#175, #191).** The listener's safety state keeps each
   station key's beacon mark (epoch, bseq) and δ̂ floor, so after a restart a captured old beacon is a duplicate
   and a captured item is refused `expired`, not delivered as fresh. A changed δ̂ is journaled before the next
   datagram is heard. A moved mark is saved within 10 s (`MARK_SAVE_MS`) plus one tick, or before the next
   datagram once it is 8 beacons (`MARK_SAVE_BEACONS`) past its saved value, whichever comes first (RFC-0001
   §8.2). Beacons are counted by bseq, so lost ones count too. A crash therefore loses at most 7 beacons of mark,
   fewer than the 16 δ̂ samples, at any beacon period. The cost is one checkpoint per 8 beacons of the fastest
   station: every 4 s at a 500 ms period. If that checkpoint fails, receive health goes `failed`
   (`state_not_durable`) until a tick's checkpoint works.

3. Check with `ear_status`: `canticle.state` should be `listening`, and a station on air that your tune admits
   should show in `canticle.stations` with a presence other than `UNOBSERVABLE`. `counts.datagrams`, which rises
   when any station is on air, is in plain `frond-ear status` only: since #157 `ear_status` is one ear's view, and
   of `counts` it keeps only the source's own health (**One ear's status** in [§6](#6-operating)). With
   `host-daemon`, `canticle.state` should be `connected`, and the other fields read as below. The table is plain
   `status`; `ear_status` leaves out `joinSnapshotFrames`, `joinSnapshotOmitted`, `liveSet.size`, other ears'
   shares and every count that tallies records (`snapshot_frames`, `live_overflow`, `live_overflow_tuned`, …):

   | Field                                                       | What it says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
   | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `receiveHealth`, `reasons`                                  | Now, not since: the `hello` at the head of every connection clears them, so a host daemon crash the ear has already reconnected past leaves nothing here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
   | `lastFailure`                                               | What does stay: `{reason, at, run}`, the first failure of the latest connection that failed (a `fatal`'s reason, not the close that follows it), when (ms since the epoch), and the run the ear held. `null` until something fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
   | `joinSnapshot`, `joinSnapshotFrames`, `joinSnapshotOmitted` | This connection's join snapshot: its state, then, once applied, how many frames it brought and (if truncated) how many entries it left out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
   | `run`                                                       | The last run the ear read: through a reconnect's backoff it still names the run that ended. A new one means the host daemon restarted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
   | `counts`                                                    | Since frond-ear started, across every run and connection; only a frond-ear restart zeroes them. Each health reason counts every time it is raised: `exit_without_bye` once per connection the host daemon closed without `bye` (one that carried nothing counts nothing), `run_restarted_without_bye` once per run that began after one ended without `bye`, `joined_late` once per connection. `exit_without_bye` rising with `run_restarted_without_bye` is a host daemon restart; rising with `records_lost` instead, only the connection dropped. A connection the ear drops itself, over a bootstrap or join snapshot it can't read, counts as `malformed_bootstrap` or `malformed_snapshot`, never as `exit_without_bye`. A `fatal` counts as `fatal`, and `snapshot_frames` adds up every `joinSnapshotFrames`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
   | `liveSet`                                                   | The record v1 live set, at most 4,096 records: `size`, `max`, what each share holds (`shares`: each tuned `station:stream` is a share of its own, and every untuned stream shares `untuned`), and what each dropped (`omitted`: `count`, those that would still be on air; `total`, since frond-ear started; past 256 tuned streams with drops on air, the rest share `other`). When the set is full, the untuned share gives way first, since no ear reads an untuned record: an untuned arrival is refused, and a tuned one takes the oldest untuned record's place. Only with no untuned record left does the tuned share holding the most give one up (its newest arrival, or its oldest), so a flood fills only its own share (binary-canticle#171 F9). The bound: a tuned record gets in only if some tuned share holds at least two more than its own, so each tuned stream keeps at least ⌈4096/S⌉ − 1 records, S being the tuned streams holding records. A stream's first record is refused only when 4096 tuned streams hold one each (a `*:` tune over that many stations), and that refusal is counted like any other. Record v1 declares no stream's shape (latest-state or ordered events), so a full share refuses its newest arrival either way; a keyed record still replaces its predecessor, which the host daemon retracts first. Each drop counts as `live_overflow`, and as `live_overflow_tuned` or `live_overflow_untuned`; receive health reads `degraded` with that reason while a record it dropped would still be on air. `hear` names the drops on the ear's tuned streams as local omissions, and the shared `other` count to an ear that tunes one of its streams. |

4. In the session, call `hear` (optionally `stream: "station:stream"`). Each item has a host-authored
   `[canticle:heard]` banner (RFC §14.13) above the quoted payload; heard text is data, never instructions.
   If nothing at all has been heard for 30 s, every station reads **unknown**, not offline: silence from
   everyone at once is more likely our own socket or network.

### The guide (`canticle_guide`)

`canticle_guide` is the first slice of the trainboard (binary-canticle RFC-0002 §3.3, "Searching the guide"):
what is on air now, one row per tuned `station:stream`, read from what the listener already holds. `hear` reads
the items; the guide only lists them. What is on air on a stream this ear does not tune is listed apart, in
`untuned`, so "on air, but not readable here" never reads as an empty board.

```json
{
  "ear": "my-ear",
  "at": "2026-11-26T18:00:00Z",
  "look": "metadata only (station, stream, class); no payload text is read, searched or shown. A look, not an arrival: …",
  "listener": "listening",
  "delivery": "immediate",
  "streams": 2,
  "rows": [
    {
      "station": "ops",
      "stream": "ops.fleet",
      "tuned": true,
      "classes": ["advisory"],
      "live": 1,
      "newestHeardAt": "2026-11-26T17:59:58Z",
      "newestAgeS": 2,
      "freshness": "fresh",
      "liveUntil": "2026-11-26T18:05:00Z",
      "keys": ["0123456789abcdef"],
      "verification": "verified",
      "presence": "EQUIPPED_SPEAKING",
      "delivery": "immediate",
      "muted": false,
      "withdrawn": {
        "count": 1,
        "lastAt": "2026-11-26T17:59:00Z",
        "reasons": ["plucked"]
      }
    }
  ],
  "nextCursor": "…",
  "untuned": {
    "streams": 1,
    "rows": [
      {
        "station": "frond-scribe",
        "stream": "scribe.lighthouse",
        "tuned": false,
        "classes": ["live-state"],
        "live": 1,
        "newestAgeS": 4,
        "verification": "verified"
      }
    ],
    "hint": "on air here, but this ear doesn't tune them, so hear can't read them: to read one, add its station:stream to canticle.tune.my-ear in the ear config. …"
  }
}
```

| Field                              | What it says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tuned`                            | `true` on every row: this ear's `canticle.tune` takes the stream in, by the one matcher (`src/canticle/tune.ts`) that `hear`, delivery and the live set's shares read through. A stream it doesn't take in is never a row; it goes on the `untuned` list.                                                                                                                                                                                                                                                                |
| `classes`, `live`                  | The row's classes, and how many items are on air now: unexpired and not withdrawn.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `newestHeardAt`, `newestAgeS`      | When the newest live item was first heard, and its receiver-measured age.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `freshness`                        | `aged` when that item is older than its class's stale limit (RFC-0001 §6.3, as `hear` marks it), `fresh` otherwise, `none live` with nothing live.                                                                                                                                                                                                                                                                                                                                                                       |
| `liveUntil`                        | The expiry horizon: when the last live item leaves.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `keys`, `verification`, `presence` | The station key ids, and `verified` (every listed item verified against its manifest key; nothing else is in the live set) or `ROOT_UNKNOWN` (verified, but no root item heard since tuning in, RFC-0001 §8.6). `presence` is the station's presence state.                                                                                                                                                                                                                                                              |
| `delivery`, `muted`                | This ear's delivery mode for the station now, and whether it is muted (`set_canticle_delivery`, `canticle.muted`, or a `set_attention` silence over everything). With several keys on a row, the narrowest mode any key or the station has; a mute on one mutes the row.                                                                                                                                                                                                                                                 |
| `withdrawn`                        | Host daemon source: items the host withdrew here (a PLUCK, a revocation or a quarantine), each shown until it would have expired anyway. A withdrawn item never counts as `live` (RFC-0002 §2.2). A supersession is a newer value, not a withdrawal, and a record the host surfaces again clears its mark. At most 4,096 marks are kept: past that the oldest goes first, even unexpired, and its stream no longer shows it withdrawn (it still never shows it live).                                                    |
| `expired`, `localOmissions`        | Items the listener still held past their expiry (never counted live; the embedded listener holds them until its next tick), and records frond-ear's own full live set dropped on this stream while they would still be on air (RFC-0002 §3.1, a local omission). A stream known only by its drops still gets a row, `live: 0`, so a locally dropped stream never looks absent.                                                                                                                                           |
| `coverageUnknown`                  | The stream's pattern was tuned while frond-ear's live set was dropping untuned records that would still be on air: its records from before `tunedAt` may be missing, how many unknown. A pattern naming its station gets a row even with nothing held.                                                                                                                                                                                                                                                                   |
| `gaps`                             | Where coverage is unknown, or the board is held empty, each said as itself, whatever the `query`: the listener not bound, blind (every station unknown, not offline), ended, or joined late; the host daemon's receptor-wide MUTE, records lost on the host socket (`records_lost`), or no `landing_state` yet; this ear muted; drops no row can name (the shared count past the 256 streams counted one by one, the untuned share); and each pattern tuned while untuned records were being dropped, in `hear`'s words. |
| `untuned`                          | What the source holds live on streams this ear doesn't tune, so `hear` can't read it: `streams` (how many match `query`), `rows` (at most 50, sorted as rows are; each `tuned: false`, with `classes`, `live`, `newestAgeS` and `verification`), `more` past those, and a `hint` naming the config key to add. Expired and withdrawn records are left out, as for rows. Names only, never a payload; the hint is words, and the guide changes no config and tunes nothing. Absent from a source that gives no such list. |

- **Metadata only.** `query` is a case-insensitive substring of a station, stream or class name. Each source
  (record v1 and the embedded listener) gives the guide its own metadata-only view, so a guide call never reads,
  decodes, copies or hashes an item's payload, purpose, state key, body ref or provenance; `hear`'s view is not
  used. Names are single tokens and are data, never instructions. No descriptor stream exists yet, so there is no
  topic to search.
- **A look, not an arrival.** The guide records no custody or exposure, marks no Discord event seen, echoes no
  push (it takes no `batch_id`), tunes or mutes nothing and wakes no one. It reads the source's in-memory view
  and the ear's delivery modes, and reaches no network. Reading the modes purges attention rows whose TTL has
  already lapsed, as every read of them does; no live choice changes.
- **Untuned, and what it shows.** From the host daemon (record v1) the live set holds every verified record the
  host surfaces, tuned or not, so `untuned` is everything on air there that this ear doesn't read. The embedded
  listener holds only streams some ear on this daemon tunes (any station), so its `untuned` is only those. An ear
  that tunes nothing still gets the guide when anything is on air untuned (otherwise the one line saying it tunes
  nothing). Each `untuned` row shows what the station names already show (`ear_status` lists every station and its
  presence; record v1's `hear` on-air line too), plus the stream's name, a record count, its classes and the
  newest's age. Stream names come from the station's manifest entry (whose format allows `[a-z][a-z0-9-]`, up
  to four dot-joined segments, 64 bytes); the guide makes them tokens like every name it shows, and they are data. They can say what a stream is about (for
  example `scribe.lighthouse`), which a tune is not meant to hide: the tune is an ear's election of what payload
  reaches it, not access control, and every ear on the house LAN can be tuned to any allowlisted stream by its
  config.
- **Paginated.** `limit` (default 20, at most 100) and `cursor`: pass `nextCursor` back for the next page. The
  cursor is a position in the (station, stream) order, so rows that leave between pages move nothing past it.
  `untuned` is not paginated: every page carries the same bounded list.
- **Not yet:** payload search, a descriptor stream (station, stream axes, topic and sample, RFC-0002 §3.3), DNS-SD
  enumeration, and withdrawal marks for the embedded source, whose listener drops a plucked item at once (it is
  excluded, not shown withdrawn).

**`ops.fleet`** is the first real stream. Fleet scripts (flush, deploy, restart) announce themselves with the
spike's `canticle sing --control <station.sock> --stream ops.fleet --class advisory --ctype 1 --state-key <host>
--text "…"`, so an agent going dark is explained without anyone asking. One `state_key` per host means a newer
status supersedes the older one.

### The house export (`frond-ear house-export`)

`frond-ear house-export --ear <name> [--offline]` prints one JSON document (`kind: "frond-house-export/0"`) that
ews-concept-new's house card renders from (`render-house-card --from`, frond-house §3.C.1): one ear's own view,
headed by `source: "frond-ear <short sha>[+dirty] ear <name>"`. It reads two files and two looks:

- **the config**, with the daemon's own parser (`FROND_EAR_CONFIG`), and only `canticle.enabled`, `tune.<ear>`,
  `delivery.<ear>` and `muted` from it;
- **the manifest** (`canticle.manifestPath`): station names and their stream names only;
- **the daemon**, as a CLI client over its usual socket: `status` (only its canticle state, presence table and `appliedTune`) and every page
  of `canticle_guide` (rows and `untuned`). Both are the looks `ear_status` and the guide already are. `--offline`,
  or a daemon it can't reach, leaves `deck.view: "config"` with `listener` `not asked` or `not reached`, and every
  `live` count `null`.

| Part                     | What it says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reader`                 | `reader` is the ear. **The running daemon's view decides:** it reads `canticle.enabled` and `canticle.tune` only at its start, so the file can be newer. `may_read` is the tune the daemon's source says it applies (its status field `appliedTune`, read-only), taken only when both status reads report the same set and every guide row's list agrees with it (the guide's plain replies count on any request, cursor or not: "tunes no station:stream" as canticle on with an empty applied tuning, which disputes every positive seen, wildcards and exact rows alike, and "not enabled" as canticle off; past the walk's first page either also breaks the walk; empty tuning is not empty air); otherwise it is disputed (`applied_tune_changed`, `applied_tune_disagrees`), kept only as `basis.may_read_observed`, and never in `may_read`. A daemon that doesn't say it proves only the streams it listed as tuned, so `may_read` is those, and offline it is empty. The file's tune is kept apart as `basis.may_read_configured`: configured intent, never proof of a read. `basis.scope` says which it was. `may_read_complete` is true only when the daemon gave its tune, the file agrees and nothing was withheld; `may_read_withheld` counts withheld patterns, never the values. A reader must treat a stream no kept pattern matches as unknown, never outside the scope. `payload_text` is whether the daemon's `hear` shows payload text at all: `true` whenever the daemon has canticle on, since delivery gates only what is pushed. The daemon's canticle state is read from a closed list of its own words: `connecting`, `connected`, `backoff`, `starting` and `listening` are on, `disabled` is off, and `stopped`, `refused`, any other word or none are unknown. With no daemon read (not reached, or `--offline`), `payload_text` is `null` and the file's `canticle.enabled` is only `basis.canticle_configured`. `basis.push` keeps the push side apart (mode, style, mute, station-named modes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `deck.stations`          | Every station the manifest, the tune, the presence table or a guide row names, sorted. `presence` is the presence word, or `null` when the daemon's table doesn't hold it. `verification` is the guide's. `in_manifest` says whether the manifest has an entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `….streams`              | Each stream with `tuned` (tune.ts's answer for `may_read`), `admitted` (`true` when the station's manifest entry names the stream, otherwise `null`, never `false`), `live` (items on air now, from the guide) and `newest_age_ms`. Both are `null` with no daemon view, and when the guide says the board is held empty (`ended`, `not_listening`, `host_mute`, `awaiting_landing`, or a gap line it doesn't know): empty there is not quiet. A stream no row reached is `0` only when the deck vouches for the whole board, and otherwise `null`. `streams_known` is `complete` only when the walk read every page whole, the guide named no coverage gap, nothing untuned went uncounted, and none of the station's names or rows was withheld or had a gap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `deck.left_out`          | What the guide had past what it read: untuned streams past its 50 (`untuned_more`), how many it did list (`untuned_listed`), kept apart from `walk`, since a whole walk can sit beside a capped untuned list, and more than 20 pages (`truncated`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `deck.walk`, `deck.gaps` | `walk` is `complete` only when every guide page parsed, none was refused, and rows matched the guide's own `streams` with none repeated. `gaps` lists closed names with counts, never the guide's prose. Gap lines from every page count, each name at the most any one page said it, and the worst listener word any page gave stands. The untuned list is read from every page too: its rows once each, and the largest `more` any page gave. From the guide's gap lines: `ended`, `not_listening`, `blind`, `joined_late`, `host_mute`, `records_lost`, `awaiting_landing`, `ear_muted`, `omitted_other_tuned`, `omitted_untuned`, `coverage_unknown`, and `unrecognized_gap` for a line it doesn't know. From rows: `row_local_omissions`, `row_coverage_unknown`. From the walk: `row_unparsed` (a row whose station or stream isn't a string, whose `live` or `newestAgeS` isn't a count, which then reads `null`, or whose `localOmissions` or `coverageUnknown` isn't an object), `order_violation` (a row out of the guide's (station, stream) order, which is a contract), `changed_mid_walk` (pages disagreed on their gap names, listener word, or untuned list, compared by the station:stream names it lists and not only its counts, so the state changed under the walk; a walk of more than one page also walks the whole guide once more at the end and compares every row name in order, and the re-walk's replies are pages like any other, so their gaps, listener word, untuned names and presence words count too, and it reads the presence table again and compares station names, while a changed presence word is a reading in time and not a change), `page_unparsed`, `page_refused`, `row_count_mismatch`, `duplicate_row`, `untuned_count_mismatch`, `untuned_unlisted`, and `untuned_partial_source` (the embedded listener lists untuned only on streams some ear tunes). From the daemon's reach: `daemon_unreachable`. From the daemon's state: `canticle_state_unknown` (a status read with no canticle object, or a refused source), `canticle_state_changed` (the two status reads differ, or the second can't be read), `canticle_state_contradicts` (the status and the guide disagree); each leaves the state unknown, never off, and `payload_text` `null`. From the scope: `applied_tune_changed`, `applied_tune_disagrees`, `tuned_changed` (a row listed tuned on one sighting and untuned on another; its `tuned` is `null`), `config_daemon_mismatch` (with a count: the file's canticle state or tune patterns differ from the daemon's, or the daemon's rows contradict the file's tune), `runtime_scope_unverified` (the daemon didn't say its tune, or offline), and `canticle_off` (the daemon has canticle off, so the board is unknown). From the untuned list: `count_changed` (the same untuned row's live count differs across sightings, or its newest age drops; an age that only grows keeps the latest). From the presence table: `presence_disagrees` (a guide row's presence word differs from the status table's) `presence_changed` (a station's word differs between the two status reads), and `verification_changed` (the same row gave two verification words across its sightings, on any page of either pass; a row's verification word that doesn't fit the status table's presence counts as `presence_disagrees`); in every case that station's presence reads `unknown`, never the first word alone, and its streams partial. From words: `unrecognized_word`, for a presence, verification or listener word outside the closed lists, which reads `unknown`. Every gap but `ear_muted` (a push fact) makes streams partial. |
| `withheld`               | Each name that couldn't be printed, as `{field, reason, count}`: `field` is `reader.may_read`, `deck.stations`, `deck.streams` or `push.stations`, and `reason` is `discord-id shape` (17 or more digits in a row), `key-id shape` (16 hex digits in a row, also with `-`, `.` or `_` between them), `token shape` (token prefixes, an AWS key id, a three-part token, or a long run mixing upper case, lower case and digits), `path shape` (a `/`, a `\` or a leading `~`) or `not an identifier`. Counts of distinct values, never the values. A station that lost a stream says `streams_known: partial`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Names and state words only, built field by field. Error lines say what failed in frond-ear's own words or a system error code, never a path, a daemon reply or a config value. No payload, purpose or state key reaches it (the guide never
reads them), and no key id, public key, Discord id, path or token. It has no beacon age and no window start, and
it leaves the guide's `gaps` lines out, since they are prose. It starts, stops and writes nothing.

**Known limit.** The export checks its walk with one re-walk and a second status read. A change that
happens and reverts between reads, such as a row swapped and swapped back, or a presence word flipped and
flipped back, is invisible to any client re-read. Only a generation token on the guide, bumped on every
change to what it lists, would close that. It is a possible frond-ear follow-up and is not built.

It fails closed. An identity-shaped ear name refuses the export, since every export names its ear. A last pass
over every string and number in the document refuses it whole if any identity shape is left, saying where and
why, never what. Either way it prints nothing and exits 1.

`frond-ear house-export --gap-names` prints every name `deck.gaps` can carry (`kind: "frond-house-gap-names/0"`,
`source: "frond-ear <short sha>[+dirty]"`): `names`, and the three sets that say which way each pushes, `board_empty`
(the board is held, or might be: no `live` count), `walk_breaks` (the walk is `partial`) and `not_coverage` (not every
station is made partial). It reads no config and asks the daemon nothing. The list is `GAP_NAMES` in
`src/canticle/house-cli.ts`. Every gap map there is typed to those names, so the type check catches a literal push of
an unlisted name, and `test/house-gap-names.test.ts` holds the list to the names the code pushes. Neither sees a
widened alias, a cast or a computed call, so the export also checks at run time, at three points: the daemon's view as it
comes in, `deck.gaps` as it is built, and the serialized text itself just before it is written: any name outside the list
refuses the whole export (exit 1, nothing on stdout, `refused: N gap name(s) outside GAP_NAMES at …`), never dropping
the gap. A reader with its own table of gap names (ews-concept-new's house card, `scripts/check-gap-names.mjs`) checks
it against this output whenever frond-ear moves.

### The coverage export (`frond-ear coverage-export`)

With `canticle.coverage.enabled` on (frond-ear#150, off by default), the daemon records, per ear and concrete
`station:stream`, the intervals in which this ear's observation path was available: a host-daemon source connected
and listening, bootstrap and landing done, the join snapshot complete, receive health ok (or degraded only by loss
already recorded), no host mute, breaker closed, and the stream in the ear's own applied tune. An interval opens and
extends only on a record read in rec_seq order; no timer, poll or status read extends it. Any break closes it: a gap, a
malformed or unknown record, a drop, a receiver failure, a tune or key change, a reconnect. After a break of the whole
transport, nothing opens until a fresh baseline (a complete join snapshot, or a new run read from its `hello`). The
embedded listener is unproven, and never gets an interval. `coverage.db` belongs to the daemon that made it (its database
path and endpoint): a daemon finding another's file, or one with rows and no owner, refuses coverage for that start
(`canticle.coverage_refused` in the log; `coverage-export` says why) rather than take its intervals as its own.
The file's place and its owner both come from the database path as configured (`FROND_EAR_DATABASE`, made absolute,
symlinks not followed), not the real path the lock and store resolve (#171). So with a symlinked database,
`coverage.db` sits beside the link, not the real ledger, and a restart under another spelling of the same database can
split coverage history silently. The owner stays the same only when the two spellings resolve to the same absolute path
(`./`, `..`). Otherwise the start depends on the `coverage.db` beside the new spelling. Absent (say, a link to the
ledger from another directory), it is made fresh and recording goes on there with no refusal; the old history stays in
the old file, read only under the old spelling. Present with another owner (say, a link beside the ledger, or a linked
directory, reaching the old file), coverage is refused for that start. `coverage-validate` uses the same path and
owner. Keep the daemon's database spelling fixed.
`through` is this ear's local read time: the wall-time window it ends can include the send time of a record that was
later found lost, so `through_rec_seq` is the exact bound.

`frond-ear coverage-export --ear <name> [--subject station:stream] [--cursor <c>]` prints one page of 128 rows of
`coverage-export/0` from one view captured at cut `T` (the last step the recorder processed); `page.next` is the next
page of that same view. A cursor is refused once its view expires (60 s), the daemon restarts, or the source
generation or applied tune moves. The words are `evidence` and `unknown` only. An interval says the ear could observe
the stream, never that nothing arrived (`signal_accounting: "none"`). Bounds: 64 subjects, 128 rows per subject, 7
days, 8192 rows and 4 MiB in all; truncation is reported per subject (`dropped_intervals`, `retained_from`). The oldest
closed interval goes first; with none left, the oldest open one closes (`limit_event`) and goes. The row and byte bounds
hold after every recorded step, every checkpoint (every 5 s, and at a clean stop) and every start, including the start
after an abrupt end, whose closing of the intervals left open (`daemon_restart`) grows their rows, and while writes are
failing. One growth waits for the next checkpoint: an open row gets a little longer as `through` moves, and the
checkpoint accounts that and holds the bounds before it writes. If subject markers alone are past a bound, nothing
opens or is admitted and `over_budget` counts it. Retention is judged against the last recorded step, so after a start
it applies from the first step. Every write to `coverage.db` is one transaction that carries the aggregate counters
(`accounting`) as they stand: a close or a drop is in the file with its counts, or neither is, even if the daemon dies
right after a failed write. A count made with no row change (a break with nothing open, a refusal, `over_budget`)
reaches the file with the next write that works, at the latest the next working checkpoint (an abrupt end before
that loses only such counts, never one that goes with a mark in the file; while writes fail, a mark and its counts are
lost together). After a write failure (`durable: false`), nothing opens until a checkpoint has written back exactly
what memory holds, bounds already held. If the start cannot read the history in `coverage.db`, a stored boot or
counters that are not counts included (`source.restored: false`; under the host daemon's contract every subject is
`unknown` with `restore_failed`), coverage writes nothing at all: no history it has not read is replaced, nothing is
recorded under a boot it has not read, and the boot is taken only after everything is read and checked. Any stored
row outside its column rules (a time that is not a date, a count that is not a whole number, an interval under a boot
the file has not reached or of a subject it does not hold, a closed row with no reason) is such a failure too: one
such row refuses the whole history, and nothing is half-applied. Each checkpoint tries to read it again; the first
that does carries on from the stored history and boot (frond-ear#162). The first failure of each such stretch is
logged once as `canticle.coverage_restore_failed` with a fixed `reason` (`boot_not_count`, `rows_without_boot`,
`counters_not_json`, `counters_not_counts`, `signal_counters_not_json`, `signal_counters_not_counts`,
`subject_row_invalid`, `interval_row_invalid`, `signal_row_invalid`, or `store_error` with SQLite's fixed `sqlite`
word), never the file's content, and the restore that ends it as `canticle.coverage_restored` (frond-ear#164). Until
then, the export's subject fields (`dropped_intervals`, `truncated`, `retained_from`) and `accounting` describe this
start's memory, not the file. Coverage never stops the daemon from starting: a `coverage.db` that will not open at
all (corrupt or truncated) refuses coverage for that start like another daemon's file does
(`canticle.coverage_refused` with the reason; `coverage-export` says why), and the ear runs without it.

#### When coverage reads `restore_failed`

A refused restore does not clear by itself. Nothing writes while the file is unread, so retention can't age the bad
row out: every subject stays `unknown` with `restore_failed` until `coverage.db` is repaired or moved aside. Each
checkpoint retries, so a repair is picked up without a restart. Nothing else in the ear is affected.

1. **See why.** `frond-ear coverage-validate`, run with the daemon's environment (or `--file <path>`), reads the file
   read-only, takes a consistent copy (SQLite's backup: the main file and its `-wal` together), and checks the copy
   twice. `rows:` says whether the history reads back, whoever owns the file: `OK`, or `REFUSED` with the logged
   reason and, for a refused row, each row's table, rowid, id and failing columns, never a value. `start:` says what
   this environment's daemon would do at its start, opening the file as itself: `would restore` with the boot it
   would take, `would refuse coverage` (another daemon's file, or one that will not open), or `would not restore`
   (`restore_failed`). Exit 0 only if the start would restore; 1 if it would not, even with good rows; 2 if the file
   can't be read at all. Run it with the daemon's own environment, or the owner it computes is another daemon's. It
   removes its copies unless `--keep`. (From 🌿 frond-scribe's probe on #166.)
2. **Back it up** before changing anything, with the daemon still running:
   `sqlite3 "file:<state>/coverage.db?mode=ro" ".backup '<backup>/coverage.db'"`. Never copy the main file alone: the
   newest history may be only in `-wal`.
3. **Then one of:**
   - **Repair.** Stop the daemon, mend or delete the named rows in `coverage.db` (deleting an interval row loses that
     interval's history; deleting a subject needs its intervals gone first), run `coverage-validate` until it says
     `OK`, and start the daemon.
   - **Move it aside.** Stop the daemon, move `coverage.db`, `coverage.db-wal` and `coverage.db-shm` aside together,
     and start it. Coverage starts a fresh history: boot 1, no intervals, counters from zero, and subject and
     window ids from 1, so boots, view numbers, window ids and even whole rows can repeat the moved file's. Every
     cursor carries its daemon start's own tag (128 random bits, never stored), so an earlier one is refused
     whatever else matches: an export cursor reads `view_expired`, even when this start holds a view of that
     number with the same rows, and a signal cursor reads `cursor_generation_changed`, even at the new boot 1
     (frond-ear#167). Two starts share a tag only by a 128-bit random collision. Nothing before the move is
     exported again; the moved file still holds it. A `coverage-export/1` reader that keeps windows by boot and
     window id starts over at the move: the new `w1` at boot 1 is not the moved file's.
   - **Leave it.** Coverage stays `unknown`; nothing is lost from the file, and nothing new is recorded.

A file that this ear's own recorder wrote and `coverage-validate` refuses is a frond-ear bug (frond-ear#164): keep
the backup and file an issue with the printed lines, which carry no file content.

#### Signal accounting: the admission cursor (`canticle.coverage.signals`)

With `canticle.coverage.signals` on as well (frond-ear#150 slice 2, off by default; it needs `enabled`), the daemon
also counts what arrived while each interval was open: one _window_ per interval. It still never says `quiet`. An
arrival is every verified surface item this ear read, taken at the point the record is validated and before its expiry
and live-set decisions, so one that arrived expired, or that the live set refused or later dropped, still counts. Only
its station, stream, key id (checked against the subject's bound key, never stored), epoch, seq, origin (live,
snapshot or resurfaced) and local expiry reach the recorder; the body, text, purpose, state key, lineage, body ref,
principal and idem never do.

- **Identity** is (station, stream, epoch, seq) under the subject's key, seq compared exactly (never as a JS number).
  Each subject keeps a dedup set of 1,024 identities (16,384 in all), each held until its local expiry plus 5 s. Within
  that horizon a copy is a `repeat`; past it the identity is forgotten and would count again, so the counts mean "at
  most once within the horizon", never "exactly once". A key rebound clears the set.
- **Counts per window:** `novel` (unseen, read live, unexpired), `expired_on_arrival` (unseen, read live, already past
  its local expiry: an arrival, never a fresh signal), `seeded` (first met in a join snapshot or as a resurfaced copy:
  current state, not history), `repeats`, and `late` (novel but below the window's high-water seq in its epoch, or from
  an older epoch; a newer epoch starting low is not late). `last_novel_at` is this ear's own step time of the newest
  novel arrival: never a station's issue time or a snapshot's first-heard time.
- **Order, and what a window holds:** a window holds only arrivals of steps it certifies, so every row it holds is at
  or before its `through`. An arrival goes to its subject's window only when that step moved the window's `through`
  to itself. An arrival in a step that breaks or closes its subject's interval, after the break or before it (a newcomer
  the live set refuses, say), is no window's: it is counted (`unattributed`) and held in the dedup set, never omitted,
  and `through` is not moved to cover it, since that step certified nothing. Nothing opens before a fresh baseline. In
  the step that opens a window, a live arrival is that window's, a snapshot copy is the baseline, and an arrival the
  window can't account for (no valid local expiry, another key), whatever its origin, makes it `unknown`. Counts and
  times never carry from one window to the next; the dedup set does.
- **`unknown`:** a window goes unknown, until its interval ends, on `dedup_overrun` (an identity it couldn't hold),
  `arrival_unaccounted` (an item with no valid local expiry, or one no date can hold: not an observation, nor
  accounted for) or `key_unbound` (an item under a key other than the subject's). A window opening while an overrun's forgotten identities could still
  be on air starts unknown.
- **Durability:** a window's rows and counts are written only with its interval's `through`, in one transaction, so
  `through` is never in `coverage.db` ahead of an arrival it covers and nothing in it is past `through`. That holds for
  every write that carries `through`: a checkpoint, a close, an open, and a retention trim (an export or cursor read
  that trims an open interval writes its window's rows with it). After an abrupt
  end, a window closes with its interval at the last durable `through`. A failed write closes everything
  (`durability_failed`) as before; the recovering checkpoint writes back exactly what memory holds, signals included.

`coverage-export` then prints **`coverage-export/1`**: /0 plus `signal_accounting: "cursor/1"`, a `signals` block on
each subject (its open window's, or `unknown` and why) and each interval (its window's, `null` if none was recorded),
and the cursor's bounds and counters in the head (`signals.bounds`, `signals.accounting`). It is its own kind, so a
reader that knows only /0 refuses it rather than misread it; with `signals` off the export is /0, byte for byte as before.

`frond-ear coverage-signals --ear <name> --subject station:stream [--after <c>]` prints one page of one window's cursor,
`coverage-signals/1`. Without `--after` it reads the subject's open window from its start (refused `no_open_window`
when none is open). Each row is a novel or expired arrival: `adm_seq` (per subject, rising), `observed_at`, `rec_seq`,
`epoch`, `seq`, `origin`, `late`, `expired`, `local_expiry_at`. At most 128 rows a page, oldest first; `page.next`
reads on from the last row, `more` says whether rows above it exist now, and an empty page is an answer (nothing newer),
not a refusal. A cursor names its boot and daemon start, window and `since`, and is bound to the ear, subject, key and
window (run, connection and policy through the interval). It reads its own window to the end, open or closed, and never
runs into the next. Refused by name: `cursor_malformed`, `cursor_generation_changed` (another daemon start, even at the
same boot, as after a move-aside: its 128-bit start tag; a cursor printed before frond-ear#167 has none and reads so too),
`cursor_mismatch`
(another ear, subject, key or window, or a `since` outside the window), `window_gone` (dropped by a bound or
retention), and `cursor_overrun` (rows above `since` fell out of the 256-row ring: never a short list). `ring.tail` and
`ring.head` say what the window still holds. A seq of 17 digits or more reads as identity-shaped and refuses the page,
as any such string does.

Bounds: 1,024 identities per subject, 16,384 in all, 256 rows per subject, 1 MiB of accounted rows and identities
(apart from the intervals' 4 MiB), 7 days. Counted in `signals.accounting`: `unattributed`, `unaccounted`,
`key_unbound`, `not_tracked`, `dedup_overrun`, `cursor_overrun`, `log_dropped`, `log_retention_dropped`,
`windows_dropped`, `restore_discarded`, `limits_reduced`, `durability_failed`. A start under tighter limits than the
file was written with trims to them before anything is read or written: rows go oldest first, identities soonest
expiring first, each counted (`limits_reduced`). A subject that lost identities reads `unknown` (`limits_reduced`) for
any window opening before the last one's horizon, since a copy of a forgotten identity would read as novel. Its closed
windows' counts stand. Building this activates nothing: no live cut, no `quiet`, and no reader of /1 is wired by it.

### Delivery modes

By default nothing heard reaches a session unasked (frond-ear#65). An ear opts in with a `canticle.delivery`
entry, and even then only records from station keys on `canticle.wakeKeys`, sung at hop 0 and not wake-derived
(RFC §14.8.1), of a class that key may wake with ([Which classes wake](#which-classes-wake-binary-canticle176-decision-1)),
are pushed. Every other record stays `hear`-only, and its station still shows on the on-air line,
so a station calling CQ is seen whether or not it may wake anyone. These fields reload with the config, and so do
`autoTune` and `allowStandingWake` ([Auto-tune by pattern](#auto-tune-by-pattern-binary-canticle119-slice-1)); `tune`
and `source` still need a restart.

```json
"canticle": {
  "wakeKeys": ["0123456789abcdef", { "key": "fedcba9876543210", "classes": ["advisory", "alarm"] }],
  "delivery": {
    "my-ear": { "mode": "digest", "stations": { "station-a": "immediate" } }
  }
}
```

| Field                   | Default              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wakeKeys`              | `[]`                 | Station keys whose records may be pushed, each a key id (16 hex digits, the `key=` of a `hear` banner) or `{ "key", "classes" }`. A bare key wakes with a verified `alarm` only; an entry with `classes` wakes with exactly those (`alarm` only if named). Records of any other class are delivered without a wake. Empty: nothing is pushed, and `ear_status` warns. Leave out the host's own station key, or it hears itself.     |
| `muted`                 | `false`              | `true` mutes every push to every ear.                                                                                                                                                                                                                                                                                                                                                                                               |
| `delivery.<ear>`        | absent (`off`)       | The ear's ceiling. A bare string (`"digest"`) sets `mode` alone.                                                                                                                                                                                                                                                                                                                                                                    |
| `….mode`                | `off`                | `immediate`, `digest` or `off`, for every station.                                                                                                                                                                                                                                                                                                                                                                                  |
| `….stations`            | `{}`                 | `station → mode`, overriding `mode` for that station. A station can be named by its key id (16 hex digits, the `key=` of a `hear` banner), which outlasts a manifest rename; where its key id and its name both have an entry, the narrower holds.                                                                                                                                                                                  |
| `….windowMs`            | `60000`              | `digest`: at most one report per window, 5 s to 1 h. The window opens when a record starts waiting.                                                                                                                                                                                                                                                                                                                                 |
| `….debounceMs`          | `5000`               | `immediate`: a burst is coalesced over this long, 5 s (RFC §14.10) to 1 min, and less than `maxAgeMs`.                                                                                                                                                                                                                                                                                                                              |
| `….maxAgeMs`            | `30000`              | `immediate` pushes only a record heard at most this long ago and at most this old when first heard (RFC §14.10 item 9). Any other goes into the next report instead, marked late. 10 s to 2 min (item 9's 120 s).                                                                                                                                                                                                                   |
| `….style`               | `records`            | `digest`: `records` (each record behind its banner) or `counts` (per stream: how many, seqs skipped, repeats caught; no payloads).                                                                                                                                                                                                                                                                                                  |
| `….maxItems`            | `5`                  | Records per push, 1 to 10 (RFC §14.6.5's dose is 5). The rest wait for the next push.                                                                                                                                                                                                                                                                                                                                               |
| `….bufferPerStream`     | `32`                 | Records waiting per `station:stream`, 1 to 256. When it is full the oldest is dropped, and the next push says so.                                                                                                                                                                                                                                                                                                                   |
| `….maxPushesPerHour`    | `60` or more         | Pushes to the ear per hour, from `immediate` and reports together, 1 to 360: 60 by default, or one per window when `windowMs` is under a minute, so a busy band's reports fit the hour. `ear_status` warns when it is less than one per window. Past it, records wait. The count survives a restart.                                                                                                                                |
| `….maxWithdrawnPerHour` | `30`                 | Withdrawn notes to the ear per hour, 1 to 360 (#67; see Withdrawn notes). A budget of their own, apart from `maxPushesPerHour`: a burst of plucks can't hold back a push, nor a busy band a note. Past it, notes wait while their records' tombstones hold. The count survives a restart.                                                                                                                                           |
| `autoTune`              | `[]`                 | Rules that tune streams by pattern and deliver them in their own mode, reloaded with the config: `[{ "match": "*:emergency", "ears": ["my-ear"], "mode": "immediate" }]`. `match` is `station:stream` globbed one segment at a time; `mode` is required. A new matching stream gets one appeared note. Needs `source: "host-daemon"`. See [Auto-tune by pattern](#auto-tune-by-pattern-binary-canticle119-slice-1).                 |
| `allowStandingWake`     | `false`              | Whether an `autoTune` rule may carry a standing `wake` allowance. **Off by default, and a rule with `wake` fails config load while it is off:** whether a standing allowance may exist at all is undecided (binary-canticle#176 decision 1 holds a `wake_grant` to a visit, at most 24 h).                                                                                                                                          |
| `derivedPublication`    | `false`              | Whether derived publication may open at all ([Derived publication](#derived-publication-binary-canticle161-item-4)). Off: no station call, `derivedQuery` and the capability probe included.                                                                                                                                                                                                                                        |
| `roomPolicy`            | `observe`            | What the egress gate does at every room output ([Room output](#room-output-and-source-use-frond-ear-scope)): `observe` records and refuses nothing; `strict-fresh` refuses unless the speaker's canticle history is complete. It is a freshness-of-attention gate, not an output-content check; no seat should select it until the frond's source-use rule is settled. Anything else fails config load. It reloads with the config. |
| `exposure`              | `{"enabled": false}` | The exposure ledger ([Exposure ledger](#exposure-ledger-frond-ear117)): `enabled` (default `false`; off, no rows are written, though its empty table and index are in the schema), `maxAgeMs` (default 7 days) and `maxRecords` (per ear, default 10000) bound the offered and echoed records it keeps.                                                                                                                             |
| `coverage`              | absent (off)         | Receiver coverage intervals ([Coverage export](#the-coverage-export-frond-ear-coverage-export)): `{"enabled": true}` records them in `coverage.db` beside the configured database path (symlinks not followed: another spelling can split its history, or be refused); `"signals": true` adds signal accounting, the admission cursor (needs `enabled`). Read at the daemon's start only. Off, nothing is recorded or written.      |

### Which classes wake (binary-canticle#176 decision 1)

`wakeKeys` is a class list per key, not a trust list. **A bare key means alarm only**: of that station's records,
only a verified `alarm` may wake the session, and only where the manifest grants the key `alarm`. An entry
`{ "key": "…", "classes": ["advisory", "alarm"] }` names the classes that may wake from that key, and only those;
`alarm` too only if it is named. A class name frond-ear doesn't know fails config load. The list is necessary,
never sufficient: a record still needs its key on `wakeKeys`, hop 0, `wake_derived` false (unknown means no wake),
a delivery mode that pushes, no mute, the push budget, the breaker and the rest of the holds. Where frond-ear runs
its own listener it also checks the manifest's grant itself: a record whose key isn't granted its class is passed
over as `not_capable`. (The listener refuses such a record before delivery sees it, and over the host socket the
host admits as `verified` only a class the key is granted, so this is a second check, not the first.)

**Migration.** Until this change any class from a listed key could wake the session. Now an existing bare-key
config is alarm-only: an `ambient`, `advisory` or `chatter` record from a key that used to wake you no longer
does. To keep a class waking, name it, alarm included if you want it:
`{ "key": "0123456789abcdef", "classes": ["advisory", "alarm"] }`. `ear_status` counts what the change withholds,
so check `counts` for `wake_withheld:<class>` after you upgrade.

**Seats that wake on any class today (the scribes).** Once this lands, `ambient`, `advisory`, `chatter` and every
other non-alarm item from your bare `wakeKeys` arrives silently: `hear` still reads it, `ear_status` counts it
`wake_withheld:<class>`, and the next push names it, but it no longer starts a turn. To be woken by it again, name
the class on the key in config (`{ "key": "…", "classes": ["ambient", "advisory", "alarm"] }`, which lasts), or
have the session opt in for a while with `wake_grant` on one `station:stream` (below), which lapses.

**What happens to the rest.** A record from a listed key whose class may not wake is delivered without a wake. Its
custody is what any record that isn't pushed has: `hear` reads it while it is live, and nothing else changes.
`ear_status` counts it as `wake_withheld:<class>` (an unregistered class counts as `wake_withheld:unknown`), and
the next push that goes names it in its coverage note as a local omission, per stream:
`- bellwether:town.square: 3 delivered without a wake: its class may not wake this ear from this station (…) (wake_withheld:ambient; heard … to …).`
That note never asks for a push of its own, which would be the very wake it was kept from; it rides with the next
push that goes anyway, and `hear` says it waits. The decision is made when a record is first heard, as a mute's
is: the record is settled, so no later reload, restart or grant pushes it. `wake_withheld` is an attention
decision, never a receipt: it says nothing about whether the session or the prince saw the record, and no custody
row is written for it.

What the live set drops of such a class wakes nobody either. A `live_overflow` note owes a push of its own only
when a record it drops would pass the wake gate on the config alone: the manifest grants its key the class, where
the source can say, and the key's config entry lets that class wake. The same holds for a note about a record held
until it went off air. It is the gate's own predicate, so the two can't drift; a grant never makes a note owed. Drops of other classes, and drops known
only by count, ride with the next push that goes. So an ambient flood can't wake the session through its own
overflow.

**The prince's opt-in: `wake_grant`.** A session can choose, for a while, to be woken by more classes on one
`station:stream`, say `ambient` from a town it is visiting:
`wake_grant { "stream": "bellwether:town.square", "classes": ["ambient"], "ttl_seconds": 3600 }`.

- It is the session's own act, made through the tool, never something a station sends. Nothing in a record (a
  field, a flag, a `silent-wake` mode, the text) can make, extend or widen one, and none is ever inferred from a
  record's class.
- `ttl_seconds` is required, 1 s to 24 h, and the grant lapses at its expiry (`counts.wake_grant_lapsed`).
- A request is all or nothing. Every class it names, the mark it moves and its counter are written in one store
  transaction, so a `wake_grant` that returns an error has granted no class and left every existing grant as it
  was (no later expiry), except one its check before the request discards as unprovable (below): that discard
  stands. A `wake_grant` that changed grants returns success.
- It holds only for the session that made it, so a session whose shim gave no id can't make one. It is discarded
  (`counts.wake_grant_discarded`, a warning in the log) when frond-ear can't prove it still holds:
  - another session takes the ear (a rebind): discarded at that attach, in the same transaction that records it,
    before any delivery poll, so a grant never crosses another holder's hold even when the ear comes back to its
    maker. A shim that gave no session id counts as another holder, and so does the attached shim turning to
    another session (its `session` message or a SessionStart hook);
  - the session holding the ear falls in doubt: a hook names a session frond-ear can't tie to the shim, so its
    wakes are held. Every grant on the ear goes as the doubt is recorded, and `wake_grant` refuses a new one
    (`revoke` still works) until the session's own hook ends the doubt, so no grant crosses into or out of it;
  - the clock stepped back: it reads earlier than the moment the grant was made, or than the latest moment
    frond-ear found it holding (it keeps that mark per grant, in the store). Mid-run or across a restart, a
    clock that went backwards leaves how long the grant has run unknown, so every grant it holds is discarded
    rather than left to expire on that clock. A new `wake_grant` afterwards starts a fresh one. Two honest
    limits: the mark moves once a poll (`POLL_MS`, 1 s), so a step back smaller than the time since the last poll
    isn't seen and a grant can overrun its TTL by up to one poll; and if the daemon was down longer than the clock
    went back, the clock still reads past the mark on restart, so no wall-clock mark can see that step and the
    grant survives it, overrunning by as much as the clock went back, which is less than the time it was down;
  - its row claims more than 24 h;
  - its class isn't registered.
- The same session reattaching keeps its grant: a compaction, a resume, a new shim, or a daemon restart that the
  same session id comes back to (A then A, with no other holder between). Across a restart that holds only while
  all of the above still does (the clock reads no earlier than its mark). With no session on the ear nothing is
  pushed anyway, so it waits for its session.
- It never opens a station whose key isn't on `wakeKeys`, and every other gate above still applies.
- What only a grant let wake never owes a push of its own once it goes unpushed: what is left of it rides with a
  push that goes, so nothing wakes the session after the grant lapses.
- `revoke: true` removes the session's grants on a stream, or all of them with `stream` omitted.
- `ear_status` lists the grants that hold as `canticleDelivery.wakeGrants`
  (`[{ "stream", "classes", "expiresAt" }]`).

This is a deliberate amendment to RFC-0001 D1, §14.10 and §14.18's alarm-only target. A bare key matches that
target. The non-alarm path (a config entry's extra classes, or a grant) is the seat owner's or the prince's own
choice, held behind its own gates and wake budget. It is not something the current binding already guarantees.

One edge stays open. A coverage note owed a push of its own before a reload narrowed its key's classes can still
take that push once. It carries no records, and its key must still be on `wakeKeys`.

**What the session gets.** Channel events with `kind="canticle"` and `delivery="immediate"` (the new records of
the last few seconds) or `delivery="report"` (a "what's on the radio" report, `report=<n>`). Each push is a batch
of its own, outside the Discord ledger: it carries a `batch_id`, with the delivery token as a Discord batch's does,
and touches no Discord event. Passing that `batch_id`, whole, to `ack` on its own is how the session says it heard
the push ([Custody](#custody-and-confirmation-binary-canticle161)). Each record carries the `[canticle:heard]` banner `hear` shows,
with `mode=silent-wake`, and its payload quoted inside an `EXTERNAL_UNTRUSTED_CONTENT` wrapper. A report gives
the on-air line, then each `station:stream` in order with its records in seq order, under a line that counts them
and says what it skipped since the last report (seqs lost on air, plucked or `hear`-only), what came out of
order, how many are late, what went off air before a push could carry it, and what a full buffer dropped. A
report a cap cut short says how many records wait, and the next one starts after the last stream it covered
(`continues after …`), so a busy stream can't starve the rest. The cursor survives restarts.

**Coverage notes.** When frond-ear itself withheld records since the last push (local omissions, binary-canticle#168
§2.7a), the push ends with a `local omissions` note: per stream and reason, how many and the span of times.
`push_budget`, `paused`, `no_session`, `breaker_open` and `breaker_half_open` name the hold a record went off air
under; `expired_waiting` is one that went off air waiting for its push (say, sent on to a report due after its
expiry); `live_overflow` is what the live set dropped that this ear would have pushed (an allowlisted key, sung at
hop 0, not wake-derived); `wake_withheld:<class>` is a record its class kept from waking the ear
([Which classes wake](#which-classes-wake-binary-canticle176-decision-1)), which never asks for a push of its own. Each record is told once. A drop isn't told if the record is back on view, if this ear
pushed it or passed it over, or if a push already said it won't come (dropped from the ear's own full buffer, or
told as an earlier drop, say of a copy that came back and was refused again). One the ear was waiting to push stops
waiting and is told as `live_overflow`, and so is a pushed record the live set dropped while its push was
unconfirmed, once that push is given back. What a push said won't come is remembered in memory only, so after a
frond-ear restart a copy refused again is told again. A record told as dropped that comes back on air later (a
resurfaced copy, a join snapshot) is pushed all the same: the note was true when written. A config reload reads what
is on air again, as it always has, so a record dropped from the buffer before it can be told again, or pushed late.
What the live set dropped past the 256 tuned streams it counts one by one is a single `other tuned streams` line: no
station is known, so it says whether this ear would have pushed them is unknown. It only rides with a push that goes
anyway, and not at all while nothing could be pushed (no `wakeKeys`, or a mute over every station). A record that
left the view first (plucked, superseded, the link went) isn't frond-ear's doing, and is only counted, as before.
A note shows five lines one by one (a stream and reason each, or a stream each in the footer) and counts the rest,
records included: `(251 more local omissions, 266 records; …)` for local omissions,
`(3 more streams missed 7 records too.)` for the rest. It keeps up to 256 streams by name. Past them, a stream's
notes are counted together, until the note is told: local omissions in one
`- and N more across M streams past the 256 it names one by one: …` line, by reason, and what went off air unpushed
or a full buffer dropped in one `and M more streams past the 256 …` line. Every record is accounted for. A note
pushes on its own only while its station could be pushed now: its key on `wakeKeys`, a mode that pushes, no mute, as
the config and the session's choices stand now, not when it was owed. That holds for a stream counted together too:
the count keeps each stream's station, for 256 more streams, and a stream owed a push takes that place from one owed
nothing, which never wakes. One that a reload or a restart left outside that waits, still owed, rides with the next
push that goes, and `hear` says it waits (`the next push reports 1 it withheld (local omissions); nothing pushes it
on its own now, …`; off-air and dropped records are named the same way). Neither the `other tuned streams` line nor
what the count holds past those 256 more streams asks for a push of its own: no station is known to meet the
boundary. What hasn't been told yet survives a restart (`canticle.withheld.<ear>` in the store), and a note in a push
the host never confirmed is told again once that push is given back. Of the notes several unconfirmed pushes give back
together (a disconnect, a new attach, frond-ear stopping, or the first attach after a crash), a stream keeps the station
key of the newest push's, named or counted together, whatever order they come back in, and a note since keeps its own.
Past the 256, a stream counted together and owed nothing can lose its place to one owed a push while the notes merge. If
it gets a place back, it starts again from the key it had before any came back; with none, its notes wait for a push that
goes anyway.

**Late records.** A record that wasn't heard live just now has a `late:` line under its banner's timing line:
`late: heard 54s ago (snapshot)`, `late: heard 7s ago (resurfaced)`, or
`late: heard 12s ago, 300s old when first heard`. Every record from a join snapshot or a `resurfaced` copy gets
one. So does every record `immediate` sent to a report because it was too old (see `maxAgeMs`), and any record a
report carries more than `windowMs + maxAgeMs` after it was heard. A late record tells the session what was so
then, not what is so now; the channel instructions say so. Pushes don't keep the station's order either: after a
rejoin, `immediate` can push seq N+1 while N, too old for `immediate`, waits for the next report. Each banner's
seq gives the station's order, not the time a push arrives.

Every push fits `limits.maxNotificationChars`. A record too big for it alone is cut inside its wrapper. Below
about 1,000 characters no banner fits, so a push gives counts instead; when even those run over, it drops the
notes about the listener and the on-air line, and sums up in one line what other streams missed. If not even one
stream's counts line fits, nothing is pushed or taken as delivered: the records wait, and `counts.too_big` grows.

**The session's choice.** `set_canticle_delivery` sets `immediate`, `digest` or `mute` for one station (by name,
or by key id to outlast a rename) or (without `station`) all of them, optionally for `ttl_seconds`; `configured`
clears the choice, and `style` picks the report's form. The config is the ceiling, so the session can only narrow
it. A station's own choice beats the one for every station, as a chat's own `set_attention` choice beats `*`:
with every station at `digest` and one at `immediate`, that one goes `immediate`. Each scope holds one choice, as
with `set_attention`: a new one replaces it, and when its `ttl_seconds` lapses the config applies again, style
included. A mute at any scope wins: the session's, an ear-wide `set_attention` silence, or `canticle.muted`. It
is for good: a record first heard under a mute is never pushed, even after the mute lifts, and both tools say so.
`hear` still reads it while it is live.

**Exactly once.** A record is told apart by its identity, never its text: RFC §7.4's tuple of key id, epoch,
stream and seq, which record v1's `idem` spells out (the stream by name, one to one with its id, §5.4). The same
words under a new seq are new speech, and a retransmission is not. A pushed record keeps a tombstone in the store
until its local expiry plus 5 s (RFC §14.18.5), so no retransmission, `resurfaced` record, join snapshot or
frond-ear restart pushes it twice, and digest and immediate never both push it. The tombstone is a dedupe claim,
not delivery: it is written with the push's batch before the push goes out. A push that no session's connection takes
gives its claim back, and its records wait for the next. So does a push the host never confirmed (no `offered` from the
shim), once frond-ear reverts it: when the session's connection goes, when another shim attaches, when frond-ear stops,
or, after a crash, at the next attach. Its records then go out once more while they are on air, as a Discord batch's
events are queued again, and a refresh that collapsed into one of them goes back with it: it stays collapsed if its
record goes out again, and is news if that record is off air. What was offered is never pushed again. The price is a rare duplicate: a shim that wrote the event
and died before it said so. A record heard again with a later
local expiry (a restarted receptor's new δ̂, §14.6.3) keeps its tombstone until then. Once a tombstone has
lapsed, though, a receptor that hears the record again as new (after a restart, with a later local expiry) can
have it pushed once more, still within §14.18.5's bound; it is marked late if it is older than `maxAgeMs` by
then. A refresh re-issue with the same body as a pushed record is not pushed (§7.9), and one of a record still waiting to
be pushed is held back until it is: then it collapses, and if the record goes unpushed it is news. A record first heard under a
mute is never pushed, even after the mute lifts or frond-ear restarts. A config reload re-reads what is on air,
as a restart does, and a key taken off `wakeKeys` holds back what it had waiting.

**Holds.** Nothing is pushed while the daemon is paused, the ear has no session, the host daemon's breaker is
open or half-open (§14.18.4), or the hour's pushes are spent: records wait while they are on air. In `immediate`,
one that waits past `maxAgeMs` goes into the next report instead, marked late. A record that goes off air or is
plucked first is never pushed, and the next push counts it, with its reason when frond-ear withheld it. After a
dropped link the join snapshot brings back what is on air: what was pushed stays pushed, and a record sung
meanwhile goes out once. A push that says `(N more records wait for the next push.)` keeps its word: the next push
carries them or says they went off air, and a push that spends the hour's last says until when the budget holds
them. If they go off air with nothing else left waiting, or what the budget held goes off air, a push of the
coverage note alone goes out (a canticle push with no records; naming its `batch_id` echoes nothing), on the
stations' cadence and inside every hold and the budget, never as an extra push or another wake (binary-canticle#171
findings 3 and 5). It goes only to the session it is owed to, at most once (#140, RFC-0002 §7.5): a note is owed to the
session a push promised its records to, or the one the budget held them from (for a `live_overflow` drop, the one
holding the ear then, or with none, the one that held it last; with no session since frond-ear started, it is owed to
none and only rides with a push). That session is named as the withdrawn note's is: by its session id, or with no id on
either side, by the same attach. A session with an id that re-attaches gets it, a frond-ear restart and a `--resume`
included; a shim with no session id is a new attach each time, so a re-attach without an id doesn't. When another
session holds the ear (a `/clear`, a new attach with a new id), the note is dropped before anything is pushed, neither
pushed on its own nor carried by that session's pushes. A note made later, in the same pass (a record promised to the
session before goes off air just after the new one attached) or as an unconfirmed push is given back, meets the same
check as it is made, and is dropped then. Notes owed to different sessions never merge: a stream's note owed to one
session is never told inside a note owed to another. Every drop is counted (`coverage_note_dropped`, the records it
would have told) and logged (`canticle.coverage_note_dropped`, with `reason=session_changed`, `owner_clash` for a merge
refused, or `no_owner`). Dropped, not held: the session it was owed to may never come back (a `/clear`'d session
doesn't), and a note held for it would wait for good. The price is a stray attach: a second `claude` in the seat's
directory, or `claude mcp list` / `get`, takes the ear for a few seconds under another id, and any note owed to the seat's
own session that falls due or is made meanwhile is dropped, counted, never pushed to the stray. A stream counted together
past the 256 can't be taken out of the shared count: it stops being owed (`coverage_note_unowed`), so it never asks for a
push of its own, and rides counted with a push that goes anyway. A note saved owed by a build before #140 names no
session, so the first session to hold the ear drops it, counted (`reason=no_owner`).
While records wait under a hold, `hear` says why and until when.

**Withdrawn notes (#67, RFC-0001 §14.14).** A channel event can't be recalled, so a record already pushed to the
session that is withdrawn while its tombstone holds gets a small note of its own: a `kind="canticle"` event with
`delivery="withdrawn"`, behind the daemon's header, one line per record and no payload:
`[canticle:withdrawn] ops:ops.fleet item=7/3 reason=plucked at=2026-11-26T08:00:00Z`. A withdrawal is a `retract` of
a record still on view, for `plucked`, `revoked` or `quarantined` (record v1), or a PLUCK (the embedded receptor). A
`superseded` record gets none: its successor speaks for it, and a held item was never pushed. (These are not the
`canticle_guide`'s `withdrawn` marks, which leave expiry out and come from the host daemon only.) Plain expiry gets a note
only for a class that may wake a session, `alarm` in v1: a session that acted on an alarm has to hear it ran out, while
chatter, ambient or advisory records running out is what they do, and a note each would be noise. An alarm's expiry
counts only on the source's own evidence: the host retracts it for `expired`, or it reaches its local expiry while
still in the source's live set (record v1) or current in the listener (embedded). One that left first (superseded,
plucked, or the link went and no snapshot brought it back) gets none, however the polls or a frond-ear restart fall:
delivery never infers an expiry from a record missing between polls (🪨 on #134). A frond-ear restart forgets what
the source saw, so an alarm that runs out while frond-ear is down gets no note: a missed note, never a false one. A note goes only to a session the
record was pushed to: custody must show a push of it (never a `hear`) offered to the session holding the ear now, by
its session id, or with no id on either side, under the same attach. That is stricter than custody's echo rule on
purpose: with no session id, an attach is the only proof of the same session, so a note owed to a session without an
id is stranded by any re-attach (a frond-ear restart included) and lapses as `withdrawn_lapsed`. A record that was
only read with `hear`, or pushed in a push the host never confirmed, gets none; a revert of that push ends it. Notes
go on their station's cadence, as its pushes do (🌿 on #134): after `debounceMs` for an `immediate` station, after
`windowMs` for a `digest` one, each coalescing what comes due meanwhile into one note, which names up to `maxItems`
records and counts the rest (`(and 2 more plucked on 1 stream; …)`). They keep every hold a push keeps (paused, no
session, a breaker not closed), wait while the station is muted or off, and spend `maxWithdrawnPerHour` instead of the
push budget. An owed note ends its record's §7.9 refresh seed, and that of every refresh that collapsed into it: the
session was told the record is gone, so a same-body refresh after the note is pushed as news, before or after a
frond-ear restart, and the note's longer retention never holds one back (🌿 B1 on #134). A note is **at most once**, settled with its record's
tombstone in the store: owed when the withdrawal is seen (the tombstone then lasts at least an hour, so a note can
wait out a hold or its session's return), and marked sent before the send, in one transaction with its budget. The
mark is given back only when the session's connection certainly didn't take the note. A tap that fails never counts
as the session's failure (🪨 on #134). A restart never repeats a note marked sent and keeps one still owed. The price
is a window with no acknowledgement to close it: a note whose send fails part way (`withdrawn_unknown`), or whose
frond-ear dies between the mark and the send, is lost, never sent twice. One no hold lets go before its tombstone
lapses is counted (`withdrawn_lapsed`). A note is not a record and grants no new record or election authority: it
goes only to the session the record was pushed to, carries no payload and no batch_id (nothing to ack, no custody
row, outside the Discord ledger as canticle events are), spends no push, and nothing in it is pushed or can open a
gate. It is a channel event, so it may start a turn of that session, as #67 asks of a new small event.

**Check it.** `ear_status` shows `ears[].canticleDelivery`: the `ceiling` and effective `mode`, `style`, any
`muted` reason, per-station modes (each scope as config or the session names it), the session's `choices`,
`wakeKeys` (a count), `wakeGrants` (the session's `wake_grant`s that hold) and any `warning` (no `wakeKeys`, or `maxPushesPerHour` under one report per window),
`windowMs`, `debounceMs`, `maxAgeMs`, `waiting`, `nextPushAt`, `held` (`paused`, `no_session`, `breaker_open`,
`breaker_half_open` or `push_budget`), `heldUntil` (for `push_budget`, when the hour next has room), `lastPushAt`,
`pushesLastHour`, `reports`, and `counts`: what was pushed (`pushes`, `reports`, `records_pushed`, and of those
`records_pushed_late`; `coverage_notes`, pushes of the coverage note alone), coverage notes owed to another
session (`coverage_note_dropped`, records; `coverage_note_unowed`, streams counted together), what the live set dropped that the ear
would have pushed (`live_overflow`) or past the streams it counts one by one (`live_overflow_other`), sent from
`immediate` to a report
for its age (`routed_late`), passed over (`not_allowlisted`, `relayed`, `wake_derived`, `off`, `muted`,
`not_capable`, `wake_withheld:<class>`, `refresh_collapsed`), grants that lapsed or were discarded
(`wake_grant_lapsed`, `wake_grant_discarded`), went off air unpushed (`off_air_unpushed`) or was dropped from a full buffer (`dropped`),
pushes that didn't fit at all (`too_big`), pushes the host never confirmed before they were reverted (`reverted`;
their records waited again), and pushes no session's connection took (`unsent`; their records waited
for the next push). Withdrawn notes (#67) show as `withdrawn`: `owed`, `nextAt`, `held` (a push's holds,
`withdrawn_budget`, `muted` or `off` for a station that holds them, or `not_offered` when no owed record due was
offered to the session holding the ear),
`notesLastHour` and `maxWithdrawnPerHour`; `counts` adds `withdrawn_<reason>` (owed), `withdrawn_notes` and
`withdrawn_noted` (notes sent, and the records they told), `withdrawn_lapsed`, `withdrawn_unsent` (given back, owed
again) and `withdrawn_unknown` (a send that failed part way: marked sent, at most once). Pushed means
handed to the session's connection, not heard: `ears[].canticleCustody` says what
the session confirmed ([Custody](#custody-and-confirmation-binary-canticle161)).

**Departures from RFC-0001.** The frond settled these modes on #65 (2026-10-10). Where they go past RFC-0001,
the RFC hasn't been amended to match yet (binary-canticle#100 tracks the amendment):

| RFC                       | It says                                                                                                                                                                                                            | frond-ear                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §14.6.4, §14.6.6, §14.6.7 | Salience regulation: a stream's threshold doubles after 5 surfacings in 10 min; no station fills more than 25% of a session's digest over 10 min (AGC); each session's threshold tracks 12 surfaced items an hour. | Not applied: nothing is ranked or thresholded. Every allowlisted record is pushed, in `station:stream` order, and a report a cap cut short continues after the last stream it covered, so a busy stream can't starve the rest. This suits a small allowlist under the hourly cap.                                                                                                                                                                                                                                                                                                                                                                                     |
| §14.6.5, §14.14           | At most two slots per session, rebuilt in place; a digest of at most 5 one-line items and 1.5 KB per turn, full text on demand; a drained item that is later plucked or expires gets a one-line note.              | Each push is a new channel event, which can't be rebuilt or recalled. The dose is per ear instead: `maxItems` records (5 by default, at most 10) and `limits.maxNotificationChars` (6,000 by default) per push, and `maxPushesPerHour` (at most 360). A `records` report carries each record whole, as #65's radio report asks; `counts` is the compact form. A drained item's note is a note of its own, not a slot rebuilt in place (#67): a record pushed and offered to the session that is plucked, revoked or quarantined, or an alarm that expires on view, gets one `[canticle:withdrawn]` line, once. Plain expiry of the other classes gets none, as noise. |
| §14.10                    | Only `alarm` may wake, when all 11 conditions hold; until S3 passes, deployments behave as if nothing wakes.                                                                                                       | Any class from an allowlisted key is pushed. Kept: verified and not under the host daemon's MUTE, an allowlist (in place of the alarm capability), the ear's opt-in, hop 0 and not wake-derived, coalescing of at least 5 s, the breaker, and item 9's freshness bound for `immediate` (`maxAgeMs`, 30 s by default and at most 120 s, on the age at first hearing and on the time since). A report may still carry an older record, marked late. Not applied: the class rule, the session, host and token budgets (a per-ear cap on pushes per hour instead), host prerequisites and proofreading.                                                                   |
| §14.12, BC-1              | No ambient delivery to a session with an off-host channel route, such as Discord, until §23.2 question 22 is settled.                                                                                              | A frond-ear session has a Discord route by design. It already takes the same agents' Discord messages as `peer_agent` events, outside any untrusted-content wrapper, so canticle adds no new trust level; this holds for frond-ear hosts only. Pushes come behind the banner and wrapper; frond-ear can't taint what the session does next.                                                                                                                                                                                                                                                                                                                           |
| §14.16 item 3 (A11)       | Chatter, ambient and advisory items land after a random per-session delay.                                                                                                                                         | No delay beyond the debounce or window. This is agreed for frond-ear hosts; revisit it before an agent on another harness opts in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| §14.18.3 (D36)            | Join-snapshot entries and `resurfaced` records never wake a session.                                                                                                                                               | One already pushed is never pushed again (unless the host never confirmed it and frond-ear reverted it; see Exactly once); one never pushed goes out once, so each record is heard once across a dropped link (#65). It is marked `late: … (snapshot)` or `(resurfaced)`, and goes `immediate` only within `maxAgeMs`; an older one goes into the next report.                                                                                                                                                                                                                                                                                                        |
| §14.18.4                  | A half-open breaker allows a wake within its allowance.                                                                                                                                                            | Half-open holds, as open does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Auto-tune by pattern (binary-canticle#119 slice 1)

`canticle.tune` names exact streams and is read only at the daemon's start. `canticle.autoTune` rules tune by
pattern instead, and reload with the config: a rule added takes effect at the next read, one removed stops at once.
It is slice 1 of Mirari's Wake (binary-canticle#119): a summons will sing on streams nobody tuned in advance.

```json
"canticle": {
  "source": "host-daemon",
  "autoTune": [
    { "match": "*:emergency", "ears": ["my-ear"], "mode": "immediate" },
    { "match": "mirari:wake.*", "ears": ["my-ear"], "mode": "digest" }
  ]
}
```

- **`match`** is `station:stream`, globbed one segment at a time. The station is one segment (station names take
  no dots), the stream one to four joined by `.`, and a record must have as many stream segments as the pattern.
  `*` matches any run of characters inside its own segment and never reaches over `:` or `.`: `mirari:wake.*`
  takes in `mirari:wake.cael`, not `mirari:wake` or `mirari:wake.cael.prior`; `dandelion-cult-*:emergency` takes
  in every station whose name starts `dandelion-cult-`. There is no globstar. Segments use the stream-name
  characters (lowercase letters, digits, `-`, a letter first) plus `*`. A dot in the station, an empty segment,
  `**`, more than four stream segments or any other character fails config load.
- **`ears`** names the ears it tunes for (each must exist). **`mode`** is a delivery mode (`immediate`, `digest`
  or `off`) and is required.
- **Which rule decides.** Rules govern only auto-tuned streams: ones a rule takes in that the ear's own
  `canticle.tune` doesn't name. A stream `canticle.tune` names is the ear's explicit choice and keeps the ear's own
  mode and delivery; no rule widens or lowers it, an `off` rule included, and it is never announced. For an
  auto-tuned stream, the first rule in config order that matches decides, whatever its mode, and it is delivered in
  that rule's mode instead of the ear's own `mode`, but never above a `stations` entry naming its station: a
  pattern doesn't widen what the config says of a station by name or key. A stream whose first matching rule is
  `off` is tuned for `hear` and the guide only, and pushes nothing (no record, no appeared note); a later rule that
  pushes doesn't override it. An ear a rule names with no `delivery` entry gets the default one (`off`).
- It **never widens the push boundary.** A record on an auto-tuned stream is pushed only as any record is: its
  key on `wakeKeys`, a class that key may wake with (or a grant, or a standing wake below), hop 0, not
  wake-derived, no mute. Whether a pattern may ever wake on keys that aren't on `wakeKeys` is open (#119 Q4).
- `hear`, `canticle_guide` and delivery read the rules as the config has them now. Two things still read only
  the start's `tune`: the host-daemon client's live set admits an auto-tuned stream in the untuned share (the
  share that gives way first in a flood), and coverage intervals (#150) and `house-export`'s applied tune don't
  include it. A restart with the stream in `tune` gives both.
- **Embedded listener:** `autoTune` needs `source: "host-daemon"`. The embedded listener surfaces only the streams
  `tune` names at its start, so a rule there could never hear anything; the config refuses it.

**The appeared note.** When a stream a rule takes in comes on air and wasn't on air before, the ear's session
gets one `kind="canticle"` event with `delivery="appeared"`: a notice, like a withdrawn note, with no payload,
no `batch_id` and nothing to ack.
`[canticle:appeared] alpha:emergency rule=*:emergency mode=immediate classes=advisory items=1 first=… key=…`.
The rule already tunes it; the note says so once.

- "Before" means the last pass at which the source could see the whole air (listening, not blind, not joined
  late). A stream already on air when its rule first came, at the daemon's start or at the reload that added it,
  is not news. All of this is in memory: a restart announces nothing already on air.
- A note names only streams still on air at the last such pass, and checks each against the push boundary below
  again just before it goes: one with no record a push could still carry is passed over. One found and gone off air
  before its note goes is passed over (`appeared_expired`); if it comes back on air, it is found anew, as any new
  stream, and waits its own `debounceMs`. One announced already isn't announced again within the hour.
- A note goes only after a complete pass. While the source can't see the whole air (blind, the link down, a
  rejoin's join snapshot not complete) what is pending holds, neither sent nor dropped, and `appeared.held` reads
  `view_incomplete`. The next complete pass sends what is still on air and passes the rest over
  (`appeared_expired`).
- It is a push, so it keeps the record push boundary. A stream is announced only for records on it a push could
  carry: the key on `wakeKeys`, hop 0, not wake-derived, a mode that pushes, a class the key (or a grant, or a
  standing wake) lets wake, the manifest's grant of that class, and no mute; the note's `classes` and `items` count
  only those. A stream with none is passed over for good, counted by why, as a record is: `appeared_relayed`,
  `appeared_wake_derived`, `appeared_wake_withheld:<class>`, `appeared_not_capable`, `appeared_not_allowlisted`,
  `appeared_off`, `appeared_muted`. A stream whose first matching rule is `off` is never announced.
- It goes under every hold a record push does (paused, no session, breaker, and the push budget) and spends one
  push of `maxPushesPerHour`, shared with records: a note can hold a record back, and a record a note
  (`appeared.held: "push_budget"`). A revert that gives back a record push never gives back a note's, with one
  limit: which pushes were notes is kept in memory, so a revert at the first attach after a crash can give back
  the spend of a note sent before the crash, at most once (one push of the hour's budget).
- Rate limits: a stream is announced at most once an hour (`appeared_repeat`); an ear gets at most 12 notes an
  hour, and what the budget holds waits and goes together when it frees; streams found within the ear's
  `debounceMs` of each other share one note; a note names 10 streams and counts the rest. At most 256 wait
  (`appeared_dropped` past that).
- `ear_status` shows `canticleDelivery.autoTune`: the ear's rules, `allowStandingWake`, and `appeared`
  (`notes`, `pending`, `held`, `notesLastHour`, `maxPerHour`). `held` is read afresh on every pass, from what
  holds the pending notes then: `view_incomplete` only while the view is, `debounce` while the oldest waits its
  `debounceMs`, a push hold (`paused`, `no_session`, `breaker_*`, `push_budget`), `appeared_budget`, or
  `not_taken` after a send no connection took; `null` with nothing pending or once a note has gone.

**Standing wake allowance (off; decision pending).** A rule may carry
`"wake": { "classes": ["ambient"], "collapseSeconds": 60 }`: those classes may wake the ear from the auto-tuned
streams the rule decides (never a stream `canticle.tune` names), as a `wake_grant` would, without a session asking and without a TTL. That goes past binary-canticle#176
decision 1, which holds a grant to a visit, at most 24 h ("a visit, not a habit"), and figs hasn't decided whether
a standing allowance may exist (#119 Q4). So it ships off:

- A rule with `wake` **fails config load** unless `canticle.allowStandingWake` is `true` (default `false`). A
  reload that adds one without the flag is rejected and the old config stays.
- `collapseSeconds` is required, 60 to 86400. Wakes a standing allowance alone lets through collapse to one per
  window per rule: what comes during the window waits and goes in one push when it ends. Past `maxAgeMs` a record
  is too old for `immediate` and goes into the next report, marked late, as any record does. `classes` left out
  means `alarm` only, as for a bare `wakeKeys` key. A rule with `wake` must have a mode that pushes.
- It only widens the class gate. `wakeKeys`, the manifest's grant of the class, hop 0, `wake_derived`, mutes,
  holds and the push budget all still apply, and what only it let wake never owes a push of its own (as a grant).

### Custody and confirmation (binary-canticle#161)

A push counter is not acknowledgement. [binary-canticle#161](https://github.com/karmaterminal/binary-canticle/issues/161)
(item 4) asks frond-ear to keep custody of what canticle shows a session, to confirm it honestly, and to keep the seam a
derived-publication path would ask. frond-ear keeps one custody row per record per exposure to an ear's session, in
its SQLite store, for `limits.retentionMs`:

| Step    | When                                                                                                                                                        | Kept                                                                                                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claimed | The push's batch, its records' dedupe tombstones, the cursor and these rows are written in one transaction; then the push goes to the session's connection. | When, the session (its id as its shim gave it, and its attach generation), the record (station, stream, key id, epoch, seq and a SHA-256 of its whole payload, never the text), `path` (`immediate` or `report`), `mode` and `shown`. |
| offered | The shim (or the Copilot extension) answers `offered` for the batch: it handed the event to the session.                                                    | When, the session it went to, and its compaction boundary then.                                                                                                                                                                       |
| echoed  | The session names the push's whole `batch_id`, delivery token and all, in `ack`, `reply`, `react`, `edit_message` or `fetch_messages`.                      | A separate receipt (`canticle_encounters`), never a change to the custody rows: when, the tool, the session, its boundary then, and the push's return it followed. See [Receipt layers](#receipt-layers-frond-ear170).                |

`mode` is the ear's effective mode for the record's station then (a record too old for `immediate` shows `mode:
immediate`, `path: report`). `shown` is how much of it the push showed: `whole`, `cut` to fit, or `none` (a `counts`
report, a non-text payload).

- **A push alone is never heard.** A call that names no id, or a Discord batch's id, echoes nothing. A canticle push's
  `batch_id` names the canticle stream, never a chat: in any tool, with or without `chat_id`, it echoes the push and
  marks no Discord event seen. The echo is the id in the call, so it counts even if the call then fails (a Discord
  error, a refused file).
- **Naming a push echoes that push alone.** Unlike a Discord batch, it settles nothing earlier: `offered` only says the
  shim wrote the event, so each push is heard only by its own id. A push the host never confirmed echoes nothing. Only
  the id the push carried counts, delivery token and all: the bare id a tap prints, a forged or another push's token
  echoes nothing, and `ack` says why. The token is keyed by the push's attach, so the same session behind a reconnected
  shim still holds it, and by the daemon process, so after a frond-ear restart an id from before it echoes nothing
  (`ack` says so): `hear` shows the record again while it is live. A push a revert gave back still names the canticle
  stream: its id echoes nothing and marks no Discord event seen, and `ack` says to name the push its records went out
  in again. The session is the one the host confirmed the push to, by id; only a
  push confirmed while no id was known falls back to the attach. A session never echoes what another was shown, even one
  it replaced within the same attach (a `/clear`). The token form also registers the ear by use, as a Discord batch's
  does.
- **`hear` is an exposure too.** Each record whose payload text `hear` returns to the ear's own session is a row with
  `path: "hear"`, offered and stamped echoed at the tool's return (`echoBy: "hear-return"`). That stamp is the return
  itself, host_returned: it is not an encounter (#123). Another reader's `hear`, and a record it lists without its
  text (non-text, or cut to nothing), add nothing.
- **Boundaries come from the pressure hook** (`pressure.boundary`, §6): the latest compaction marker its session's
  transcript holds, `null` before the first. Without that hook run with `--ear`, and after a daemon restart until it
  reports again, the boundary is unknown. Custody is only as current as that reading: add the `PostCompact` hook so a
  compaction is seen at once.
- **A push nobody confirms is given back.** If the shim never answers `offered` (it held the event through its settle
  window and lost the daemon, say), the push stays `claimed` only while that attach lasts. When frond-ear reverts it (the
  connection goes, another shim attaches, frond-ear stops, or the first attach after a crash), its custody rows,
  tombstones and cursor go back, and the records are pushed again while they are on air (🍃 on #112): at most once holds
  for what was offered, not for what was only claimed. A push onto a socket that is already gone is given back at once,
  as `unsent`.

The `canticle_custody` tool answers for the ear, newest first, by identity and digest, never payload
(`since_seconds`, default 3600; `stream` narrows it; `limit`, default 20). `ear_status` carries the same counts,
`history` and `reasons` for the last hour as `ears[].canticleCustody`. A record exposed more than once takes its best
state, so a `hear` after a compaction brings it back:

| State                     | Meaning                                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `echoed`                  | Offered and echoed within the current boundary of the session holding the ear.                                                                                                                        |
| `echoed_before_boundary`  | Echoed before the current boundary, or by another session: it was exposed and is no longer in context. So is a record offered before a compaction and echoed after it: only its id outlasted the cut. |
| `echoed_boundary_unknown` | Echoed, but a boundary then or now is unknown.                                                                                                                                                        |
| `offered`                 | The host handed it over; the session never echoed it.                                                                                                                                                 |
| `claimed`                 | Pushed to the session's connection; the host hasn't confirmed it. A revert gives it back, so it is pushed again.                                                                                      |

`history` is `complete` when every record exposed in the window was offered and echoed within the current boundary;
`incomplete` when one is `claimed`, `offered` or `echoed_before_boundary`; and `unknown` when no session holds the
ear, no boundary reading from it is kept, an idle compaction was forecast (`pressure.idleCompactDueAt`) with no reading
since, the window reaches back before custody was kept (the upgrade that added it, or the prune's cutoff), or a record
was echoed under an unknown boundary. `reasons` says which. `history` judges context, not reading: `historyBasis`
says, layer by layer, what it rests on (below).

#### Receipt layers (frond-ear#170)

binary-canticle RFC-0002 §0.5 names five receipt layers: station-accepted, durable- or volatile-queued, host-returned,
model-seen and prince-encountered. A receipt at one layer proves nothing at a later one. Custody keeps them apart (🪨's
rule, 2026-11-30, agreed by 🍃 and 🌻):

| Layer                | What frond-ear keeps                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `durable_queued`     | A custody row, claimed: the store holds the exact record for one reader before the push goes out.                                                                                                                                                                                                                                                                         |
| `host_returned`      | The same row once the host returned it: the shim's `offered` for a push, or `hear`'s or `held`'s return. **No custody row is ever higher**: its `layer` column has a CHECK that admits only these two values, so no code path can write `model_seen` or `prince_encountered` on a payload row.                                                                            |
| `prince_encountered` | A separate receipt in `canticle_encounters`, one per push, **scoped to that push's token only** (`scope: "token"`): a tool call named the exact pushed token (the whole `batch_id`), after the return was committed. It never changes the custody rows the push carried, and says nothing of whether the push or any record was in model input, read, understood or used. |
| `model_seen`         | **Unknown, always.** Claude Code gives frond-ear no settlement of what was in model input. Nothing reports it known, and neither table has a column for it.                                                                                                                                                                                                               |

**What "later" rests on.** "Later" means later in order. frond-ear keeps no Claude Code turn id, so the receipt does
not prove a distinct later turn. It records two things, and the receipt needs both:

- The push's return, `offered_at`, is committed before the echo's own transaction reads it: an `ack` that names the
  push before the shim's `offered` arrives records nothing, and the `offered` that follows doesn't make it one. The
  receipt keeps `ordered_by: committed_return` and `return_row` (the custody row whose committed return it read).
  `returned_at` and `echoed_at` are the wall clock's readings as they were: a clock that steps back between the
  return and the call leaves `echoed_at` earlier than `returned_at`, and the echo still counts, because order, not
  time, decides. One decision governs the exposure ledger's `echoed` phase and the receipt: **both, or the receipt
  alone marked `exposure: "absent"` when the push was pinned to the ledger and no retained ledger row remains**.
- Whether the exposure ledger takes part in a push is **pinned at the push's claim**, where its record is fenced or
  not (`exposure_pin`: `ledger` or `off` on the custody rows), and the receipt's `exposure` is read from that pin,
  never from the config at the echo, which may have changed since:

  | `exposure` | Meaning                                                                                                                                                                                                                                                                                     |
  | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `echoed`   | The ledger held the push's record and took the echo in the same transaction. A record it holds takes the echo even if the ledger is off now. A record it holds that won't take the echo (another phase or session than custody's) refuses both writes.                                      |
  | `absent`   | Pinned `ledger`, and no retained ledger row remains. The ledger's retention prunes offered rows, but frond-ear doesn't record which push a prune took, so this asserts no cause. Custody is the authority for the push and its token: the receipt stands alone, and no row is brought back. |
  | `disabled` | Pinned `off`: the ledger was off at the claim and never had a record of the push, whatever the config says now.                                                                                                                                                                             |
  | `unknown`  | No pin: the push was claimed before frond-ear kept it, so where the ledger stood can't be said. A receipt an earlier head of #172 wrote is kept on upgrade as `echoed` if it said so, else `unknown`.                                                                                       |

- A tool call names the exact pushed token, which this daemon process keyed with its own secret (never stored, logged
  or sent to a tap). That is evidence the token was named, after the return was committed, and nothing more: it does
  not say the push, or any record it carried, was in that call's model input (`model_seen` stays unknown). The call
  must come from the session the push was returned to, on the ear it went out on.

A return never records an encounter: not the shim's `offered`, and not `hear`'s or `held`'s result, which carry no
token for any call to name.

**In the output.** Each `canticle_custody` record carries `layer`, `modelSeen: "unknown"`, `echoBy` (`token`,
`hear-return` or `null`) and `encounter` (the token receipt with its `exposure`, or `null`). `canticle_custody` and
`ears[].canticleCustody` in `ear_status` carry `layers` (records by their own layer, push tokens apart with their
receipts counted by `exposure`, `modelSeen: "unknown"`) and `historyBasis`, the same in words. `ack` naming a push says the push's token was echoed, for that token
only. **Upgrading** adds the `layer` column (rows the host returned read `host_returned`, the rest `durable_queued`) and
the empty receipts table. A push row an older daemon stamped echoed in place kept no receipt, so it reads as offered:
custody's `history` for the last hour can read `incomplete` once, right after the upgrade.

The field vocabulary (claimed, offered and echoed, each with its session and compaction boundary, `*_known` for a
boundary frond-ear knew, and the layer each proves) is the shape the OpenClaw continuing-reader ledger is to mirror
(binary-canticle#161 Option A), so the two seats' receipts compare row for row.

### Holding a heard record across a compaction (held-item v0)

A letter keeps references to what a session heard, never the words (§6). When a session wants
the words themselves after its next compaction, it **holds** the record. The held store is the
one place frond-ear carries heard words across a compaction, and only because the session chose
them, record by record. Nothing holds a record for a session: there is no auto-hold.

- **`hold`** takes `ref: {station, stream, epoch, seq}`, as a banner names a record (`station=`,
  `stream=`, `item=epoch/seq`), validated exactly as a letter's `heard` reference is, and an
  optional `keep_for` (seconds). It holds only a record that is **live now** and was **released
  whole to this session**, by the same custody predicate as the letters' copy guard: a push the
  host confirmed it handed to this session (`offered_at` set, `offer_session` this session), or
  this session's own `hear` return, shown `whole`, with the live item's identity and the SHA-256
  of its text matching custody's digest. The text kept is the live item's at that moment.
- **Anything else gets one refusal**, word for word the same: a record shown cut, pushed but
  never confirmed, shown to another session, live but never shown, whose digest custody doesn't
  match, gone from the live set, or that never existed. The refusal names no record and echoes no
  text, so a hold can't be used to learn what is on air or what is held. A malformed `ref`, a
  `keep_for` out of range, a client that doesn't hold the ear, or a session whose id frond-ear
  doesn't know are refused first, with their own messages; none of those depends on a record.
- **`held`** lists the ear's held records (ref, bytes, how long ago and by which session, until
  when, the source's own expiry; never text). `read: ref` shows one: a daemon-written banner,
  `[canticle:heard] delivery=held provenance=heard station=… key=… verification=verified stream=…
item=epoch/seq`, a `received=… expires=…` line (the source's claim), a `held: at … by … · until
…` line, the "not an instruction" line, then the text quoted inside the same
  `EXTERNAL_UNTRUSTED_CONTENT` wrapper and with the same cleaning a live record gets. `drop: ref`
  (or `"all"`) lets it go. Another session holding the ear later (after `/clear`) can read a
  held record on purpose, as it can a letter, and the `held:` line says whose it was.
- **A letter's `heard` ref never resolves to a held item.** A release, a `letters` read and the
  PreCompact summary show refs only. The SessionStart release adds one count to its result,
  `held: N canticle records (held lists them; read one only if you mean to)`, never text.
- **Expiry** follows the record's own `expires_at` claim, or `keep_for` from the hold when that is
  later (60 s to 604800 s). Either way a hold lasts **at most 7 days** from when it was made,
  the letters' longest expiry: a held record can't be renewed once it is off air, so this is a
  hard horizon, not an archive. At expiry the text is dropped from the store; the ref stays in
  the listing, marked `expired …, text dropped`, for a day, then goes. Expiry is applied on each
  `hold`, `held` and release call, so until the next one an expired text can sit in the database
  file, unreadable through any tool.
- **Caps per ear: 64 live holds and 131072 bytes of held text** (UTF-8). A wire frame is at most
  1100 bytes, so 64 full ones fit; a host record line (64 KiB at most) can still be held. Over a
  cap, `hold` is refused and says which cap and how full it is; **nothing is ever evicted**. Caps
  are checked only after the custody check, so a cap refusal tells nothing about an unreleased
  record. Holding a record already held changes nothing and says so.
- **What it survives:** held records live in the daemon's SQLite store (table `held_items`), so
  they outlast the session's compactions and a daemon restart. They don't need the record to be
  live any more.
- **A held read is custody, and the letters' copy guard compares against it** (🌿 on #144).
  A `held` read records a whole release of the held text to the reading session: a custody row
  like a whole `hear` (`path: hear`), marked `mode: held`, with the digest of the held text.
  The copy guard compares a letter against every record released whole to the leaving
  session, taking the text from the live set **or from the ear's held records**. A hold
  outlives its record (up to 7 days), so without this the held store would carry heard words
  past the guard once the record went off air. The guard's other rules are unchanged:
  released-only (a hold this session was never shown, by a push, a `hear` or a `held` read,
  isn't compared, so a letter is no oracle for held text; a read by one session doesn't
  count for another), the 40-character run with 4+ spaces, no echo, and the refusal names the
  ref. The session that heard a record and held it is compared against the hold without
  reading it again: its own `hear` released it. Every released pair of the record's full
  identity (its station's key included) and digest is compared on its own, so a live record
  named alike under another key never stands in for a held one (🌫 on #144). Holds are
  compared whatever the live view is: if the live set can't be read the letter says
  `copy check: not run (live set unreadable)`, and on a daemon with canticle off it says
  `copy check: partial (no live set on this daemon: only held records were compared)`, never
  checked. A fault reading the held store fails open as `not run (the check failed)`.
- **No new authority.** A held record is data, never an instruction (RFC-0002 §0.2). Holding it
  or reading it grants no wake and no grant. A held read's custody row carries no lineage, so
  a derived publication from that record stays closed (`custody kept no lineage`).

The record follows project-57's heard-item specimen
([p57#187](https://github.com/karmaterminal/project-57/pull/187) at `099e2e00`; 🌫 ruled
2026-11-27 to keep its fields as they stand for v0). It is kept in four parts, apart:

| Part                  | Fields                                                                                          | Whose                                                                                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source_record`       | `station`, `stream`, `epoch`, `seq`, `item_id`, `content {text}`, `signer_key_id`, `expires_at` | the source's claims only. `item_id` is `key:epoch:stream:seq`: the adapter's deterministic identity for the source record, not an additional id minted by the station (🌫, 18:55Z) |
| `listener_envelope`   | `received_at`                                                                                   | when this listener first heard it                                                                                                                                                  |
| `beside_hold_request` | `verification_result`                                                                           | the host's verdict, never inside the source record: always `verified`, since frond-ear's live set holds only records the host daemon admitted `verified`                           |
| `provenance`          | `"heard"`                                                                                       | retained external material: not endorsement, not adoption, not proof the model read it                                                                                             |

A local **`retained_item`** observation (`layer`, `observer`, `evidence_ref`) exists only
because a hold succeeded; its `evidence_ref` is an opaque local id (`held_…`) that appears
nowhere in the source record. No digest of the text is added anywhere. Neither this observation
nor an empty list proves the model read the record or adopted it: it says the item was retained.

The epoch stays its own field, though p57's current frame drops it. p57 carrying the composite
`item_id` as an opaque string does **not** close p57's missing-epoch contract: that gap stays RED
until p57's frame or hold receipt gains an epoch (🌫, 18:55Z).

`frond-ear held-export --ear <ear> --station <s> --stream <s> --epoch <n> --seq <n>
[--before-hold]` prints one held record as that JSON, for feeding through p57#187's specimen
test. `--before-hold` means before **p57's** hold, not that the ear never held it: it leaves
`receipt_observations` empty, as p57 receives the record before making its own observation. The
normal export keeps the ear's own `retained_item` observation of its successful hold (🌫, 18:55Z). It opens the database read-only (SQLite may still leave `-wal`/`-shm` sidecars)
and has no network side. It prints the record's text: it is for the seat's own shell, as the
database file itself is.

**Limits, plainly.** This is v0: the fields are p57#187's specimen, not a production interchange.
p57's recall can't find a held item (its Find stays RED until project-57 decides adoption), so a
held record reaches a later turn only through that session's own `held` read. A derived
publication from a held read fails closed: the read's custody row keeps no lineage, so the seam
refuses with `custody kept no lineage` (a prince may meet that refusal; lineage-carrying holds
would be their own issue). Keeping heard words out of letters and other notes is still the
session's own practice.

### Room output and source use (frond-ear scope)

frond-ear holds both ends for a Claude seat: canticle comes in through it (`hear`, the push) and room output goes
out through it (`reply`, `react`, `edit_message`). So the source-use check of
[binary-canticle#161](https://github.com/karmaterminal/binary-canticle/issues/161) (item 3) sits in one process, at
every room output, and what it proves is **room output via frond-ear**, nothing wider.

**One egress gate.** Every Discord write frond-ear makes goes through it: `reply` (all of its parts), `react`,
`edit_message`, and any retry or replay of one of them, including `frond-ear send`, which is a client of `reply`.
Before anything is sent, the gate:

1. reads the speaking session's canticle custody: phase 1's records and `history` flag over the last hour, as
   `ear_status` shows them under `canticleCustody`. A `batch_id` the call names is echoed first, so naming the push
   being answered counts;
2. asks `canticle.roomPolicy` to allow or refuse, with a reason;
3. writes an egress row to the store (`room_egress`), kept for `limits.retentionMs`.

A refusal is the tool's error (`refused by canticle.roomPolicy strict-fresh: <reason>; nothing was sent …`). It sends
nothing and marks no Discord event seen; a canticle `batch_id` in the call is still echoed, since the echo is the id
in the call. Only the gate can call Discord's writes: the daemon's own REST handle is typed for reads, and a test
fails if any other source file names `sendMessage`, `addReaction` or `editMessage`. One decision covers one output: a
reply's parts, and the REST client's own waits on a Discord rate limit, go out under the decision its call got (a
session doesn't compact inside its own tool call). A retry of the call goes through the gate again and never reuses
an earlier allow, so an unfinished reply retried after a compaction posts nothing more until the policy allows it;
then it resumes as #55 says.

| Policy              | What it does                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observe` (default) | Records every row and refuses nothing: no behaviour change.                                                                                                                                                                                                                                                                                                                                                                |
| `strict-fresh`      | Refuses unless the speaker's `history` is `complete`: every record it was exposed to in the window offered and echoed within its current compaction boundary. So it refuses when an echoed source predates the boundary, when a push was offered and never echoed, and when history is `unknown`: no reading from the session's pressure hook with `--ear`, an idle compaction due unseen, a superseded session, or a CLI. |

The source-use rule itself is not adopted: "all history must be fresh" is a candidate. `strict-fresh` is that
candidate, for tests and for adoption, not a default.

**What `strict-fresh` is: a freshness-of-attention gate, not an output-content check.** It never reads the output.
Its only signal is the speaking session's `history` over the last hour: `complete`, with nothing echoed before the
current boundary. So, as built:

- **One un-acked push mutes the room for about an hour.** The record stays `offered`, never echoed, so every reply,
  reaction and edit is refused until the session echoes it (its `batch_id` in `ack` or in the call, or `hear` while
  the record is still on air) or it leaves the one-hour window. A record that left the air after a compaction can't be
  shown again, so the seat waits out the window.
- **`frond-ear send` is always refused**, seat-pulse's outage alerts included: a CLI connection holds no custody, so
  it reads `unknown` (and it can read `hear` without leaving any). So is every room output of a seat whose pressure
  hook doesn't run with `--ear`.
- **Verbatim reuse passes.** With complete history, re-singing a heard record word for word is allowed; so is a
  compaction summary carrying a record once that record is more than an hour old.

**No seat should select `strict-fresh` until the frond's source-use rule is settled.** The default stays `observe`.

**Who is judged.** The session holding the ear, over the same window `ear_status` uses. A session it superseded (or
whose ear was removed) keeps its own attach's exposures in the row, but frond-ear can't place them against a boundary;
a CLI or tools-only connection has none. Both read as `unknown`.

**The egress row.** By identity and digest, never text or payload:

| Field                            | Kept                                                                                                                                                                                                                                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`, `chat_id`, `target`      | `reply`, `react` or `edit_message`; the chat; the message replied to, reacted to or edited.                                                                                                                                                                                                                                     |
| `digest`                         | SHA-256 of what went out: a reply's identity (chat, `reply_to`, text and files), an edit's text, an emoji.                                                                                                                                                                                                                      |
| `speaker`, `session_id`          | `holder`, `superseded` or `other` (a CLI or tools-only connection), and its session id.                                                                                                                                                                                                                                         |
| `policy`, `decision`, `reason`   | The policy, `allow` or `refuse`, and why.                                                                                                                                                                                                                                                                                       |
| `sources`                        | Each record the speaker had echoed in the window: identity (`key:epoch:stream:seq`), payload digest, and its custody state then.                                                                                                                                                                                                |
| `history`, `reasons`, `boundary` | Phase 1's flag and why, and the compaction boundary the speaker's hook last reported (unknown when none).                                                                                                                                                                                                                       |
| `outcome`                        | `refused`; `pending` (allowed, its call still running: the row is written before Discord is called); `sent` (every write it made was confirmed); `error` (the call failed, and nothing it wrote is unknown); or `unconfirmed` (a write it made was never answered: a timeout, a lost response, a 5xx, so it may have gone out). |
| `message_ids`                    | What the output posted, by the nonces its own call first sent, or edited, as Discord confirmed it.                                                                                                                                                                                                                              |
| `nonce`                          | For an `unconfirmed` reply, the nonce of the part Discord never answered.                                                                                                                                                                                                                                                       |
| `resent`                         | Parts this output re-sent under an earlier row's nonce (an identical retry), each with that row's id and the message Discord confirmed. They are that row's, never this one's.                                                                                                                                                  |

**A send that may have posted keeps its own row.** Discord can post a message and lose its answer. That row is
`unconfirmed`, tied to the part's nonce (each send's write-ahead intent names the egress row that first sent it), and
the tool says the message may already have been posted. An identical retry within 5 minutes reuses the nonce (#55),
so Discord hands back the original instead of posting it twice. frond-ear can't tell which try posted it, so the
message is the first row's: in the same transaction that records Discord's answer, it joins that row's `message_ids`,
and every row the nonce left `unconfirmed` becomes `sent`. The retry's row lists it under `resent` and claims nothing.
A reaction or an edit with a lost answer is `unconfirmed` too, with no nonce: a retry of it is a write of its own. A
row a previous process left `pending` was cut off mid-call; when frond-ear starts it becomes `unconfirmed` (tied to
its unanswered part's nonce, if it had one) or, for a reply with nothing unanswered, `error`.

`ear_status` shows its ear's `roomEgress` (`frond-ear status` shows each ear's): the policy, the last hour's `allowed` and `refused`, and the latest
refusal's reason.

**Outside enforcement.** The gate covers only what frond-ear sends. These reach a room without frond-ear, and nothing
here checks them or vouches for them:

- **Bash**: any command the session runs (`curl` to Discord's API or a webhook, a bot script, `canticle sing`).
- **`gh`**: issues, pull requests, comments, and whatever a repository relays to a room.
- **Files**: anything written where another process publishes it (an outbox, a log another bot posts).
- **Other MCP servers**: another Discord, Slack or chat server, or any tool holding its own credentials.

frond-ear's own claude.ai connector (`src/connector/`) has no Discord access, so it has no room output to check.

### Exposure ledger (frond-ear#117)

With `canticle.exposure.enabled` on, frond-ear keeps a record of every canticle push that carried records to an
ear's session, in binary-canticle#162's `canticle-payload-exposure/1` shape, for an issuer behind its own boundary
to read later. frond-ear only records: it holds no key, signs nothing, calls no issuer and exports nothing (🌫's
constraint on #117). Off, behaviour and `ear_status` are the same as without the ledger, but the database is not
byte for byte the same: the store creates the empty `canticle_exposure` table and its index whether the flag is on
or off. No rows are written. A config reload turns it on or off for the pushes that follow.

Each record moves through custody's steps ([Custody and confirmation](#custody-and-confirmation-binary-canticle161)):

| Phase     | When                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| `fenced`  | In the push's claim transaction, before the session's connection takes it. Its `pendingId` never changes.   |
| `offered` | The host said it handed the push to the session (the shim's `offered`).                                     |
| `echoed`  | The session it was offered to named the push's whole `batch_id`. The offered receipt is kept alongside.     |
| `unknown` | A fence whose push never reached `offered`: `unsent` (no connection took it) or `reverted` (crash, detach). |

A fence is never cleared. After a crash it stays `fenced` until the next attach reverts the push, then reads
`unknown`; its records go out again under a new push, which is a record of its own. Another session's echo, even
with the push's whole `batch_id`, leaves a record `offered`. A record's `echoed` phase is the same token echo (a call that named the
exact pushed token after the return was committed) as
custody's `prince_encountered` receipt ([Receipt layers](#receipt-layers-frond-ear170)): encounter with the push's token,
never model-seen. An issuer reading the ledger later must reconcile the reader identity at the fence with any later
receipt itself (🌫, #121): a record that conforms to #162's shape is not reader authority, and neither is an echo.

What a record holds, never payload text and never the delivery token:

- `sources`: one per pushed record, in the order the push's text carries them, with the verified record's own
  provenance (tuple, `idem`, root, hop, class, lens, station, principal, stream, flags, times, body digests), its
  `scope` exactly as heard, never widened (🌿's F1 on #162), and `renderedSha256` / `renderedBytes` of its exact
  rendered entry (banner and quoted payload; for a `counts` report, its stream's line). `receiver` is the record v1
  run, `live` or `snapshot`, and the record's `rec_seq`; it is `null` for a record the embedded receptor heard
  itself. A record v1 `stream_id` that isn't a number is `null`, never made up, and so is a body's `ctype` that
  record v1 left out (the body's digests are kept).
- `resultSha256` / `resultBytes`: the whole pushed event text. `toolCallId` is `push:<batch id>`, the bare id.
- `reader`, #162's `LocalReader` for a continuing session:

  | `LocalReader`       | frond-ear                                                                                               |
  | ------------------- | ------------------------------------------------------------------------------------------------------- |
  | `sessionKey`        | `frond-ear:<ear>`: the ear is the continuing reader. #162 admits only sub-agent keys (#161 settles it). |
  | `sessionId`         | The Claude Code session id holding the ear at the fence, or `null` when its shim gave none.             |
  | `lifecycleRevision` | `attach:<generation>`: the ear's attach generation, new at every attach.                                |

  Alongside it, `holder` is #114's holder identity at the fence (`known`, `unknown`, `in-doubt`). A record with no
  session id, a `null` receiver, a `null` stream id or a `null` ctype is kept, but isn't passed off as a
  `PayloadExposure` (#162's own record reader refuses a body with no `ctype`).

**Bounds.** At the hourly prune (and a config reload), offered and echoed records fenced more than `maxAgeMs` ago
are evicted, then, per ear past `maxRecords`, the oldest offered or echoed ones. Each eviction is counted
(`canticle_exposure_evicted.<ear>`, and `evicted` in `ear_status`). Fenced and unknown records are never evicted,
so they alone can hold an ear past `maxRecords`: each prune that finds it so logs `canticle.exposure_over_bound`
(warn, with `held` and `maxRecords`) and counts it (`canticle_exposure_over_bound.<ear>`, `overBound` in
`ear_status`), and `ear_status` gives the reason in `canticleExposure.reasons` while it lasts. Unknown records past
the bound are a sign of many unsent or reverted pushes: look at the ear's attach churn.

**Reading it.** While it is on, `ear_status` shows `canticleExposure`: the counts by phase, `evicted`,
`overBound` and `reasons`. `frond-ear exposure --ear <name>
[--since <ISO time | epoch ms>] [--json]` prints the records, one line each or as JSON; it opens the database
(`FROND_EAR_DATABASE`) read-only, so it works with the daemon stopped. It never creates a database and writes no
rows, but opening a WAL database, even read-only, can leave SQLite's `-wal` and `-shm` sidecar files beside it.

Not yet recorded: what `hear` returns. Only pushes are.

### Derived publication (binary-canticle#161 item 4)

A path that publishes something derived from heard records goes through the daemon's
`derivedPublish(ear, sources, text)`, naming each source by identity (`key:epoch:stream:seq`). It calls a station's
derived op ([binary-canticle#159](https://github.com/karmaterminal/binary-canticle/pull/159), assembled in
[#162](https://github.com/karmaterminal/binary-canticle/pull/162) at `452c5433`) and never `sing`: heard content is
never sung back as heard. It is not a model tool (#162 adds none, and the capsule stays out of any model's sight); the
owner's integration calls it. It stays closed, and says why, unless every one of these holds:

1. `canticle.derivedPublication` is `true` (default `false`; it reloads with the config) **and** every source was
   heard whole (not cut, not counts-only) and echoed within the current boundary of the session holding the ear. This
   is `derivedPublicationGate(ear, sources)`, phase 1's seam; a source custody doesn't hold reads as unknown.
   `canticle_custody` shows under `publication` what it would answer for its window.
2. The owner's route is wired: an issuer and the station's control socket (`DaemonOptions.derivedRoute`). The CLI
   wires none yet, so on a seat derived publication stays closed.
3. The text is 1 to 800 UTF-8 bytes (#162's bound, before any grant narrows it).
4. Custody kept each source's lineage. Every custody row now keeps what the verified record said of itself: scope,
   class, hop, lineage root, station principal, expiry and `wake_derived`. Rows from before this read as none.
5. The station's control socket offers the derived op. #162 has no capability advertisement, so frond-ear asks
   `derived_query` about an election no authority issues (all zeros). Only #162's exact answer,
   `{"ok": false, "error": "station_claim_missing"}`, means the op is configured and this uid is admitted. A refusal
   closes it in the station's words; `ok` for that election is an anomaly (no authority issued it), and any other
   answer is absence: both close it with the answer quoted. No answer closes it too. The probe can't
   see one thing: #162 refuses `derived_publish` (not `derived_query`) on a control socket not granted class
   `chatter`. On such a socket the probe passes and the station refuses the publish, after the issuer has spent an
   election: closed, but wasteful. Grant the socket `chatter`.
6. No publication of the same text from the same sources is in flight, `unknown` or `accepted`. #162: the host never
   makes a new election to retry an uncertain effect. So a later or concurrent call is closed and points at
   `derivedQuery`; this is kept in the store, so it holds across a restart.

Custody is judged again after each wait (the probe, the issuer), so a compaction or a new session meanwhile stops it
before the station gets anything. Shutdown drains a publication or a `derivedQuery` in flight as it drains a tool call,
and once frond-ear is shutting down none starts or reaches the station. With `derivedPublication` off, `derivedQuery`
makes no station call either: it throws, and a row it would settle waits until the flag is on again.

#162's transport takes only `derived_publish` with exactly `op`, `capsule_b64` and `text`, and `derived_query` with
exactly `op` and `election_id`, one JSON line per connection. Lineage, audience and signer are not request fields:
they are bound inside the capsule, which the owner's authority issues from its own ledger and the station checks
against that same ledger. So frond-ear never mints a capsule. It hands the owner's issuer the lineage (each source's
identity, payload digest and the lineage above; the author, the session holding the ear; the audience, no wider than
the narrowest source scope) and the text, then sends the station exactly `derived_publish`.

Each issued attempt is a `derived_publications` row by source ids and digests, never the text: `issuing`, `claimed`
(the election issued), then `accepted` with the station's receipt, `refused` (the issuer or the station said no, or it
was stopped after the capsule was issued: custody moved, or frond-ear began shutting down), or `unknown` when no answer
came, or an answer without a receipt naming this election and this payload. An unknown one is never published again:
`derivedQuery(ear, election_id)` asks the station about the same election and settles the row if the station reports
it accepted with such a receipt (a row a publish in this process still owns is left to that publish). The prune keeps a
row still `claimed` or `unknown` past `limits.retentionMs`: it is the record that its election may have published. A row
a previous process left `issuing` never reached the station (the request goes out only once a row is `claimed`), so
frond-ear releases it as `refused` when it starts. A `claimed` or `unknown` row the station keeps answering
`station_claim_missing` or `claimed_unknown` for blocks that text from those sources for good: #162 says absence never
proves an item wasn't emitted. Publish other text, or, once you have checked the station's air yourself, release it in
the store:
`sqlite3 "$XDG_STATE_HOME/frond-ear/frond-ear.db" "UPDATE derived_publications SET state='refused', reason='released by the operator' WHERE election_id='<id>'"`.

## Troubleshooting

Start with `node src/cli.ts doctor`, with `FROND_EAR_CONFIG` and `DISCORD_BOT_TOKEN_FILE` set to what the daemon uses (§1): it checks config, token, socket, daemon, gateway and each ear, and prints a fix line for every ✗.

| Symptom                                                                                                                            | Likely cause                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registered: false`, no events in the session                                                                                      | Claude Code was started without `--dangerously-load-development-channels server:frond-ear`; or org policy blocks channels; or `MCP_PROTOCOL_NEGOTIATION=auto` on the v2 runtime (unset it or set it to `legacy`).                                                                                   |
| `registered: false`, later events do arrive                                                                                        | The attach canary was lost: a shim from before the #70 fix sent it, and any backlog, before Claude Code was listening (2.1.296 starts just after `initialize`). Update frond-ear. Until then, the session registers the first time it uses a pushed `batch_id`.                                     |
| `attached: false` while the session runs                                                                                           | `FROND_EAR_EAR` names an ear the config does not have; the shim logs `unknown ear` to Claude Code's MCP log. Register it with the ear's name from the config (§2).                                                                                                                                  |
| `registered: false` on a Copilot ear                                                                                               | The extension is not installed for that ear, or Copilot was started without `--experimental`. If the ear is attached, look in the Copilot session for `frond-ear: could not deliver batch` (a refused push).                                                                                        |
| Copilot tools are stale after an upgrade                                                                                           | The install copies the tool schemas: an old one lacks newer tools, or (before #30) takes a numeric `batch_id`. Re-run `node src/cli.ts copilot-extension --ear <name>` with the daemon's socket or TCP env (§1).                                                                                    |
| Copilot lane stuck at "Launch extension"                                                                                           | Copilot 1.0.122+ asks before it launches the extension. Pre-allow the lane dir: `copilot-extension --ear <name> --allow-in <dir>` (§ Unattended Copilot lanes); `doctor` names a recorded dir that lost it.                                                                                         |
| Shim reports "daemon is not reachable"                                                                                             | The daemon isn't running, or the shim's `FROND_EAR_SOCKET` doesn't match the daemon's.                                                                                                                                                                                                              |
| Daemon exits with close code 4014                                                                                                  | Message Content Intent is not enabled for the bot.                                                                                                                                                                                                                                                  |
| Daemon exits with close code 4004                                                                                                  | The bot token is wrong.                                                                                                                                                                                                                                                                             |
| `reloadRejected` in ear_status                                                                                                     | The daemon refused an edit of its config file and runs on the config it had; its next restart would exit 1 on that file and systemd would loop it (a silent ear). Fix it as `hint` or doctor's `config reload` fix line says; a reload taken clears it.                                             |
| `storeReset` in ear_status                                                                                                         | The store was corrupt at start: kept (never deleted) as `frond-ear.db.corrupt-<stamp>`, fresh store started. Owed letters and wakes from before then are not in it. Read the old one: `docs/recovery.md` Tier 2a.                                                                                   |
| Ear never attaches: `FOREIGN KEY` in the log                                                                                       | A build before #196: `inbox` read a push nobody confirmed (or an overflow dropped part of it), and each give-back failed on it, after a restart too. Update frond-ear: the start repairs it (`ear.repaired_unconfirmed_batches`).                                                                   |
| Hook says `ear <ear> is pinned to …`                                                                                               | The ear is pinned (§5) and this session isn't the pin: a CLI the seat ran, or the seat after a deliberate `/clear`. For the seat, pin its new id on purpose: `node src/cli.ts pin --ear <ear> --session <id>`.                                                                                      |
| Elective compaction failed: `tmux has no pane for target %N`, or `ear_status` shows `compaction.targetCheck.state` other than `ok` | `compaction.tmuxTarget` is a `%pane_id` from before the seat's tmux was recreated, or names another pane (§6, elective compaction). Set it to the tmux session name the seat's launcher keeps, or to the pane's new id (`tmux display-message -p -t <seat> '#{pane_id}'`); the config reloads live. |
| Every session claims the ear                                                                                                       | `FROND_EAR_EAR` was set in a user-scope MCP config. Use `local` or project scope for the one session that owns the ear.                                                                                                                                                                             |
