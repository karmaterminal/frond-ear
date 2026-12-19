#!/usr/bin/env node
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { connectToDaemon, request, tcpTarget, tcpToken } from "./client.ts";
import {
  defaultSocketPath,
  loadConfigFile,
  readBotToken,
  readGithubToken,
  runtimeOptions,
} from "./config.ts";
import { reloadConfigFile } from "./config-reload.ts";
import {
  allowExtensionIn,
  copilotHome,
  EXTENSION_NAME,
  laneKey,
  checkLaneRecord,
  laneRecordFile,
  legacyPermissionFiles,
  recordLanes,
  retireLegacyMarkers,
  type AllowResult,
  type LaneKey,
} from "./copilot-permissions.ts";
import { watchConfigFile } from "./config-watch.ts";
import {
  canticleViews,
  createCanticleSource,
  type CanticleSource,
} from "./canticle/source.ts";
import {
  coverageOwner,
  CoverageOwnerError,
  CoverageRecorder,
  CoverageStore,
} from "./canticle/coverage.ts";
import {
  runCoverageExport,
  runCoverageSignals,
} from "./canticle/coverage-cli.ts";
import { runCoverageValidate } from "./canticle/coverage-validate.ts";
import { runExposure } from "./canticle/exposure-cli.ts";
import { runHeldExport } from "./canticle/held-cli.ts";
import { runProvExport } from "./prov-cli.ts";
import { identityShape, runHouseExport } from "./canticle/house-cli.ts";
import { Manifest } from "./canticle/manifest.ts";
import { runConnectorEcho } from "./connector/echo.ts";
import { Daemon } from "./daemon.ts";
import { databaseLockPath, lockDatabase } from "./db-lock.ts";
import { LETTER_HINT, hookInput } from "./letters.ts";
import { DiscordGateway } from "./gateway.ts";
import { watchdogOutcome } from "./watchdog.ts";
import { StructuredLogger } from "./logger.ts";
import { runDoctor, runInit } from "./onboard.ts";
import {
  DEFAULT_BANDS,
  holdReading,
  pendingTokens,
  pressureHookRequested,
  readTail,
  runPressureCommand,
} from "./pressure.ts";
import type { DaemonMessage } from "./protocol.ts";
import { EAR_PROTOCOL_VERSION, LineConnection } from "./protocol.ts";
import { HttpDiscordRest, RecordingRest } from "./rest.ts";
import { runSend } from "./send.ts";
import { runPin } from "./pin-cli.ts";
import { runStatus } from "./status-cli.ts";
import { listenTcp, listenUnix } from "./server.ts";
import { ancestorPids, ChannelShim, shimSessionId, TOOLS } from "./shim.ts";
import { toolsForTarget } from "./targets.ts";
import { EventStore } from "./store.ts";
import { timeText } from "./store-recovery.ts";
import type { DiscordMessage } from "./types.ts";

