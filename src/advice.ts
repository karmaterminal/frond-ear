// What frond-ear tells a person to run for an ear's session, per target. `doctor` prints
// it as fix lines, and the daemon appends it to the tool results of a session that has
// not confirmed delivery (#39), so the two give the same fix for the same ear.
import { join } from "node:path";

/** This checkout's CLI, as the printed commands spell it. */
export const CLI = join(import.meta.dirname, "cli.ts");
export const LAUNCH_FLAG =
  "--dangerously-load-development-channels server:frond-ear";
/**
 * Since #30 either of these confirms delivery: the canary ack, or a tool call that
 * passes a pushed batch_id in its token form (N-<token>). `status` does not say which.
 */
export const DELIVERY_PROOF =
  "ack the attach canary's nonce, or act on a pushed batch_id exactly as the <channel> element shows it (N-<token>)";

export function shellWord(value: string): string {
  return /^[\w./:@=+-]+$/u.test(value)
    ? value
    : `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** What the advice reads from an ear: doctor has it from `status`, the daemon live. */
export interface AdviceEar {
  name: string;
  /** Absent from the `status` of a daemon older than #36, which only had claude-channel. */
  target?: string | undefined;
  sessionId?: string | null | undefined;
}

/**
 * Per-target advice for an ear's session. The daemon treats both targets alike; only
 * the session side differs (#36).
 */
export interface TargetAdvice {
  /** How to attach a session to this ear. */
  attach: string;
  /** What to check when no `<channel>` events reach the session at all. */
  deaf: string;
}

/**
 * The env prefix that makes `copilot-extension` write the transport this env reaches the
 * daemon by. A TCP env without a token file gets a `<token-file>` placeholder to fill in:
 * frond-ear does not guess the daemon's token file.
 */
export function installerEnv(env: NodeJS.ProcessEnv): string {
  if (env.FROND_EAR_TCP) {
    const tokenFile = env.FROND_EAR_TOKEN_FILE
      ? shellWord(env.FROND_EAR_TOKEN_FILE)
      : "<token-file>";
    return `FROND_EAR_TCP=${shellWord(env.FROND_EAR_TCP)} FROND_EAR_TOKEN_FILE=${tokenFile} `;
  }
  return env.FROND_EAR_SOCKET
    ? `FROND_EAR_SOCKET=${shellWord(env.FROND_EAR_SOCKET)} `
    : "";
}

/** One Codex command hook (openai/codex `codex-rs/protocol/src/hooks.rs` `HookHandlerConfig`). */
export interface CodexCommandHook {
  type: "command";
  command: string;
  /** Seconds. */
  timeout: number;
}

/**
 * The hooks a Codex ear's session needs (#177 X6), as Codex's `hooks.json` holds them
 * (`HookEventsToml`: an event name to matcher groups). SessionStart releases this ear's
 * letters into the hook's output after a compaction (X2); PostToolUse and UserPromptSubmit
 * read the context gauge from the rollout and warn in added context (X3). Codex runs a
 * hook as `<login shell> -lc <command>` (`command_runner.rs`), which may be fish, so a
 * socket is passed with `env`, never as `VAR=value command`.
 */
export function codexHooks(
  ear: AdviceEar,
  env: NodeJS.ProcessEnv,
): { hooks: Record<string, Array<{ hooks: CodexCommandHook[] }>> } {
  const prefix = env.FROND_EAR_SOCKET
    ? `env FROND_EAR_SOCKET=${shellWord(env.FROND_EAR_SOCKET)} `
    : "";
  const base = `${prefix}${shellWord(process.execPath)} ${shellWord(CLI)}`;
  const gauge: CodexCommandHook = {
    type: "command",
    command: `${base} pressure --hook --ear ${ear.name}`,
    timeout: 5,
  };
  return {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: `${base} release --ear ${ear.name} --hook`,
              timeout: 10,
            },
          ],
        },
      ],
      PostToolUse: [{ hooks: [gauge] }],
      UserPromptSubmit: [{ hooks: [{ ...gauge }] }],
    },
  };
}

/** `undefined` for a target this build does not know (in doctor, a mismatched daemon's). */
export function targetAdvice(
  ear: AdviceEar,
  env: NodeJS.ProcessEnv,
): TargetAdvice | undefined {
  const target = ear.target ?? "claude-channel";
  if (target === "claude-channel") {
    // Attaching may start a fresh session. A deaf session is relaunched with its history,
    // so that advice always resumes, with a placeholder when no session id is known.
    const launch = `claude${ear.sessionId ? ` --resume ${ear.sessionId}` : ""} ${LAUNCH_FLAG}`;
    const relaunch = `claude --resume ${ear.sessionId || "<session-id>"} ${LAUNCH_FLAG}`;
    const socketEnv = env.FROND_EAR_SOCKET
      ? ` -e FROND_EAR_SOCKET=${shellWord(env.FROND_EAR_SOCKET)}`
      : "";
    return {
      attach: `in the project that owns this ear: claude mcp add -s local frond-ear -e FROND_EAR_EAR=${ear.name}${socketEnv} -- ${shellWord(process.execPath)} ${shellWord(CLI)} shim; then ${launch}`,
      deaf: `Claude Code delivers channel events only to a session launched with the development-channel flag: ${relaunch}`,
    };
  }
  if (target === "copilot-extension") {
    // The installer copies the shim's tool schemas into config.json, so an upgrade needs a
    // reinstall. It picks its transport from the same env the daemon reads (cli.ts:
    // tcpTarget, FROND_EAR_TOKEN_FILE), and without FROND_EAR_TCP it writes a unix socket,
    // so a reinstall printed without a TCP ear's transport would disconnect it (#40 review).
    // Only the token file's path is printed, never the token.
    const install =
      `${installerEnv(env)}${shellWord(process.execPath)} ${shellWord(CLI)} copilot-extension --ear ${ear.name}` +
      (env.FROND_EAR_TCP && !env.FROND_EAR_TOKEN_FILE
        ? " (replace <token-file> with the daemon's FROND_EAR_TOKEN_FILE path; this env does not name it)"
        : "");
    return {
      attach: `install the Copilot extension for this ear: ${install}; then start Copilot with extensions enabled: copilot --experimental. Re-run the install after upgrading frond-ear: it copies the tool schemas`,
      // Only an attached session gets this, and an attached extension usually proves it is
      // installed and Copilot runs extensions. What is left is a push that session.send
      // refused, which core.mjs logs, so name that log first.
      deaf: `check the Copilot session for "frond-ear: could not deliver batch", which the extension logs when Copilot refuses a push. The extension must be installed for this ear and Copilot started with copilot --experimental; after upgrading frond-ear, re-run the install: ${install}`,
    };
  }
  if (target === "codex") {
    // Tools only (#177 X0): Codex CLI is an MCP client, so the shim serves it, but the daemon
    // pushes it nothing. Codex keeps MCP servers in its own config.toml, not per project.
    const socketEnv = env.FROND_EAR_SOCKET
      ? ` --env FROND_EAR_SOCKET=${shellWord(env.FROND_EAR_SOCKET)}`
      : "";
    return {
      // The hooks (#177 X6) bring letters back after a compaction and warn at a band. A user
      // or project hook runs only once trusted (discovery.rs keeps Managed or Trusted
      // handlers only), and a changed one only after it is trusted again.
      attach: `add the shim to Codex CLI: codex mcp add frond-ear --env FROND_EAR_EAR=${ear.name} --env FROND_EAR_SESSION_ID=auto${socketEnv} -- ${shellWord(process.execPath)} ${shellWord(CLI)} shim; then start codex in the project. For letters after a compaction and the context gauge, put these hooks in ~/.codex/hooks.json (or the project's .codex/hooks.json): ${JSON.stringify(codexHooks(ear, env))}; then trust them in Codex with /hooks: Codex runs a user hook only once it is trusted, and a changed one only once it is trusted again`,
      deaf: `this ear's target is codex, which frond-ear pushes nothing (#177 X0): call inbox for messages and held notices, letters with pull: true after a compaction, and schedules with owed: true for wakes. Relaunching does not change that`,
    };
  }
  return undefined;
}
