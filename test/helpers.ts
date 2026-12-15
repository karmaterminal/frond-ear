import type { DerivedRoute } from "../src/canticle/derived.ts";
import type { GuideSourceView, HearView } from "../src/canticle/receptor.ts";
import { canticleViews, type CanticleSource } from "../src/canticle/source.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AccountSwapDeps,
  AccountSwapDriver,
} from "../src/account-swap.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { Daemon } from "../src/daemon.ts";
import type { TmuxRunner } from "../src/elective.ts";
import type { GatewaySocket } from "../src/gateway.ts";
import { StructuredLogger } from "../src/logger.ts";
import type {
  ClientMessage,
  Connection,
  DaemonMessage,
} from "../src/protocol.ts";
import { RecordingRest } from "../src/rest.ts";
import type { SettleCheck } from "../src/promises.ts";
import type { QuotaFetch } from "../src/quota.ts";
import { EventStore } from "../src/store.ts";
import type { Clock, DiscordMessage, Timers } from "../src/types.ts";

export const BOT = "100000000000000001";
export const PRINCIPAL = "200000000000000002";
export const PEER_BOT = "300000000000000003";
export const AMBIENT = "400000000000000004";
export const AMBIENT_TWO = "400000000000000012";
/** Another ambient author whose id ends as AMBIENT's does (🪨 on #252). */
export const AMBIENT_TWIN = "500000000000000004";
export const OTHER_BOT = "500000000000000005";
export const GUILD = "600000000000000006";
export const CHANNEL = "700000000000000007";
export const ROOM = "700000000000000008";
export const SILENT = "700000000000000009";
export const THREAD = "800000000000000010";
export const DM = "900000000000000011";

export class FakeClock implements Clock {
  public value: number;

  public constructor(value = 1_000_000) {
    this.value = value;
  }

  public now(): number {
    return this.value;
  }

  public advance(milliseconds: number): void {
    this.value += milliseconds;
  }
}

/** Manual timers driven by FakeClock: `runDue` fires everything whose time has come. */
export class FakeTimers implements Timers {
  private readonly clock: FakeClock;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { at: number; callback: () => void }
  >();

  public constructor(clock: FakeClock) {
    this.clock = clock;
  }

  public setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.pending.set(id, { at: this.clock.now() + ms, callback });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  public advance(ms: number): void {
    const target = this.clock.now() + ms;
    for (;;) {
      const due = [...this.pending.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) {
        break;
      }
      this.pending.delete(due[0]);
      this.clock.value = Math.max(this.clock.value, due[1].at);
      due[1].callback();
    }
    this.clock.value = target;
  }

  public get count(): number {
    return this.pending.size;
  }
}

export function testConfig(overrides: Record<string, unknown> = {}): Config {
  return parseConfig({
    botUserId: BOT,
    principals: [PRINCIPAL],
    peerAgents: [PEER_BOT],
    labels: { [PRINCIPAL]: "figs" },
    mentionPatterns: ["\\bscribe\\b"],
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: {
          [CHANNEL]: { mode: "mentions" },
          [ROOM]: { mode: "room" },
          [SILENT]: { mode: "silent" },
        },
      },
    },
    defaults: {
      quietWindowMs: 4_000,
      maxDelayMs: 20_000,
      priorityQuietMs: 1_000,
      historyLimit: 5,
    },
    ...overrides,
  });
}

let sequence = 0;

export function message(
  overrides: Partial<DiscordMessage> = {},
): DiscordMessage {
  sequence += 1;
  return {
    id: String(1_000_000_000_000_000n + BigInt(sequence)),
    guild_id: GUILD,
    channel_id: CHANNEL,
    author: { id: AMBIENT, username: "someone" },
    content: `hello ${sequence}`,
    timestamp: "2026-09-25T12:00:00.000Z",
    mentions: [],
    ...overrides,
  };
}

export class MemoryConnection implements Connection {
  public readonly received: DaemonMessage[] = [];
  public closed = false;

  /** Takes every message, as a live socket would; a dead one is tested on a real socket. */
  public send(message: DaemonMessage | ClientMessage): boolean {
    this.received.push(message as DaemonMessage);
    return true;
  }

  public close(): void {
    this.closed = true;
  }

  public events(): Array<Extract<DaemonMessage, { type: "event" }>> {
    return this.received.filter(
      (item): item is Extract<DaemonMessage, { type: "event" }> =>
        item.type === "event",
    );
  }

  public results(): Array<Extract<DaemonMessage, { type: "result" }>> {
    return this.received.filter(
      (item): item is Extract<DaemonMessage, { type: "result" }> =>
        item.type === "result",
    );
  }
}

