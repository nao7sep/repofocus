import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitRepository } from '../src/gitApi';
import {
  mapVisibilityCommandsInOrder,
  VisibilityProbeError,
  waitForSelectedRepository,
  type VisibilityProbeLedger,
} from '../src/visibilityBaseline';

function repository(name: string, selected: () => boolean) {
  const listeners = new Set<() => void>();
  return {
    repository: {
      rootUri: { fsPath: `/${name}`, toString: () => `file:///${name}` },
      ui: {
        get selected() { return selected(); },
        onDidChange: (listener: () => void) => {
          listeners.add(listener);
          return { dispose: () => { listeners.delete(listener); } };
        },
      },
    } as unknown as GitRepository,
    fireChange: () => { for (const listener of [...listeners]) listener(); },
    listenerCount: () => listeners.size,
  };
}

function nativeWorld(
  names: readonly string[],
  commandOrder = names,
  selectedAtStart = commandOrder[0],
  selectionDelayMilliseconds = 0,
) {
  const visible = new Set(names);
  let selectedName: string | undefined = selectedAtStart;
  const targets = new Map(commandOrder.map((name, index) => [`toggle.scm${index}`, name]));
  const items = names.map(name => repository(name, () => selectedName === name));
  const repositories = items.map(item => item.repository);
  const fireAll = () => { for (const item of items) item.fireChange(); };
  const executed: string[] = [];
  const ledger: VisibilityProbeLedger = {
    hide: async command => {
      executed.push(`hide:${command}`);
      const target = targets.get(command);
      if (!target) throw new Error(`Unknown command: ${command}`);
      visible.delete(target);
      if (selectedName === target) {
        const next = commandOrder.find(name => visible.has(name));
        if (selectionDelayMilliseconds > 0) {
          setTimeout(() => { selectedName = next; fireAll(); }, selectionDelayMilliseconds);
        } else {
          selectedName = next;
          fireAll();
        }
      }
    },
    reveal: async command => {
      executed.push(`reveal:${command}`);
      const target = targets.get(command);
      if (!target) throw new Error(`Unknown command: ${command}`);
      visible.add(target);
    },
  };
  return {
    commands: [...targets.keys()],
    executed,
    ledger,
    repositories,
    selected: () => selectedName,
    visible,
  };
}

const fastTimings = {
  selectionTimeoutMilliseconds: 20,
} as const;