const USAGE = `frond-ear — Discord Gateway ear for long-running Claude Code sessions

usage:
  frond-ear init [--non-interactive …] write a config and a 0600 token file, then print the next steps
                                      (flags: --bot-user-id, --principal id[:label], --peer id[:label], --ear,
                                      --channel id[:mode], --mention-pattern, --no-dms, --token-file, --token-stdin,
                                      --config, --force)
  frond-ear doctor [--json]           read-only checks: config, token, socket, daemon, gateway, ears, node
                                      (reads what the daemon reads: FROND_EAR_CONFIG, DISCORD_BOT_TOKEN_FILE;
                                      or --config, --token-file; init prints the env to use)
  frond-ear daemon [--dry-run]        run the gateway daemon (config: FROND_EAR_CONFIG, default ./frond-ear.json)
  frond-ear shim                      run the Claude Code channel shim (stdio MCP; launched by Claude Code)
  frond-ear status [--ear <name>]     print daemon status as JSON; --ear: only that ear's row and the
                                      daemon-wide fields that aren't about another ear (#151); an unknown
                                      ear or argument refuses with nothing on stdout. A presentation
                                      scope, not an access boundary: no caller identity, so anyone who
                                      can reach the daemon socket can ask for any ear's view
  frond-ear pin --ear <name> (--session <id> | --clear)
                                      pin an ear to one session id (#235), held by the daemon across restarts:
                                      a hook or a shim naming another session is refused and moves nothing,
                                      so a CLI the session ran (inheriting CLAUDE_PID) can't take the ear.
                                      After a deliberate /clear, pin the new id; --clear (or --session "")
                                      lets any session take it again. Not for pull targets (codex)
  frond-ear send --chat <id> <text…>  post text as the daemon's bot, from a script (e.g. an alert); only to
                                      chats an ear serves; marks nothing seen; exit 0 once Discord confirmed it
  frond-ear copilot-extension --ear <name> [--dir <path>] [--allow-in <dir>]… [--retire-legacy <key>]…
                                      install the Copilot CLI extension for an ear
                                      (default dir $COPILOT_HOME/extensions/frond-ear; run copilot --experimental).
                                      --allow-in pre-allows its launch in a lane dir, so an unattended
                                      Copilot session doesn't stop at the consent dialog (#198): merged
                                      into $COPILOT_HOME/permissions-config.json under the key Copilot
                                      reads (a repository's root for a dir inside one); / and $HOME
                                      refused. Tool calls still ask (README). --retire-legacy <key> drops an
                                      older frond-ear's key-only ledger marker, granting nothing
  frond-ear quota [--json]            this Claude seat's subscription quota (CLAUDE_CONFIG_DIR): weekly and
                                      5-hour use, reset, level ok|burn|near|exhausted|unknown; read-only, the
                                      token goes only to api.anthropic.com. The pressure hook says the level
                                      on each change when FROND_EAR_QUOTA=claude
  frond-ear tap --ear <name>          stream the batches pushed to an ear's attached session (read-only;\n                                      wakes a session without channel push; a shim must be attached)
  frond-ear release --ear <name> [--source <s>] [--session <id>] [--hook]
                                      release an ear's letters (#88) to its attached session; for a
                                      SessionStart hook (matcher startup|compact|clear|resume): --hook reads the
                                      hook's JSON on stdin (session_id, source) and CLAUDE_PID, which ties
                                      a /clear's (or /resume's) new session to the shim (#111; only for
                                      source clear or resume, and on a pinned ear only the pin, #235),
                                      and always exits 0
  frond-ear precompact --ear <name> [--session <id>] [--hook]
                                      print the session's unsettled letters (#102) as compaction-summary
                                      instructions; for a PreCompact hook: --hook reads session_id on
                                      stdin, prints nothing on any failure and exits 0, except exit 2 when
                                      the session's hold_compaction blocks an auto compaction under
                                      FROND_EAR_HOLD_CEILING tokens (#107; unset: never blocks)
  frond-ear compact-seam --ear <name> --hook
                                      for a Stop hook (#176): tells the daemon this session's turn ended, the
                                      seam an armed request_compaction waits for (it then reads the ear's own
                                      configured tmux pane and types /compact only when it reads idle), and
                                      the seam an armed account swap (#181) stops CLAUDE_PID at, and the
                                      turn end that arms this session's after_turn_seconds wakes (#263,
                                      compaction enabled or not). Reads
                                      session_id and hook_event_name on stdin; prints nothing on stdout;
                                      always exits 0. Without --hook: --session <id> names the session
  frond-ear pressure --hook [--ear <name>] [--bands 150k,200k,300k,450k,650k]
                                      context pressure for a PostToolUse / UserPromptSubmit / Stop hook: reads
                                      the transcript's latest token usage and adds one line to the session's
                                      context on crossing into a new band; with --ear (or FROND_EAR_EAR) also
                                      reports the reading to the daemon for ear_status (best effort, ≤1 s;
                                      a PostCompact hook only reports); always exits 0
  frond-ear pressure --transcript <path>
                                      print a transcript's latest context size
  frond-ear exposure --ear <name> [--since <ISO time | epoch ms>] [--json]
                                      print an ear's canticle exposure ledger (#117; config canticle.exposure,
                                      off by default): one record per canticle push, fenced before it went out,
                                      then offered, echoed or unknown. Reads the database read-only; hashes
                                      and provenance only, never payload text; no network side
  frond-ear held-export --ear <name> --station <s> --stream <s> --epoch <n> --seq <n> [--before-hold]
                                      print one held canticle record (hold/held tools) as p57#187's
                                      heard-item.v0 JSON; --before-hold (before p57's hold, not the ear's) leaves receipt_observations empty.
                                      Reads the database read-only; prints the record's text; no network side
  frond-ear prov --ear <name> [--with-body]
                                      print the ear's letters, schedules and wakes as PROV-O JSON-LD
                                      (W3C Recommendation 2013-04-30; docs/prov.md): reasons and notes,
                                      bodies only with --with-body. Reads the database read-only; no network side
  frond-ear house-export --ear <name> [--offline]
                                      print one JSON document an ear's house card renders from (ews-concept-new
                                      frond-house §3.C.1): a reader profile from the ear's config (its tune as
                                      may_read) and a deck of stations and streams, tuned and untuned, from the
                                      manifest and the daemon's status and canticle_guide; --offline asks the
                                      daemon nothing. Names and state words only: no payload text, key, id or path
  frond-ear house-export --gap-names   print every name deck.gaps can carry, and which way each pushes (board held,
                                      walk broken, not coverage), as JSON a reader holds its own table to
  frond-ear coverage-export --ear <name> [--subject station:stream] [--cursor <c>]
                                      print one page (128 rows) of an ear's canticle receiver coverage (#150;
                                      config canticle.coverage, off by default) as coverage-export/0: intervals
                                      this ear could observe each tuned station:stream, at one captured cut T.
                                      evidence or unknown only, never quiet; times, reasons and counters only.
                                      With canticle.coverage.signals, coverage-export/1: /0 plus signal accounting
  frond-ear coverage-signals --ear <name> --subject station:stream [--after <c>]
                                      print one page (128 rows) of one window's admission cursor (#150 slice 2;
                                      canticle.coverage.signals) as coverage-signals/1: each novel or expired
                                      arrival's identity metadata, never payload; a dropped row refuses the page
  frond-ear coverage-validate [--file <coverage.db>] [--keep]
                                      would coverage.db restore at this daemon's next start? Copies it read-only
                                      (SQLite backup, -wal included) and checks the copy: rows (OK, or REFUSED with
                                      each refused row's table, rowid, id and columns, never a value) and start (as
                                      this environment's daemon: would restore, or would refuse and why) (#164).
                                      Exit 0 the start would restore, 1 it would not, 2 unreadable
  frond-ear inject --chat <id> --author <id> [--guild <id>] [--name <n>] [--bot] [--mention] <text…>
                                      push a synthetic MESSAGE_CREATE (dry-run or FROND_EAR_ALLOW_INJECT=1)
  frond-ear connector-echo [--public-url https://<host>] [--auth none|bearer|oauth] …
                                      read-only echo MCP server for a claude.ai custom connector (#53);
                                      loopback only, for Tailscale Funnel; no Discord access (docs/connector.md)

environment:
  FROND_EAR_SOCKET        daemon socket (default $XDG_RUNTIME_DIR/frond-ear/daemon.sock)
  FROND_EAR_TCP           host:port — connect/listen over TCP instead (requires FROND_EAR_TOKEN_FILE)
  FROND_EAR_TOKEN_FILE    shared secret for TCP mode
  FROND_EAR_EAR           (shim) the ear this Claude session attaches to; unset = tools only
  FROND_EAR_DATABASE      SQLite path (default $XDG_STATE_HOME/frond-ear/frond-ear.db)
  DISCORD_BOT_TOKEN_FILE  bot token file (or DISCORD_BOT_TOKEN)
`;

