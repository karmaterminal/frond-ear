/**
 * Elective compaction (#176): a session chooses its own compaction at a seam and directs
 * the summary, instead of meeting an automatic one mid-task.
 *
 * Claude Code compacts on demand with `/compact [instructions]`, typed into its input box.
 * A channel notification can't run a slash command, so the session asks with a tool
 * (`request_compaction`), and the daemon types the command into the seat's own tmux pane.
 * It never types mid-turn:
 *
 * 1. **armed**: the tool's call, after its preconditions (a claude-channel ear with
 *    `compaction.enabled`, the holder's own known session, a letter left since the last
 *    release, no hold standing, one in flight per ear, a cooldown);
 * 2. **firing**: that same session's Stop hook (`compact-seam --hook`) said its turn
 *    ended; after a settle wait the daemon resolves the configured target once to its
 *    `%pane_id` (a name follows the active pane on every command, #178), checks that
 *    pane runs this session's Claude (its pid among the shim's ancestors) and reads idle
 *    (an empty prompt, no busy marker), re-checks the same pane and pid, types
 *    `/compact <focus>` with `send-keys -l`, re-checks again, and only then sends a
 *    separate Enter, every command naming only the %pane_id. A pane that doesn't read
 *    idle types nothing and stays armed. A pane that changes after the text gets no Enter
 *    anywhere: failed as `possible-stranded-draft`;
 * 3. **fired**: done only when the seat's SessionStart hook reports `source=compact` for
 *    the same session; anything else, or the proof timeout, is failed. Never retried.
 *
 * At each attach the configured target is also read once, read-only, and what it names is
 * shown in ear_status (`targetCheck`, #241), so a stale target shows before it's needed.
 *
 * Kept in memory only, like a hold: a daemon restart drops a request. The focus text
 * never leaves memory: ear_status and the logs carry its length, never its words.
 */
import { execFile } from "node:child_process";

import type { EarTarget } from "./config.ts";
import { refuseUnknownKeys } from "./config-keys.ts";
import { targetCan, targetCannot } from "./targets.ts";
import type { Clock, Timers } from "./types.ts";

export const ELECTIVE_LIMITS = {
  /** Characters (code points) of focus, after normalization. */
  maxFocusChars: 500,
  maxReasonChars: 200,
  /** After a request settles (done, failed or cancelled), before the ear takes another. */
  cooldownMs: 10 * 60_000,
  /** How long an armed request waits for an idle seam before it fails. */
  armMs: 30 * 60_000,
  /** After a Stop report, before the pane is read: the hook exits and the TUI redraws. */
  settleMs: 1_500,
  /** Between the typed text and its Enter. */
  enterDelayMs: 300,
  /** After Enter, how long the SessionStart proof may take. */
  proofMs: 10 * 60_000,
  /** One tmux command. */
  tmuxTimeoutMs: 3_000,
} as const;

/** An ear's `compaction` config: off unless an operator turns it on and names the pane. */
export interface CompactionConfig {
  enabled: boolean;
  /** The ear's own pane, as tmux's -t takes it (`session`, `session:window.pane`, `%id`). */
  tmuxTarget: string | null;
  /** An absolute tmux socket path (-S), for a seat not on tmux's default socket. */
  tmuxSocket: string | null;
  /**
   * The seat's explicit auto-compact window, in tokens (#263), when its operator states
   * one: the same number the seat set with Claude Code's `autoCompactWindow` setting,
   * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or `--autocompact`. frond-ear can't read which of those
   * a running Claude Code took, so it never guesses: absent, the pressure lines say no
   * percentage. Present, they say "~N% of your auto-compact window" beside the offer.
   */
  autoCompactWindowTokens?: number;
}

export const COMPACTION_OFF: CompactionConfig = {
  enabled: false,
  tmuxTarget: null,
  tmuxSocket: null,
};

/** Never starts with `-` (no option injection); no spaces, quotes or shell characters. */
const TMUX_TARGET = /^[A-Za-z0-9_%$@][A-Za-z0-9_.:%$@+-]{0,99}$/u;

export function parseCompaction(
  value: unknown,
  name: string,
): CompactionConfig {
  if (value === undefined) {
    return { ...COMPACTION_OFF };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ears.${name}.compaction must be an object`);
  }
  const fields = value as Record<string, unknown>;
  refuseUnknownKeys(fields, `ears.${name}.compaction`, [
    "enabled",
    "tmuxTarget",
    "tmuxSocket",
    "autoCompactWindowTokens",
  ]);
  const enabled = fields.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error(`ears.${name}.compaction.enabled must be true or false`);
  }
  const target = fields.tmuxTarget ?? null;
  if (
    target !== null &&
    (typeof target !== "string" || !TMUX_TARGET.test(target))
  ) {
    throw new Error(
      `ears.${name}.compaction.tmuxTarget must be a tmux target (a session name, session:window.pane or %pane id; letters, digits and _ . : % $ @ + -, not starting with -)`,
    );
  }
  if (enabled && target === null) {
    throw new Error(
      `ears.${name}.compaction.tmuxTarget is required when compaction is enabled: frond-ear never guesses a pane`,
    );
  }
  const socket = fields.tmuxSocket ?? null;
  if (
    socket !== null &&
    (typeof socket !== "string" ||
      !socket.startsWith("/") ||
      socket.split("/").includes("..") ||
      /[\u0000-\u001f\u007f]/u.test(socket))
  ) {
    throw new Error(
      `ears.${name}.compaction.tmuxSocket must be an absolute path (no ..)`,
    );
  }
  const window = fields.autoCompactWindowTokens;
  if (
    window !== undefined &&
    (typeof window !== "number" ||
      !Number.isSafeInteger(window) ||
      window < AUTO_COMPACT_WINDOW_RANGE.min ||
      window > AUTO_COMPACT_WINDOW_RANGE.max)
  ) {
    throw new Error(
      `ears.${name}.compaction.autoCompactWindowTokens must be a whole number of tokens from ${AUTO_COMPACT_WINDOW_RANGE.min} to ${AUTO_COMPACT_WINDOW_RANGE.max} (the seat's explicit auto-compact window)`,
    );
  }
  return {
    enabled,
    tmuxTarget: target as string | null,
    tmuxSocket: socket as string | null,
    ...(window !== undefined ? { autoCompactWindowTokens: window } : {}),
  };
}

/** What autoCompactWindowTokens may be: Claude Code takes no explicit window under 100k. */
export const AUTO_COMPACT_WINDOW_RANGE = { min: 100_000, max: 10_000_000 };

/**
 * The summary direction, as it will be typed after `/compact `: one line, NFC, runs of
 * spaces collapsed, trimmed. Refused, never repaired: a line break (it would submit
 * early), any other control or format character (escape sequences, bidi overrides), a
 * leading `/` (a second command), or more than maxFocusChars characters.
 */
