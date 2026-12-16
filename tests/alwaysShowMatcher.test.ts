import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlwaysShowMatcher, AlwaysShowTimeoutError, validateAlwaysShowPatterns } from '../src/alwaysShowMatcher';
import type { AlwaysShowWorkerRequest } from '../src/alwaysShowWorkerProtocol';

class FakeWorker extends EventEmitter {
  readonly requests: AlwaysShowWorkerRequest[] = [];
  readonly terminate = vi.fn(async () => 1);
  constructor(private readonly uncompilable: readonly string[] = []) { super(); }
  unref(): void {}
  postMessage(request: AlwaysShowWorkerRequest): void {
    this.requests.push(request);
    if (request.kind !== 'configure') return;
    const uncompilable = request.patterns
      .filter(pattern => this.uncompilable.includes(pattern))
      .map(pattern => ({ pattern, message: 'pattern is too long' }));
    queueMicrotask(() => this.emit('message', { kind: 'ready', uncompilable }));
  }
}

const owners: AlwaysShowMatcher[] = [];
afterEach(async () => {
  for (const owner of owners.splice(0)) {
    owner.dispose();
    await owner.waitForIdle();
  }
  vi.useRealTimers();
});

function fixture(uncompilable: readonly string[] = []) {
  vi.useFakeTimers();
  const workers: FakeWorker[] = [];
  const reported: string[][] = [];
  const owner = new AlwaysShowMatcher({
    createWorker: () => {
      const worker = new FakeWorker(uncompilable);
      workers.push(worker);
      return worker;
    },
    matchTimeoutMilliseconds: 100,
    onUncompilablePatterns: patterns => reported.push(patterns.map(({ pattern }) => pattern)),
  });
  owners.push(owner);
  owner.configure(validateAlwaysShowPatterns(['repo*']));
  return { owner, workers, reported };
}