async function runDaemon(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { "dry-run": { type: "boolean" } },
  });
  const env = process.env;
  const runtime = runtimeOptions(env, { dryRun: values["dry-run"] === true });
  const config = loadConfigFile(runtime.configPath);
  const token = runtime.dryRun ? "" : readBotToken(env);
  // wake_on's read-only token (#111): only in the daemon, never logged or passed on.
  const githubToken = readGithubToken(env);
  const logger = new StructuredLogger(undefined, token ? [token] : []);
  // Before the first write (F1): opening the store migrates, prunes, and the daemon
  // repairs and reconciles. A second daemon must refuse here, not at the socket.
  const databaseLock = lockDatabase(runtime.databasePath);
  // The real path the lock was taken for: the store, its sidecars and the lock agree on
  // one name for the ledger.
  const databasePath = databaseLock?.database ?? runtime.databasePath;
  // #115: the store opens (and a corrupt one is set aside, and pending reset markers are
  // read) only under the lock, at the locked canonical path: the quarantine and its
  // marker sit beside the database the lock names, and no second daemon can race the
  // set-aside or record the same reset.
  const store = new EventStore(databasePath);
  if (store.reset) {
    // #115: said once here, and in ear_status for as long as the record stands.
    logger.log("warn", "store.set_aside", {
      keptAt: store.reset.keptAt,
      moved: store.reset.moved,
      // SQLite's own words or quick_check's page findings, never ledger text ("error"
      // is a key the logger redacts wholesale).
      found: store.reset.error,
    });
  }
  if (store.ignoredMarkers.length > 0) {
    // Pending reset markers not believed (malformed, or naming no moved database):
    // reported, never acted on, and they never stop a healthy store's start.
    logger.log("warn", "store.reset_markers_ignored", {
      count: store.ignoredMarkers.length,
      markers: store.ignoredMarkers,
    });
  }
  for (const reset of store.recovered) {
    // A reset an earlier start set aside but never recorded, read back from its marker.
    logger.log("warn", "store.reset_recovered", {
      keptAt: reset.keptAt,
      marker: reset.recoveredFrom,
      setAsideAt: timeText(reset.at),
      found: reset.error,
    });
  }
  const pruned = store.prune(config.limits.retentionMs);

  let gateway: DiscordGateway | undefined;
  let canticle: CanticleSource | undefined;
  if (config.canticle?.enabled && !runtime.dryRun) {
    const canticleConfig = config.canticle;
    canticle = createCanticleSource(canticleConfig, {
      manifest: () =>
        Manifest.fromJson(
          JSON.parse(readFileSync(canticleConfig.manifestPath, "utf8")),
        ),
      store,
      logger,
    });
  }
  // Receiver coverage (#150): only when the config turns it on, read at this start. Its own
  // file beside the database; the source's ordered steps are its only input.
  const coveragePath = join(dirname(runtime.databasePath), "coverage.db");
  let coverage: CoverageRecorder | undefined;
  /** Why coverage was refused at this start: its file is another daemon's, or won't open. */
  let coverageRefused: string | undefined;
  if (canticle && config.canticle?.coverage?.enabled) {
    // The file is this daemon's alone (🌿 on #152): its database and endpoint name it.
    const endpointTcp = tcpTarget(env);
    const owner = coverageOwner({
      databasePath: runtime.databasePath,
      endpoint: endpointTcp
        ? `${endpointTcp.host}:${endpointTcp.port}`
        : runtime.socketPath,
    });
    // Coverage never stops the daemon from starting (🌿's P3 on #163): a file another daemon
    // owns, or one that can't be opened (corrupt, truncated, unreadable), refuses coverage for
    // this start, says why, and the ear runs without it. A file that opens but whose history
    // can't be read is the recorder's own case: it refuses writes and says `restore_failed`.
    let coverageStore: CoverageStore | undefined;
    try {
      coverageStore = new CoverageStore(coveragePath, owner);
      coverage = new CoverageRecorder({
        store: coverageStore,
        contract: canticle.coverageContract,
        ears: Object.keys(config.ears),
        withhold: (name) => identityShape(name) !== null,
        signals: config.canticle?.coverage?.signals === true,
        logger,
      });
    } catch (error) {
      coverage = undefined;
      try {
        coverageStore?.close();
      } catch {
        // Already closed, or never opened: nothing more to release.
      }
      coverageRefused =
        error instanceof CoverageOwnerError
          ? error.message
          : // SQLite's fixed word for the result code, never its message: a message can quote
            // the file (a trigger's text, a table's name; 🌿 on #166, frond-ear#164).
            `coverage.db could not be opened (${coverageErrorWord(error)})`;
      logger.log("error", "canticle.coverage_refused", {
        reason: coverageRefused,
      });
    }
    if (coverage !== undefined) {
      canticle.setCoverageHooks(coverage);
      coverage.start();
    }
  }
  const rest = runtime.dryRun
    ? new RecordingRest(
        (channelId, limit) =>
          store.recent(channelId, limit).map(
            (event): DiscordMessage => ({
              id: event.messageId,
              channel_id: event.chatId,
              ...(event.guildId ? { guild_id: event.guildId } : {}),
              author: {
                id: event.authorId,
                username: event.authorName,
                bot: event.isBot,
              },
              content: event.content,
              timestamp: event.timestamp,
            }),
          ),
        // Dry-run exists to show what Claude would post, so print it plainly
        // (the structured logger redacts message text by design).
        (call) =>
          process.stderr.write(
            `dry-run ${call.method} → ${call.channelId}${call.replyTo ? ` (reply to ${call.replyTo})` : ""}${call.emoji ? ` ${call.emoji}` : ""}${call.files ? ` [files: ${call.files.map((file) => `${file.name} ${file.size} B`).join(", ")}]` : ""}${call.content ? `:\n${call.content}` : ""}\n`,
          ),
      )
    : new HttpDiscordRest({ token, apiBase: runtime.apiBase });
  const tcp = tcpTarget(env);
  const sharedToken = tcpToken(env);
  if (tcp && !sharedToken) {
    throw new Error("FROND_EAR_TCP requires FROND_EAR_TOKEN_FILE");
  }
  const daemon = new Daemon({
    config,
    store,
    rest,
    logger,
    attachmentsDir: runtime.attachmentsPath,
    protectedPaths: [
      runtime.configPath,
      runtime.databasePath,
      `${runtime.databasePath}-wal`,
      `${runtime.databasePath}-shm`,
      databaseLockPath(runtime.databasePath),
      ...(databasePath === runtime.databasePath
        ? []
        : [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]),
      ...(databaseLock ? [databaseLock.path] : []),
      coveragePath,
      `${coveragePath}-wal`,
      `${coveragePath}-shm`,
      ...(env.DISCORD_BOT_TOKEN_FILE ? [env.DISCORD_BOT_TOKEN_FILE] : []),
      ...(env.FROND_EAR_TOKEN_FILE ? [env.FROND_EAR_TOKEN_FILE] : []),
      ...(env.FROND_EAR_GITHUB_TOKEN_FILE
        ? [env.FROND_EAR_GITHUB_TOKEN_FILE]
        : []),
    ],
    ...(githubToken ? { githubToken } : {}),
    allowInject: runtime.allowInject,
    // Quota alerts go to the session when there is no Discord to post to (#256).
    dryRun: runtime.dryRun,
    ...(sharedToken ? { token: sharedToken } : {}),
    gatewayStatus: () =>
      gateway?.status() ?? { state: runtime.dryRun ? "dry-run" : "disabled" },
    canticleStatus: () => canticle?.status() ?? { state: "disabled" },
    ...(canticle ? canticleViews(canticle) : {}),
    ...(coverageRefused !== undefined
      ? {
          canticleCoverage: () => ({
            ok: false,
            text: `coverage was refused at the daemon's start: ${coverageRefused}`,
          }),
        }
      : {}),
    ...(coverage
      ? {
          canticleCoverage: (request: {
            ear: string;
            subject?: string;
            cursor?: string;
          }) => {
            const result = coverage!.exportPage(request);
            return result.ok
              ? { ok: true, text: JSON.stringify(result.doc) }
              : { ok: false, text: result.text };
          },
        }
      : {}),
    ...(coverage?.signals
      ? {
          canticleSignals: (request: {
            ear: string;
            subject: string;
            after?: string;
          }) => {
            const result = coverage!.signalsPage(request);
            return result.ok
              ? { ok: true, text: JSON.stringify(result.doc) }
              : { ok: false, text: result.text };
          },
        }
      : {}),
  });
  // Signal handlers go in before the socket can be seen: a SIGTERM from a
  // supervisor that saw it would otherwise meet the default disposition and
  // kill the daemon past shutdown (stale socket, store left open). A signal
  // that lands before startup ends is held until everything shutdown closes
  // exists.
  let started = false;
  let signalled = false;
  const onSignal = (): void => {
    if (started) {
      shutdown(0);
    } else {
      signalled = true;
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const server = tcp
    ? await listenTcp(daemon, tcp.host, tcp.port)
    : await listenUnix(daemon, runtime.socketPath);
  logger.log("info", "daemon.listening", {
    endpoint: tcp ? `${tcp.host}:${tcp.port}` : runtime.socketPath,
    dryRun: runtime.dryRun,
    ears: Object.keys(config.ears),
    pruned,
  });

  if (!runtime.dryRun) {
    gateway = new DiscordGateway({
      token,
      gatewayUrl: runtime.gatewayUrl,
      store,
      logger,
      onMessage: (message) => {
        daemon.ingest(message);
      },
      onReady: () => daemon.gatewayReady(),
      onResumed: (from) => daemon.gatewayResumed(from),
      onClosed: () => daemon.gatewayClosed(),
      onThread: (threadId, parentId) => daemon.recordThread(threadId, parentId),
      onChatName: (chatId, name) => daemon.recordChatName(chatId, name),
      onFatal: (code) => {
        logger.log("error", "daemon.exit_gateway_fatal", { closeCode: code });
        shutdown(1);
      },
    });
    gateway.start();
  }
  // Heard items stay in the receptor's live set. `hear` reads them, and the daemon
  // pushes them only where canticle.delivery and canticle.wakeKeys allow (frond-ear#65).
  // Delivery settings reload with the config; the rest of canticle needs a restart.
  canticle?.start();

  let reloadTimer: NodeJS.Timeout | undefined;
  const watcher = watchConfigFile(runtime.configPath, () => {
    clearTimeout(reloadTimer);
    // A refused file leaves the running config in force, and says so where the session and
    // doctor look until a reload is taken (#189).
    reloadTimer = setTimeout(
      () => reloadConfigFile(daemon, runtime.configPath, logger),
      250,
    );
  });
  const pruneTimer = setInterval(() => daemon.prune(), 60 * 60 * 1_000);
  pruneTimer.unref();

  let stopping = false;
  function shutdown(code: number): void {
    if (stopping) {
      return;
    }
    stopping = true;
    // Stop inputs first (no new Discord events, no new connections), then let
    // in-flight tool calls finish recording their side effects, and only then
    // close SQLite.
    watcher.close();
    gateway?.stop();
    canticle?.stop();
    coverage?.close();
    server.close();
    void daemon.shutdown().then(({ drained }) => {
      store.close();
      databaseLock?.release();
      logger.log("info", "daemon.stopped", { code, drained });
      process.exitCode = code;
      setTimeout(() => process.exit(code), 500).unref();
    });
  }
  started = true;
  if (signalled) {
    shutdown(0);
  }
}

function runShim(): void {
  const env = process.env;
  const shim = new ChannelShim({
    input: process.stdin,
    output: process.stdout,
    connect: connectToDaemon(env),
    ear: env.FROND_EAR_EAR || undefined,
    sessionId: shimSessionId(env),
    hostPids: ancestorPids(),
    token: tcpTarget(env) ? tcpToken(env) : undefined,
  });
  shim.start();
  process.stdin.on("end", () => process.exit(0));
}

/**
 * A SessionStart hook's knock (#88): ask the daemon to release an ear's letters.
 * Under --hook the hook's own JSON (stdin) names the session and the source,
 * every outcome is one line on stdout (which Claude Code adds to the session's
 * context), and the exit code is 0, so a down daemon never blocks a session start.
 */
async function runRelease(argv: string[]): Promise<void> {
  let values: {
    ear?: string;
    source?: string;
    session?: string;
    hook?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        source: { type: "string" },
        session: { type: "string" },
        hook: { type: "boolean" },
      },
    }));
  } catch (error) {
    // --hook always exits 0, bad arguments included; without it, 1 (never 2).
    process.stdout.write(
      `frond-ear: letters not released (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exitCode = argv.includes("--hook") ? 0 : 1;
    return;
  }
  const hook = values.hook === true;
  let source = values.source;
  let sessionId = values.session;
  let transcriptPath: string | undefined;
  if (hook && !process.stdin.isTTY) {
    try {
      // Claude Code sends session_id, Copilot CLI sessionId (#92); either names it.
      const input = hookInput(await readStdin(64 * 1024));
      sessionId ??= input.sessionId;
      source ??= input.source;
      transcriptPath = input.transcriptPath;
    } catch {
      // Unreadable stdin names no session, and the daemon releases nothing without one.
    }
  }
  const ear = values.ear ?? process.env.FROND_EAR_EAR;
  const hostPid = hook
    ? Number(process.env.CLAUDE_PID) || undefined
    : undefined;
  // No CLAUDE_PID (a Codex hook, #177 X2): the hook's own ancestors, so the daemon can find
  // the Codex process that spawned the holding shim among them. Only for a hook with a
  // transcript: Codex's background memory-consolidation session runs its SessionStart hook
  // under the same Codex process with `transcript_path: null` (🕯 on #220), and it must
  // never be taken for the holder, or the holder's letters would go to a session no one reads.
  const hookPids =
    hook && hostPid === undefined && transcriptPath !== undefined
      ? ancestorPids()
      : [];
  try {
    if (!ear) {
      throw new Error("release needs --ear <name> (or FROND_EAR_EAR)");
    }
    const result = await request(
      {
        type: "release",
        ear,
        ...(source ? { source } : {}),
        ...(sessionId ? { sessionId } : {}),
        // Claude Code gives its hooks CLAUDE_PID: the daemon ties this hook to the shim
        // that process spawned, so a /clear's new session id reaches the ear (#111).
        ...(hostPid ? { hostPid } : {}),
        ...(hookPids.length > 0 ? { hookPids } : {}),
      },
      process.env,
      5_000,
    );
    process.stdout.write(`frond-ear: ${result.text}\n`);
    if (hook && result.ok) {
      // Only when the daemon answered ok: a down daemon, or one that refused this
      // ear, can't take a letter either.
      process.stdout.write(`frond-ear: ${LETTER_HINT}\n`);
    }
    process.exitCode = result.ok || hook ? 0 : 1;
  } catch (error) {
    if (!hook) {
      throw error;
    }
    process.stdout.write(
      `frond-ear: letters not released (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exitCode = 0;
  }
}

/**
 * A PreCompact hook (#102). Claude Code uses the hook's stdout as instructions for the
 * compaction summary, so stdout carries the letters or nothing at all: an error there
 * would land in the summary. Under --hook every failure goes to stderr and the exit
 * code is 0, since exit 2 blocks the compaction. Exit 2 comes from one path only: the
 * daemon answered that this session's hold blocks this compaction (#107).
 */
async function runPrecompact(argv: string[]): Promise<void> {
  const hookRequested = argv.includes("--hook");
  let values: { ear?: string; session?: string; hook?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        session: { type: "string" },
        hook: { type: "boolean" },
      },
    }));
  } catch (error) {
    // Bad arguments must never block a compaction: exit 2 is the code that does,
    // so a PreCompact entry misconfigured without --hook exits 1, never 2.
    process.stderr.write(
      `frond-ear precompact: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = hookRequested ? 0 : 1;
    return;
  }
  const hook = values.hook === true;
  // Under --hook only the hook's own stdin names the session being compacted: a
  // --session flag could otherwise print one session's letters into another's
  // summary (#103 review).
  let sessionId = hook ? undefined : values.session;
  if (hook && values.session !== undefined) {
    process.stderr.write(
      "frond-ear precompact: --session is ignored under --hook; the hook's stdin names the session\n",
    );
  }
  let trigger: string | undefined;
  let tokens: number | undefined;
  if (hook && process.env[PRECOMPACT_CHILD] !== "1") {
    // The whole hook is bounded (#107): the work runs in a child this process can
    // kill, since a timer can't fire while its own thread is stuck in a synchronous
    // read (a FIFO, a stalled filesystem, a token file; #108 F2).
    await precompactWatchdog(argv);
    return;
  }
  if (hook && !process.stdin.isTTY) {
    try {
      const input = hookInput(await readStdin(64 * 1024, PRECOMPACT_STDIN_MS));
      sessionId = input.sessionId;
      trigger = input.trigger;
      if (input.transcriptPath) {
        try {
          // Read now, at PreCompact: the daemon's last report can predate the tool
          // result that crossed the ceiling.
          const reading = holdReading(readTail(input.transcriptPath));
          if (reading.tokens !== undefined) {
            tokens = reading.tokens + pendingTokens(reading.pendingBytes);
          }
        } catch {
          // No reading: a hold never blocks without one (#107).
        }
      }
    } catch {
      // Unreadable stdin names no session; the daemon prints nothing without one.
    }
  }
  const ceiling = holdCeiling(process.env.FROND_EAR_HOLD_CEILING);
  const ear = values.ear ?? process.env.FROND_EAR_EAR;
  try {
    if (!ear) {
      throw new Error("precompact needs --ear <name> (or FROND_EAR_EAR)");
    }
    const result = await request(
      {
        type: "precompact",
        ear,
        ...(sessionId ? { sessionId } : {}),
        ...(trigger ? { trigger } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(ceiling !== undefined ? { ceiling } : {}),
      },
      process.env,
      hook ? PRECOMPACT_DAEMON_MS : 5_000,
    );
    if (
      hook &&
      result.ok &&
      typeof result.block === "string" &&
      result.block !== ""
    ) {
      // The one blocking path (#107): the daemon answered that this session's own
      // hold blocks this auto compaction. stdout stays empty: no summary is written.
      process.stderr.write(`${oneLine(result.block, 400)}\n`);
      process.exitCode = 2;
      return;
    }
    if (result.ok && result.text !== "") {
      process.stdout.write(`${result.text}\n`);
    } else {
      process.stderr.write(
        `frond-ear precompact: ${result.ok ? "no unsettled letters to carry" : result.text}\n`,
      );
    }
    process.exitCode = result.ok || hook ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `frond-ear precompact: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = hook ? 0 : 1;
  }
}

