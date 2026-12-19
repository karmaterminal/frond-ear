/**
 * What each ear target can do (#177 P0): one row per `target`, read by the Copilot
 * installer's tool list and by the daemon's refusals. A target that can't do something
 * refuses it with the row's reason rather than pretending to.
 *
 * Planned rows, added when something reads them: how quota is read, and what ties a hook
 * to the session's process.
 *
 * No runtime imports: shim.ts re-exports CLAUDE_ONLY_TOOLS from here, so importing shim.ts
 * here would make a cycle.
 */
import type { EarTarget } from "./config.ts";

/** Something a target either can do or can't, with the reason it can't. */
export type Capability = "holdCompaction" | "requestCompaction" | "afterTurn";

/** `true`, or why not: a short reason a refusal quotes. */
export type Verdict = true | { readonly no: string };

export interface LetterReturn {
  /**
   * What fires the release after a compaction: Claude Code's SessionStart hook
   * (`frond-ear release --hook`, source=compact), or the Copilot extension's tail of its
   * own session's events.jsonl (a `session.compaction_complete` row, #177 C1). Either way
   * the daemon's release pushes the letters as kind="letter" events.
   */
  readonly via: "session-start-hook" | "events-jsonl-push" | "pull";
  /** The clause leave_letter's result quotes: when the letter comes back. */
  readonly when: string;
}

export interface PressureSource {
  /**
   * Where the readings come from, both sent as the same `pressure` report (#98):
   * Claude Code's or Codex CLI's hooks reading its transcript (`frond-ear pressure --hook`;
   * Codex's rollout since #177 X3), or the
   * Copilot extension reading its session's events.jsonl compaction rows, plus the
   * in-process `session.usage_info` when the session offers it (#177 C3).
   */
  readonly from: "transcript-hook" | "events-jsonl" | "none";
  /**
   * Whether the session itself is warned at a band. Claude Code's hooks print the band
   * line (PostToolUse, UserPromptSubmit) and the Stop nudge into the session's own
   * context, which starts no turn. On Copilot CLI an enqueued push starts a turn, so the
   * extension pushes no warning: the report and ear_status.pressure's bands are visible to
   * peers and to ear_status, and the session is never told (🌿 on #200).
   */
  readonly warnings: "hook-output" | "none";
  /**
   * Whether `idleCompactDueAt` means anything: Claude Code compacts an idle session on
   * its one-hour prompt cache (IDLE_COMPACT, src/daemon.ts). Nothing says Copilot CLI
   * does, so its ears show none rather than Claude's forecast.
   */
  readonly idleCompactForecast: boolean;
}

export interface TargetCapabilities {
  /** How events reach the session: pushed in as they arrive, or pulled by the session. */
  readonly events: "push" | "pull";
  /** How letters (#88) come back after a compaction. */
  readonly letters: LetterReturn;
  /** How context pressure (#98) is read. */
  readonly pressure: PressureSource;
  /** hold_compaction (#107): a pre-compaction hook that can block an auto compaction. */
  readonly holdCompaction: Verdict;
  /** request_compaction (#176): a post-compaction hook that proves the compaction ran. */
  readonly requestCompaction: Verdict;
  /**
   * after_turn_seconds on schedule and promise (#263): a Stop hook that reports the
   * holder's own turn end (`frond-ear compact-seam --hook`), naming the holder's session.
   */
  readonly afterTurn: Verdict;
}

export const TARGET_CAPABILITIES: Readonly<
  Record<EarTarget, TargetCapabilities>
