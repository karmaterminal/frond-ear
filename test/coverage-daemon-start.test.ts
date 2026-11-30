// frond-ear#162, 🌿's P3 on #163: the daemon never fails to start because of coverage. A
// corrupt coverage.db leaves coverage refusing (or off, logged canticle.coverage_refused), and
// the ear still starts and attaches. Real processes on a temp state directory; Discord and the
// canticle host daemon are unreachable addresses, never the network or the host socket.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { CoverageRecorder, CoverageStore } from "../src/canticle/coverage.ts";
import { coverageOwner } from "../src/canticle/coverage.ts";
import { LineConnection } from "../src/protocol.ts";
import { BOT, CHANNEL, PRINCIPAL } from "./helpers.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const EAR = "g";

async function waitFor<T>(
  probe: () => T | undefined,
  what: string,
  ms = 15_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A short directory (unix socket paths are short) with config and a coverage.db beside the database. */
function setup() {
  const directory = mkdtempSync(join(tmpdir(), "fe-covstart-"));
  const state = join(directory, "s");
  mkdirSync(state);
  const database = join(state, "ear.db");
  const socket = join(directory, "d.sock");
  const configPath = join(directory, "frond-ear.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      botUserId: BOT,
      principals: [PRINCIPAL],
      ears: {
        [EAR]: {
          target: "claude-channel",
          channels: { [CHANNEL]: "mentions" },
        },
      },
      canticle: {
        enabled: true,
        source: "host-daemon",
        hostSocket: join(directory, "no-host.sock"),
        tune: { [EAR]: ["ops:a"] },
        coverage: { enabled: true },
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("FROND_EAR_") && !key.startsWith("DISCORD_"))
      env[key] = value;
  }
  Object.assign(env, {
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: directory,
    FROND_EAR_CONFIG: configPath,
    FROND_EAR_DATABASE: database,
    FROND_EAR_ATTACHMENTS: join(directory, "attachments"),
    FROND_EAR_SOCKET: socket,
    // Placeholder token; both Discord addresses refuse at once (port 9 on loopback).
    DISCORD_BOT_TOKEN: "placeholder-not-a-token",
    DISCORD_GATEWAY_URL: "ws://127.0.0.1:9",
    DISCORD_API_BASE: "http://127.0.0.1:9",
  });
  const coveragePath = join(state, "coverage.db");
  const owner = coverageOwner({ databasePath: database, endpoint: socket });
  return { directory, socket, env, coveragePath, owner };
}

/** A coverage.db this daemon owns, with one interval of history. */
function history(path: string, owner: string): void {
  let at = 1_790_000_000_000;
  let mono = 10_000;
  const rec = new CoverageRecorder({
    store: new CoverageStore(path, owner),
    contract: "host-daemon/1",
    ears: [EAR],
    now: () => at,
    monotonic: () => mono,
  });
  const OK = {
    source: "host-daemon" as const,
    state: "connected",
    listener: "listening" as const,
    landed: true,
    snapshot: "complete",
    health: "ok",
    reasons: [],
    muted: false,
    breaker: "closed",
    run: "run-a",
    conn: 1,
  };
  let seq = 0;
  for (const more of [
    { cause: "tune" as const, tune: { [EAR]: ["ops:a"] } },
    { progress: { recSeq: 1 }, baseline: true as const },
  ]) {
    at += 1_000;
    mono += 1_000;
    rec.step({
      seq: ++seq,
      at,
      mono,
      cause: "line",
      condition: OK,
      breaks: [],
      admissions: [],
      ...more,
    });
  }
  rec.close();
}

const setCounters = (path: string, v: string) => {
  const db = new DatabaseSync(path);
  db.prepare("UPDATE meta SET v = ? WHERE k = 'counters'").run(v);
  db.close();
};

/** Attach as the ear's shim: the daemon's welcome says whether it attached. */
function attach(socket: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const s = connect(socket);
    const connection = new LineConnection(
      s,
      (raw) => {
        const reply = raw as Record<string, unknown>;
        if (reply.type === "welcome") {
          connection.close();
          resolve(reply);
        }
      },
      () => {},
    );
    s.once("connect", () =>
      connection.send({
        type: "hello",
        role: "shim",
        protocol: 1,
        ear: EAR,
      } as never),
    );
    s.once("error", reject);
  });
}

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const SHAPES: Array<{
  name: string;
  corrupt: (path: string, owner: string) => void;
  /** What the export says: refusing on a file it could not read, or off. */
  export: RegExp;
  refusedLog: boolean;
  /** The reason logged once as canticle.coverage_restore_failed (#164), if the file opened. */
  restoreFailed: string | null;
}> = [
  {
    name: "stored counters of JSON null",
    corrupt: (p, o) => {
      history(p, o);
      setCounters(p, "null");
    },
    export: /"restored": ?false/u,
    refusedLog: false,
    restoreFailed: "counters_not_counts",
  },
  {
    name: "stored counters that are not JSON",
    corrupt: (p, o) => {
      history(p, o);
      setCounters(p, "{garbage MARK_counters_3j7");
    },
    export: /"restored": ?false/u,
    refusedLog: false,
    restoreFailed: "counters_not_json",
  },
  {
    name: "a truncated file",
    corrupt: (p, o) => {
      history(p, o);
      truncateSync(p, 1_000);
    },
    export: /coverage was refused at the daemon's start/u,
    refusedLog: true,
    restoreFailed: null,
  },
  {
    // 🌿 on #166: a SQLite message can quote the file (a trigger's text, a missing table's
    // name); the refusal gives SQLite's fixed word instead.
    name: "a trigger refusing the owner row, its message a marker",
    corrupt: (p) => {
      const db = new DatabaseSync(p);
      db.exec(
        "CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TRIGGER t BEFORE INSERT ON meta WHEN NEW.k = 'owner' BEGIN SELECT RAISE(ABORT, 'MARK_ctor_q2'); END",
      );
      db.close();
    },
    export:
      /coverage was refused at the daemon's start: coverage\.db could not be opened \(sqlite: constraint failed\)/u,
    refusedLog: true,
    restoreFailed: null,
  },
  {
    name: "a view over a missing table, the table's name a marker",
    corrupt: (p) => {
      const db = new DatabaseSync(p);
      db.exec(
        "CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE MARK_gone_w8 (a); CREATE VIEW subjects AS SELECT * FROM MARK_gone_w8; DROP TABLE MARK_gone_w8",
      );
      db.close();
    },
    export:
      /coverage was refused at the daemon's start: coverage\.db could not be opened \(sqlite: [a-zA-Z ]+\)/u,
    refusedLog: true,
    restoreFailed: null,
  },
];

