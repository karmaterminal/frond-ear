// RED stub for frond-ear#150 slices 0 and 1: the API the tests name, doing nothing. Every
// test of the recorder, the source hooks and the export must fail against it. The next
// commit replaces it with the recorder.

export const COVERAGE_EXPORT_KIND = "coverage-export/0";

export function listenerWord(view: {
  ended?: boolean;
  listening: boolean;
  blind: boolean;
}): string {
  return view.ended
    ? "ended"
    : !view.listening
      ? "not listening"
      : view.blind
        ? "blind"
        : "listening";
}

export function conditionVerdict(_c: unknown): { ok: true } {
  return { ok: true };
}

export class CoverageStore {
  constructor(_path: string) {}
  saveIntervals(_rows: unknown): void {}
  saveCounters(_c: unknown): void {}
  close(): void {}
}

export class CoverageRecorder {
  constructor(_options: unknown) {}
  get boot(): number {
    return 0;
  }
  get durable(): boolean {
    return true;
  }
  start(): void {}
  close(): void {}
  checkpoint(): void {}
  step(_s: unknown): void {}
  exportPage(_r: unknown): { ok: true; doc: Record<string, unknown> } {
    return {
      ok: true,
      doc: {
        kind: COVERAGE_EXPORT_KIND,
        cut: {},
        page: { offset: 0, rows: 0, total: 0 },
        rows: [],
      },
    };
  }
}
