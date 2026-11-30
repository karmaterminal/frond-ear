import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  renameSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { EventStore } from "../src/store.ts";
import { probeStore, setStoreAside } from "../src/store-recovery.ts";
import { FakeClock, harness, testConfig } from "./helpers.ts";

// #115: a corrupt ledger store is set aside whole (never deleted) and a fresh one starts,
// said in ear_status. Anything that is not corruption (locked, busy, unreadable, a
// directory that can't be made) refuses as before and never moves a file.

/** 2026-11-26T14:30:05.123Z: the stamp a quarantine at this time takes. */
const AT = Date.UTC(2026, 10, 26, 14, 30, 5, 123);
const STAMP = "20261126T143005.123Z";
const ROOT = process.getuid?.() === 0;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "frond-ear-recovery-"));
}

function letter(store: EventStore, body = "owed: finish the review") {
  return store.leaveLetter({
    ear: "scribe",
    sessionId: null,
    reason: "compaction",
    body,
    bytes: body.length,
    assumed: [],
    heard: [],
    leftAt: AT - 60_000,
    expiresAt: AT + 86_400_000,
    releasesAtLeave: 0,
    copyUnchecked: null,
  });
}

/** A real store holding one letter, closed cleanly (its WAL folded in). */
function healthyStore(path: string): void {
  const store = new EventStore(path, new FakeClock(AT - 120_000));
  letter(store);
  store.close();
}

function names(directory: string): string[] {
  return readdirSync(directory).sort();
}

function quarantined(directory: string): string[] {
  return names(directory).filter((name) => name.includes(".corrupt-"));
}