/**
 * A Stop hook's seam (#176): this session's turn ended. Under --hook it reads the hook's
 * JSON on stdin, prints nothing on stdout (a Stop hook's stdout could be read as a
 * decision), says any problem on stderr, and always exits 0, so it can never hold a
 * turn open or block one. The daemon decides everything else.
 */
async function runCompactSeam(argv: string[]): Promise<void> {
  const hookRequested = argv.includes("--hook");
  let values: { ear?: string; session?: string; hook?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ear: { type: "string" },
        session: { type: "string" },
        hook: { type: "boolean" },
      },
    }));
  } catch (error) {
    process.stderr.write(
      `frond-ear compact-seam: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = hookRequested ? 0 : 1;
    return;
  }
  const hook = values.hook === true;
  let sessionId = hook ? undefined : values.session;
  let event = hook ? undefined : "Stop";
  if (hook && !process.stdin.isTTY) {
    try {
      const raw = await readStdin(64 * 1024, SEAM_STDIN_MS);
      sessionId = hookInput(raw).sessionId;
      const parsed = JSON.parse(raw) as { hook_event_name?: unknown };
      event =
        typeof parsed.hook_event_name === "string"
          ? parsed.hook_event_name
          : undefined;
    } catch {
      // Unreadable stdin names no session; the daemon takes no seam without one.
    }
  }
  const ear = values.ear ?? process.env.FROND_EAR_EAR;
  // Claude Code gives its hooks CLAUDE_PID: an account swap (#181) stops that process at this
  // seam, and only if the daemon finds it among the holder shim's host pids.
  const hostPid = hook
    ? Number(process.env.CLAUDE_PID) || undefined
    : undefined;
  try {
    if (!ear) {
      throw new Error("compact-seam needs --ear <name> (or FROND_EAR_EAR)");
    }
    const result = await request(
      {
        type: "compact_seam",
        ear,
        ...(sessionId ? { sessionId } : {}),
        ...(event ? { event } : {}),
        ...(hostPid ? { hostPid } : {}),
      },
      process.env,
      SEAM_DAEMON_MS,
    );
    if (!hook || !result.ok) {
      process.stderr.write(`frond-ear compact-seam: ${result.text}\n`);
    }
    process.exitCode = result.ok || hook ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `frond-ear compact-seam: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = hook ? 0 : 1;
  }
  if (hook) {
    // Our own stdin may never end; nothing else is left to wait for.
    process.stdin.destroy();
  }
}
const SEAM_STDIN_MS = 1_000;
const SEAM_DAEMON_MS = 2_000;

