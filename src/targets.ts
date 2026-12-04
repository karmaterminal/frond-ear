/**
 * What each ear target can do (#177 P0): one row per `target`, read by the Copilot
 * installer's tool list and by the daemon's refusals. A target that can't do something
 * refuses it with the row's reason rather than pretending to.
 *
 * Planned rows, added when something reads them: how letters come back after a
 * compaction (release mode), how context pressure is read, how quota is read, and what
 * ties a hook to the session's process.
 *
 * No runtime imports: shim.ts re-exports CLAUDE_ONLY_TOOLS from here, so importing shim.ts
 * here would make a cycle.
 */
import type { EarTarget } from "./config.ts";

/** Something a target either can do or can't, with the reason it can't. */
export type Capability = "holdCompaction" | "requestCompaction";

/** `true`, or why not: a short reason a refusal quotes. */
export type Verdict = true | { readonly no: string };

export interface TargetCapabilities {
  /** How events reach the session: pushed in as they arrive, or pulled by the session. */
  readonly events: "push" | "pull";
  /** hold_compaction (#107): a pre-compaction hook that can block an auto compaction. */
  readonly holdCompaction: Verdict;
  /** request_compaction (#176): a post-compaction hook that proves the compaction ran. */
  readonly requestCompaction: Verdict;
}

export const TARGET_CAPABILITIES: Readonly<
  Record<EarTarget, TargetCapabilities>
> = {
  "claude-channel": {
    events: "push",
    holdCompaction: true,
    requestCompaction: true,
  },
  "copilot-extension": {
    events: "push",
    holdCompaction: {
      no: "Copilot CLI's preCompact hook only notifies and can't block a compaction, so nothing could enforce a hold (#177)",
    },
    requestCompaction: {
      no: "Copilot CLI has /compact too, but no post-compaction hook (its sessionStart doesn't fire on a compaction, and preCompact only notifies), so nothing could prove the compaction happened (#177)",
    },
  },
};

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

/** The tools a session on `target` is offered: `tools` without those it can't serve. */
export function toolsForTarget<T extends { readonly name: string }>(
  target: EarTarget,
  tools: readonly T[],
): T[] {
  return tools.filter((tool) => {
    const capability = TOOL_CAPABILITY[tool.name];
    return capability === undefined || targetCan(target, capability);
  });
}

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