> = {
  "claude-channel": {
    events: "push",
    letters: {
      via: "session-start-hook",
      when: "when the seat's SessionStart hook runs frond-ear release",
    },
    pressure: {
      from: "transcript-hook",
      warnings: "hook-output",
      idleCompactForecast: true,
    },
    holdCompaction: true,
    requestCompaction: true,
    afterTurn: true,
  },
  "copilot-extension": {
    events: "push",
    letters: {
      via: "events-jsonl-push",
      when: "when the frond-ear Copilot extension reads the compaction's session.compaction_complete row in this session's events.jsonl and asks for the release (Copilot CLI has no post-compaction hook)",
    },
    pressure: {
      from: "events-jsonl",
      warnings: "none",
      idleCompactForecast: false,
    },
    holdCompaction: {
      no: "Copilot CLI's preCompact hook only notifies and can't block a compaction, so nothing could enforce a hold (#177)",
    },
    requestCompaction: {
      no: "Copilot CLI has /compact too, but no post-compaction hook (its sessionStart doesn't fire on a compaction, and preCompact only notifies), so nothing could prove the compaction happened (#177)",
    },
    afterTurn: {
      no: "nothing reports a Copilot CLI turn's end to frond-ear (no Stop hook runs frond-ear compact-seam), so an after-turn wake could never be armed (#263)",
    },
  },
  // #177 X0: tools only. Codex CLI is an MCP client, but no way is known yet to put an
  // event into a running session without starting a turn (X1), so the daemon pushes it
  // nothing: messages wait for inbox, letters for letters pull, wakes for schedules owed.
  codex: {
    events: "pull",
    letters: {
      via: "pull",
      when: "in the SessionStart hook's output after the compaction (frond-ear release --hook), or when this session calls letters with pull: true",
    },
    // #177 X3: Codex hands PostToolUse and UserPromptSubmit hooks the same session_id and
    // transcript_path, and takes the same added context back, so `frond-ear pressure
    // --hook` reads its rollout (token_count rows) and warns in the session's own context
    // without starting a turn. Nothing says Codex compacts an idle session on a cache
    // timer, so no idle forecast.
    pressure: {
      from: "transcript-hook",
      warnings: "hook-output",
      idleCompactForecast: false,
    },
    holdCompaction: {
      no: "no Codex CLI hook is wired to block a compaction yet; X4 waits on a live run showing what a stopped compaction does (#177)",
    },
    requestCompaction: {
      no: "Codex CLI's /compact takes no focus text and nothing wired yet proves a compaction ran (#177 X5)",
    },
    afterTurn: {
      no: "no Codex CLI hook reports this session's turn end to frond-ear under the holder's own session id, so an after-turn wake could never be armed (#263)",
    },
  },
};

/**
 * Whether the daemon pushes events to an ear on `target`: every target but one whose row
 * says pull (#177 X0). A target with no row (config.ts refuses one; only a test or a
 * mismatched build hands it in) is pushed to as before, since pushing was the daemon's
 * only way until X0.
 */
export function targetHears(target: EarTarget): boolean {
  return !(
    Object.hasOwn(TARGET_CAPABILITIES, target) &&
    TARGET_CAPABILITIES[target].events === "pull"
  );
}

/**
 * When a letter left on `target` comes back, as leave_letter's result says it. A target
 * with no row has no known way back, and says so rather than promising one.
 */
export function letterReturn(target: EarTarget): string {
  const row = Object.hasOwn(TARGET_CAPABILITIES, target)
    ? TARGET_CAPABILITIES[target]
    : undefined;
  return (
    row?.letters.when ??
    `but frond-ear knows no way to release it on target ${String(target)}`
  );
}

/** Whether an ear on `target` gets Claude Code's idle-compaction forecast; no row, none. */
export function idleCompactForecast(target: EarTarget): boolean {
  return Object.hasOwn(TARGET_CAPABILITIES, target)
    ? TARGET_CAPABILITIES[target].pressure.idleCompactForecast
    : false;
}

/** The shim tools that work only where the target has a capability. */
export const TOOL_CAPABILITY: Readonly<Record<string, Capability>> = {
  hold_compaction: "holdCompaction",
  request_compaction: "requestCompaction",
};

/**
 * Why `target` can't do `capability`, or null when it can. A target with no row (a
 * daemon handed a config its own parser would refuse) can do nothing: fail closed.
 */
export function targetCannot(
  target: EarTarget,
  capability: Capability,
): string | null {
  const row = Object.hasOwn(TARGET_CAPABILITIES, target)
    ? TARGET_CAPABILITIES[target]
    : undefined;
  if (row === undefined) {
    return `frond-ear has no capability row for target ${String(target)}`;
  }
  const verdict = row[capability];
  return verdict === true ? null : verdict.no;
}

export function targetCan(target: EarTarget, capability: Capability): boolean {
  return targetCannot(target, capability) === null;
}

/**
 * The tools a session on `target` is offered: `tools` without those it can't serve, and
 * leave_letter's description saying how a letter comes back on this target, not on
 * Claude Code (#201). The shared description names claude-channel's way back.
 */