describe('AlwaysShowMatcher ownership', () => {
  it('coalesces Git events and caches the result until a fresh configuration', async () => {
    const { owner, workers } = fixture();
    const oldCallback = vi.fn();
    const currentCallback = vi.fn();
    owner.evaluate('one', '/work/repo', oldCallback);
    for (let index = 0; index < 100; index++) owner.evaluate('one', '/work/repo', currentCallback);
    await vi.advanceTimersByTimeAsync(0);
    expect(workers[0].requests.map(request => request.kind)).toEqual(['configure', 'match']);

    workers[0].emit('message', { kind: 'match', matches: true });
    await owner.waitForIdle();
    expect(oldCallback).not.toHaveBeenCalled();
    expect(currentCallback).toHaveBeenCalledOnce();
    expect(owner.evaluate('one', '/work/repo', currentCallback)).toEqual({ kind: 'matched', matches: true });
    expect(workers).toHaveLength(1);
    expect(workers[0].requests).toHaveLength(2);
  });

  it('waits for real termination before replacing an obsolete settings generation', async () => {
    const { owner, workers } = fixture();
    const oldCallback = vi.fn();
    const currentCallback = vi.fn();
    owner.evaluate('one', '/work/repo', oldCallback);
    await vi.advanceTimersByTimeAsync(0);
    let exited!: (code: number) => void;
    workers[0].terminate.mockImplementation(() => new Promise(resolve => { exited = resolve; }));
    owner.configure(validateAlwaysShowPatterns(['other']));
    owner.evaluate('one', '/work/repo', currentCallback);
    workers[0].emit('message', { kind: 'match', matches: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(1);
    expect(oldCallback).not.toHaveBeenCalled();

    exited(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2);
    expect(workers[1].requests[0]).toMatchObject({ kind: 'configure', patterns: ['other'] });
    workers[1].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    expect(currentCallback).toHaveBeenCalledOnce();
    expect(owner.evaluate('one', '/work/repo', currentCallback)).toEqual({ kind: 'matched', matches: false });
  });

  it('discards a result for a closed repository even when the same path reopens', async () => {
    const { owner, workers } = fixture();
    const closed = vi.fn();
    const reopened = vi.fn();
    owner.evaluate('one', '/work/repo', closed);
    await vi.advanceTimersByTimeAsync(0);
    owner.forget('one');
    owner.evaluate('one', '/work/repo', reopened);
    workers[0].emit('message', { kind: 'match', matches: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).not.toHaveBeenCalled();
    expect(reopened).not.toHaveBeenCalled();
    workers[0].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    expect(reopened).toHaveBeenCalledOnce();
    expect(owner.evaluate('one', '/work/repo', reopened)).toEqual({ kind: 'matched', matches: false });
  });

  it('trips generation failure on a match timeout and fails queued and matched work once after termination', async () => {
    const failed = vi.fn();
    const workers: FakeWorker[] = [];
    const owner = new AlwaysShowMatcher({
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      matchTimeoutMilliseconds: 100,
      onConfigurationFailure: failed,
    });
    owners.push(owner);
    vi.useFakeTimers();
    owner.configure(validateAlwaysShowPatterns(['repo*']));

    const cleanChanged = vi.fn();
    owner.evaluate('clean', '/work/clean', cleanChanged);
    await vi.advanceTimersByTimeAsync(0);
    workers[0].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    cleanChanged.mockClear();

    const slowChanged = vi.fn();
    const otherChanged = vi.fn();
    owner.evaluate('slow', '/work/repo', slowChanged);
    owner.evaluate('other', '/work/other', otherChanged);
    await vi.advanceTimersByTimeAsync(0);

    let exited!: (code: number) => void;
    workers[0].terminate.mockImplementation(() => new Promise(resolve => { exited = resolve; }));
    await vi.advanceTimersByTimeAsync(100);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(1);
    expect(failed).not.toHaveBeenCalled();
    expect(slowChanged).not.toHaveBeenCalled();
    expect(otherChanged).not.toHaveBeenCalled();

    exited(1);
    await owner.waitForIdle();
    expect(workers).toHaveLength(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.any(AlwaysShowTimeoutError), 'match');
    const error = failed.mock.calls[0][0];
    expect(cleanChanged).toHaveBeenCalledOnce();
    expect(slowChanged).toHaveBeenCalledOnce();
    expect(otherChanged).toHaveBeenCalledOnce();
    expect(owner.evaluate('clean', '/work/clean', cleanChanged)).toEqual({ kind: 'failed', error });
    expect(owner.evaluate('slow', '/work/repo', slowChanged)).toEqual({ kind: 'failed', error });
    expect(owner.evaluate('other', '/work/other', otherChanged)).toEqual({ kind: 'failed', error });
    expect(owner.evaluate('later', '/work/later', vi.fn())).toEqual({ kind: 'failed', error });
    expect(workers).toHaveLength(1);
  });

  it.each(['before-timeout', 'during-stop'] as const)(
    'does not poison remaining repositories when a forgotten repository times out (%s)',
    async timing => {
      vi.useFakeTimers();
      const failed = vi.fn();
      const workers: FakeWorker[] = [];
      const owner = new AlwaysShowMatcher({
        createWorker: () => {
          const worker = new FakeWorker();
          workers.push(worker);
          return worker;
        },
        matchTimeoutMilliseconds: 100,
        onConfigurationFailure: failed,
      });
      owners.push(owner);
      owner.configure(validateAlwaysShowPatterns(['other*']));

      const cleanChanged = vi.fn();
      owner.evaluate('clean', '/work/clean', cleanChanged);
      await vi.advanceTimersByTimeAsync(0);
      workers[0].emit('message', { kind: 'match', matches: false });
      await owner.waitForIdle();
      cleanChanged.mockClear();

      const slowChanged = vi.fn();
      const otherChanged = vi.fn();
      owner.evaluate('slow', '/work/slow', slowChanged);
      owner.evaluate('other', '/work/other', otherChanged);
      await vi.advanceTimersByTimeAsync(0);

      let exited!: (code: number) => void;
      workers[0].terminate.mockImplementation(() => new Promise(resolve => { exited = resolve; }));
      if (timing === 'before-timeout') owner.forget('slow');

      await vi.advanceTimersByTimeAsync(100);
      expect(workers[0].terminate).toHaveBeenCalledOnce();
      if (timing === 'during-stop') owner.forget('slow');

      exited(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(failed).not.toHaveBeenCalled();
      expect(workers).toHaveLength(2);
      workers[1].emit('message', { kind: 'match', matches: true });
      await owner.waitForIdle();

      expect(failed).not.toHaveBeenCalled();
      expect(slowChanged).not.toHaveBeenCalled();
      expect(cleanChanged).not.toHaveBeenCalled();
      expect(otherChanged).toHaveBeenCalledOnce();
      expect(owner.evaluate('clean', '/work/clean', cleanChanged)).toEqual({ kind: 'matched', matches: false });
      expect(owner.evaluate('other', '/work/other', otherChanged)).toEqual({ kind: 'matched', matches: true });
    },
  );

  it('trips generation failure once when matching returns a worker failure across multiple repositories', async () => {
    vi.useFakeTimers();
    const failed = vi.fn();
    const workers: FakeWorker[] = [];
    const owner = new AlwaysShowMatcher({
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      onConfigurationFailure: failed,
    });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns(['repo*']));
    const callbacks = ['one', 'two', 'three'].map(name => {
      const changed = vi.fn();
      owner.evaluate(name, `/work/${name}`, changed);
      return changed;
    });
    await vi.advanceTimersByTimeAsync(0);
    workers[0].emit('message', {
      kind: 'failure',
      error: { name: 'RangeError', message: 'stack overflow' },
    });
    await owner.waitForIdle();

    expect(workers).toHaveLength(1);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0][0]).toMatchObject({ name: 'RangeError', message: 'stack overflow' });
    expect(failed.mock.calls[0][1]).toBe('match');
    for (const changed of callbacks) expect(changed).toHaveBeenCalledOnce();
    expect(owner.evaluate('two', '/work/two', vi.fn())).toEqual({
      kind: 'failed',
      error: failed.mock.calls[0][0],
    });
  });

  it('retains a generation failure without restarting on subsequent Git events', async () => {
    const error = new Error('worker could not start');
    const createWorker = vi.fn(() => { throw error; });
    const owner = new AlwaysShowMatcher({ createWorker });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns(['repo']));
    owner.evaluate('one', 'repo', vi.fn());
    await owner.waitForIdle();
    expect(owner.evaluate('one', 'repo', vi.fn())).toEqual({ kind: 'failed', error });
    expect(owner.evaluate('two', 'other', vi.fn())).toEqual({ kind: 'failed', error });
    expect(createWorker).toHaveBeenCalledOnce();
  });

  it('reports a configuration timeout before any repository asks for a match', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    vi.spyOn(worker, 'postMessage').mockImplementation(() => {});
    const failed = vi.fn();
    const owner = new AlwaysShowMatcher({ createWorker: () => worker, onConfigurationFailure: failed });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns(['repo']));

    await vi.advanceTimersByTimeAsync(4_999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await owner.waitForIdle();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.any(AlwaysShowTimeoutError), 'prepare');
    expect(owner.evaluate('one', 'repo', vi.fn())).toEqual({ kind: 'failed', error: failed.mock.calls[0][0] });
  });

  it('reveals previously matched repositories if a replacement worker cannot prepare the patterns', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const failure = new Error('replacement worker unavailable');
    const failed = vi.fn();
    const createWorker = vi.fn((): FakeWorker => { throw failure; }).mockReturnValueOnce(worker);
    const owner = new AlwaysShowMatcher({ createWorker, onConfigurationFailure: failed });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns(['repo']));
    const changed = vi.fn();
    owner.evaluate('clean', 'clean', changed);
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    expect(owner.evaluate('clean', 'clean', changed)).toEqual({ kind: 'matched', matches: false });
    changed.mockClear();

    worker.emit('exit', 1);
    owner.evaluate('next', 'next', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    await owner.waitForIdle();
    expect(failed).toHaveBeenCalledExactlyOnceWith(failure, 'prepare');
    expect(changed).toHaveBeenCalledOnce();
    expect(owner.evaluate('clean', 'clean', changed)).toEqual({ kind: 'failed', error: failure });
  });

  it('stops locally without callbacks, restarts or leftover deadlines', async () => {
    const { owner, workers } = fixture();
    const changed = vi.fn();
    owner.evaluate('one', 'repo', changed);
    await vi.advanceTimersByTimeAsync(0);
    owner.dispose();
    workers[0].emit('message', { kind: 'match', matches: true });
    await owner.waitForIdle();
    expect(changed).not.toHaveBeenCalled();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports uncompilable patterns once per configuration, before any repository is matched', async () => {
    const { owner, workers, reported } = fixture(['bad']);
    await owner.waitForIdle();
    expect(workers[0].requests.map(request => request.kind)).toEqual(['configure']);
    expect(reported).toEqual([]);

    owner.configure(validateAlwaysShowPatterns(['bad', 'repo*']));
    await owner.waitForIdle();
    expect(reported).toEqual([['bad']]);

    // More repositories, and a worker replaced after an unexpected exit, compile
    // the same configuration again without reporting it again.
    owner.evaluate('first', '/work/first', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    workers[1].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    workers[1].emit('exit', 1);
    owner.evaluate('next', '/work/next', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(3);
    expect(workers[2].requests.map(request => request.kind)).toEqual(['configure', 'match']);
    workers[2].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    expect(reported).toEqual([['bad']]);

    workers[2].emit('exit', 1);
    owner.configure(validateAlwaysShowPatterns(['bad', 'repo*']));
    await owner.waitForIdle();
    expect(reported).toEqual([['bad'], ['bad']]);
  });

  it('needs no worker for an empty or malformed setting', () => {
    const createWorker = vi.fn(() => new FakeWorker());
    const owner = new AlwaysShowMatcher({ createWorker });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns([42]));
    expect(owner.evaluate('one', 'repo', vi.fn())).toEqual({ kind: 'matched', matches: false });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it.each([
    null,
    'repofocus',
    { repository: 'repofocus' },
    [42],
    ['repofocus', null],
  ])('reads malformed host configuration as the empty built-in: %j', value => {
    const configuration = validateAlwaysShowPatterns(value);

    expect(configuration.valid).toBe(false);
    expect(configuration.patterns).toEqual([]);
  });

  it('retains only the aggregate count for a malformed array', () => {
    const configuration = validateAlwaysShowPatterns(['repofocus', null]);

    expect(configuration.patternCount).toBe(2);
    expect(configuration.valid).toBe(false);
  });

  it('skips restarting a healthy worker when patterns are unchanged, and restarts if it exited', async () => {
    const { owner, workers } = fixture();
    owner.evaluate('one', '/work/repo', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    workers[0].emit('message', { kind: 'match', matches: true });
    await owner.waitForIdle();

    owner.configure(validateAlwaysShowPatterns(['repo*']));
    await owner.waitForIdle();
    expect(workers).toHaveLength(1);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    expect(workers[0].requests).toHaveLength(2);
    expect(owner.evaluate('one', '/work/repo', vi.fn())).toEqual({ kind: 'matched', matches: true });

    workers[0].emit('exit', 1);
    owner.configure(validateAlwaysShowPatterns(['repo*']));
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2);
  });

  it('re-evaluates in the worker when a repository path changes for the same key (e.g. workspace folder change)', async () => {
    const { owner, workers } = fixture();
    const initialChanged = vi.fn();
    owner.evaluate('one', '/outside/alpha', initialChanged);
    await vi.advanceTimersByTimeAsync(0);
    workers[0].emit('message', { kind: 'match', matches: false });
    await owner.waitForIdle();
    expect(owner.evaluate('one', '/outside/alpha', initialChanged)).toEqual({ kind: 'matched', matches: false });

    const renamedChanged = vi.fn();
    expect(owner.evaluate('one', 'renamed/alpha', renamedChanged)).toEqual({ kind: 'pending' });
    await vi.advanceTimersByTimeAsync(0);
    expect(workers[0].requests.filter(request => request.kind === 'match')).toHaveLength(2);
    workers[0].emit('message', { kind: 'match', matches: true });
    await owner.waitForIdle();
    expect(renamedChanged).toHaveBeenCalledOnce();
    expect(owner.evaluate('one', 'renamed/alpha', renamedChanged)).toEqual({ kind: 'matched', matches: true });
  });
});

describe('real bundled always-show worker', () => {
  let root: string;
  let workerPath: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'repofocus-worker-test-'));
    workerPath = join(root, 'alwaysShowWorker.cjs');
    await build({ entryPoints: ['src/alwaysShowWorker.ts'], outfile: workerPath, bundle: true, platform: 'node', format: 'cjs' });
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  it.each([
    ['+(a|aa)b', 'a'.repeat(36) + 'c'],
    ['a*'.repeat(18) + 'b', 'a'.repeat(100) + 'c'],
  ])('matches formerly expensive %s patterns in the bundled worker', async (pattern, path) => {
    const workers: Worker[] = [];
    let matchStarted!: () => void;
    const started = new Promise<void>(resolve => { matchStarted = resolve; });
    const owner = new AlwaysShowMatcher({
      createWorker: () => {
        expect(workers.every(worker => worker.threadId === -1)).toBe(true);
        const worker = new Worker(workerPath);
        workers.push(worker);
        const postMessage = worker.postMessage.bind(worker);
        worker.postMessage = request => {
          postMessage(request);
          if (request.kind === 'match' && request.path === path) matchStarted();
        };
        return worker;
      },
    });
    owners.push(owner);
    owner.configure(validateAlwaysShowPatterns([pattern, 'ordinary']));
    const updated = vi.fn();
    owner.evaluate('slow', path, updated);
    owner.evaluate('other', 'ordinary', vi.fn());
    await started;
    await owner.waitForIdle();
    expect(owner.evaluate('slow', path, updated)).toEqual({ kind: 'matched', matches: false });
    expect(owner.evaluate('other', 'ordinary', vi.fn())).toEqual({ kind: 'matched', matches: true });
    owner.dispose();
    await owner.waitForIdle();
    expect(workers.every(worker => worker.threadId === -1)).toBe(true);
  });
});