test("a garbage store file is set aside whole with its -wal and -shm, never deleted, and a fresh store starts in its place", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  const garbage = Buffer.from("this is not a sqlite database ".repeat(300));
  const wal = Buffer.from("old wal bytes ".repeat(50));
  const shm = Buffer.from("old shm bytes ".repeat(50));
  try {
    writeFileSync(path, garbage);
    writeFileSync(`${path}-wal`, wal);
    writeFileSync(`${path}-shm`, shm);
    // #130's lock sidecar: not the store's, never moved.
    writeFileSync(`${path}.lock`, "");
    const store = new EventStore(path, new FakeClock(AT));
    try {
      const kept = `${path}.corrupt-${STAMP}`;
      assert.deepEqual(
        readFileSync(kept),
        garbage,
        "the store kept byte for byte",
      );
      assert.deepEqual(
        readFileSync(`${kept}-wal`),
        wal,
        "its WAL moved with it",
      );
      // The shm is SQLite's shared-memory WAL index, rebuilt from the WAL by any
      // reader (the read-only probe included): it moves with the store, but holds no data.
      assert.ok(existsSync(`${kept}-shm`), "its shm moved with it");
      assert.ok(existsSync(`${path}.lock`), "the .lock sidecar stays");
      assert.equal(statSync(`${path}.lock`).size, 0);
      assert.deepEqual(store.storeResets(), [
        {
          at: AT,
          keptAt: kept,
          moved: [`${kept}-wal`, `${kept}-shm`, kept],
          error: "file is not a database",
        },
      ]);
      // The fresh store works, and is a real SQLite database now.
      letter(store, "new");
      assert.deepEqual(
        store.letters("scribe").map((item) => item.body),
        ["new"],
      );
      assert.notDeepEqual(
        readFileSync(path).subarray(0, 15),
        garbage.subarray(0, 15),
      );
      assert.equal(
        readFileSync(path).subarray(0, 15).toString(),
        "SQLite format 3",
      );
    } finally {
      store.close();
    }
    // Durable: a restart on the fresh store keeps reporting the reset, and moves nothing.
    const again = new EventStore(path, new FakeClock(AT + 1_000));
    try {
      assert.equal(again.storeResets().length, 1);
      assert.deepEqual(quarantined(directory), [
        `ear.db.corrupt-${STAMP}`,
        `ear.db.corrupt-${STAMP}-shm`,
        `ear.db.corrupt-${STAMP}-wal`,
      ]);
      assert.deepEqual(
        again.letters("scribe").map((item) => item.body),
        ["new"],
      );
    } finally {
      again.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a truncated store is set aside: its owed letter is not in the live store, custody reads unknown before the reset, and the reset says so", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    healthyStore(path);
    const whole = readFileSync(path);
    truncateSync(path, Math.floor(whole.length / 2));
    const cut = readFileSync(path);
    const store = new EventStore(path, new FakeClock(AT));
    try {
      const kept = `${path}.corrupt-${STAMP}`;
      assert.deepEqual(
        readFileSync(kept),
        cut,
        "the truncated file kept as it was",
      );
      assert.deepEqual(
        store.letters("scribe"),
        [],
        "the old letter is not here",
      );
      const [reset] = store.storeResets();
      assert.equal(reset?.keptAt, kept);
      assert.match(reset?.error ?? "", /malformed/);
      // A fresh store usually reads "nothing was ever exposed": not after a reset.
      assert.equal(store.canticleCustodySince(), AT);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("damage open never notices (header intact, b-tree pages garbage) is caught by quick_check and set aside", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    healthyStore(path);
    const bytes = readFileSync(path);
    const pageSize = bytes.readUInt16BE(16);
    // Page 1 (the header and schema) stays; every page after it is garbage.
    for (let i = pageSize; i < bytes.length; i++) {
      bytes[i] = (i * 31 + 7) & 0xff;
    }
    writeFileSync(path, bytes);
    const store = new EventStore(path, new FakeClock(AT));
    try {
      assert.deepEqual(readFileSync(`${path}.corrupt-${STAMP}`), bytes);
      const [reset] = store.storeResets();
      // quick_check reads every page: it throws, or lists what it found.
      assert.match(reset?.error ?? "", /malformed|^quick_check: /);
      assert.deepEqual(store.letters("scribe"), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("damage only in the letters table, which opening never reads, is caught at start by quick_check, not later by the first letter read", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    healthyStore(path);
    const probe = new DatabaseSync(path, { readOnly: true });
    const { rootpage } = probe
      .prepare(
        "SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'letters'",
      )
      .get() as { rootpage: number };
    probe.close();
    const bytes = readFileSync(path);
    const pageSize = bytes.readUInt16BE(16);
    for (let i = (rootpage - 1) * pageSize; i < rootpage * pageSize; i++) {
      bytes[i] = 0xff;
    }
    writeFileSync(path, bytes);
    const store = new EventStore(path, new FakeClock(AT));
    try {
      assert.ok(existsSync(`${path}.corrupt-${STAMP}`));
      assert.match(
        store.storeResets()[0]?.error ?? "",
        /malformed|^quick_check: /,
      );
      assert.deepEqual(store.letters("scribe"), [], "reads, not throws");
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a healthy store is never moved: closed cleanly, or crash-shaped with a live WAL, it reopens as it was", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  const crashed = join(directory, "crashed.db");
  try {
    healthyStore(path);
    const before = names(directory);
    const store = new EventStore(path, new FakeClock(AT));
    try {
      assert.equal(store.letters("scribe").length, 1);
      assert.deepEqual(store.storeResets(), []);
      // Copied while open: the db, its WAL and its shm as a crash leaves them.
      letter(store, "only in the WAL");
      for (const suffix of ["", "-wal", "-shm"]) {
        copyFileSync(`${path}${suffix}`, `${crashed}${suffix}`);
      }
    } finally {
      store.close();
    }
    assert.deepEqual(quarantined(directory), []);
    assert.ok(before.every((name) => existsSync(join(directory, name))));
    const copy = new EventStore(crashed, new FakeClock(AT));
    try {
      assert.deepEqual(
        copy.letters("scribe").map((item) => item.body),
        ["owed: finish the review", "only in the WAL"],
      );
      assert.deepEqual(copy.storeResets(), []);
    } finally {
      copy.close();
    }
    assert.deepEqual(quarantined(directory), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a first start (no file, no directory yet) is a fresh store, not a reset", () => {
  const directory = scratch();
  const path = join(directory, "state", "nested", "ear.db");
  try {
    const store = new EventStore(path, new FakeClock(AT));
    try {
      assert.deepEqual(store.storeResets(), []);
    } finally {
      store.close();
    }
    assert.deepEqual(quarantined(join(directory, "state", "nested")), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [label, hold] of [
  [
    "held exclusively (locking_mode EXCLUSIVE: even reads are BUSY)",
    "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO counters (name, value) VALUES ('held', 1);",
  ],
  [
    "write-locked (another writer mid-transaction: reads pass, the first write is BUSY)",
    "BEGIN IMMEDIATE; INSERT INTO counters (name, value) VALUES ('held', 1);",
  ],
] as const) {
  test(`a store ${label} refuses to open and is never moved`, () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    try {
      healthyStore(path);
      const holder = new DatabaseSync(path);
      try {
        holder.exec(hold);
        assert.throws(
          () => new EventStore(path, new FakeClock(AT)),
          (error: { errcode?: number }) => (error.errcode ?? 0) % 256 === 5,
        );
        assert.deepEqual(quarantined(directory), []);
        assert.ok(existsSync(path));
        holder.exec("ROLLBACK");
      } finally {
        holder.close();
      }
      const store = new EventStore(path, new FakeClock(AT));
      try {
        assert.equal(
          store.letters("scribe").length,
          1,
          "the letter is still there",
        );
        assert.deepEqual(store.storeResets(), []);
      } finally {
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test(
  "an unreadable store (mode 000) refuses to open and is never moved",
  { skip: ROOT ? "root reads a mode-000 file" : false },
  () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    try {
      healthyStore(path);
      chmodSync(path, 0o000);
      try {
        assert.throws(
          () => new EventStore(path, new FakeClock(AT)),
          /unable to open database file/,
        );
        assert.deepEqual(quarantined(directory), []);
        assert.ok(existsSync(path));
      } finally {
        chmodSync(path, 0o600);
      }
      const store = new EventStore(path, new FakeClock(AT));
      try {
        assert.equal(store.letters("scribe").length, 1);
        assert.deepEqual(store.storeResets(), []);
      } finally {
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a store whose directory can't be made refuses, and nothing is moved", () => {
  const directory = scratch();
  try {
    writeFileSync(join(directory, "not-a-dir"), "x");
    assert.throws(
      () => new EventStore(join(directory, "not-a-dir", "ear.db")),
      /ENOTDIR|EEXIST/,
    );
    assert.deepEqual(names(directory), ["not-a-dir"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  "a corrupt store that can't be moved aside refuses to start, naming the path, and stays where it was",
  { skip: ROOT ? "root renames in a read-only directory" : false },
  () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    const garbage = Buffer.from("not a database ".repeat(300));
    try {
      writeFileSync(path, garbage);
      chmodSync(directory, 0o500);
      try {
        assert.throws(
          () => new EventStore(path, new FakeClock(AT)),
          (error: Error) =>
            error.message.includes(path) &&
            error.message.includes("refusing to start") &&
            error.message.includes("nothing was deleted") &&
            // The marker is the first write, before any rename (Deep Dive No. 2 §08).
            error.message.includes(
              `could not be moved aside to ${path}.reset-${STAMP}.json (the reset marker`,
            ),
        );
      } finally {
        chmodSync(directory, 0o700);
      }
      assert.deepEqual(readFileSync(path), garbage);
      assert.deepEqual(quarantined(directory), []);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a quarantine never overwrites an earlier one with the same stamp", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    writeFileSync(`${path}.corrupt-${STAMP}`, "earlier quarantine");
    writeFileSync(path, "garbage ".repeat(600));
    const store = new EventStore(path, new FakeClock(AT));
    try {
      assert.equal(
        readFileSync(`${path}.corrupt-${STAMP}`, "utf8"),
        "earlier quarantine",
      );
      assert.equal(
        readFileSync(`${path}.corrupt-${STAMP}-1`, "utf8"),
        "garbage ".repeat(600),
      );
      assert.equal(
        store.storeResets()[0]?.keptAt,
        `${path}.corrupt-${STAMP}-1`,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ear_status says plainly that owed letters and wakes from before the reset are not in the live store, and where the old file is kept", async () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  writeFileSync(path, "garbage ".repeat(600));
  const h = harness(testConfig(), { path });
  try {
    const kept = `${path}.corrupt-19700101T001640.000Z`;
    assert.ok(existsSync(kept));
    const status = h.daemon.status() as {
      storeReset?: { said: string; resets: Array<{ keptAt: string }> };
    };
    assert.ok(status.storeReset, "ear_status carries the reset");
    assert.equal(
      status.storeReset.said,
      `the ledger store was corrupt at start and was set aside at 1970-01-01T00:16:40.000Z; frond-ear started a fresh store then. Owed letters and wakes from before 1970-01-01T00:16:40.000Z (and everything else the store held: queued events, schedules, canticle custody) are not in the live store. The old file is kept, never deleted, at ${kept}; an owner can read it by hand (sqlite3 .recover, docs/recovery.md).`,
    );
    assert.deepEqual(
      status.storeReset.resets.map((reset) => reset.keptAt),
      [kept],
    );
    // The session's own ear_status (one ear) carries it too.
    const shim = h.attach("scribe", { sessionId: "s-1" });
    const result = await h.call(shim, "ear_status");
    assert.ok(result.ok);
    assert.match(
      result.text,
      /Owed letters and wakes from before 1970-01-01T00:16:40.000Z/,
    );
  } finally {
    h.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ear_status on a store that was never reset carries no storeReset", () => {
  const h = harness();
  try {
    assert.equal("storeReset" in (h.daemon.status() as object), false);
  } finally {
    h.dispose();
  }
});

// Deep Dive No. 2 §08: a reset whose fresh store fails right after the rename must not
// vanish. A small marker is written beside the quarantine before anything moves; a later
// start that finds it with no record in the live store records it, so ear_status says it.

const STORE_URL = new URL("../src/store.ts", import.meta.url).href;
const LINUX = process.platform === "linux";

/** The reset marker a quarantine at `stamp` leaves beside `path`, before and after it is recorded. */
function marker(path: string, stamp = STAMP) {
  return {
    pending: `${path}.reset-${stamp}.json`,
    recorded: `${path}.reset-${stamp}.recorded.json`,
  };
}

test(
  "the fresh store fails just after the corrupt one is set aside (the real constructor, a file-size limit): the next start still says the reset in ear_status",
  { skip: LINUX ? false : "ulimit -f is the Linux shape of a full disk here" },
  () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    const garbage = Buffer.from("not a database at all ".repeat(400));
    try {
      writeFileSync(path, garbage);
      // 2 KiB per file: the marker and the renames fit, the fresh store's first page does not.
      const child = spawnSync(
        "bash",
        [
          "-c",
          'ulimit -f 2; exec "$0" --input-type=module -e "$1"',
          process.execPath,
          `import { EventStore } from ${JSON.stringify(STORE_URL)}; new EventStore(process.env.FROND_EAR_TEST_DB);`,
        ],
        {
          env: { ...process.env, FROND_EAR_TEST_DB: path },
          encoding: "utf8",
        },
      );
      assert.notEqual(child.status, 0, "the fresh store failed in the child");
      assert.match(
        `${child.stderr}${child.signal ?? ""}`,
        /disk I\/O error|SIGXFSZ|EFBIG|File too large/,
      );
      const kept = quarantined(directory).filter((name) =>
        /^ear\.db\.corrupt-[0-9T.Z]+$/u.test(name),
      );
      assert.equal(kept.length, 1, "the corrupt store was set aside");
      const keptAt = join(directory, kept[0]!);
      assert.deepEqual(readFileSync(keptAt), garbage);
      // What a start then finds where the store was: no store, or an empty one that reads ok.
      assert.ok(!existsSync(path) || statSync(path).size === 0);

      // The child stamped its marker from the real clock; this start reads it at the
      // real time too (a marker more than a day ahead of the clock is not believed).
      const h = harness(testConfig(), { path, now: Date.now() });
      try {
        const status = h.daemon.status() as {
          storeReset?: {
            said: string;
            resets: Array<{ keptAt: string; error: string }>;
          };
        };
        assert.ok(status.storeReset, "ear_status carries the reset");
        assert.deepEqual(
          status.storeReset.resets.map((reset) => [reset.keptAt, reset.error]),
          [[keptAt, "file is not a database"]],
        );
        assert.match(status.storeReset.said, /did not complete/);
        assert.ok(status.storeReset.said.includes(keptAt));
      } finally {
        h.dispose();
      }
      // Recorded once: the marker is kept as recorded, and a later start adds nothing.
      const stamp = kept[0]!.slice("ear.db.corrupt-".length);
      assert.ok(existsSync(marker(path, stamp).recorded));
      assert.ok(!existsSync(marker(path, stamp).pending));
      const again = new EventStore(path, new FakeClock(AT));
      try {
        assert.equal(again.storeResets().length, 1);
      } finally {
        again.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a start that dies right after the set-aside (no fresh store at all) is reported by the next start, once, and clearing the record clears it", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    writeFileSync(path, "garbage ".repeat(600));
    writeFileSync(`${path}-wal`, "old wal ".repeat(60));
    // The constructor's first two steps, then the process is gone.
    const damage = probeStore(path);
    assert.ok(damage !== undefined);
    const reset = setStoreAside(path, damage, AT);
    assert.ok(!existsSync(path));
    assert.ok(existsSync(marker(path).pending), "the marker came first");

    const next = new EventStore(path, new FakeClock(AT + 5_000));
    try {
      const resets = next.storeResets();
      assert.equal(resets.length, 1);
      assert.equal(resets[0]?.keptAt, `${path}.corrupt-${STAMP}`);
      assert.equal(resets[0]?.at, AT);
      assert.deepEqual(resets[0]?.moved, reset.moved);
      assert.equal(resets[0]?.error, "file is not a database");
      assert.equal(resets[0]?.recoveredFrom, marker(path).pending);
      assert.equal(resets[0]?.recoveredAt, AT + 5_000);
      assert.deepEqual(next.recovered, resets, "said in the journal too");
      assert.equal(next.reset, undefined, "this start set nothing aside");
      // Custody before the reset is unknown, as on the ordinary path.
      assert.equal(next.canticleCustodySince(), AT);
    } finally {
      next.close();
    }
    assert.ok(existsSync(marker(path).recorded));
    // The runbook's clear is a real clear: the recorded marker is never read again.
    const owner = new DatabaseSync(path);
    owner.exec("DELETE FROM store_resets");
    owner.close();
    const cleared = new EventStore(path, new FakeClock(AT + 10_000));
    try {
      assert.deepEqual(cleared.storeResets(), []);
    } finally {
      cleared.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [label, damage] of [
  [
    "a truncated store",
    (path: string) => truncateSync(path, statSync(path).size >> 1),
  ],
  [
    "damage only in the letters table (quick_check's findings)",
    (path: string) => {
      const probe = new DatabaseSync(path, { readOnly: true });
      const { rootpage } = probe
        .prepare(
          "SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'letters'",
        )
        .get() as { rootpage: number };
      probe.close();
      const bytes = readFileSync(path);
      const pageSize = bytes.readUInt16BE(16);
      for (let i = (rootpage - 1) * pageSize; i < rootpage * pageSize; i++) {
        if (i % 7 !== 0) bytes[i] = 0x2a;
      }
      writeFileSync(path, bytes);
    },
  ],
] as const) {
  test(`the reset marker never holds ledger content: ${label}`, () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    const secret = "LEDGER-SECRET-owed-letter-9f4c2e71";
    try {
      const store = new EventStore(path, new FakeClock(AT - 120_000));
      letter(store, `${secret} ${secret}`);
      store.close();
      damage(path);
      const found = probeStore(path);
      assert.ok(found !== undefined, "the damage is seen");
      const kept = `${path}.corrupt-${STAMP}`;
      const moving = ["-wal", "-shm", "-journal", ""]
        .filter((suffix) => existsSync(`${path}${suffix}`))
        .map((suffix) => `${kept}${suffix}`);
      setStoreAside(path, found, AT);
      const bytes = readFileSync(marker(path).pending);
      assert.ok(bytes.length < 2048, "small");
      const text = bytes.toString("utf8");
      assert.ok(!text.includes("LEDGER-SECRET"), "no letter text");
      assert.ok(!text.includes("owed-letter"), "no letter text");
      assert.ok(!text.includes("SQLite format"), "no store bytes");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      assert.deepEqual(Object.keys(parsed).sort(), [
        "at",
        "atIso",
        "error",
        "frondEar",
        "keptAt",
        "moving",
        "store",
        "version",
      ]);
      assert.equal(parsed.frondEar, "store-reset-marker");
      assert.equal(parsed.store, path);
      assert.equal(parsed.keptAt, `${path}.corrupt-${STAMP}`);
      assert.equal(parsed.at, AT);
      assert.equal(parsed.atIso, new Date(AT).toISOString());
      assert.deepEqual(parsed.moving, moving, "paths only");
      assert.equal(moving.at(-1), kept, "the database last");
      // Why: SQLite's own words or quick_check's page findings, the same the record keeps.
      assert.equal(
        parsed.error,
        found instanceof Error ? found.message : String(found),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

// 🌫's and 🕯's review of 4723d24: the marker must be whole and durable before anything
// moves, and a reset is only a reset when the quarantined database itself is there.

const RECOVERY_URL = new URL("../src/store-recovery.ts", import.meta.url).href;
const PRLIMIT = LINUX && spawnSync("prlimit", ["--version"]).status === 0;

/** setStoreAside in a child under a file-size limit of `bytes` (prlimit, Linux). */
function setAsideUnderLimit(path: string, bytes: number) {
  return spawnSync(
    "prlimit",
    [
      `--fsize=${bytes}:${bytes}`,
      "--",
      process.execPath,
      "--input-type=module",
      "-e",
      `import { setStoreAside } from ${JSON.stringify(RECOVERY_URL)};
       setStoreAside(process.env.FROND_EAR_TEST_DB, new Error("file is not a database"), ${AT});
       console.log("returned");`,
    ],
    { env: { ...process.env, FROND_EAR_TEST_DB: path }, encoding: "utf8" },
  );
}

test(
  "a short marker write (a 512-byte file-size limit) refuses before any rename; with room, the same set-aside writes a whole marker",
  { skip: PRLIMIT ? false : "needs Linux prlimit" },
  () => {
    const root = scratch();
    // A long directory name, so the marker is well over 512 bytes.
    const deep = join(root, "a-state-directory-with-a-long-name-".repeat(4));
    const garbage = Buffer.from("not sqlite ".repeat(600));
    try {
      for (const name of ["short", "room"]) {
        mkdirSync(join(deep, name), { recursive: true });
        writeFileSync(join(deep, name, "ear.db"), garbage);
      }
      // Control: room for the marker, so it is written whole and the store moves.
      const roomy = join(deep, "room", "ear.db");
      const control = setAsideUnderLimit(roomy, 1 << 20);
      assert.equal(control.status, 0, control.stderr);
      const whole = readFileSync(marker(roomy).pending);
      assert.ok(whole.length > 512, `marker is ${whole.length} bytes`);
      assert.equal(
        JSON.parse(whole.toString("utf8")).frondEar,
        "store-reset-marker",
      );
      assert.deepEqual(readFileSync(`${roomy}.corrupt-${STAMP}`), garbage);

      const path = join(deep, "short", "ear.db");
      const child = setAsideUnderLimit(path, 512);
      assert.notEqual(
        child.status,
        0,
        "setStoreAside returned on a short marker",
      );
      assert.match(child.stderr, /refusing to start/);
      assert.match(child.stderr, /reset marker/);
      assert.deepEqual(
        readFileSync(path),
        garbage,
        "the store stays where it was",
      );
      assert.deepEqual(quarantined(join(deep, "short")), [], "nothing moved");
      // The next start finds the same store and sets it aside then, with a whole marker.
      const next = new EventStore(path, new FakeClock(AT + 1_000));
      try {
        assert.equal(next.storeResets().length, 1);
      } finally {
        next.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "a directory fsync that fails (EIO) refuses before any rename",
  { skip: process.platform === "win32" ? "no directory fsync" : false },
  () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    const garbage = Buffer.from("garbage ".repeat(600));
    const real = fs.fsyncSync;
    try {
      writeFileSync(path, garbage);
      writeFileSync(`${path}-wal`, "old wal ".repeat(60));
      fs.fsyncSync = (fd: number) => {
        if (fstatSync(fd).isDirectory()) {
          throw Object.assign(new Error("EIO: i/o error, fsync"), {
            code: "EIO",
          });
        }
        real(fd);
      };
      syncBuiltinESMExports();
      assert.throws(
        () => setStoreAside(path, new Error("file is not a database"), AT),
        (error: Error) =>
          error.message.includes("refusing to start") &&
          error.message.includes("EIO") &&
          error.message.includes("Nothing was moved"),
      );
    } finally {
      fs.fsyncSync = real;
      syncBuiltinESMExports();
    }
    try {
      assert.deepEqual(readFileSync(path), garbage);
      assert.ok(existsSync(`${path}-wal`));
      assert.deepEqual(quarantined(directory), [], "nothing moved");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a set-aside cut off after its sidecars moved but before the database did is not a reset: the next start sets the store aside itself, and reports one reset", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  const garbage = Buffer.from("garbage ".repeat(600));
  try {
    writeFileSync(path, garbage);
    writeFileSync(`${path}-wal`, "old wal ".repeat(60));
    const cut = setStoreAside(path, new Error("file is not a database"), AT);
    // The crash shape: the WAL is aside, the database (last) never moved.
    renameSync(cut.keptAt, path);
    assert.ok(existsSync(`${cut.keptAt}-wal`) && !existsSync(cut.keptAt));
    const later = AT + 60_000;
    const next = new EventStore(path, new FakeClock(later));
    try {
      const resets = next.storeResets();
      assert.deepEqual(
        resets.map((reset) => reset.keptAt),
        [`${path}.corrupt-20261126T143105.123Z`],
        "only the set-aside that moved the database",
      );
      assert.equal(resets[0]?.recoveredFrom, undefined);
      assert.deepEqual(next.recovered, []);
      assert.deepEqual(
        readFileSync(`${path}.corrupt-20261126T143105.123Z`),
        garbage,
      );
    } finally {
      next.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a marker whose store, keptAt or moving don't match what is on disk is not a reset", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    const cases: Array<[string, (m: Record<string, unknown>) => void]> = [
      ["another store", (m) => (m.store = join(directory, "other.db"))],
      [
        // A real file, but not the quarantine this marker's own name says.
        "keptAt not its own name",
        (m) => {
          const elsewhere = `${path}.corrupt-elsewhere`;
          writeFileSync(elsewhere, "x");
          m.keptAt = elsewhere;
        },
      ],
      ["moving ends on a sidecar", (m) => (m.moving = [`${m.keptAt}-wal`])],
      [
        "moving outside the quarantine",
        (m) => (m.moving = ["/etc/passwd", m.keptAt]),
      ],
    ];
    cases.forEach(([, edit], index) => {
      const at = AT + index * 1_000;
      writeFileSync(path, "garbage ".repeat(600));
      const reset = setStoreAside(
        path,
        new Error("file is not a database"),
        at,
      );
      const stamp = reset.keptAt.slice(`${path}.corrupt-`.length);
      const file = marker(path, stamp).pending;
      const content = JSON.parse(readFileSync(file, "utf8")) as Record<
        string,
        unknown
      >;
      edit(content);
      writeFileSync(file, JSON.stringify(content));
    });
    const store = new EventStore(path, new FakeClock(AT + 10_000));
    try {
      assert.deepEqual(store.storeResets(), [], "no marker was believed");
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [label, fake] of [
  ["a write that makes no progress", () => 0],
  [
    "a write that reports every byte and writes none",
    (_fd: number, _buffer: Uint8Array, _offset: number, length: number) =>
      length,
  ],
] as const) {
  test(`${label} refuses before any rename (the marker is checked, not trusted)`, () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    const garbage = Buffer.from("garbage ".repeat(600));
    const real = fs.writeSync;
    try {
      writeFileSync(path, garbage);
      (fs as { writeSync: unknown }).writeSync = fake;
      syncBuiltinESMExports();
      assert.throws(
        () => setStoreAside(path, new Error("file is not a database"), AT),
        (error: Error) =>
          error.message.includes("refusing to start") &&
          error.message.includes("the reset marker") &&
          error.message.includes("Nothing was moved"),
      );
    } finally {
      fs.writeSync = real;
      syncBuiltinESMExports();
    }
    try {
      assert.deepEqual(readFileSync(path), garbage);
      assert.deepEqual(quarantined(directory), []);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

// 🌫's review of fbef9c2: a pending marker that parses to something other than a marker
// object must never block the start of a healthy store. It is not believed, not
// crashed on, and is reported (EventStore.ignoredMarkers, logged by the daemon).

for (const [label, bytes, reason] of [
  ["null", () => "null", /null/u],
  ["an array", () => "[]", /an array/u],
  ["a string", () => '"store-reset-marker"', /string/u],
  ["a number", () => "0", /number/u],
  [
    "an object with wrong field types",
    () =>
      JSON.stringify({
        frondEar: 1,
        version: "1",
        at: "2026-11-26",
        atIso: 5,
        store: null,
        keptAt: ["x"],
        moving: "ear.db.corrupt-x",
        error: { message: "x" },
      }),
    /field frondEar/u,
  ],
  [
    // Every other field right: only the moving check stands between it and `.at()`.
    "an object whose moving is not a list",
    (path: string) =>
      JSON.stringify({
        frondEar: "store-reset-marker",
        version: 1,
        at: AT,
        atIso: new Date(AT).toISOString(),
        store: path,
        keptAt: `${path}.corrupt-${STAMP}`,
        moving: {},
        error: "file is not a database",
      }),
    /field moving/u,
  ],
] as const) {
  test(`a healthy store with a pending marker that is ${label} opens unchanged: the marker is not believed, and is reported`, () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    try {
      healthyStore(path);
      const healthy = new EventStore(path, new FakeClock(AT));
      const custodyBefore = healthy.canticleCustodySince();
      healthy.close();
      const file = marker(path).pending;
      const content = bytes(path);
      writeFileSync(file, content);
      const store = new EventStore(path, new FakeClock(AT));
      try {
        assert.deepEqual(store.storeResets(), [], "no reset row");
        assert.equal(
          store.canticleCustodySince(),
          custodyBefore,
          "the custody boundary unchanged",
        );
        assert.deepEqual(store.recovered, []);
        assert.equal(store.letters("scribe").length, 1, "the ledger as it was");
        assert.equal(store.ignoredMarkers.length, 1, "reported");
        assert.equal(store.ignoredMarkers[0]?.marker, file);
        assert.match(store.ignoredMarkers[0]?.reason ?? "", reason);
      } finally {
        store.close();
      }
      assert.deepEqual(quarantined(directory), [], "nothing moved");
      assert.equal(
        readFileSync(file, "utf8"),
        content,
        "the marker left as it was",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("a malformed marker beside a valid one: the valid reset is still recovered, the malformed one only reported", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    writeFileSync(path, "garbage ".repeat(600));
    const reset = setStoreAside(path, new Error("file is not a database"), AT);
    const junk = marker(path, "20261126T000000.000Z").pending;
    writeFileSync(junk, "null");
    const store = new EventStore(path, new FakeClock(AT + 5_000));
    try {
      assert.deepEqual(
        store.storeResets().map((row) => row.keptAt),
        [reset.keptAt],
      );
      assert.equal(store.recovered.length, 1);
      assert.deepEqual(
        store.ignoredMarkers.map((item) => item.marker),
        [junk],
      );
      assert.equal(
        store.canticleCustodySince(),
        AT,
        "the valid reset's boundary",
      );
    } finally {
      store.close();
    }
    // Recovered exactly once: a later start records nothing new.
    const again = new EventStore(path, new FakeClock(AT + 10_000));
    try {
      assert.equal(again.storeResets().length, 1);
      assert.deepEqual(again.recovered, []);
      assert.equal(again.canticleCustodySince(), AT);
    } finally {
      again.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// 🌫's review of cb3ce22: a marker's `at` is a time only if a set-aside could have stamped
// it. A finite number outside the Date range (or a far-future or pre-epoch one) was
// recorded as a reset, moved the custody boundary to it, and made ear_status throw
// RangeError on that start and every start after. Such a marker is not believed and is
// reported, like any malformed one; status never throws on a stored time.

const DAY = 86_400_000;
/** The last millisecond JavaScript's Date can hold (±8.64e15 ms from the epoch). */
const MAX_DATE = 8_640_000_000_000_000;

interface StatusWithReset {
  storeReset?: {
    said: string;
    resets: Array<{ keptAt: string; atIso: string }>;
  };
}

/** A valid marker at AT, beside one at AT + 1 s whose `at` text is replaced by `raw`. */
function validBesideTampered(path: string, raw: string) {
  writeFileSync(path, "garbage ".repeat(600));
  const valid = setStoreAside(path, new Error("file is not a database"), AT);
  writeFileSync(path, "garbage ".repeat(600));
  const other = setStoreAside(
    path,
    new Error("file is not a database"),
    AT + 1_000,
  );
  const stamp = other.keptAt.slice(`${path}.corrupt-`.length);
  const file = marker(path, stamp).pending;
  const text = readFileSync(file, "utf8");
  const tampered = text.replace(`"at": ${AT + 1_000},`, `"at": ${raw},`);
  assert.notEqual(tampered, text, "only the at field changed");
  writeFileSync(file, tampered);
  return { valid, file };
}

for (const [label, raw] of [
  [
    "the first millisecond past the Date range (🌫's repro)",
    "8640000000000001",
  ],
  ["the last millisecond the Date range holds", String(MAX_DATE)],
  ["1e100", "1e100"],
  ["-1e100", "-1e100"],
  ["the first millisecond the Date range holds", String(-MAX_DATE)],
  ["Infinity (1e400 parses to it)", "1e400"],
  ["-Infinity (-1e400)", "-1e400"],
  ["a millisecond before the epoch", "-1"],
  ["not a whole millisecond", String(AT + 1_000.5)],
  ["a real time its atIso and name don't say", String(AT + 2_000)],
] as const) {
  test(`a marker whose at is ${label} is not believed: no reset, custody unchanged, ear_status renders, on every start; the valid one beside it is recovered once`, () => {
    const directory = scratch();
    const path = join(directory, "ear.db");
    try {
      const { valid, file } = validBesideTampered(path, raw);
      const content = readFileSync(file, "utf8");
      for (const start of [1, 2]) {
        const h = harness(testConfig(), { path, now: AT + 10_000 * start });
        try {
          assert.deepEqual(
            h.store.storeResets().map((row) => [row.keptAt, row.at]),
            [[valid.keptAt, AT]],
            `start ${start}: only the valid reset`,
          );
          assert.deepEqual(
            h.store.recovered.map((row) => row.keptAt),
            start === 1 ? [valid.keptAt] : [],
            "recovered exactly once",
          );
          assert.deepEqual(
            h.store.ignoredMarkers.map((item) => item.marker),
            [file],
            "the tampered marker reported",
          );
          assert.match(h.store.ignoredMarkers[0]?.reason ?? "", /\bat\b/u);
          assert.equal(h.store.canticleCustodySince(), AT, "custody unchanged");
          const status = h.daemon.status() as StatusWithReset;
          assert.deepEqual(
            status.storeReset?.resets.map((reset) => reset.atIso),
            [new Date(AT).toISOString()],
          );
        } finally {
          h.dispose();
        }
      }
      assert.equal(
        readFileSync(file, "utf8"),
        content,
        "the tampered marker left as it was, never recorded",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

/**
 * A whole marker and its quarantined database at `at`, written by hand as the writer
 * would: for a time the writer itself refuses to stamp.
 */
function handMarker(path: string, at: number) {
  const iso = new Date(at).toISOString();
  const keptAt = `${path}.corrupt-${iso.replace(/[-:]/gu, "")}`;
  writeFileSync(keptAt, "garbage ".repeat(600));
  writeFileSync(
    keptAt.replace(".corrupt-", ".reset-").concat(".json"),
    `${JSON.stringify(
      {
        frondEar: "store-reset-marker",
        version: 1,
        at,
        atIso: iso,
        store: path,
        keptAt,
        moving: [keptAt],
        error: "file is not a database",
      },
      null,
      2,
    )}\n`,
  );
  return { keptAt };
}

test("a whole, self-consistent marker is believed only from the epoch to a day after this start's clock; one ahead of that is believed by the first start whose clock reaches it", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  const open = AT;
  try {
    const setAside = (at: number) => {
      writeFileSync(path, "garbage ".repeat(600));
      return setStoreAside(path, new Error("file is not a database"), at);
    };
    const epoch = setAside(0);
    const edge = setAside(open + DAY);
    const ahead = setAside(open + DAY + 1);
    const before = handMarker(path, -1);
    const farFuture = setAside(MAX_DATE);
    const store = new EventStore(path, new FakeClock(open));
    try {
      assert.deepEqual(
        store
          .storeResets()
          .map((row) => row.keptAt)
          .sort(),
        [epoch.keptAt, edge.keptAt].sort(),
      );
      assert.deepEqual(
        store.ignoredMarkers.map((item) => basename(item.marker)).sort(),
        [ahead, before, farFuture]
          .map((reset) =>
            basename(reset.keptAt)
              .replace(".corrupt-", ".reset-")
              .concat(".json"),
          )
          .sort(),
      );
      for (const item of store.ignoredMarkers) {
        assert.match(item.reason, /\bat\b/u);
      }
      assert.equal(store.canticleCustodySince(), open + DAY);
    } finally {
      store.close();
    }
    // The writer holds to the same window: a start whose clock reads before the epoch
    // refuses to set a corrupt store aside, and moves nothing.
    const elsewhere = join(directory, "other", "ear.db");
    mkdirSync(join(directory, "other"));
    writeFileSync(elsewhere, "garbage ".repeat(600));
    assert.throws(
      () => setStoreAside(elsewhere, new Error("file is not a database"), -2),
      (error: Error) =>
        error.message.includes("refusing to start") &&
        error.message.includes("Nothing was moved"),
    );
    assert.deepEqual(readdirSync(join(directory, "other")).sort(), [
      "ear.db",
      "ear.db.reset-19691231T235959.998Z.json",
    ]);
    // Not consumed: a later start whose clock has reached it believes it.
    const later = new EventStore(path, new FakeClock(open + 2 * DAY));
    try {
      assert.deepEqual(
        later.recovered.map((row) => row.keptAt),
        [ahead.keptAt],
      );
      assert.equal(later.ignoredMarkers.length, 2, "pre-epoch and far future");
      assert.equal(later.canticleCustodySince(), open + DAY + 1);
    } finally {
      later.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stored reset or custody boundary outside the Date range (an old bad row) never makes ear_status throw: the time reads as not valid", () => {
  const directory = scratch();
  const path = join(directory, "ear.db");
  try {
    new EventStore(path, new FakeClock(AT)).close();
    const owner = new DatabaseSync(path);
    owner
      .prepare(
        `INSERT INTO store_resets (reset_at, kept_at, moved, error, recovered_from, recovered_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        MAX_DATE + 1,
        `${path}.corrupt-x`,
        "[]",
        "file is not a database",
        `${path}.reset-x.json`,
        -1e100,
      );
    owner
      .prepare(
        "INSERT INTO runtime_state (name, value) VALUES ('canticle.custody.since', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      )
      .run(String(MAX_DATE + 1));
    owner.close();
    const h = harness(testConfig(), {
      path,
      now: AT,
      canticleHear: () => ({}) as never,
    });
    try {
      const status = h.daemon.status() as StatusWithReset & {
        ears: Array<{ canticleCustody?: { reasons: string[] } }>;
      };
      assert.ok(status.storeReset);
      assert.match(status.storeReset.said, /not a valid time/u);
      assert.match(
        status.storeReset.resets[0]?.atIso ?? "",
        /not a valid time/u,
      );
      assert.ok(status.ears.some((ear) => ear.canticleCustody !== undefined));
    } finally {
      h.dispose();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