export interface Harness {
  clock: FakeClock;
  timers: FakeTimers;
  store: EventStore;
  rest: RecordingRest;
  daemon: Daemon;
  logs: string[];
  directory: string;
  /** The source `canticleSource` built, unstarted; `dispose` stops it. */
  canticle: CanticleSource | undefined;
  attach(
    ear?: string,
    extra?: Partial<Extract<ClientMessage, { type: "hello" }>>,
  ): {
    connection: MemoryConnection;
    send: (message: ClientMessage) => Promise<void>;
    close: () => void;
  };
  call(
    client: {
      connection: MemoryConnection;
      send: (message: ClientMessage) => Promise<void>;
    },
    tool: string,
    args?: Record<string, unknown>,
  ): Promise<Extract<DaemonMessage, { type: "result" }>>;
  dispose(): void;
}

export function harness(
  config: Config = testConfig(),
  options: {
    nonce?: string | (() => string);
    path?: string;
    /** `autoTune`: the patterns the ear's canticle.autoTune rules add (binary-canticle#119). */
    canticleHear?: (ear: string, autoTune?: readonly string[]) => HearView;
    /** The metadata-only view `canticle_guide` reads (RFC-0002 §3.3). */
    canticleGuide?: (
      ear: string,
      autoTune?: readonly string[],
    ) => GuideSourceView;
    /**
     * A canticle source on the daemon's own store, read through `canticleViews` as cli.ts
     * wires it (#138), in place of `canticleHear` and `canticleGuide`.
     */
    canticleSource?: (store: EventStore) => CanticleSource;
    /** The canticle source's status, as ear_status (and `frond-ear status`) show it. */
    canticleStatus?: () => object;
    /** One page of coverage-export/0 (#150). */
    canticleCoverage?: (request: {
      ear: string;
      subject?: string;
      cursor?: string;
    }) => { ok: boolean; text: string };
    /** One page of a window's admission cursor (#150 slice 2). */
    canticleSignals?: (request: {
      ear: string;
      subject: string;
      after?: string;
    }) => { ok: boolean; text: string };
    gatewayStatus?: () => { state: string; closeCode?: number };
    env?: NodeJS.ProcessEnv;
    /** The TCP shared token, for a test that serves this daemon over listenTcp. */
    token?: string;
    /** Channel history, newest first, for fetch_messages and the read-back. */
    history?: (channelId: string, limit: number) => DiscordMessage[];
    /** Paths a reply's files never include (the real daemon passes its own state). */
    protectedPaths?: string[];
    /** The owner's derived-publication route: an issuer and a station's control socket. */
    derivedRoute?: DerivedRoute;
    /** A fake GitHub for wake_on (#111), and the token the daemon sends it. */
    githubFetch?: (url: string, init: RequestInit) => Promise<Response>;
    githubToken?: string;
    /** Where the fake clock starts (default FakeClock's), for a store opened on real times. */
    now?: number;
    /** A fake tmux for elective compaction (#176); tests never reach a real pane. */
    tmux?: TmuxRunner;
    /** A fake usage endpoint for quota alerts; tests never reach the real one. */
    quotaFetch?: QuotaFetch;
    /** A fake webhook endpoint for quota alerts; tests never reach a real one. */
    quotaWebhookFetch?: QuotaFetch;
    /** Extra promise settle checks (#205), joining the built-ins. */
    promiseChecks?: Readonly<Record<string, SettleCheck>>;
    /** A fake account swap (#181), given the deps the daemon built. */
    accountSwap?: (deps: AccountSwapDeps) => AccountSwapDriver;
    /** The host's boot id the daemon sees; null as off Linux (#238). Default: the real one. */
    bootId?: string | null;
    /** A daemon run with --dry-run: quota alerts go to the session (#256). */
    dryRun?: boolean;
  } = {},
): Harness {
  const clock = new FakeClock(options.now);
  const timers = new FakeTimers(clock);
  const directory = mkdtempSync(join(tmpdir(), "frond-ear-test-"));
  const store = new EventStore(
    options.path ?? join(directory, "ear.db"),
    clock,
  );
  const rest = new RecordingRest(options.history);
  const logs: string[] = [];
  const canticle = options.canticleSource?.(store);
  const daemon = new Daemon({
    config,
    store,
    rest,
    logger: new StructuredLogger((line) => logs.push(line)),
    clock,
    timers,
    allowInject: true,
    nonce:
      typeof options.nonce === "function"
        ? options.nonce
        : () => (options.nonce as string | undefined) ?? "nonce-1",
    ...(options.canticleHear ? { canticleHear: options.canticleHear } : {}),
    ...(options.canticleGuide ? { canticleGuide: options.canticleGuide } : {}),
    ...(canticle ? canticleViews(canticle) : {}),
    ...(options.canticleStatus
      ? { canticleStatus: options.canticleStatus }
      : {}),
    ...(options.gatewayStatus ? { gatewayStatus: options.gatewayStatus } : {}),
    ...(options.canticleCoverage
      ? { canticleCoverage: options.canticleCoverage }
      : {}),
    ...(options.canticleSignals
      ? { canticleSignals: options.canticleSignals }
      : {}),
    attachmentsDir: join(directory, "attachments"),
    ...(options.env ? { env: options.env } : {}),
    ...(options.token ? { token: options.token } : {}),
    ...(options.protectedPaths
      ? { protectedPaths: options.protectedPaths }
      : {}),
    ...(options.derivedRoute ? { derivedRoute: options.derivedRoute } : {}),
    ...(options.githubFetch ? { githubFetch: options.githubFetch } : {}),
    ...(options.githubToken ? { githubToken: options.githubToken } : {}),
    // Never the real tmux in a test: a harness without a fake gets one that refuses.
    tmux: options.tmux ?? (async () => ({ code: 1, stdout: "" })),
    ...(options.promiseChecks ? { promiseChecks: options.promiseChecks } : {}),
    ...(options.accountSwap ? { accountSwap: options.accountSwap } : {}),
    ...(options.bootId !== undefined ? { bootId: options.bootId } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    // Never the real usage endpoint in a test: a harness without a fake gets one that fails.
    quotaFetch:
      options.quotaFetch ??
      (async () => {
        throw new Error("no quota fetch in this test");
      }),
    // Nor a real webhook: one without a fake fails, and the bot posts.
    quotaWebhookFetch:
      options.quotaWebhookFetch ??
      (async () => {
        throw new Error("no quota webhook fetch in this test");
      }),
  });
  let callId = 0;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    clock,
    timers,
    store,
    rest,
    daemon,
    logs,
    directory,
    canticle,
    attach(ear, extra = {}) {
      const connection = new MemoryConnection();
      const handlers = daemon.connect(connection, { requireToken: false });
      const send = async (item: ClientMessage) => {
        handlers.onMessage(item);
        await flush();
      };
      handlers.onMessage({
        type: "hello",
        role: "shim",
        protocol: 1,
        ...(ear ? { ear } : {}),
        ...extra,
      });
      return { connection, send, close: () => handlers.onClose() };
    },
    async call(client, tool, args = {}) {
      const id = ++callId;
      await client.send({ type: "call", id, tool, args });
      const result = client.connection.results().find((item) => item.id === id);
      if (!result) {
        throw new Error(`no result for ${tool}`);
      }
      return result;
    },
    dispose() {
      canticle?.stop(); // before the store closes (a receptor saves to it), as cli.ts does
      daemon.shutdown();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

// Salvaged from codeagent/frond-ear-live-canary-v2 (test/helpers.ts).
export class FakeSocket implements GatewaySocket {
  public readonly sent: Array<Record<string, unknown>> = [];
  public closed = false;
  public closeCode: number | undefined;
  private readonly listeners = {
    open: [] as Array<() => void>,
    message: [] as Array<(event: { data: string }) => void>,
    close: [] as Array<(event: { code: number; reason?: string }) => void>,
    error: [] as Array<(event: unknown) => void>,
  };

  public addEventListener(type: "open", listener: () => void): void;
  public addEventListener(
    type: "message",
    listener: (event: { data: string }) => void,
  ): void;
  public addEventListener(
    type: "close",
    listener: (event: { code: number; reason?: string }) => void,
  ): void;
  public addEventListener(
    type: "error",
    listener: (event: unknown) => void,
  ): void;
  public addEventListener(
    type: "open" | "message" | "close" | "error",
    listener:
      | (() => void)
      | ((event: { data: string }) => void)
      | ((event: { code: number; reason?: string }) => void)
      | ((event: unknown) => void),
  ): void {
    if (type === "message") {
      this.listeners.message.push(
        listener as (event: { data: string }) => void,
      );
    } else if (type === "error") {
      this.listeners.error.push(listener as (event: unknown) => void);
    } else if (type === "close") {
      this.listeners.close.push(
        listener as (event: { code: number; reason?: string }) => void,
      );
    } else {
      this.listeners.open.push(listener as () => void);
    }
  }

  public send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  public close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  public emitMessage(payload: object): void {
    for (const listener of this.listeners.message) {
      listener({ data: JSON.stringify(payload) });
    }
  }

  public emitClose(code: number, reason?: string): void {
    const event = reason === undefined ? { code } : { code, reason };
    for (const listener of this.listeners.close) {
      listener(event);
    }
  }
}
