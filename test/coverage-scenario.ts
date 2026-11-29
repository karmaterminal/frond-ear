// A fixed record v1 scenario through the real RecordClient on a fake socket, its steps into a
// CoverageRecorder, and the export pages it prints (frond-ear#150 slice 2). One scenario, so a
// /0 export from this tree can be compared byte for byte with the one main printed
// (test/fixtures/canticle/coverage-export-0.fdda462.json, made from main fdda462 (b2beb08 + #163) by
// `node test/coverage-scenario.ts`). Fake time throughout, and the backoff's jitter pinned,
// so nothing in it is nondeterministic. Fixtures only: never a live daemon or socket.
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CoverageRecorder,
  CoverageStore,
  type CoverageRecorderOptions,
} from "../src/canticle/coverage.ts";
import { RecordClient } from "../src/canticle/record-client.ts";
import { RECORD_V } from "../src/canticle/records.ts";
import { StructuredLogger } from "../src/logger.ts";
import { FakeClock, FakeTimers } from "./helpers.ts";

type R = Record<string, unknown>;
const RUN = "a1b2";
const KEY = "f6eecf2f43082a97";

class FakeSock extends EventEmitter {
  setEncoding(): this {
    return this;
  }
  write(): boolean {
    return true;
  }
  destroy(): this {
    return this;
  }
  hangUp(): void {
    this.emit("close");
  }
}

const rec = (type: string, recSeq: number, extra: R = {}): R => ({
  v: RECORD_V,
  type,
  rec_seq: recSeq,
  run: RUN,
  ...extra,
});

/** A frame's fields (no envelope): what a live record and a snapshot entry both carry. */
export function frameFields(
  now: number,
  station: string,
  stream: string,
  seq: number | string,
  more: { epoch?: number; ttl?: number; dedup?: string; key?: string } = {},
): R {
  const epoch = more.epoch ?? 7;
  const ttl = more.ttl ?? 60_000;
  return {
    frame: {
      key_id: more.key ?? KEY,
      epoch,
      stream_id: 1,
      seq,
      kind: "item",
      sha256: "00",
      bytes: 100,
    },
    idem: `canticle:${more.key ?? KEY}:${epoch}:1:${seq}:${stream}`,
    station: { name: station, principal: null },
    stream,
    class: "advisory",
    scope: "lan",
    hop: 0,
    times: {
      issued_at: now - 1_000,
      expires_at: now + ttl,
      heard_at: now,
      local_expiry_at: now + ttl,
      age_ms: 1_000,
    },
    admission: "verified",
    disposition: "surface",
    dedup: more.dedup ?? "first",
    versions: { manifest_sha256: "00", manifest_label: "test" },
    body: { ctype: 1, text: `item ${String(seq)}`, size: 6 },
  };
}

/**
 * The scenario: join with a one-entry snapshot, live items on three streams (one repeated),
 * a rec_seq gap, a hang-up and rejoin with a snapshot, an item that arrives expired, and a
 * clean stop. Returns every export page it printed, as the daemon would send them.
 */
export function runScenario(extra: Partial<CoverageRecorderOptions> = {}): {
  pages: string[];
  path: string;
} {
  const random = Math.random;
  Math.random = () => 0.5;
  try {
    const clock = new FakeClock(1_790_000_000_000);
    const timers = new FakeTimers(clock);
    const mono = () => clock.now() - 1_789_999_990_000;
    const sockets: FakeSock[] = [];
    const path = join(
      mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fe-covscn-")),
      "coverage.db",
    );
    const recorder = new CoverageRecorder({
      store: new CoverageStore(path, "test-daemon"),
      contract: "host-daemon/1",
      ears: ["g"],
      monotonic: mono,
      now: () => clock.now(),
      ...extra,
    });
    const client = new RecordClient({
      socketPath: "/nonexistent/canticle.sock",
      tune: { g: ["ops:a", "ops:b", "*:c"] },
      logger: new StructuredLogger(() => {}),
      clock,
      timers,
      monotonic: mono,
      connect: () => {
        const s = new FakeSock();
        sockets.push(s);
        return s as unknown as Socket;
      },
    });
    client.setCoverageHooks(recorder);
    const send = (r: R) => {
      clock.advance(10);
      sockets.at(-1)!.emit("data", `${JSON.stringify(r)}\n`);
    };
    const pages: string[] = [];
    const exportAll = () => {
      let cursor: string | undefined;
      do {
        const r = recorder.exportPage({
          ear: "g",
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (!r.ok) throw new Error(r.text);
        pages.push(JSON.stringify(r.doc));
        cursor = (r.doc.page as { next?: string }).next;
      } while (cursor !== undefined);
    };
    const joinRun = (base: number, entries: R[]) => {
      clock.advance(10);
      sockets.at(-1)!.emit("connect");
      send(rec("hello", 1, { join_snapshot: true }));
      send(rec("landing_state", base, { mute: null, breaker: "closed" }));
      entries.forEach((entry, i) =>
        send(rec("snapshot", base, { snap_seq: i + 1, entry })),
      );
      send(
        rec("snapshot_end", base, {
          watermark: base,
          count: entries.length,
          truncated: false,
        }),
      );
    };
    client.start();
    joinRun(10, [frameFields(clock.now(), "ops", "a", 1)]);
    let seq = 10;
    send(rec("health", ++seq, { last_datagram_at: clock.now(), reasons: [] }));
    send(rec("frame", ++seq, frameFields(clock.now(), "ops", "a", 2)));
    send(rec("frame", ++seq, frameFields(clock.now(), "ops", "b", 1)));
    send(rec("frame", ++seq, frameFields(clock.now(), "west", "c", 1)));
    send(rec("frame", ++seq, frameFields(clock.now(), "ops", "a", 2)));
    exportAll();
    // A rec_seq gap: the transport breaks, and nothing opens until a fresh baseline.
    seq += 3;
    send(rec("frame", seq, frameFields(clock.now(), "ops", "a", 3)));
    send(rec("health", ++seq, { last_datagram_at: clock.now(), reasons: [] }));
    exportAll();
    sockets.at(-1)!.hangUp();
    timers.advance(40_000);
    joinRun(40, [
      frameFields(clock.now(), "ops", "a", 3),
      frameFields(clock.now(), "ops", "b", 2),
    ]);
    seq = 40;
    send(rec("health", ++seq, { last_datagram_at: clock.now(), reasons: [] }));
    send(rec("frame", ++seq, frameFields(clock.now(), "ops", "a", 4)));
    send(
      rec("frame", ++seq, frameFields(clock.now(), "ops", "b", 3, { ttl: -1 })),
    );
    clock.advance(6_000);
    recorder.checkpoint();
    send(rec("health", ++seq, { last_datagram_at: clock.now(), reasons: [] }));
    exportAll();
    client.stop();
    exportAll();
    recorder.close();
    return { pages, path };
  } finally {
    Math.random = random;
  }
}

if (import.meta.main) {
  const out = process.argv[2];
  const { pages } = runScenario();
  const text = `${JSON.stringify(pages, null, 2)}\n`;
  if (out !== undefined) writeFileSync(out, text);
  else process.stdout.write(text);
}