export function normalizeFocus(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  if (typeof raw !== "string") {
    throw new Error("focus must be a string");
  }
  if (/[\n\r\u2028\u2029\u0085]/u.test(raw)) {
    throw new Error("focus must be one line: no line breaks");
  }
  if (/[\p{Cc}\p{Cf}]/u.test(raw)) {
    throw new Error(
      "focus must have no control or format characters (tabs, escapes, bidi marks)",
    );
  }
  const focus = raw.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (focus.startsWith("/")) {
    throw new Error(
      "focus must not start with /: it follows /compact as text, never as a second command",
    );
  }
  if ([...focus].length > ELECTIVE_LIMITS.maxFocusChars) {
    throw new Error(
      `focus must be at most ${ELECTIVE_LIMITS.maxFocusChars} characters`,
    );
  }
  return focus;
}

/** What is typed: `/compact`, or `/compact <focus>`. */
export function compactCommand(focus: string): string {
  return focus === "" ? "/compact" : `/compact ${focus}`;
}

export type PaneVerdict = { idle: true } | { idle: false; why: string };

/** A prompt-looking line (the input box's, a dialog's `❯ 1. Yes`, a quoted turn's `> …`). */
const PROMPT = /^\s*(?:[│┃|]\s*)?[>❯](?:\s|$)(.*)$/u;
/** Claude Code 2.1's bordered box: top, the empty prompt line, bottom, all one width. */
const BOX_TOP = /^\s*╭─+╮$/u;
const BOX_PROMPT = /^\s*│\s*[>❯]\s*│$/u;
const BOX_BOTTOM = /^\s*╰─+╯$/u;
/** Its ruled input: a rule, the bare empty prompt, the same rule again. */
const RULE = /^\s*─+$/u;
/**
 * The ruled input's top rule when the session has a name: the name set into the rule's
 * right end, `───── frond-gloss ─` (2.1.316 on 🍃's seat). Only the top rule carries it;
 * the bottom rule stays plain and the same width.
 */
const LABELLED_RULE = /^\s*─+ [^\s─](?:[^─]{0,62}[^\s─])? ─+$/u;
const RULED_PROMPT = /^\s*[>❯]$/u;
/** A border or rule this short is no input box's (a draft can be all glyphs too). */
const MIN_BORDER = 20;
/**
 * Lines Claude Code draws under the input (the shortcuts hint, the permission mode, a
 * status line). More than this under an empty box means the box is an old screen's, with
 * output printed since (🌫 on #178).
 */
const MAX_FOOTER = 4;
/**
 * What Claude Code 2.1 draws under an idle input box, one segment at a time (🩸 on
 * #178: any other line there reads as output after an old screen's box). A footer line
 * is one or more of these, separated by two or more spaces or by ` · `, and nothing
 * else. Calibrated on 🍃's seat (2.1.316, idle, three background shells):
 * `⏵⏵ bypass permissions on · 3 shells · ↓ to manage`. A seat with a custom
 * statusLine under the box reads as not idle (fail closed) until its shape is added.
 */
const FOOTER_SEGMENTS: readonly RegExp[] = [
  /** The shortcuts hint. */
  /^\? for shortcuts$/u,
  /**
   * The permission mode: ⏵⏵ bypass permissions / accept edits, ⏸ plan mode; with the
   * cycle hint, or without it when other segments follow (2.1.316).
   */
  /^(?:⏵⏵|⏸) [a-z ]{3,40} on(?: \(shift\+tab to cycle\))?$/u,
  /** The context indicator near the limit. */
  /^Context left until auto-compact: \d{1,3}%$/u,
  /** Background shells, and the hint to manage them (2.1.316). */
  /^\d{1,3} shells?$/u,
  /^↓ to manage$/u,
  /** A pull request this session opened, and the subagents hint (2.1.337, #251). */
  /^PR #\d{1,7}$/u,
  /^\/tasks to see subagents$/u,
];

/**
 * The background-agent list Claude Code draws under the mode line while a subagent is
 * listed, finished or not (2.1.337, #251): `● main`, then one row per agent, its type, two
 * spaces, its status and description, and when it started. The description is the
 * session's own free text, so a row is matched whole, by its ends, and holds no control
 * character: an escape other than SGR stays text (readCapture) and so refuses, as it does
 * everywhere else under the box (🌫 on #253). These lines count only
 * after at least one footer line, and only as the last lines under the box.
 */
const AGENT_LINES: readonly RegExp[] = [
  /^● main$/u,
  /^[◯●] [A-Za-z][\w:.-]{0,63} {2,}[^\s\p{Cc}][^\p{Cc}]{0,200} · since \d{1,2}:\d{2}(?: [AP]M)?$/u,
];
/** More agent rows than this under the box is output, not a list (#251). */
const MAX_AGENT_LINES = 12;

function agentLine(line: string): boolean {
  const trimmed = line.trim();
  return AGENT_LINES.some((pattern) => pattern.test(trimmed));
}

/** A non-blank footer line made only of known footer segments. */
function footerLine(line: string): boolean {
  return line
    .trim()
    .split(/\s{2,}|\s·\s/u)
    .every((segment) =>
      FOOTER_SEGMENTS.some((pattern) => pattern.test(segment)),
    );
}
/** Shown only while a turn runs (Claude Code's spinner line, a running hook). */
const BUSY = [/esc to interrupt/iu, /running \w+ hooks?/iu];
/** How far above the prompt line the spinner can sit (it, a blank line, the border). */
const BUSY_REACH = 4;

/** One SGR sequence (`capture-pane -e` emits these and nothing else for colour). */
const SGR = /\u001b\[([0-9;]*)m/gu;

/**
 * One whole OSC 8 hyperlink: an opener with an https URI, its text (printable, or SGR), and
 * the closer, each ended by ST (ESC \\) or BEL. Claude Code 2.1.337 links the mode line's
 * `PR #N` this way, and `capture-pane -e` keeps it (#251 follow-up: every footer showing a PR
 * read as unknown). Only a complete link is reduced to its text; a lone opener or closer, any
 * other URI scheme, and every other escape stay in the line and match no shape.
 */
const OSC8_LINK =
  /\u001b\]8;[^;\p{Cc}]{0,256};https:\/\/[^\s\p{Cc}]{1,2048}(?:\u001b\\|\u0007)((?:[^\p{Cc}]|\u001b\[[0-9;]*m){1,512}?)\u001b\]8;;(?:\u001b\\|\u0007)/gu;