/** The PreCompact hook's whole run, its stdin read and its daemon ask (#107). */
const PRECOMPACT_DEADLINE_MS = 4_000;
const PRECOMPACT_CHILD = "FROND_EAR_PRECOMPACT_CHILD";
/** Letters stay under 9,500 characters; anything past this is not ours to print. */
const PRECOMPACT_MAX_OUTPUT = 64 * 1024;

/**
 * Runs `precompact --hook` in a child with the same arguments and stdin, and kills it
 * at the deadline (#108 F2). Only a child that exits by itself is believed: exit 2
 * passes through with its stderr and an empty stdout, exit 0 with its stdout (the
 * letters). Killed, crashed, oversized or anything else: nothing on stdout, exit 0,
 * and the compaction goes ahead.
 */
function precompactWatchdog(argv: string[]): Promise<void> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let overflow = false;
    let settled = false;
    // Set once the worker exists: drops the signal and exit handlers below.
    let release = () => {};
    const finish = (code: number, stdout: string, stderr: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      release();
      if (stdout !== "") {
        process.stdout.write(stdout);
      }
      if (stderr !== "") {
        process.stderr.write(stderr);
      }
      process.exitCode = code;
      // Our own stdin may never end; nothing else is left to wait for.
      process.stdin.destroy();
      resolve();
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [...process.execArgv, process.argv[1] ?? "", "precompact", ...argv],
        {
          env: {
            ...process.env,
            [PRECOMPACT_CHILD]: "1",
            NODE_NO_WARNINGS: "1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch (error) {
      finish(
        0,
        "",
        `frond-ear precompact: ${error instanceof Error ? error.message : String(error)}; the compaction goes ahead\n`,
      );
      return;
    }
    // The worker is ours: if this process is told to stop (Claude Code cancelling
    // the hook, a hook timeout, ^C) or exits any other way, the worker goes with it,
    // even while it is stuck in a read no timer of its own could interrupt (#108 F6).
    const killWorker = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    };
    const onSignal = (signal: NodeJS.Signals) => {
      killWorker();
      process.stderr.write(
        `frond-ear precompact: ${signal}; the worker was stopped and the compaction goes ahead\n`,
      );
      process.exit(0);
    };
    const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
    for (const signal of signals) {
      process.on(signal, onSignal);
    }
    process.on("exit", killWorker);
    release = () => {
      for (const signal of signals) {
        process.off(signal, onSignal);
      }
      process.off("exit", killWorker);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(
        0,
        "",
        `frond-ear precompact: deadline (${PRECOMPACT_DEADLINE_MS} ms) passed; the compaction goes ahead\n`,
      );
    }, PRECOMPACT_DEADLINE_MS);
    const take = (chunk: Buffer, into: "out" | "err") => {
      if (into === "out") {
        out += chunk.toString();
      } else {
        err += chunk.toString();
      }
      if (out.length + err.length > PRECOMPACT_MAX_OUTPUT && !overflow) {
        overflow = true;
        child.kill("SIGKILL");
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => take(chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => take(chunk, "err"));
    child.stdin?.on("error", () => {
      // The child stopped reading (it timed out or exited): nothing to do.
    });
    if (!process.stdin.isTTY && child.stdin) {
      process.stdin.pipe(child.stdin);
    } else {
      child.stdin?.end();
    }
    child.on("error", (error) =>
      finish(
        0,
        "",
        `frond-ear precompact: ${error.message}; the compaction goes ahead\n`,
      ),
    );
    child.on("close", (code, signal) => {
      const outcome = watchdogOutcome({ code, signal, overflow, out, err });
      finish(outcome.code, outcome.stdout, outcome.stderr);
    });
  });
}
const PRECOMPACT_STDIN_MS = 1_000;
const PRECOMPACT_DAEMON_MS = 2_500;