describe('mapVisibilityCommandsInOrder', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([-86400000, 86400000])('allows slow focus transfer despite a wall-clock jump (%s)', async jump => {
    const names = ['alpha', 'beta'];
    const world = nativeWorld(names, names, 'beta', 5_000);
    const mapping = mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands,
      world.ledger,
    );
    const result = expect(mapping).resolves.toHaveLength(2);

    vi.setSystemTime(Date.now() + jump);
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
  });

  it.each([2, 3, 50])('maps %i repositories with exactly 3N - 3 bounded toggles', async count => {
    const names = Array.from({ length: count }, (_, index) => `repo-${index}`);
    const world = nativeWorld(names);

    const mappings = await mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands,
      world.ledger,
      fastTimings,
    );

    expect(mappings.map(mapping => mapping.command)).toEqual(world.commands);
    expect(world.executed).toHaveLength(3 * count - 3);
    expect(world.visible.size).toBe(1);
  });

  it('maps repositories in native selection order rather than Git API array order', async () => {
    const names = ['alpha', 'beta', 'gamma', 'delta'];
    const commandOrder = ['gamma', 'alpha', 'delta', 'beta'];
    const world = nativeWorld(names, commandOrder);

    const mappings = await mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands,
      world.ledger,
      fastTimings,
    );

    expect(mappings.map(mapping => mapping.repository.rootUri.toString())).toEqual(
      commandOrder.map(name => `file:///${name}`),
    );
    expect(world.executed[0]).toBe('hide:toggle.scm0');
    expect(world.selected()).toBe('gamma');
  });

  it('fails without searching when native focus does not follow an isolated visibility change', async () => {
    const world = nativeWorld(['alpha', 'beta', 'gamma']);
    let hideCount = 0;
    const ledger: VisibilityProbeLedger = {
      hide: async command => {
        hideCount += 1;
        if (hideCount === 3) return;
        await world.ledger.hide(command);
      },
      reveal: command => world.ledger.reveal(command),
    };

    const result = expect(mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands,
      ledger,
      fastTimings,
    )).rejects.toBeInstanceOf(VisibilityProbeError);

    await vi.advanceTimersByTimeAsync(fastTimings.selectionTimeoutMilliseconds);
    await result;
    expect(hideCount).toBe(3);
    expect(world.executed).toEqual([
      'hide:toggle.scm0',
      'hide:toggle.scm1',
      'reveal:toggle.scm1',
      'reveal:toggle.scm2',
    ]);
  });

  it('rejects command sets that do not cover repositories exactly once', async () => {
    const world = nativeWorld(['alpha', 'beta']);

    await expect(mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands.slice(0, 1),
      world.ledger,
      fastTimings,
    )).rejects.toThrow('exactly one native visibility command');
    expect(world.executed).toEqual([]);
  });

  it('rejects missing or ambiguous native selection', async () => {
    const none = [repository('alpha', () => false).repository, repository('beta', () => false).repository];
    const both = [repository('alpha', () => true).repository, repository('beta', () => true).repository];
    const ledger: VisibilityProbeLedger = {
      hide: vi.fn(() => Promise.resolve()),
      reveal: vi.fn(() => Promise.resolve()),
    };

    const noneResult = expect(mapVisibilityCommandsInOrder(
      none,
      ['toggle.scm0', 'toggle.scm1'],
      ledger,
      fastTimings,
    )).rejects.toThrow('focus did not settle');
    await vi.advanceTimersByTimeAsync(fastTimings.selectionTimeoutMilliseconds);
    await noneResult;
    const bothResult = expect(mapVisibilityCommandsInOrder(
      both,
      ['toggle.scm0', 'toggle.scm1'],
      ledger,
      fastTimings,
    )).rejects.toThrow('focus did not settle');
    await vi.advanceTimersByTimeAsync(fastTimings.selectionTimeoutMilliseconds);
    await bothResult;
    expect(ledger.hide).toHaveBeenCalledTimes(2);
  });

  it('stops immediately after a hide once its run is aborted', async () => {
    const world = nativeWorld(['alpha', 'beta']);
    const run = new AbortController();
    const ledger: VisibilityProbeLedger = {
      hide: async command => {
        await world.ledger.hide(command);
        run.abort();
      },
      reveal: command => world.ledger.reveal(command),
    };

    await expect(mapVisibilityCommandsInOrder(
      world.repositories,
      world.commands,
      ledger,
      fastTimings,
      run.signal,
    )).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.executed).toEqual(['hide:toggle.scm0']);
  });
});

describe('waitForSelectedRepository', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves immediately when the matching repository is already selected', async () => {
    const alpha = repository('alpha', () => true);
    const beta = repository('beta', () => false);

    const result = await waitForSelectedRepository([alpha.repository, beta.repository], 1_000, undefined);

    expect(result).toBe(alpha.repository);
    expect(alpha.listenerCount()).toBe(0);
    expect(beta.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits on repository.ui.onDidChange without polling and cleans up on match', async () => {
    let selected: string | undefined = 'alpha';
    const alpha = repository('alpha', () => selected === 'alpha');
    const beta = repository('beta', () => selected === 'beta');

    const pending = waitForSelectedRepository(
      [alpha.repository, beta.repository],
      10_000,
      undefined,
      'file:///alpha',
    );
    expect(alpha.listenerCount()).toBe(1);
    expect(beta.listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    // Clearing selection without selecting another repository keeps waiting.
    selected = undefined;
    alpha.fireChange();
    await Promise.resolve();
    expect(beta.listenerCount()).toBe(1);

    selected = 'beta';
    beta.fireChange();
    await expect(pending).resolves.toBe(beta.repository);
    expect(alpha.listenerCount()).toBe(0);
    expect(beta.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disposes subscriptions and returns undefined when the timeout elapses', async () => {
    const alpha = repository('alpha', () => false);
    const beta = repository('beta', () => false);

    const pending = waitForSelectedRepository([alpha.repository, beta.repository], 50, undefined);
    expect(alpha.listenerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toBeUndefined();
    expect(alpha.listenerCount()).toBe(0);
    expect(beta.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with AbortError and cleans up subscriptions and timer when aborted while waiting', async () => {
    const alpha = repository('alpha', () => false);
    const controller = new AbortController();

    const pending = waitForSelectedRepository([alpha.repository], 10_000, controller.signal);
    expect(alpha.listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(alpha.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