/**
 * A capture read line by line two ways: `text`, with every SGR sequence removed, and
 * `solid`, the same with each dim (SGR 2) printable code point blanked to a space, so
 * widths still compare. The dim state runs across the whole capture, not per line:
 * `capture-pane -e` writes only changes against the previous cell, kept across its line
 * loop, so a newline does not reset dim (🌫 on #179). Any other escape, and any control
 * character, stays in both as text, dim or not, and so matches no shape (fail closed); a
 * whole https hyperlink (OSC8_LINK) is first reduced to its text. A capture without escapes
 * reads the same both ways.
 */
function readCapture(capture: string): { text: string; solid: string }[] {
  let dim = false;
  return capture.split("\n").map((line) => {
    const raw = line.replace(OSC8_LINK, "$1");
    let text = "";
    let solid = "";
    let from = 0;
    const take = (chunk: string) => {
      text += chunk;
      solid += dim ? chunk.replace(/[^\s\p{Cc}]/gu, " ") : chunk;
    };
    for (const match of raw.matchAll(SGR)) {
      take(raw.slice(from, match.index));
      from = match.index + match[0].length;
      const params = (match[1] ?? "").split(";");
      for (let index = 0; index < params.length; index += 1) {
        const param = params[index] ?? "";
        if (param === "38" || param === "48" || param === "58") {
          // An extended colour: its own operands are not attributes (38;2;r;g;b holds a 2).
          index +=
            params[index + 1] === "5" ? 2 : params[index + 1] === "2" ? 4 : 0;
        } else if (param === "" || param === "0" || param === "22") {
          dim = false;
        } else if (param === "2") {
          dim = true;
        }
      }
    }
    take(raw.slice(from));
    return { text, solid };
  });
}

/** Display width proxy: code points (the box glyphs are one cell each). */
function width(line: string): number {
  return [...line].length;
}

/**
 * Whether a pane capture (`tmux capture-pane -p -e`) shows Claude Code idle with an empty
 * input box. Fails closed, and matches whole shapes, never a first character (🌫 on
 * #178: a draft line starting `──` once read as the border). Idle only when no busy
 * marker shows just above the box and the last prompt-looking line is the empty prompt
 * of one of Claude Code 2.1's two input shapes, exactly:
 *
 * - a bordered box: `╭───╮` directly above, `│ > │` (nothing else inside), `╰───╯`
 *   directly below, all three the same width;
 * - a ruled input: a rule of `─` directly above, a bare `>` or `❯`, and the same rule
 *   directly below.
 *
 * Borders shorter than MIN_BORDER don't count. An empty input is one line tall, so any
 * line between the prompt and the bottom border is a draft. Under the box, at most
 * MAX_FOOTER lines, each made only of known footer segments (FOOTER_SEGMENTS) or
 * blank, then at most MAX_AGENT_LINES of the background-agent list (AGENT_LINES), only
 * after a footer line: anything else under the box is output after an old screen's box. A draft, a dialog's
 * `❯ 1. Yes`, a placeholder hint, or any layout it doesn't recognize is not idle: a TUI
 * change that breaks the match makes it type nothing, never type blind.
 */
export function paneIdle(capture: string): PaneVerdict {
  const read = readCapture(capture);
  const lines = read.map((line) => line.text.replace(/\s+$/u, ""));
  let at = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (PROMPT.test(lines[index] ?? "")) {
      at = index;
      break;
    }
  }
  if (at === -1) {
    return { idle: false, why: "no input prompt recognized in the pane" };
  }
  // Only the spinner's place (just above the box) and below: the conversation above it
  // can quote these words without anything running.
  if (
    lines
      .slice(Math.max(0, at - BUSY_REACH))
      .some((line) => BUSY.some((marker) => marker.test(line)))
  ) {
    return { idle: false, why: "the pane is busy (a turn or hook is running)" };
  }
  // The prompt line as typed: dim text after the glyph is Claude Code's suggested next
  // prompt, drawn in the empty box and gone at the first key (2.1.316). Only dim text
  // reads as a placeholder, and only on this line; a glyph that no longer matches with
  // it blanked is not an empty box.
  const prompt = (read[at]?.solid ?? "").replace(/\s+$/u, "");
  const typed = PROMPT.exec(prompt);
  if (typed === null) {
    return {
      idle: false,
      why: "the input prompt is drawn dim (a placeholder, not the box's own glyph)",
    };
  }
  const content = (typed[1] ?? "").replace(/[│┃|]\s*$/u, "").trim();
  if (content !== "") {
    return {
      idle: false,
      why: "an unsent draft (or a dialog) is in the input box",
    };
  }
  const above = lines[at - 1] ?? "";
  const below = lines[at + 1] ?? "";
  const box =
    BOX_TOP.test(above) &&
    BOX_PROMPT.test(prompt) &&
    BOX_BOTTOM.test(below) &&
    width(above) >= MIN_BORDER &&
    width(above) === width(prompt) &&
    width(above) === width(below) &&
    above.indexOf("╭") === below.indexOf("╰");
  const ruled =
    RULED_PROMPT.test(prompt) &&
    RULE.test(below) &&
    (below === above ||
      (LABELLED_RULE.test(above) && width(above) === width(below))) &&
    width(below.trim()) >= MIN_BORDER;
  if (box || ruled) {
    const footer = lines.slice(at + 2).filter((line) => line.trim() !== "");
    // The agent list, if any, is the tail: from the first agent line to the end (#251).
    const listAt = footer.findIndex(agentLine);
    const modes = listAt === -1 ? footer : footer.slice(0, listAt);
    const agents = listAt === -1 ? [] : footer.slice(listAt);
    if (
      modes.length > MAX_FOOTER ||
      agents.length > MAX_AGENT_LINES ||
      footer.some(
        (line) =>
          PROMPT.test(line) ||
          BOX_TOP.test(line) ||
          RULE.test(line) ||
          LABELLED_RULE.test(line),
      )
    ) {
      return {
        idle: false,
        why: "the empty input box is not the last thing on the screen (an old screen's box, with output under it)",
      };
    }
    if (
      !modes.every(footerLine) ||
      (agents.length > 0 && (modes.length === 0 || !agents.every(agentLine)))
    ) {
      return {
        idle: false,
        why: "a line under the input box is not a known footer (output after an old screen's box, or a footer shape not calibrated)",
      };
    }
    return { idle: true };
  }
  return {
    idle: false,
    why: "the input box's shape isn't the empty one-line box (an unsent draft below the prompt line, or a layout not recognized)",
  };
}

/** One display-message answers both: the pane's stable id and its process. */
const PANE_FORMAT = "#{pane_id} #{pane_pid}";

/** One tmux command: argv only, never a shell. */
export type TmuxRunner = (
  argv: string[],
) => Promise<{ code: number; stdout: string }>;