/**
 * The seat's hold ceiling (#107) from FROND_EAR_HOLD_CEILING: a whole number of
 * tokens, about 60% of the model's window. Unset or unusable: undefined, and then a
 * hold never blocks.
 */
function holdCeiling(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,8}$/u.test(value.trim())) {
    return undefined;
  }
  const number = Number(value.trim());
  return number > 0 ? number : undefined;
}

/** One line, no control characters, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function readStdin(maxBytes: number, timeoutMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (timeoutMs !== undefined) {
      setTimeout(() => {
        reject(new Error("stdin did not end in time"));
        process.stdin.destroy();
      }, timeoutMs).unref();
    }
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > maxBytes) {
        reject(new Error("stdin too large"));
        process.stdin.destroy();
      }
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function runInject(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      chat: { type: "string" },
      author: { type: "string" },
      guild: { type: "string" },
      name: { type: "string" },
      bot: { type: "boolean" },
      mention: { type: "boolean" },
      "bot-user": { type: "string" },
    },
  });
  if (!values.chat || !values.author || positionals.length === 0) {
    throw new Error("inject needs --chat, --author and message text");
  }
  let content = positionals.join(" ");
  const mentions: Array<{ id: string }> = [];
  if (values.mention) {
    const botUser = values["bot-user"] ?? process.env.FROND_EAR_BOT_USER_ID;
    if (!botUser) {
      throw new Error(
        "--mention needs --bot-user <id> (or FROND_EAR_BOT_USER_ID)",
      );
    }
    mentions.push({ id: botUser });
    content = `<@${botUser}> ${content}`;
  }
  const now = Date.now();
  const message: DiscordMessage = {
    id: String(
      (BigInt(now - 1_420_070_400_000) << 22n) |
        BigInt(Math.floor(Math.random() * 4_096)),
    ),
    channel_id: values.chat,
    ...(values.guild ? { guild_id: values.guild } : {}),
    author: {
      id: values.author,
      username: values.name ?? `user-${values.author}`,
      ...(values.bot ? { bot: true } : {}),
    },
    content,
    timestamp: new Date(now).toISOString(),
    mentions,
  };
  const result = await request({ type: "inject", message });
  process.stdout.write(`${result.text}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

/**
 * Stream an ear's pushed batches to stdout as they are sent to the attached session.
 * Read-only: a tap never attaches, confirms or marks anything. Reconnects with backoff
 * across daemon restarts and says so, so a watcher is never silently dead.
 */