/**
 * A pull target's tool descriptions (#177 X0, 🌻 on #219): each sentence that promises a
 * push is rewritten to say how to read instead. Each `from` occurs once in its tool's
 * description; a test fails if a description drifts from it. A first sentence that says a
 * turn or a wake will come is rewritten whole (#237): on a pull target nothing starts a
 * turn, so a due wake waits until the session next checks schedules.
 */
export const PULL_DESCRIPTION_REWRITES: ReadonlyArray<
  readonly [tool: string, from: string, to: string]
> = [
  [
    "leave_letter",
    'gives it back to this same session as a kind="letter" channel event after its next compaction',
    "gives it back to this same session after its next compaction",
  ],
  [
    "schedule",
    "Ask for a later turn of your own, and you can keep working meanwhile; when it comes, check whether the next step still makes sense.",
    "Leave yourself a note due at a time or on a period; nothing starts a turn here, so it waits until you next check schedules. You can keep working meanwhile; when you read it, check whether the next step still makes sense.",
  ],
  [
    "schedule",
    "Each call is its own turn: come back",
    "Each call is its own note: come back",
  ],
  [
    "schedule",
    'and pushes it as a kind="wake" event carrying your note, quoted',
    "carrying your note, quoted (nothing is pushed to this target: schedules with owed: true reads it)",
  ],
  [
    "schedule",
    "It comes back on every attach, and hourly while you hold the ear, until you ack that event's nonce, which settles exactly what the event showed",
    "It stays owed until you ack the nonce schedules shows, which settles exactly what it showed",
  ],
  [
    "wake_on",
    "Ask for one turn when something you're waiting on happens on GitHub, instead of polling; you can keep working meanwhile.",
    "Leave yourself a note due when something you wait on happens on GitHub; nothing starts a turn here, so it waits until you check schedules. Instead of polling, you can keep working meanwhile.",
  ],
  [
    "schedules",
    "See, read or cancel the later turns you asked for with schedule or wake_on.",
    "See, read or cancel the notes you set with schedule or wake_on; check owed: true when a turn starts to read any that came due.",
  ],
  [
    "promise",
    "A provisional later turn that also re-checks what you're counting on, and asks you then whether it's still wanted; drop or revise it freely.",
    "A provisional later look that re-checks what you're counting on; nothing starts a turn here, so when due it waits until you check schedules. It asks you then whether it's still wanted; drop or revise it freely.",
  ],
  [
    "promise",
    "For a plain later turn, schedule is lighter.",
    "For a plain later note, schedule is lighter.",
  ],
  [
    "promise",
    'wakes you (kind="wake", promise_id)',
    "owes you a wake (read with schedules owed: true; promise_id)",
  ],
  // wake_grant on a pull target: nothing starts a turn and nothing is pushed (🕯 on #239).
  [
    "wake_grant",
    "When a station's other records on one stream should wake you for a while, not only its alarms, grant that yourself.",
    "A grant lets a station's other records on one stream, not only its alarms, count as wakes for a while; nothing starts a turn or is pushed on this target, so read them with hear.",
  ],
  [
    "wake_grant",
    "wakes you only with a verified alarm",
    "counts only a verified alarm as a wake",
  ],
  [
    "wake_grant",
    "and the next push names it as a local omission",
    "and nothing is pushed to this target to name it",
  ],
  // inbox marks what it shows seen and carries no batch_id (#177 live run, 🕯 on #225).
  [
    "reply",
    "Pass the event's chat_id and batch_id.",
    "Pass the chat_id inbox shows. A message read with inbox has no batch_id (inbox already marked it seen), so leave batch_id out; to quote-reply, pass its msg id as reply_to.",
  ],
  [
    "react",
    "Pass the event's batch_id so the batch is marked seen.",
    "A message read with inbox has no batch_id and is already marked seen, so leave batch_id out.",
  ],
  [
    "ack",
    "Pass chat_id and the event's batch_id: without chat_id it covers every chat of this ear, and without batch_id everything delivered so far.",
    "inbox already marks what it shows seen, so a message read with it needs no ack and has no batch_id to pass; without chat_id an ack covers every chat of this ear, and without batch_id everything delivered so far.",
  ],
  [
    "ear_status",
    'your ear\'s delivery "confirmed" ("pending"',
    'your ear\'s delivery "pull" (nothing is pushed to this target, so there is nothing to confirm; a push target reads "confirmed", or "pending"',
  ],
  // set_attention on a pull target: nothing comes through a silence, because nothing is
  // pushed at all; each kind is read by its own tool (🌫 on #240, #238 item 10).
  [
    "set_attention",
    "Only attach (the delivery handshake), detached, and what you set yourself (your wakes, your letters, your request_compaction's outcome) come through.",
    "Nothing is pushed to this target, so nothing comes through a silence either: read messages with inbox, your letters with letters (pull: true) and your wakes with schedules (owed: true).",
  ],
  // set_attention on a pull target: no canticle record is pushed, silence or not (#238).
  [
    "set_attention",
    "Silence for everything also mutes canticle pushes, for good: a canticle record first heard during it is never pushed, even after the silence lifts (hear still reads it while it is live); a note that a record already pushed to you was withdrawn waits and goes when it lifts, if within the hour it lives.",
    "Nothing is pushed to this target, canticle records included, so a silence holds back no push here: hear reads what stations broadcast while it is live.",
  ],
];

