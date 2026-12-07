/**
 * Copilot CLI's launch consent for the frond-ear extension (#198). Since 1.0.122 Copilot
 * asks before it launches an extension, and an unattended lane has nobody to answer. Its
 * "always allow in this repo" option writes one entry into
 * `$COPILOT_HOME/permissions-config.json`, and with it the extension launches with no
 * prompt in that directory (read back live on #198):
 *
 *   { "locations": { "<dir>": { "tool_approvals": [
 *     { "kind": "extension-permission-access", "extensionName": "user:frond-ear" } ] } } }
 *
 * `allowExtensionIn` merges that same entry for each lane dir: never another location,
 * never "any folder", nothing else dropped. Per-tool approvals have no such entry
 * (#198's readback), so nothing here pre-approves a tool.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const EXTENSION_NAME = "user:frond-ear";
export const LAUNCH_KIND = "extension-permission-access";
export const LOCK_REFUSAL = "a Copilot session may be writing; stop it first";

/** Where Copilot CLI keeps its state: $COPILOT_HOME, else ~/.copilot. */
export function copilotHome(env: NodeJS.ProcessEnv): string {
  return env.COPILOT_HOME || join(env.HOME || homedir(), ".copilot");
}

export function permissionsFile(home: string): string {
  return join(home, "permissions-config.json");
}

/** A lane dir as Copilot keys it: absolute and real (symlinks resolved), and a directory. */
export function resolveLaneDir(dir: string, cwd = process.cwd()): string {
  let real: string;
  try {
    real = realpathSync(resolve(cwd, dir));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new Error(
      `--allow-in ${dir}: ${typeof code === "string" ? code : "cannot be resolved"}`,
    );
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`--allow-in ${dir}: not a directory (${real})`);
  }
  return real;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLaunchEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.kind === LAUNCH_KIND &&
    value.extensionName === EXTENSION_NAME
  );
}

/**
 * The file's content, or an empty one when it doesn't exist. Anything that isn't the
 * shape Copilot wrote refuses: a merge into a file it can't read whole would drop
 * someone's entries.
 */
function readPermissions(file: string): Record<string, unknown> {
  if (!existsSync(file)) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `${file} is not JSON this command can merge into (${error instanceof Error ? error.name : "unreadable"}); nothing written`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`${file} is not a JSON object; nothing written`);
  }
  if (parsed.locations !== undefined && !isRecord(parsed.locations)) {
    throw new Error(`${file}: locations is not an object; nothing written`);
  }
  return parsed;
}

/** Which of `dirs` hold the launch entry in `content`. */
function allowedIn(content: Record<string, unknown>, dir: string): boolean {
  const locations = isRecord(content.locations) ? content.locations : {};
  const location = locations[dir];
  return (
    isRecord(location) &&
    Array.isArray(location.tool_approvals) &&
    location.tool_approvals.some(isLaunchEntry)
  );
}

export interface AllowResult {
  file: string;
  added: string[];
  already: string[];
  /** Each dir's location as read back from the file after the write. */
  readBack: Record<string, unknown>;
}

/**
 * Merge the launch entry for each of `dirs` (already resolved) into Copilot's
 * permissions-config.json. Refuses while Copilot's transaction lock exists, checked
 * again just before the rename. Writes a temp file at 0600 and renames it over, then
 * reads the file back: a dir the readback doesn't show allowed is an error.
 */
export function allowExtensionIn(home: string, dirs: string[]): AllowResult {
  const file = permissionsFile(home);
  const lock = `${file}.transaction.lock`;
  if (existsSync(lock)) {
    throw new Error(`${lock} exists: ${LOCK_REFUSAL}`);
  }
  const content = readPermissions(file);
  const locations: Record<string, unknown> = isRecord(content.locations)
    ? { ...content.locations }
    : {};
  const added: string[] = [];
  const already: string[] = [];
  for (const dir of [...new Set(dirs)]) {
    const location = locations[dir];
    if (location !== undefined && !isRecord(location)) {
      throw new Error(
        `${file}: the location for ${dir} is not an object; nothing written`,
      );
    }
    const approvals = location?.tool_approvals;
    if (approvals !== undefined && !Array.isArray(approvals)) {
      throw new Error(
        `${file}: tool_approvals for ${dir} is not a list; nothing written`,
      );
    }
    if (approvals?.some(isLaunchEntry)) {
      already.push(dir);
      continue;
    }
    locations[dir] = {
      ...location,
      tool_approvals: [
        ...(approvals ?? []),
        { kind: LAUNCH_KIND, extensionName: EXTENSION_NAME },
      ],
    };
    added.push(dir);
  }
  if (added.length > 0) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const temp = `${file}.frond-ear.${process.pid}.tmp`;
    writeFileSync(
      temp,
      `${JSON.stringify({ ...content, locations }, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
    try {
      if (existsSync(lock)) {
        throw new Error(`${lock} exists: ${LOCK_REFUSAL}`);
      }
      chmodSync(temp, 0o600);
      renameSync(temp, file);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // already gone
      }
      throw error;
    }
  }
  const after = readPermissions(file);
  const readBack: Record<string, unknown> = {};
  for (const dir of [...added, ...already]) {
    if (!allowedIn(after, dir)) {
      throw new Error(
        `${file} read back without the launch entry for ${dir}; a Copilot session may have rewritten it: stop it and run this again`,
      );
    }
    readBack[dir] = (after.locations as Record<string, unknown>)[dir];
  }
  return { file, added, already, readBack };
}

/**
 * Which of `dirs` lack the launch entry, or why the file couldn't be read. For doctor
 * (#198): read-only.
 */
export function laneDirsWithoutLaunch(
  home: string,
  dirs: readonly string[],
): { missing: string[]; unreadable?: string } {
  let content: Record<string, unknown>;
  try {
    content = readPermissions(permissionsFile(home));
  } catch (error) {
    return {
      missing: [...dirs],
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
  return { missing: dirs.filter((dir) => !allowedIn(content, dir)) };
}

/**
 * The lane dirs a frond-ear extension install recorded for `ear` (config.json
 * `allowIn`), or undefined when that home's extension is another ear's or recorded none.
 */
export function recordedLaneDirs(
  home: string,
  ear: string,
): string[] | undefined {
  try {
    const config = JSON.parse(
      readFileSync(
        join(home, "extensions", "frond-ear", "config.json"),
        "utf8",
      ),
    ) as unknown;
    if (!isRecord(config) || config.ear !== ear) return undefined;
    const dirs = config.allowIn;
    return Array.isArray(dirs) &&
      dirs.length > 0 &&
      dirs.every((dir) => typeof dir === "string")
      ? (dirs as string[])
      : undefined;
  } catch {
    return undefined;
  }
}