function runTap(argv: string[]): void {
  const index = argv.indexOf("--ear");
  const ear = index >= 0 ? argv[index + 1] : process.env.FROND_EAR_EAR;
  if (!ear) {
    process.stderr.write("frond-ear tap: --ear <name> is required\n");
    process.exitCode = 2;
    return;
  }
  const env = process.env;
  // stdout is the watcher's wake signal: only batches and state changes worth waking for go
  // there. Retry chatter goes to stderr.
  const MAX_UNWELCOMED = 10;
  let delay = 1_000;
  let unwelcomed = 0;
  let lost = false;
  const connect = (): void => {
    const socket = connectToDaemon(env)();
    let welcomed = false;
    const connection = new LineConnection(
      socket,
      (raw) => {
        const message = raw as DaemonMessage;
        if (message.type === "welcome") {
          if (message.error) {
            process.stdout.write(`[frond-ear] tap refused: ${message.error}\n`);
            process.exit(2);
          }
          welcomed = true;
          unwelcomed = 0;
          delay = 1_000;
          if (lost) {
            lost = false;
            process.stdout.write(`[frond-ear] tap reconnected to ear=${ear}\n`);
          }
          return;
        }
        if (message.type === "event" && message.batchId !== null) {
          // A canticle push is a batch too (binary-canticle#161), with no chat.
          const where =
            message.meta.chat_id !== undefined
              ? `chat_id=${message.meta.chat_id}`
              : `kind=${message.meta.kind ?? "?"}`;
          process.stdout.write(
            `[frond-ear] ear=${ear} batch_id=${message.batchId} ${where}\n${message.content}\n`,
          );
        }
      },
      () => {
        if (!welcomed) {
          unwelcomed += 1;
          if (unwelcomed >= MAX_UNWELCOMED) {
            process.stdout.write(
              `[frond-ear] tap giving up: the daemon closed ${MAX_UNWELCOMED} connections without a welcome (down, or a bad token)\n`,
            );
            process.exit(1);
          }
        } else if (!lost) {
          lost = true;
          process.stdout.write(
            `[frond-ear] tap lost the daemon; reconnecting\n`,
          );
        }
        process.stderr.write(`frond-ear tap: retrying in ${delay / 1_000}s\n`);
        setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30_000);
      },
    );
    socket.once("connect", () => {
      const token = tcpTarget(env) ? tcpToken(env) : undefined;
      connection.send({
        type: "hello",
        role: "tap",
        protocol: EAR_PROTOCOL_VERSION,
        ear,
        ...(token ? { token } : {}),
      });
    });
    socket.on("error", () => undefined);
  };
  connect();
}

/**
 * Installs the Copilot CLI extension (copilot-extension/) for one ear: the two .mjs files
 * plus a config.json carrying the daemon address and the shim's own TOOLS, so the Claude
 * and Copilot targets expose the same tools from one definition.
 */