for (const shape of SHAPES) {
  test(`a corrupt coverage.db (${shape.name}) never stops the daemon: it starts, the ear attaches, coverage says why`, async (t) => {
    const s = setup();
    shape.corrupt(s.coveragePath, s.owner);
    const child: ChildProcess = spawn(process.execPath, [CLI, "daemon"], {
      env: s.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (c: Buffer) => (stderr += c.toString()));
    let exited: number | null | undefined;
    child.once("exit", (code) => (exited = code ?? -1));
    t.after(() => {
      if (exited === undefined) child.kill("SIGKILL");
    });
    await waitFor(
      () =>
        exited !== undefined
          ? (() => {
              throw new Error(
                `the daemon exited (${String(exited)}) instead of starting; stderr:\n${stderr}`,
              );
            })()
          : stderr.includes("daemon.listening")
            ? true
            : undefined,
      "daemon.listening",
    );
    const welcome = await attach(s.socket);
    assert.equal(welcome.attached, true, JSON.stringify(welcome));
    const out = await run(["coverage-export", "--ear", EAR], s.env);
    assert.match(out.stdout + out.stderr, shape.export);
    assert.equal(
      /canticle\.coverage_refused/u.test(stderr),
      shape.refusedLog,
      stderr,
    );
    // #164 (2): a restore failure is in the daemon's log too, once, with a fixed reason and
    // nothing of the file.
    assert.doesNotMatch(stderr + out.stdout + out.stderr, /MARK_/u);
    const failed = stderr
      .split("\n")
      .filter((l) => l.includes('"canticle.coverage_restore_failed"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(
      failed.map((l) => l.reason),
      shape.restoreFailed === null ? [] : [shape.restoreFailed],
      stderr,
    );
    child.kill("SIGTERM");
    await waitFor(() => exited, "daemon exit");
    assert.equal(exited, 0, stderr);
  });
}
