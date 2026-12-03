// Picks how frond-ear hears canticle (binary-canticle#65, RFC-0001 §14, §23.2 q23):
// - `embedded`: its own listener, allowed only while it is the host's one listener.
//   If a host daemon answers on the host socket, the embedded listener refuses to
//   bind (rather than race the daemon for the UDP port) and says so in ear_status.
// - `host-daemon`: no UDP socket; read record v1 from the daemon's host socket.

import { connect } from "node:net";

import type { CanticleConfig } from "../config.ts";
import type { StructuredLogger } from "../logger.ts";
import type {
  CoverageContract,
  CoverageHooks,
  CoverageStep,
} from "./coverage.ts";
import type { Manifest } from "./manifest.ts";
import { RecordClient } from "./record-client.ts";
import {
  CanticleReceptor,
  type GuideSourceView,
  type HearView,
  type StateStore,
} from "./receptor.ts";

export interface CanticleSource {
  start(): void;
  stop(): void;
  status(): object;
  /**
   * `extra`: the patterns the ear's `canticle.autoTune` rules add (binary-canticle#119),
   * as the config has them now. The embedded receptor never gets any: the config refuses
   * autoTune unless the source is the host daemon.
   */
  hearView(ear: string, extra?: readonly string[]): HearView;
  /** The metadata-only view `canticle_guide` reads: no payload is read for it. */
  guideView(ear: string, extra?: readonly string[]): GuideSourceView;
  /**
   * Whether this source can vouch for its observation path (frond-ear#150): `host-daemon/1`
   * emits ordered coverage steps from inside its processing; `unproven` never opens one.
   */
  readonly coverageContract: CoverageContract;
  /** Send coverage steps to `hooks`, starting with the applied tune. Before start(). */
  setCoverageHooks(hooks: CoverageHooks): void;
}

/** Does something accept connections on the host socket? Resolves within `timeoutMs`. */
export function hostDaemonPresent(
  path: string,
  timeoutMs = 1_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (present: boolean) => {
      socket.destroy();
      resolve(present);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/** An embedded receptor that first checks it would be the host's one listener. */
export class GuardedEmbedded implements CanticleSource {
  readonly #receptor: CanticleReceptor;
  readonly #config: CanticleConfig;
  readonly #logger: StructuredLogger;
  readonly #probe: (path: string) => Promise<boolean>;
  #refused = false;
  #started = false;
  #stopped = false;
  /**
   * The embedded UDP listener has no replay-completeness proof (🌫, #150): it states its
   * applied tune and nothing else, and the recorder never opens an interval for it.
   */
  readonly coverageContract = "unproven" as const;

  constructor(
    receptor: CanticleReceptor,
    config: CanticleConfig,
    logger: StructuredLogger,
    probe: (path: string) => Promise<boolean> = hostDaemonPresent,
  ) {
    this.#receptor = receptor;
    this.#config = config;
    this.#logger = logger;
    this.#probe = probe;
  }

  setCoverageHooks(hooks: CoverageHooks): void {
    const step: CoverageStep = {
      seq: 1,
      at: Date.now(),
      mono: performance.now(),
      cause: "tune",
      condition: {
        source: "embedded",
        state: this.#refused ? "refused" : "embedded",
        listener: "not listening",
        landed: false,
        snapshot: "not_asked",
        health: "unproven",
        reasons: [],
        muted: false,
        breaker: null,
        run: null,
        conn: 0,
      },
      breaks: [],
      admissions: [],
      tune: Object.fromEntries(
        Object.entries(this.#config.tune).map(([ear, p]) => [ear, [...p]]),
      ),
    };
    hooks.step(step);
  }

  /** Resolves once decided; start() calls it without awaiting. */
  async decide(): Promise<void> {
    const present = await this.#probe(this.#config.hostSocket);
    if (this.#stopped) return; // stop() during the probe: never bind afterwards
    if (present) {
      this.#refused = true;
      this.#logger.log("warn", "canticle.embedded_refused", {
        hostSocket: this.#config.hostSocket,
      });
      return;
    }
    this.#started = true;
    this.#receptor.start();
  }

  start(): void {
    void this.decide();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#started) this.#receptor.stop();
  }

  status(): object {
    if (this.#refused) {
      return {
        source: "embedded",
        state: "refused",
        reason: `a canticle host daemon answers on ${this.#config.hostSocket}, so this ear is not the host's one listener; set canticle.source to host-daemon`,
      };
    }
    return { source: "embedded", ...this.#receptor.status() };
  }

  hearView(ear: string): HearView {
    const view = this.#receptor.hearView(ear);
    return this.#refused
      ? { ...view, listening: false, blind: true, items: [] }
      : view;
  }

  guideView(ear: string): GuideSourceView {
    const view = this.#receptor.guideView(ear);
    return this.#refused
      ? { ...view, listening: false, blind: true, items: [] }
      : view;
  }
}

/**
 * How the daemon reads a source (cli.ts wires these): `hear` and the delivery modes read
 * the full view, and `canticle_guide` the metadata-only one, so a guide call reads no
 * payload in either source (binary-canticle RFC-0002 §3.3, #138).
 */
export function canticleViews(source: CanticleSource): {
  canticleHear: (ear: string, autoTune?: readonly string[]) => HearView;
  canticleGuide: (ear: string, autoTune?: readonly string[]) => GuideSourceView;
} {
  return {
    canticleHear: (ear, autoTune) => source.hearView(ear, autoTune),
    canticleGuide: (ear, autoTune) => source.guideView(ear, autoTune),
  };
}

export function createCanticleSource(
  config: CanticleConfig,
  deps: {
    manifest: () => Manifest;
    store: StateStore;
    logger: StructuredLogger;
  },
): CanticleSource {
  if (config.source === "host-daemon") {
    return new RecordClient({
      socketPath: config.hostSocket,
      tune: config.tune,
      logger: deps.logger,
    });
  }
  return new GuardedEmbedded(
    new CanticleReceptor({
      config,
      manifest: deps.manifest(),
      store: deps.store,
      logger: deps.logger,
    }),
    config,
    deps.logger,
  );
}
