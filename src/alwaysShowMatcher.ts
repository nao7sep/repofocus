import type { UncompilablePattern } from './alwaysShow';
import type { AlwaysShowWorkerRequest, AlwaysShowWorkerResponse } from './alwaysShowWorkerProtocol';

export interface AlwaysShowPatterns {
  readonly patterns: readonly string[];
  readonly patternCount: number;
  readonly valid: boolean;
}

export function validateAlwaysShowPatterns(value: unknown): AlwaysShowPatterns {
  // An invalid set reads as the built-in empty list rather than half-applying;
  // the caller logs it and warns the user.
  if (!Array.isArray(value)) {
    return { patternCount: 0, patterns: [], valid: false };
  }
  const patterns = value as readonly unknown[];
  if (patterns.some(pattern => typeof pattern !== 'string')) {
    // Settings normally reject this shape, but a hand-edited or synced value can
    // bypass validation; it is never compiled.
    return { patternCount: patterns.length, patterns: [], valid: false };
  }
  return { patternCount: patterns.length, patterns: [...patterns] as string[], valid: true };
}

function samePatterns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((pattern, index) => pattern === right[index]);
}

export type AlwaysShowResult =
  | { readonly kind: 'pending' }
  | { readonly kind: 'matched'; readonly matches: boolean }
  | { readonly kind: 'failed'; readonly error: Error };

export type AlwaysShowFailurePhase = 'prepare' | 'match';

export interface AlwaysShowWorkerPort {
  postMessage(request: AlwaysShowWorkerRequest): void;
  on(event: 'message', listener: (response: AlwaysShowWorkerResponse) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
  unref(): void;
}

interface MatchRecord {
  readonly path: string;
  readonly generation: number;
  result: AlwaysShowResult;
  changed: () => void;
}

class MatchingInterrupted extends Error {}
export class AlwaysShowTimeoutError extends Error {}

/**
 * A terminable worker keeps user-supplied patterns from blocking VS Code's
 * shared extension host while they compile or match.
 * Each open repository holds its one result per settings generation; Git
 * events update its callback, rather than adding another queued match. The
 * record is where the worker's answer lives until the repository is evaluated
 * again, not a speed cache: without it every Git event would make a hidden
 * repository provisionally visible, reapply native visibility twice, and spend
 * another bounded match on a pattern already known to be pathological.
 *
 * Each settings generation is compiled as soon as it is configured, even with
 * no repository to match yet, so patterns minimatch rejects are reported once
 * per read of the setting rather than once per repository or worker restart.
 */
export class AlwaysShowMatcher {
  private generation = 0;
  private configuration: AlwaysShowPatterns = { patterns: [], patternCount: 0, valid: true };
  private readonly records = new Map<string, MatchRecord>();
  private readonly queued = new Set<string>();
  private worker: AlwaysShowWorkerPort | undefined;
  private response: { resolve(response: AlwaysShowWorkerResponse): void; reject(error: Error): void } | undefined;
  private stopping: Promise<void> = Promise.resolve();
  private terminationFailure: Error | undefined;
  private generationFailure: Error | undefined;
  private compilePending = false;
  private run: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly options: {
    readonly createWorker: () => AlwaysShowWorkerPort;
    readonly startupTimeoutMilliseconds?: number;
    readonly matchTimeoutMilliseconds?: number;
    readonly onConfigurationFailure?: (error: Error, phase: AlwaysShowFailurePhase) => void;
    readonly onUncompilablePatterns?: (patterns: readonly UncompilablePattern[]) => void;
  }) {}

  configure(configuration: AlwaysShowPatterns): void {
    if (this.disposed) return;
    if (this.generation > 0 && samePatterns(this.configuration.patterns, configuration.patterns) && this.isHealthy()) {
      this.configuration = configuration;
      return;
    }
    this.generation += 1;
    this.configuration = configuration;
    this.generationFailure = undefined;
    this.records.clear();
    this.queued.clear();
    this.compilePending = configuration.patterns.length > 0;
    void this.stopWorker();
    this.startDrain();
  }

  private isHealthy(): boolean {
    if (this.generationFailure || this.terminationFailure) return false;
    if (this.configuration.patterns.length > 0 && !this.worker && !this.compilePending) return false;
    return true;
  }

  evaluate(key: string, path: string, changed: () => void): AlwaysShowResult {
    if (this.disposed || this.configuration.patterns.length === 0) return { kind: 'matched', matches: false };
    const previous = this.records.get(key);
    if (previous?.path === path) {
      previous.changed = changed;
      return previous.result;
    }
    const record: MatchRecord = {
      path, generation: this.generation, changed,
      result: this.generationFailure
        ? { kind: 'failed', error: this.generationFailure }
        : { kind: 'pending' },
    };
    this.records.set(key, record);
    if (record.result.kind === 'pending') {
      this.queued.add(key);
      this.startDrain();
    }
    return record.result;
  }

  forget(key: string): void {
    this.records.delete(key);
    this.queued.delete(key);
  }

  async waitForIdle(): Promise<void> {
    while (this.run) await this.run;
    await this.stopping;
  }