/**
 * A pull target's parameter descriptions (#238), as PULL_DESCRIPTION_REWRITES does for the
 * tools': each `from` occurs once in that property's description.
 */
export const PULL_PROPERTY_REWRITES: ReadonlyArray<
  readonly [tool: string, property: string, from: string, to: string]
> = [
  [
    "set_attention",
    "mode",
    "room: every message wakes you; mentions: only @mentions, replies to the bot, configured mention patterns and DMs wake you, the rest arrives as context; silent: stored for inbox only",
    "room, mentions and silent narrow what a pushed session is sent; nothing is pushed to this target, so inbox reads every message whatever the mode",
  ],
];

export function toolsForTarget<
  T extends { readonly name: string; readonly description?: string },
>(target: EarTarget, tools: readonly T[]): T[] {
  const claude = `(${letterReturn("claude-channel")})`;
  const own = `(${letterReturn(target)})`;
  return tools
    .filter((tool) => {
      const capability = TOOL_CAPABILITY[tool.name];
      return capability === undefined || targetCan(target, capability);
    })
    .map((tool) =>
      tool.name === "leave_letter" &&
      own !== claude &&
      typeof tool.description === "string" &&
      tool.description.includes(claude)
        ? { ...tool, description: tool.description.replace(claude, own) }
        : tool,
    )
    .map((tool) => {
      if (targetHears(target) || typeof tool.description !== "string") {
        return tool;
      }
      let description = tool.description;
      for (const [name, from, to] of PULL_DESCRIPTION_REWRITES) {
        if (name === tool.name) {
          description = description.replace(from, to);
        }
      }
      return description === tool.description ? tool : { ...tool, description };
    })
    .map((tool) => {
      // The batch_id property every Discord tool shares speaks of <channel> events: on a
      // pull target it says instead that inbox gives none (🕯 on #225). Other properties
      // that promise a push are rewritten as their tools' descriptions are (#238).
      const schema = (
        tool as { inputSchema?: { properties?: Record<string, unknown> } }
      ).inputSchema;
      const properties = schema?.properties;
      if (targetHears(target) || schema === undefined || !properties) {
        return tool;
      }
      const rewritten: Record<string, unknown> = { ...properties };
      if (properties.batch_id !== undefined) {
        rewritten.batch_id = {
          ...(properties.batch_id as object),
          description: PULL_BATCH_ID,
        };
      }
      for (const [name, property, from, to] of PULL_PROPERTY_REWRITES) {
        const current = rewritten[property] as
          | { description?: unknown }
          | undefined;
        if (name === tool.name && typeof current?.description === "string") {
          rewritten[property] = {
            ...current,
            description: current.description.replace(from, to),
          };
        }
      }
      const changed = Object.keys(properties).some(
        (key) => rewritten[key] !== properties[key],
      );
      return changed
        ? { ...tool, inputSchema: { ...schema, properties: rewritten } }
        : tool;
    });
}

/** The batch_id property's text on a pull target, where inbox marks seen and gives none. */
export const PULL_BATCH_ID =
  "Leave this out for a message read with inbox: inbox carries no batch_id and has already marked what it showed seen. Only an event that names a batch_id takes one, copied whole.";

/** Gated tools only claude-channel can serve; derived, kept for older readers. */
export const CLAUDE_ONLY_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_CAPABILITY)
    .filter(([, capability]) =>
      (Object.keys(TARGET_CAPABILITIES) as EarTarget[]).every(
        (target) =>
          targetCan(target, capability) === (target === "claude-channel"),
      ),
    )
    .map(([name]) => name),
);