function runCopilotExtension(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      ear: { type: "string" },
      dir: { type: "string" },
      "allow-in": { type: "string", multiple: true },
      "retire-legacy": { type: "string", multiple: true },
    },
  });
  const env = process.env;
  const ear = values.ear ?? env.FROND_EAR_EAR;
  if (!ear) {
    process.stderr.write(
      "frond-ear copilot-extension: --ear <name> is required\n",
    );
    process.exitCode = 2;
    return;
  }
  const home = copilotHome(env);
  const dir = values.dir ?? join(home, "extensions", "frond-ear");
  // --retire-legacy (🕯 on #202 at bff1cfd): drop named legacy key markers from this ear's
  // ledger, exactly as recorded, granting nothing and touching no other entry. Alone, it is
  // the whole command: nothing is installed, and it is refused alongside --allow-in.
  const retire = values["retire-legacy"] ?? [];
  if (retire.length > 0 && (values["allow-in"] ?? []).length > 0) {
    // Refused together (🕯 on #202 at 9c8d38de): retiring first would drop a fail-closed
    // marker even when the --allow-in after it refuses or fails. Re-register, then retire.
    process.stderr.write(
      "frond-ear copilot-extension: --retire-legacy runs alone: re-register with --allow-in first, then retire the marker in a separate run; nothing written\n",
    );
    process.exitCode = 2;
    return;
  }
  if (retire.length > 0) {
    try {
      for (const key of retireLegacyMarkers(home, ear, retire)) {
        process.stdout.write(
          `retired legacy marker ${key} for ear "${ear}" (no grant written or removed)\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `frond-ear copilot-extension: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
      return;
    }
    return;
  }
  // --allow-in (#198, #202): pre-allow the extension's launch for each lane dir under the key
  // Copilot reads for it. Everything that can refuse it (a non-directory, / or $HOME, a
  // legacy file a write would orphan, Copilot holding its lock, a file it can't merge into)
  // is checked before anything is installed; the grant itself is written last, only once the
  // extension and its config are in place, so a failed install leaves no grant (🕯 on #202).
  let allowed: AllowResult | undefined;
  let lanes: LaneKey[] = [];
  try {
    lanes = (values["allow-in"] ?? []).map((lane) => laneKey(lane));
    if (lanes.length > 0) {
      const legacy = legacyPermissionFiles(home, env);
      if (legacy.length > 0) {
        throw new Error(
          `${legacy.join(", ")}: a legacy Copilot permissions file a new ${join(home, "permissions-config.json")} would orphan (Copilot skips migrating it once that exists); start Copilot once so it migrates it, or move its approvals into permissions-config.json yourself, then run this again; nothing written`,
        );
      }
      allowExtensionIn(
        home,
        lanes.map((lane) => lane.key),
        { dryRun: true },
      );
      // A ledger this can't read whole is refused here, before anything is written: read
      // as empty, it would be overwritten with this ear alone (🕯 on #202).
      checkLaneRecord(home);
    }
  } catch (error) {
    process.stderr.write(
      `frond-ear copilot-extension: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const configFile = join(dir, "config.json");
  try {
    const source = join(import.meta.dirname, "..", "copilot-extension");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const file of ["core.mjs", "extension.mjs"]) {
      copyFileSync(join(source, file), join(dir, file));
    }
    const tcp = tcpTarget(env);
    const config = {
      ear,
      tools: toolsForTarget("copilot-extension", TOOLS),
      // The Claude hook's own default bands, so both targets band a reading alike (#177 C3).
      pressureBands: DEFAULT_BANDS,
      ...(tcp
        ? {
            tcp,
            ...(env.FROND_EAR_TOKEN_FILE
              ? { tokenFile: env.FROND_EAR_TOKEN_FILE }
              : {}),
          }
        : { socket: defaultSocketPath(env) }),
    };
    writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
    });
    // `mode` applies only when the file is created; a reinstall over an older, looser
    // config.json would keep its mode, so tighten it explicitly.
    chmodSync(configFile, 0o600);
  } catch (error) {
    process.stderr.write(
      `frond-ear copilot-extension: install in ${dir} failed (${error instanceof Error ? error.message : String(error)})${lanes.length > 0 ? "; no launch allow written" : ""}\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (lanes.length > 0) {
    // Recorded before the grant, so a grant is never on disk without a record (🕯 on #202):
    // a grant that then fails leaves a recorded lane doctor reports as not in place, which
    // fails closed. Recorded in the Copilot home, whatever --dir the extension went to.
    let recorded = false;
    try {
      recordLanes(
        home,
        ear,
        lanes.map((lane) => ({ lane: lane.real, key: lane.key })),
      );
      recorded = true;
      allowed = allowExtensionIn(
        home,
        lanes.map((lane) => lane.key),
      );
    } catch (error) {
      process.stderr.write(
        `frond-ear copilot-extension: the extension is installed in ${dir}, but the launch allow was not written${recorded ? ` (its lanes are recorded in ${laneRecordFile(home)}, so doctor reports them as not in place)` : ""}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
      return;
    }
  }
  process.stdout.write(
    `installed frond-ear Copilot extension for ear "${ear}" in ${dir}\n` +
      `set ears.${ear}.target to "copilot-extension" in the daemon config, then start: copilot --experimental\n`,
  );
  if (allowed) {
    for (const lane of lanes) {
      if (lane.why) {
        process.stdout.write(`${lane.dir}: ${lane.why}, ${lane.key}\n`);
      }
    }
    for (const key of allowed.added) {
      process.stdout.write(`allowed ${EXTENSION_NAME} to launch in ${key}\n`);
    }
    for (const key of allowed.already) {
      process.stdout.write(
        `already allowed ${EXTENSION_NAME} to launch in ${key}\n`,
      );
    }
    process.stdout.write(
      `read back from ${allowed.file}:\n${JSON.stringify(allowed.readBack, null, 2)}\n` +
        "tool calls still ask for approval: see the README's Copilot section for unattended lanes\n",
    );
  }
}

/** What a coverage open failure may say: SQLite's fixed word, or the error's kind. Never its text. */
function coverageErrorWord(error: unknown): string {
  const errstr = (error as { errstr?: unknown } | null)?.errstr;
  if (typeof errstr === "string") return `sqlite: ${errstr}`;
  return error instanceof Error ? error.name : "error";
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "init":
      process.exitCode = await runInit(rest, {
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "doctor":
      process.exitCode = await runDoctor(rest, {
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "daemon":
      await runDaemon(rest);
      return;
    case "shim":
      runShim();
      return;
    case "status":
      process.exitCode = await runStatus(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "pin":
      process.exitCode = await runPin(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "send":
      process.exitCode = await runSend(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "inject":
      await runInject(rest);
      return;
    case "release":
      await runRelease(rest);
      return;
    case "precompact":
      await runPrecompact(rest);
      return;
    case "compact-seam":
      await runCompactSeam(rest);
      return;
    case "pressure":
      process.exitCode = await runPressureCommand(rest, {
        // Only the hook reads stdin. A hand run from a shell whose stdin is a
        // pipe or socket that never ends (an agent's tool shell) would wait on it
        // forever. PostToolUse's JSON carries the whole tool response, so the cap
        // is wide; past it the gauge just stays quiet.
        stdin:
          pressureHookRequested(rest) && !process.stdin.isTTY
            ? await readStdin(32 * 1024 * 1024).catch(() => "")
            : "",
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "quota": {
      // A person's check: always a fresh read; the hook's announced level is left alone.
      const { readQuota, quotaSummary } = await import("./quota.ts");
      const now = Date.now();
      const reading = await readQuota(process.env, now);
      process.stdout.write(
        rest.includes("--json")
          ? `${JSON.stringify(reading)}\n`
          : `${[quotaSummary(reading, now), `level ${reading.level}`, reading.problem].filter(Boolean).join("; ")}\n`,
      );
      process.exitCode = reading.level === "unknown" ? 1 : 0;
      return;
    }
    case "tap":
      runTap(rest);
      return;
    case "copilot-extension":
      runCopilotExtension(rest);
      return;
    case "exposure":
      process.exitCode = await runExposure(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "held-export":
      process.exitCode = await runHeldExport(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "prov":
      process.exitCode = await runProvExport(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "coverage-export":
      process.exitCode = await runCoverageExport(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "coverage-signals":
      process.exitCode = await runCoverageSignals(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "coverage-validate":
      process.exitCode = await runCoverageValidate(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "house-export":
      process.exitCode = await runHouseExport(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
      });
      return;
    case "connector-echo":
      process.exitCode = await runConnectorEcho(rest, {
        stdout: process.stdout,
        stderr: process.stderr,
      });
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      return;
    default:
      process.stderr.write(`unknown command ${command}\n\n${USAGE}`);
      // 1, never 2: frond-ear runs inside Claude Code hooks, where exit 2 blocks
      // (refuses a prompt, blocks a compaction); a typo'd subcommand must not.
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `frond-ear: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