  dispose(): void {
    this.disposed = true;
    this.records.clear();
    this.queued.clear();
    void this.stopWorker();
  }

  private startDrain(): void {
    if (this.run || this.disposed || (this.queued.size === 0 && !this.compilePending)) return;
    this.run = this.drain().finally(() => {
      this.run = undefined;
      this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (!this.disposed && (this.queued.size > 0 || this.compilePending)) {
      // A freshly configured generation compiles first, with or without a record.
      const key = this.compilePending ? undefined : this.queued.values().next().value!;
      if (key !== undefined) this.queued.delete(key);
      const record = key === undefined ? undefined : this.records.get(key)!;
      const generation = record?.generation ?? this.generation;
      try {
        await this.ensureWorker(generation);
      } catch (error) {
        if (error instanceof MatchingInterrupted) continue;
        await this.failGeneration(error, generation, 'prepare');
        continue;
      }
      if (!record || key === undefined) continue;
      if (record.generation !== this.generation || this.records.get(key) !== record || this.disposed) continue;
      try {
        const response = await this.request(
          { kind: 'match', path: record.path },
          this.options.matchTimeoutMilliseconds ?? 1_000,
        );
        if (response.kind !== 'match') throw new Error('Unexpected always-show match response.');
        if (record.generation === this.generation && this.records.get(key) === record && !this.disposed) {
          this.publish(record, { kind: 'matched', matches: response.matches });
        }
      } catch (error) {
        await this.stopWorker();
        if (error instanceof MatchingInterrupted) continue;
        if (record.generation !== this.generation || this.records.get(key) !== record || this.disposed) continue;
        await this.failGeneration(error, generation, 'match');
      }
    }
  }

  private async failGeneration(
    error: unknown,
    generation: number,
    phase: AlwaysShowFailurePhase,
  ): Promise<void> {
    await this.stopWorker();
    if (generation !== this.generation || this.disposed) return;
    this.compilePending = false;
    this.generationFailure = this.asError(error);
    this.queued.clear();
    this.options.onConfigurationFailure?.(this.generationFailure, phase);
    // A failure during setup, replacement, or matching can follow earlier
    // matches; the whole generation must now stay visible without respawning.
    for (const affected of this.records.values()) {
      if (generation !== this.generation || this.disposed) break;
      this.publish(affected, { kind: 'failed', error: this.generationFailure });
    }
  }

  private publish(record: MatchRecord, result: AlwaysShowResult): void {
    record.result = result;
    record.changed();
  }

  private async ensureWorker(generation: number): Promise<void> {
    await this.stopping;
    if (generation !== this.generation || this.disposed) throw new MatchingInterrupted();
    if (this.terminationFailure) throw this.terminationFailure;
    if (this.worker) return;
    const worker = this.options.createWorker();
    this.worker = worker;
    worker.on('message', response => {
      if (this.worker !== worker) return;
      if (response.kind === 'failure') {
        const error = new Error(response.error.message);
        error.name = response.error.name;
        error.stack = response.error.stack;
        this.response?.reject(error);
      } else this.response?.resolve(response);
    });
    worker.on('error', error => {
      if (this.worker === worker) this.response?.reject(error);
    });
    worker.on('exit', code => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.response?.reject(new Error(`Always-show worker exited with code ${code}.`));
    });
    worker.unref();
    const response = await this.request(
      { kind: 'configure', patterns: this.configuration.patterns },
      this.options.startupTimeoutMilliseconds ?? 5_000,
    );
    if (response.kind !== 'ready') throw new Error('Unexpected always-show configuration response.');
    // A worker replaced after an unexpected idle worker exit (or a discarded
    // failure for a forgotten repository) recompiles the same generation; only
    // the generation's first compilation reports.
    if (!this.compilePending) return;
    this.compilePending = false;
    if (response.uncompilable.length > 0) this.options.onUncompilablePatterns?.(response.uncompilable);
  }

  private request(request: AlwaysShowWorkerRequest, milliseconds: number): Promise<AlwaysShowWorkerResponse> {
    return new Promise((resolve, reject) => {
      const finish = (response?: AlwaysShowWorkerResponse, error?: Error): void => {
        clearTimeout(timer);
        this.response = undefined;
        if (error) reject(error);
        else resolve(response!);
      };
      const timer = setTimeout(() => finish(undefined,
        new AlwaysShowTimeoutError(`Always-show ${request.kind} did not settle within ${milliseconds} milliseconds.`)), milliseconds);
      this.response = { resolve: response => finish(response), reject: error => finish(undefined, error) };
      try {
        this.worker!.postMessage(request);
      } catch (error) {
        finish(undefined, this.asError(error));
      }
    });
  }

  private stopWorker(): Promise<void> {
    const worker = this.worker;
    if (!worker) return this.stopping;
    this.worker = undefined;
    this.response?.reject(new MatchingInterrupted());
    // A deadline is not termination. No replacement starts until this settles.
    this.stopping = worker.terminate().then(() => {}, error => {
      this.terminationFailure = this.asError(error);
    });
    return this.stopping;
  }

  private asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }
}
