/**
 * #177 X6: a Codex ear's attach advice names the hooks that make X2 (letters after a
 * compaction) and X3 (the context gauge) work, in the shape Codex reads, and says that
 * Codex runs them only once trusted. Read from upstream openai/codex source, not a run:
 * - `hooks.json` in a config folder (`codex-rs/hooks/src/engine/discovery.rs`
 *   `load_hooks_json`), `{"hooks": {Event: [{matcher?, hooks: [{type: "command",
 *   command, timeout}]}]}}` (`codex-rs/protocol/src/hooks.rs` `HookEventsToml`,
 *   `MatcherGroup`, `HookHandlerConfig`);
 * - a user or project hook runs only when its hash is trusted (`discovery.rs`, handlers
 *   are kept only for Managed or Trusted), which `/hooks` manages in the TUI;
 * - the command runs through the user's login shell with `-lc` (`command_runner.rs`
 *   `build_command`), so it must parse in fish too: no `VAR=value cmd`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CLI, codexHooks, targetAdvice } from "../src/advice.ts";

const EVENTS = ["PostToolUse", "SessionStart", "UserPromptSubmit"];

type Hooks = ReturnType<typeof codexHooks>;

function commands(hooks: Hooks, event: string): string[] {
  const groups = hooks.hooks[event] ?? [];
  return groups.flatMap((group) => group.hooks.map((hook) => hook.command));
}

test("codex advice: the hooks are Codex's hooks.json shape, one command each for SessionStart, PostToolUse and UserPromptSubmit", () => {
  const hooks = codexHooks({ name: "scribe", target: "codex" }, {});
  assert.deepEqual(Object.keys(hooks), ["hooks"]);
  assert.deepEqual(Object.keys(hooks.hooks).sort(), EVENTS);
  for (const event of EVENTS) {
    const groups = hooks.hooks[event];
    assert.equal(groups?.length, 1, event);
    const [group] = groups!;
    // No matcher: SessionStart runs on startup, resume, clear and compact alike, and the
    // release is a no-op with nothing waiting.
    assert.deepEqual(Object.keys(group!), ["hooks"], event);
    assert.equal(group!.hooks.length, 1, event);
    const [hook] = group!.hooks;
    assert.equal(hook!.type, "command", event);
    assert.ok(
      Number.isInteger(hook!.timeout) && hook!.timeout > 0,
      `${event} timeout`,
    );
  }
});

test("codex advice: SessionStart releases this ear's letters; the tool and prompt hooks read its gauge", () => {
  const hooks = codexHooks({ name: "scribe", target: "codex" }, {});
  const [release] = commands(hooks, "SessionStart");
  assert.ok(release?.includes(`${CLI} release --ear scribe --hook`), release);
  for (const event of ["PostToolUse", "UserPromptSubmit"]) {
    const [gauge] = commands(hooks, event);
    assert.ok(gauge?.includes(`${CLI} pressure --hook --ear scribe`), gauge);
  }
  for (const command of EVENTS.flatMap((event) => commands(hooks, event))) {
    assert.ok(command.startsWith(process.execPath), command);
    assert.doesNotMatch(command, /CLAUDE_PID/u);
  }
});

test("codex advice: a socket the daemon names is passed with env, never as VAR=value (fish parses -lc too)", () => {
  const hooks = codexHooks(
    { name: "scribe", target: "codex" },
    { FROND_EAR_SOCKET: "/run/user/1000/frond-ear/d.sock" },
  );
  for (const command of EVENTS.flatMap((event) => commands(hooks, event))) {
    assert.ok(
      command.startsWith(
        "env FROND_EAR_SOCKET=/run/user/1000/frond-ear/d.sock ",
      ),
      command,
    );
  }
});

test("codex advice: the attach line carries the hooks verbatim, where they go, and that Codex runs them only once trusted with /hooks", () => {
  const ear = { name: "scribe", target: "codex" };
  const env = { FROND_EAR_SOCKET: "/tmp/fe.sock" };
  const advice = targetAdvice(ear, env);
  assert.ok(advice);
  assert.ok(
    advice.attach.includes(JSON.stringify(codexHooks(ear, env))),
    advice.attach,
  );
  assert.match(advice.attach, /~\/\.codex\/hooks\.json/u);
  assert.match(advice.attach, /\/hooks/u);
  assert.match(advice.attach, /trust/u);
  // The MCP line is unchanged and still first.
  assert.ok(
    advice.attach.startsWith("add the shim to Codex CLI: codex mcp add"),
  );
});

test("codex advice control: Claude and Copilot attach advice names no Codex hooks", () => {
  for (const target of ["claude-channel", "copilot-extension"]) {
    const advice = targetAdvice({ name: "scribe", target }, {});
    assert.ok(advice);
    assert.doesNotMatch(advice.attach, /hooks\.json|\/hooks/u, target);
  }
});