/** The real tmux, bounded by ELECTIVE_LIMITS.tmuxTimeoutMs. */
export const systemTmux: TmuxRunner = (argv) =>
  new Promise((resolve) => {
    execFile(
      "tmux",
      argv,
      {
        timeout: ELECTIVE_LIMITS.tmuxTimeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code ?? 1)
              : 1;
        resolve({ code, stdout: typeof stdout === "string" ? stdout : "" });
      },
    );
  });

/** What a tmux target names now: its %pane_id and pane_pid, or why that can't be read. */
export type PaneIdentity =
  | { kind: "pane"; paneId: string; panePid: number }
  | { kind: "unreadable"; why: string };

/**
 * One display-message answers both. Unreadable when tmux fails or answers in any other shape
 * (a dead server), or answers nothing: a target that names no pane exits 0 with an empty
 * answer (#241). `argv` adds the configured socket, if any.
 */
export async function readPaneIdentity(
  tmux: TmuxRunner,
  argv: (...rest: string[]) => string[],
  target: string,
): Promise<PaneIdentity> {
  const answer = await tmux(
    argv("display-message", "-p", "-t", target, PANE_FORMAT),
  );
  if (answer.code !== 0) {
    return { kind: "unreadable", why: `exit ${answer.code}` };
  }
  // A target that names no pane gets an empty answer and exit 0 (#241): most often a
  // %pane_id left from before the seat's tmux was recreated. Say so, and name the target.
  if (answer.stdout.trim() === "") {
    return {
      kind: "unreadable",
      why: `tmux has no pane for target ${target.slice(0, 64)} (a %pane_id goes stale when the seat's tmux is recreated)`,
    };
  }
  const match = /^(%\d{1,9}) (\d{1,10})$/u.exec(answer.stdout.trim());
  const panePid = Number(match?.[2]);
  if (!match?.[1] || !Number.isSafeInteger(panePid) || panePid <= 1) {
    return { kind: "unreadable", why: "no pane id and pid in its answer" };
  }
  return { kind: "pane", paneId: match[1], panePid };
}

type State = "armed" | "firing" | "fired";
type Outcome = "done" | "failed" | "cancelled";

interface Request {
  ear: string;
  sessionId: string;
  reason: string;
  /** In memory only: never logged, never in ear_status. */
  focus: string;
  state: State;
  requestedAt: number;
  armExpiresAt: number;
  stopsSeen: number;
  skips: number;
  lastSkip: string | null;
  firedAt: number | null;
  precompactAt: number | null;
  /**
   * The pane is being read (still armed, still revocable: #178, 🌫). Only the first
   * keystroke makes a request "firing", and from there it can't be withdrawn.
   */
  reading: boolean;
  /** The daemon holds the ear's Discord batches for this request now. */
  holding: boolean;
  /** Enter has been handed to tmux; a same-session compact from here on is its proof. */
  enterIssued: boolean;
  /**
   * The first decisive SessionStart after the text, while the request is still firing
   * (🌫 on #178). The first one wins and later ones never overturn it, so the outcome
   * is the same whether it lands before or after Enter's tmux call returns:
   * - a proof: this session's compact, after Enter was handed to tmux;
   * - an invalidation: anything else (another session's start, this session's
   *   startup/clear/resume, or a compact before Enter, which isn't these keys').
   */
  decision:
    | { kind: "proof"; at: number }
    | { kind: "invalid"; why: string }
    | null;
  /** The pending seam read, the arm expiry, or the proof timeout. */
  seamTimer: unknown;
  timer: unknown;
}

interface Last {
  state: Outcome;
  at: number;
  why: string;
  sessionId: string;
  reason: string;
  requestedAt: number;
}

/**
 * The configured target read once at attach (#241 item 3), so a stale or wrong target
 * shows in ear_status before a compaction needs it. Read-only: one display-message, no
 * capture, no keys. A seam still resolves and checks the pane afresh; this never arms,
 * skips or fails a request.
 */
interface TargetCheck {
  /** "ok": the target names a pane whose pid is among the shim's ancestors. */
  state: "ok" | "unreadable" | "not-this-session" | "no-pids";
  at: number;
  sessionId: string;
  target: string;
  paneId: string | null;
  why: string | null;
}

export interface ElectiveDeps {
  clock: Clock;
  timers: Timers;
  tmux: TmuxRunner;
  log(
    level: "info" | "warn",
    event: string,
    fields: Record<string, unknown>,
  ): void;
  /** The ear's target and compaction config now, or undefined for no such ear. */
  config(
    ear: string,
  ): { target: EarTarget; compaction: CompactionConfig } | undefined;
  /** Whether that session's own hold_compaction stands. */
  holdActive(ear: string, sessionId: string): boolean;
  /**
   * The ancestor pids of the shim holding the ear for that session, or undefined when no
   * shim holds it for that session right now.
   */
  hostPids(ear: string, sessionId: string): number[] | undefined;
  /** Tell that session an outcome: now if it holds the ear, else at its next attach. */
  tell(ear: string, sessionId: string, state: Outcome, text: string): void;
  /** The daemon holds the ear's Discord batches while typing is under way. */
  typing(ear: string, on: boolean): void;
}

function short(sessionId: string): string {
  return sessionId.slice(0, 8);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export class ElectiveCompaction {
  private readonly deps: ElectiveDeps;
  private readonly requests = new Map<string, Request>();
  private readonly last = new Map<string, Last>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly targetChecks = new Map<string, TargetCheck>();
  /** Bumped per attach check, so a slow answer for an earlier attach is dropped. */
  private targetCheckSeq = 0;
  private readonly targetCheckPending = new Map<string, number>();
  private stopped = false;

  public constructor(deps: ElectiveDeps) {
    this.deps = deps;
  }

  /**
   * The tool's arm. The daemon has already checked that `sessionId` is the holder's own;
   * `letterReady` says whether that session left a letter since the last release.
   */
  public request(input: {
    ear: string;
    sessionId: string;
    args: Record<string, unknown>;
    letterReady: boolean;
  }): string {
    const { ear, sessionId, args } = input;
    if (args.cancel === true) {
      return this.cancel(ear, sessionId);
    }
    if (args.cancel !== undefined && args.cancel !== false) {
      throw new Error("cancel must be true");
    }
    const config = this.deps.config(ear);
    if (!config) {
      throw new Error(`unknown ear ${ear}`);
    }
    const cannot = targetCannot(config.target, "requestCompaction");
    if (cannot !== null) {
      throw new Error(
        `request_compaction needs a claude-channel ear; ear ${ear} is ${config.target}. ${cannot}. Nothing was armed`,
      );
    }
    if (!config.compaction.enabled || !config.compaction.tmuxTarget) {
      throw new Error(
        `elective compaction is off for ear ${ear} (ears.${ear}.compaction.enabled, with its tmuxTarget, in the daemon config); nothing was armed`,
      );
    }
    const reason =
      typeof args.reason === "string" ? args.reason.trim() : undefined;
    if (
      reason === undefined ||
      reason === "" ||
      /[\p{Cc}\p{Cf}]/u.test(reason) ||
      [...reason].length > ELECTIVE_LIMITS.maxReasonChars
    ) {
      throw new Error(
        `reason must be one line of 1 to ${ELECTIVE_LIMITS.maxReasonChars} characters`,
      );
    }
    const focus = normalizeFocus(args.focus);
    const now = this.deps.clock.now();
    const current = this.requests.get(ear);
    if (current) {
      throw new Error(
        `an elective compaction is already ${current.state} for ear ${ear} (requested ${iso(current.requestedAt)}); one at a time. cancel: true withdraws an armed one`,
      );
    }
    const until = this.cooldownUntil.get(ear) ?? 0;
    if (now < until) {
      throw new Error(
        `elective compaction cooldown: the last request settled less than ${ELECTIVE_LIMITS.cooldownMs / 60_000} minutes ago; ask again after ${iso(until)}`,
      );
    }
    if (this.deps.holdActive(ear, sessionId)) {
      throw new Error(
        "this session's hold_compaction stands: a hold says not now, a request says now. Release the hold first (hold_compaction release: true); nothing was armed",
      );
    }
    if (!input.letterReady) {
      throw new Error(
        "write the phylactery first: this session has no unsettled letter left since its last compaction or start. Call leave_letter first (what you are carrying, what to check first), then request_compaction; nothing was armed",
      );
    }
    const request: Request = {
      ear,
      sessionId,
      reason,
      focus,
      state: "armed",
      requestedAt: now,
      armExpiresAt: now + ELECTIVE_LIMITS.armMs,
      stopsSeen: 0,
      skips: 0,
      lastSkip: null,
      firedAt: null,
      precompactAt: null,
      reading: false,
      holding: false,
      enterIssued: false,
      decision: null,
      seamTimer: undefined,
      timer: undefined,
    };
    request.timer = this.deps.timers.setTimeout(() => {
      if (this.requests.get(ear) === request && request.state === "armed") {
        this.expire(request);
      }
    }, ELECTIVE_LIMITS.armMs);
    this.requests.set(ear, request);
    this.deps.log("info", "compaction.elective_armed", {
      ear,
      session: short(sessionId),
      focusChars: [...focus].length,
      armExpiresAt: request.armExpiresAt,
    });
    return `elective compaction armed until ${iso(request.armExpiresAt)}. Nothing is typed now: when this turn ends, the seat's Stop hook (frond-ear compact-seam --hook) reports the seam, and once the pane reads idle frond-ear types ${focus === "" ? "/compact" : "/compact with your focus"} into it. Your letters ride into the summary (PreCompact) and come back after it (SessionStart). You'll get a kind="elective_compaction" event when it is proven done, or failed. cancel: true withdraws it before it fires.`;
  }

  private cancel(ear: string, sessionId: string): string {
    const request = this.requests.get(ear);
    if (!request || request.sessionId !== sessionId) {
      return "no elective compaction of this session to cancel";
    }
    if (request.state !== "armed") {
      throw new Error(
        `the elective compaction is already ${request.state}: the /compact keys have been sent, so it can't be withdrawn; its outcome comes as an event`,
      );
    }
    // Still armed, the pane read included: nothing has been typed yet.
    this.settle(request, "cancelled", "withdrawn by the session", false);
    return "elective compaction cancelled; nothing was typed";
  }

  /** A Stop hook of `sessionId` (the daemon checked it holds the ear): this turn ended. */
  public stop(ear: string, sessionId: string): string {
    const request = this.requests.get(ear);
    if (!request || request.sessionId !== sessionId) {
      return "no elective compaction armed for this session";
    }
    request.stopsSeen += 1;
    if (request.state !== "armed") {
      return `the elective compaction is already ${request.state}`;
    }
    if (request.seamTimer !== undefined || request.reading) {
      return "seam already noted; the pane is being read";
    }
    request.seamTimer = this.deps.timers.setTimeout(() => {
      request.seamTimer = undefined;
      void this.seam(request);
    }, ELECTIVE_LIMITS.settleMs);
    return `seam noted; the pane is read in ${ELECTIVE_LIMITS.settleMs} ms`;
  }

  private skip(request: Request, why: string): void {
    if (this.requests.get(request.ear) !== request) {
      return;
    }
    request.reading = false;
    this.release(request);
    request.skips += 1;
    request.lastSkip = why;
    this.deps.log("info", "compaction.elective_skipped", {
      ear: request.ear,
      session: short(request.sessionId),
      why,
      skips: request.skips,
    });
    // The arm's expiry skips a request mid-read; a read that ends past it expires here.
    if (this.deps.clock.now() >= request.armExpiresAt) {
      this.expire(request);
    }
  }

  private expire(request: Request): void {
    this.settle(
      request,
      "failed",
      `no idle seam within ${ELECTIVE_LIMITS.armMs / 60_000} minutes (${request.stopsSeen} Stop${request.stopsSeen === 1 ? "" : "s"} seen${request.lastSkip ? `; last skip: ${request.lastSkip}` : ""})`,
    );
  }

  /** Lets the ear's Discord batches flow again, once. */
  private release(request: Request): void {
    if (request.holding) {
      request.holding = false;
      this.deps.typing(request.ear, false);
    }
  }

  /**
   * Every revocation condition, again, just before the first key (#178, 🌫): the config
   * still enables this ear with the same pane, no hold, the shim holding the ear for this
   * session still descends from the pane's process. Null to go on; otherwise the request
   * has been settled or skipped and nothing is typed.
   */
  private revoked(
    request: Request,
    target: string,
    panePid: number,
  ): string | null {
    const { ear, sessionId } = request;
    const config = this.deps.config(ear);
    if (
      !config ||
      !targetCan(config.target, "requestCompaction") ||
      !config.compaction.enabled ||
      config.compaction.tmuxTarget !== target
    ) {
      this.settle(
        request,
        "cancelled",
        "the ear's compaction config changed while the pane was read; nothing was typed",
      );
      return "config";
    }
    if (this.deps.holdActive(ear, sessionId)) {
      this.settle(request, "cancelled", "a hold_compaction hold stands");
      return "hold";
    }
    const pids = this.deps.hostPids(ear, sessionId);
    if (pids === undefined) {
      this.skip(request, "no shim holds the ear for this session right now");
      return "detached";
    }
    if (!pids.includes(panePid)) {
      this.settle(
        request,
        "failed",
        "the pane no longer runs the Claude Code holding the ear for this session; nothing was typed",
      );
      return "pane";
    }
    return null;
  }

  private live(request: Request, state: State): boolean {
    return (
      !this.stopped &&
      this.requests.get(request.ear) === request &&
      request.state === state
    );
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.deps.timers.setTimeout(resolve, ms);
    });
  }

  /**
   * What a tmux target names now: its %pane_id and pane_pid, from one display-message.
   * Unreadable when tmux fails or answers in any other shape (no pane, a dead server).
   */
  private paneIdentity(
    argv: (...rest: string[]) => string[],
    target: string,
  ): Promise<PaneIdentity> {
    return readPaneIdentity(this.deps.tmux, argv, target);
  }

  /**
   * Null when `paneId` still exists, still runs `panePid`, and (unless `holder` is
   * "checked-after", where revoked() checks it and a detach only waits) that pid is still
   * among the ancestors of the shim holding the ear for this session; otherwise what
   * changed.
   */
  private async samePane(
    argv: (...rest: string[]) => string[],
    ear: string,
    sessionId: string,
    paneId: string,
    panePid: number,
    holder: "required" | "checked-after" = "required",
  ): Promise<string | null> {
    const now = await this.paneIdentity(argv, paneId);
    if (now.kind === "unreadable") {
      return `it is gone or unreadable: ${now.why}`;
    }
    if (now.paneId !== paneId) {
      return `tmux answered for ${now.paneId}`;
    }
    if (now.panePid !== panePid) {
      return "its process changed (respawned)";
    }
    if (
      holder === "required" &&
      !(this.deps.hostPids(ear, sessionId) ?? []).includes(panePid)
    ) {
      return "it no longer runs the Claude Code holding the ear for this session";
    }
    return null;
  }

  /** The seam: check, then type. Never throws; every exit leaves a state. */
  private async seam(request: Request): Promise<void> {
    const { ear, sessionId } = request;
    if (!this.live(request, "armed")) {
      return;
    }
    const config = this.deps.config(ear);
    const target = config?.compaction.tmuxTarget ?? null;
    if (
      !config ||
      !targetCan(config.target, "requestCompaction") ||
      !config.compaction.enabled ||
      target === null
    ) {
      this.settle(
        request,
        "cancelled",
        "compaction was turned off in the config",
      );
      return;
    }
    if (this.deps.holdActive(ear, sessionId)) {
      this.settle(request, "cancelled", "a hold_compaction hold stands");
      return;
    }
    const pids = this.deps.hostPids(ear, sessionId);
    if (pids === undefined) {
      this.skip(request, "no shim holds the ear for this session right now");
      return;
    }
    if (pids.length === 0) {
      this.settle(
        request,
        "failed",
        "the shim gave no host pids, so frond-ear can't prove the pane runs this session",
      );
      return;
    }
    const socket = config.compaction.tmuxSocket;
    const argv = (...rest: string[]) =>
      socket === null ? rest : ["-S", socket, ...rest];
    // The pane read is still armed, and revocable: a takeover, a hold, a compaction or a
    // cancel settles the request, and every await below checks it is still the same one.
    request.reading = true;
    request.holding = true;
    this.deps.typing(ear, true);
    let typed = false;
    try {
      // Resolve the configured target once, to the pane's own id (#178, 🩸): a session
      // or window name follows whichever pane is active, on every command, so a pane
      // switch after the check would send the keys somewhere else. Every later command
      // names only this %pane_id; tmux never reuses one while its server runs.
      const resolved = await this.paneIdentity(argv, target);
      if (!this.live(request, "armed")) {
        return;
      }
      if (resolved.kind === "unreadable") {
        this.skip(request, `tmux could not resolve the pane (${resolved.why})`);
        return;
      }
      const { paneId, panePid } = resolved;
      if (!pids.includes(panePid)) {
        this.settle(
          request,
          "failed",
          `the configured pane (${target}, now ${paneId}) does not run this session's Claude Code: its pid is not among the shim's ancestors. Check ears.${ear}.compaction.tmuxTarget`,
        );
        return;
      }
      const capture = await this.deps.tmux(
        // -e keeps the attributes: the suggested next prompt is dim text in the empty box.
        argv("capture-pane", "-p", "-e", "-t", paneId),
      );
      if (!this.live(request, "armed")) {
        return;
      }
      if (capture.code !== 0) {
        this.skip(
          request,
          `tmux could not capture pane ${paneId} (exit ${capture.code})`,
        );
        return;
      }
      const verdict = paneIdle(capture.stdout);
      if (!verdict.idle) {
        this.skip(request, verdict.why);
        return;
      }
      // Re-checked right before the keys: the same pane, the same process, still this
      // session's. A pane gone or respawned since the read gets nothing.
      // The holder is checked in revoked() just below, where a detach waits (skip)
      // instead of failing.
      const before = await this.samePane(
        argv,
        ear,
        sessionId,
        paneId,
        panePid,
        "checked-after",
      );
      if (!this.live(request, "armed")) {
        return;
      }
      if (before !== null) {
        this.settle(
          request,
          "failed",
          `pane ${paneId} changed between the read and the keys (${before}); nothing was typed`,
        );
        return;
      }
      if (this.revoked(request, target, panePid) !== null) {
        return;
      }
      // The first keystroke: from here the request is firing and can't be withdrawn.
      request.reading = false;
      request.state = "firing";
      typed = true;
      const text = await this.deps.tmux(
        argv("send-keys", "-t", paneId, "-l", compactCommand(request.focus)),
      );
      if (this.requests.get(ear) !== request) {
        return;
      }
      if (text.code !== 0) {
        this.settle(
          request,
          "failed",
          `tmux refused the keys for pane ${paneId} (exit ${text.code}); check it: part of the command may sit in its input box`,
        );
        return;
      }
      await this.delay(ELECTIVE_LIMITS.enterDelayMs);
      // Enter only into the pane the text went to, still the same process, and only if
      // nothing compacted or restarted the session meanwhile. Otherwise an Enter there
      // would submit into something that is not this request's: none is sent, to that
      // pane or any other, and the typed text may sit stranded as a draft (it blocks
      // channel injection there). Said, never hidden.
      const changed = await this.samePane(
        argv,
        ear,
        sessionId,
        paneId,
        panePid,
      );
      if (this.requests.get(ear) !== request) {
        return;
      }
      const why =
        changed ??
        (request.decision?.kind === "invalid" ? request.decision.why : null);
      if (why !== null) {
        this.settle(
          request,
          "failed",
          `possible-stranded-draft: the /compact text was typed into pane ${paneId}, then before Enter ${changed !== null ? `the pane changed (${changed})` : why}. No Enter was sent, to that pane or any other, so /compact ${request.focus === "" ? "" : "(with your focus) "}may be sitting unsubmitted in pane ${paneId}; if that pane still exists, its draft blocks channel injection there until someone clears it by hand`,
        );
        return;
      }
      // From here a same-session compact is this Enter's proof, even one that lands
      // before tmux's answer does (🌫 on #178): it is kept and reconciled below.
      request.enterIssued = true;
      request.firedAt = this.deps.clock.now();
      const enter = await this.deps.tmux(
        argv("send-keys", "-t", paneId, "Enter"),
      );
      if (this.requests.get(ear) !== request) {
        return;
      }
      this.release(request);
      // The first decisive hook that came while Enter's call was returning decides,
      // exactly as it would have once the request was fired.
      const decision = request.decision;
      if (decision?.kind === "proof") {
        this.settle(
          request,
          "done",
          `Claude Code reported this session's compact ${Math.round((decision.at - request.firedAt) / 1_000)} s after Enter was sent${enter.code === 0 ? "" : ` (tmux's own answer to that Enter was exit ${enter.code})`}`,
        );
        return;
      }
      if (decision?.kind === "invalid") {
        this.settle(request, "failed", decision.why);
        return;
      }
      if (enter.code !== 0) {
        this.settle(
          request,
          "failed",
          `the /compact was typed but Enter failed (exit ${enter.code}): it may sit as a draft in pane ${paneId}'s input box`,
        );
        return;
      }
      request.state = "fired";
      this.deps.timers.clearTimeout(request.timer);
      request.timer = this.deps.timers.setTimeout(() => {
        if (this.requests.get(ear) === request && request.state === "fired") {
          this.settle(
            request,
            "failed",
            `no SessionStart compact for this session within ${ELECTIVE_LIMITS.proofMs / 60_000} minutes of the /compact`,
          );
        }
      }, ELECTIVE_LIMITS.proofMs);
      this.deps.log("info", "compaction.elective_fired", {
        ear,
        session: short(sessionId),
        focusChars: [...request.focus].length,
        stopsSeen: request.stopsSeen,
        skips: request.skips,
      });
    } catch (error) {
      const why = error instanceof Error ? error.constructor.name : "unknown";
      if (typed) {
        this.settle(request, "failed", `tmux failed while typing (${why})`);
      } else {
        this.skip(request, `tmux failed (${why})`);
      }
    }
  }

  /** The seat's SessionStart hook (`release --hook`) for this ear: the proof, or a cancel. */
  public sessionStart(
    ear: string,
    sessionId: string,
    source: string | undefined,
  ): void {
    const request = this.requests.get(ear);
    if (!request) {
      return;
    }
    if (request.state === "firing") {
      // After the text: a same-session compact is proof only once Enter has been
      // handed to tmux; anything else (or a compact before Enter) is not these keys'.
      // The first decisive hook is kept; a later one never overturns it.
      if (request.decision !== null) {
        return;
      }
      request.decision =
        request.enterIssued &&
        source === "compact" &&
        sessionId === request.sessionId
          ? { kind: "proof", at: this.deps.clock.now() }
          : {
              kind: "invalid",
              why:
                sessionId === request.sessionId
                  ? `a SessionStart ${source ?? "(no source)"} for this session came${request.enterIssued ? " instead of a compact" : ", not from these keys"}`
                  : `a SessionStart ${source ?? "(no source)"} came for another session (${short(sessionId)}), not this one`,
            };
      return;
    }
    if (request.state === "fired") {
      if (source === "compact" && sessionId === request.sessionId) {
        const after =
          request.firedAt === null
            ? 0
            : this.deps.clock.now() - request.firedAt;
        this.settle(
          request,
          "done",
          `Claude Code reported this session's compact ${Math.round(after / 1_000)} s after the /compact was typed`,
        );
        return;
      }
      this.settle(
        request,
        "failed",
        sessionId === request.sessionId
          ? `a SessionStart ${source ?? "(no source)"} for this session came instead of a compact`
          : `a SessionStart ${source ?? "(no source)"} came for another session (${short(sessionId)}), not this one`,
      );
      return;
    }
    if (
      request.state === "armed" &&
      source === "compact" &&
      sessionId === request.sessionId
    ) {
      this.settle(
        request,
        "cancelled",
        "a compaction ran before the seam came: the context it meant to compact is gone",
      );
    }
  }

  /** The PreCompact hook's ask: a manual one after the keys is corroboration, not proof. */
  public precompact(ear: string, sessionId: string, trigger: unknown): void {
    const request = this.requests.get(ear);
    if (
      (request?.state === "fired" ||
        (request?.state === "firing" && request.enterIssued)) &&
      request.sessionId === sessionId &&
      trigger === "manual" &&
      request.precompactAt === null
    ) {
      request.precompactAt = this.deps.clock.now();
    }
  }

  /**
   * A shim attached for `sessionId` (#241 item 3): read the configured target once and
   * keep what it names, for ear_status. Nothing when compaction is off or the session is
   * unknown. The answer is kept only if that session still holds the ear when it comes.
   */
  public attached(ear: string, sessionId: string | undefined): void {
    this.targetChecks.delete(ear);
    this.targetCheckPending.delete(ear);
    const config = this.deps.config(ear);
    const target = config?.compaction.tmuxTarget ?? null;
    if (
      this.stopped ||
      sessionId === undefined ||
      !config ||
      !targetCan(config.target, "requestCompaction") ||
      !config.compaction.enabled ||
      target === null
    ) {
      return;
    }
    const seq = (this.targetCheckSeq += 1);
    this.targetCheckPending.set(ear, seq);
    const socket = config.compaction.tmuxSocket;
    const argv = (...rest: string[]) =>
      socket === null ? rest : ["-S", socket, ...rest];
    const hint = `an elective compaction would not fire; check ears.${ear}.compaction.tmuxTarget`;
    void readPaneIdentity(this.deps.tmux, argv, target)
      .then((pane) => {
        if (this.stopped || this.targetCheckPending.get(ear) !== seq) {
          return;
        }
        this.targetCheckPending.delete(ear);
        const pids = this.deps.hostPids(ear, sessionId);
        if (pids === undefined) {
          // Another session holds the ear now, or none: its own attach checks again.
          return;
        }
        const base = { at: this.deps.clock.now(), sessionId, target };
        let check: TargetCheck;
        if (pane.kind === "unreadable") {
          check = {
            ...base,
            state: "unreadable",
            paneId: null,
            why: `${pane.why}; ${hint}`,
          };
        } else if (pids.length === 0) {
          check = {
            ...base,
            state: "no-pids",
            paneId: pane.paneId,
            why: "the shim gave no host pids, so frond-ear can't prove the pane runs this session",
          };
        } else if (!pids.includes(pane.panePid)) {
          check = {
            ...base,
            state: "not-this-session",
            paneId: pane.paneId,
            why: `${target} names ${pane.paneId}, whose pid is not among the shim's ancestors; ${hint}`,
          };
        } else {
          check = { ...base, state: "ok", paneId: pane.paneId, why: null };
        }
        this.targetChecks.set(ear, check);
        if (check.state !== "ok") {
          this.deps.log("warn", "elective.target_check", {
            ear,
            session: short(sessionId),
            state: check.state,
            why: check.why,
          });
        }
      })
      .catch(() => {
        if (this.targetCheckPending.get(ear) === seq) {
          this.targetCheckPending.delete(ear);
        }
      });
  }

  /** Another session holds the ear now: an armed request is moot. */
  public sessionChanged(ear: string, sessionId: string | undefined): void {
    // A check read for another session (a /clear or /resume on the same shim) is not the
    // holder's now (🌿 on #244); a pending one is dropped when it answers.
    if (this.targetChecks.get(ear)?.sessionId !== sessionId) {
      this.targetChecks.delete(ear);
    }
    const request = this.requests.get(ear);
    if (
      request &&
      request.sessionId !== sessionId &&
      request.state === "armed"
    ) {
      this.settle(request, "cancelled", "another session holds the ear now");
    }
  }

  /** The session set a hold: says not now. Returns whether a request was cancelled. */
  public holdSet(ear: string, sessionId: string): boolean {
    const request = this.requests.get(ear);
    if (request?.sessionId === sessionId && request.state === "armed") {
      this.settle(request, "cancelled", "a hold_compaction hold was set");
      return true;
    }
    return false;
  }

  public firing(ear: string): boolean {
    return this.requests.get(ear)?.state === "firing";
  }

  /**
   * Whether a request for the ear is armed, firing or fired (not settled yet): an account
   * swap (#181) never arms or stops the seat meanwhile.
   */
  public busy(ear: string): boolean {
    return this.requests.has(ear);
  }

  /** Whether request_compaction can arm on the ear at all: a claude-channel ear, enabled, with its pane. */
  public enabled(ear: string): boolean {
    const config = this.deps.config(ear);
    return (
      config !== undefined &&
      targetCan(config.target, "requestCompaction") &&
      config.compaction.enabled &&
      config.compaction.tmuxTarget !== null
    );
  }

  /**
   * What the pressure hook's lines may offer (#263): the elective seam, when it is enabled
   * and nothing is already in flight for the ear, with the seat's explicit window if its
   * operator stated one. Undefined: no offer, and the lines read as before.
   */
  public offer(
    ear: string,
    sessionId: string,
  ): { autoCompactWindowTokens?: number } | undefined {
    // Never offer what request() would refuse now (#263 review): one in flight, the
    // cooldown, or this session's own standing hold. (An account swap is the daemon's.)
    if (
      !this.enabled(ear) ||
      this.requests.has(ear) ||
      this.deps.clock.now() < (this.cooldownUntil.get(ear) ?? 0) ||
      this.deps.holdActive(ear, sessionId)
    ) {
      return undefined;
    }
    const window = this.deps.config(ear)?.compaction.autoCompactWindowTokens;
    return window !== undefined ? { autoCompactWindowTokens: window } : {};
  }

  /** ear_status's view: the state, never the focus text. */
  public view(ear: string): object {
    const enabled = this.enabled(ear);
    const request = this.requests.get(ear);
    const last = this.last.get(ear);
    return {
      enabled,
      state: request?.state ?? (enabled ? "idle" : "off"),
      // The seat's explicit window as its operator stated it (#263), or null: the pressure
      // lines give a percentage only with one.
      autoCompactWindowTokens:
        this.deps.config(ear)?.compaction.autoCompactWindowTokens ?? null,
      request: request
        ? {
            session: short(request.sessionId),
            reason: request.reason,
            focusChars: [...request.focus].length,
            requestedAt: request.requestedAt,
            armExpiresAt: request.armExpiresAt,
            stopsSeen: request.stopsSeen,
            skips: request.skips,
            lastSkip: request.lastSkip,
            reading: request.reading,
            firedAt: request.firedAt,
            precompactAt: request.precompactAt,
          }
        : null,
      last: last
        ? {
            state: last.state,
            at: last.at,
            why: last.why,
            session: short(last.sessionId),
            reason: last.reason,
            requestedAt: last.requestedAt,
          }
        : null,
      cooldownUntil: this.cooldownUntil.get(ear) ?? null,
      targetCheck: this.targetView(ear, enabled),
    };
  }

  /**
   * The attach-time read of the target (#241 item 3): null when compaction is off, or
   * nothing was read for the session holding the ear now; "pending" while tmux answers.
   */
  private targetView(ear: string, enabled: boolean): object | null {
    if (!enabled) {
      return null;
    }
    if (this.targetCheckPending.has(ear)) {
      return { state: "pending" };
    }
    const check = this.targetChecks.get(ear);
    if (!check) {
      return null;
    }
    return {
      state: check.state,
      at: check.at,
      session: short(check.sessionId),
      target: check.target,
      paneId: check.paneId,
      why: check.why,
    };
  }

  private settle(
    request: Request,
    state: Outcome,
    why: string,
    tell = true,
  ): void {
    const { ear, sessionId } = request;
    if (this.requests.get(ear) !== request) {
      return;
    }
    this.requests.delete(ear);
    this.deps.timers.clearTimeout(request.timer);
    if (request.seamTimer !== undefined) {
      this.deps.timers.clearTimeout(request.seamTimer);
    }
    const now = this.deps.clock.now();
    this.last.set(ear, {
      state,
      at: now,
      why,
      sessionId,
      reason: request.reason,
      requestedAt: request.requestedAt,
    });
    this.cooldownUntil.set(ear, now + ELECTIVE_LIMITS.cooldownMs);
    this.release(request);
    this.deps.log(
      state === "done" ? "info" : "warn",
      "compaction.elective_settled",
      {
        ear,
        session: short(sessionId),
        state,
        why,
        stopsSeen: request.stopsSeen,
        skips: request.skips,
      },
    );
    if (tell) {
      const next =
        state === "done"
          ? "Your letters come back as their own events."
          : "Nothing was retried; request_compaction again if you still want one.";
      this.deps.tell(
        ear,
        sessionId,
        state,
        `frond-ear: your elective compaction (${request.reason}) is ${state}: ${why}. ${next}`,
      );
    }
  }

  /** Drops every timer (daemon shutdown). Requests are memory only and go with it. */
  public shutdown(): void {
    this.stopped = true;
    for (const request of this.requests.values()) {
      this.deps.timers.clearTimeout(request.timer);
      if (request.seamTimer !== undefined) {
        this.deps.timers.clearTimeout(request.seamTimer);
      }
    }
  }
}
