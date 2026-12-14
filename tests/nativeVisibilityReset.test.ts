import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventLike } from '../src/gitApi';
import {
  finishInterruptedResets,
  NativeVisibilityResetter,
  resetNativeRepositoryVisibility,
  SelectionModeSingleError,
  type ResetRecord,
  type SelectionModeTarget,
} from '../src/nativeVisibilityReset';
import { selectionModeCommands } from '../src/visibilityCommandResolver';

function modeEvent(): {
  readonly event: EventLike<void>;
  fire(): void;
  listenerCount(): number;
} {
  const listeners = new Set<() => void>();
  return {
    event: listener => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire: () => { for (const listener of listeners) listener(); },
    listenerCount: () => listeners.size,
  };
}

function memoryRecord(...initial: SelectionModeTarget[]) {
  const recorded = new Set<SelectionModeTarget>(initial);
  const resetRecord: ResetRecord = {
    has: target => recorded.has(target),
    set: vi.fn(async (target: SelectionModeTarget, inProgress: boolean) => {
      if (inProgress) recorded.add(target);
      else recorded.delete(target);
    }),
  };
  return { recorded, resetRecord };
}

function recordOptions(target: SelectionModeTarget = 'user') {
  return { getSelectionModeTarget: () => target, resetRecord: memoryRecord().resetRecord };
}

describe('resetNativeRepositoryVisibility', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([-86400000, 86400000])('uses elapsed time across both configuration transitions despite a clock jump (%s)', async jump => {
    const changed = modeEvent();
    let mode = 'multiple';
    const executeCommand = vi.fn(async (command: string) => {
      const next = command === selectionModeCommands.single ? 'single' : 'multiple';
      setTimeout(() => {
        mode = next;
        vi.setSystemTime(Date.now() + jump);
        changed.fire();
      }, 5);
    });

    const reset = resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => mode,
      ...recordOptions(),
      onDidChangeSelectionMode: changed.event,
      timeoutMilliseconds: 100,
    });

    await vi.advanceTimersByTimeAsync(10);
    await reset;
    expect(executeCommand.mock.calls).toEqual([
      [selectionModeCommands.single],
      [selectionModeCommands.multiple],
    ]);
    expect(mode).toBe('multiple');
    expect(changed.listenerCount()).toBe(0);
  });

  it('never overwrites a single someone chose', async () => {
    const changed = modeEvent();
    const executeCommand = vi.fn(async () => {});
    const { recorded, resetRecord } = memoryRecord();

    await expect(resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => 'single',
      getSelectionModeTarget: () => 'user',
      resetRecord,
      onDidChangeSelectionMode: changed.event,
    })).rejects.toBeInstanceOf(SelectionModeSingleError);

    expect(executeCommand).not.toHaveBeenCalled();
    expect(recorded.size).toBe(0);
    expect(changed.listenerCount()).toBe(0);
  });

  it('completes a cut-short reset whose single its record still names', async () => {
    const changed = modeEvent();
    let mode = 'single';
    const { recorded, resetRecord } = memoryRecord('workspace');
    const executeCommand = vi.fn(async (command: string) => {
      const next = command === selectionModeCommands.single ? 'single' : 'multiple';
      if (next === mode) return;
      mode = next;
      changed.fire();
    });

    await resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => mode,
      getSelectionModeTarget: () => 'workspace',
      resetRecord,
      onDidChangeSelectionMode: changed.event,
    });

    expect(mode).toBe('multiple');
    expect(recorded.size).toBe(0);
  });

  it('never overwrites a single chosen in settings another target\'s record does not name', async () => {
    const { resetRecord } = memoryRecord('user');
    const executeCommand = vi.fn(async () => {});

    await expect(resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => 'single',
      getSelectionModeTarget: () => 'workspace',
      resetRecord,
      onDidChangeSelectionMode: modeEvent().event,
    })).rejects.toBeInstanceOf(SelectionModeSingleError);

    expect(executeCommand).not.toHaveBeenCalled();
  });

  it.each(['user', 'workspace'] as const)('records the reset in the %s target from before its first write to after its last', async target => {
    const changed = modeEvent();
    let mode = 'multiple';
    const { recorded, resetRecord } = memoryRecord();
    const recordedAtWrites: SelectionModeTarget[][] = [];
    const executeCommand = vi.fn(async (command: string) => {
      recordedAtWrites.push([...recorded]);
      mode = command === selectionModeCommands.single ? 'single' : 'multiple';
      changed.fire();
    });

    await resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => mode,
      getSelectionModeTarget: () => target,
      resetRecord,
      onDidChangeSelectionMode: changed.event,
    });

    expect(recordedAtWrites).toEqual([[target], [target]]);
    expect(recorded.size).toBe(0);
  });

  it('fails within the bound when VS Code never reports the requested mode', async () => {
    const changed = modeEvent();

    const result = expect(resetNativeRepositoryVisibility({
      executeCommand: async () => {},
      getSelectionMode: () => 'multiple',
      ...recordOptions(),
      onDidChangeSelectionMode: changed.event,
      timeoutMilliseconds: 10,
    })).rejects.toThrow('did not settle repository selection mode "single"');

    await vi.advanceTimersByTimeAsync(10);
    await result;
    expect(changed.listenerCount()).toBe(0);
  });

  it('coalesces concurrent reset requests into one native transition', async () => {
    const changed = modeEvent();
    let mode = 'multiple';
    const executeCommand = vi.fn(async (command: string) => {
      mode = command === selectionModeCommands.single ? 'single' : 'multiple';
      changed.fire();
    });
    const resetter = new NativeVisibilityResetter({
      executeCommand,
      getSelectionMode: () => mode,
      ...recordOptions(),
      onDidChangeSelectionMode: changed.event,
      onForeignDeparture: () => {},
      onForeignReset: () => {},
      timeoutMilliseconds: 100,
    });

    const first = resetter.reset();
    const second = resetter.reset();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(executeCommand).toHaveBeenCalledTimes(2);

    await resetter.reset();
    expect(executeCommand).toHaveBeenCalledTimes(4);
  });

  it('shares one timeout across both selection-mode transitions', async () => {
    const changed = modeEvent();
    let mode = 'multiple';
    const executeCommand = vi.fn(async (command: string) => {
      if (command !== selectionModeCommands.single) return;
      setTimeout(() => {
        mode = 'single';
        changed.fire();
      }, 70);
    });
    const { recorded, resetRecord } = memoryRecord();
    const reset = resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => mode,
      getSelectionModeTarget: () => 'user',
      resetRecord,
      onDidChangeSelectionMode: changed.event,
      timeoutMilliseconds: 100,
    });
    const result = expect(reset).rejects.toThrow(
      'did not settle repository selection mode "multiple"',
    );

    await vi.advanceTimersByTimeAsync(110);
    await result;
    expect(executeCommand).toHaveBeenCalledTimes(2);
    // Cut short with single in place, the reset stays recorded for the next activation.
    expect([...recorded]).toEqual(['user']);
  });
});

describe('reset command settlement', () => {
  const cleanup: (() => Promise<void>)[] = [];

  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    try {
      for (const dispose of cleanup.splice(0)) await dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  function heldCommands() {
    const changed = modeEvent();
    let mode = 'multiple';
    const gates = new Map<string, () => void>();
    const promises: Promise<unknown>[] = [];
    const execute = vi.fn((command: string) => new Promise<void>(resolve => {
      gates.set(command, resolve);
    }));
    const onForeignDeparture = vi.fn();
    const onForeignReset = vi.fn();
    const resetter = new NativeVisibilityResetter({
      executeCommand: execute,
      getSelectionMode: () => mode,
      ...recordOptions(),
      onDidChangeSelectionMode: changed.event,
      onForeignDeparture,
      onForeignReset,
      timeoutMilliseconds: 100,
    });
    cleanup.push(async () => {
      resetter.dispose();
      for (const resolve of gates.values()) resolve();
      await Promise.allSettled(promises);
    });
    return {
      changed, execute, onForeignDeparture, onForeignReset, resetter,
      begin: () => {
        const reset = resetter.reset();
        // Teardown still owns a failed assertion's pending reset and raw gates.
        promises.push(reset);
        void reset.catch(() => {});
        return reset;
      },
      observe: (next: string) => { mode = next; changed.fire(); },
      settle: (command: string) => { gates.get(command)?.(); },
    };
  }

  it('waits for raw command settlement when the effective mode arrives first', async () => {
    const fixture = heldCommands();
    const reset = fixture.begin();
    await vi.advanceTimersByTimeAsync(0);
    fixture.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.execute).toHaveBeenCalledTimes(1);

    fixture.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.execute.mock.calls.map(([command]) => command)).toEqual([
      selectionModeCommands.single, selectionModeCommands.multiple,
    ]);
    let done = false;
    void reset.then(() => { done = true; });
    fixture.observe('multiple');
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    fixture.settle(selectionModeCommands.multiple);
    await reset;
    expect(done).toBe(true);
    expect(fixture.onForeignDeparture).not.toHaveBeenCalled();
    expect(fixture.onForeignReset).not.toHaveBeenCalled();
  });

  it('waits for the effective mode when raw command settlement arrives first', async () => {
    const fixture = heldCommands();
    const reset = fixture.begin();
    await vi.advanceTimersByTimeAsync(0);
    fixture.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    fixture.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    fixture.settle(selectionModeCommands.multiple);
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    void reset.then(() => { done = true; });
    expect(done).toBe(false);
    fixture.observe('multiple');
    await reset;
    expect(done).toBe(true);
  });

  it('waits for its native command beyond the reset bound, which only observes settings', async () => {
    const fixture = heldCommands();
    const reset = fixture.begin();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.execute).toHaveBeenCalledTimes(1);

    fixture.observe('single');
    fixture.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    fixture.observe('multiple');
    fixture.settle(selectionModeCommands.multiple);
    await reset;
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    expect(fixture.onForeignDeparture).not.toHaveBeenCalled();
    expect(fixture.onForeignReset).not.toHaveBeenCalled();
  });

  it('disposal ends a pending mode wait and prevents a follow-up command', async () => {
    const fixture = heldCommands();
    const reset = fixture.begin();
    await vi.advanceTimersByTimeAsync(0);
    fixture.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    fixture.resetter.dispose();
    await expect(reset).rejects.toThrow('disposed');
    expect(vi.getTimerCount()).toBe(0);
    fixture.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.changed.listenerCount()).toBe(0);
    await expect(fixture.resetter.reset()).rejects.toThrow('disposed');
  });
});

describe('NativeVisibilityResetter selection-mode observation', () => {
  function observedResetter() {
    const changed = modeEvent();
    let mode = 'multiple';
    const onForeignDeparture = vi.fn();
    const onForeignReset = vi.fn();
    const resetter = new NativeVisibilityResetter({
      executeCommand: async command => {
        mode = command === selectionModeCommands.single ? 'single' : 'multiple';
        changed.fire();
      },
      getSelectionMode: () => mode,
      ...recordOptions(),
      onDidChangeSelectionMode: changed.event,
      onForeignDeparture,
      onForeignReset,
      timeoutMilliseconds: 100,
    });
    const setForeignMode = (next: string): void => {
      mode = next;
      changed.fire();
    };
    return { changed, onForeignDeparture, onForeignReset, resetter, setForeignMode };
  }

  it("reports another window's brief single selection as a departure and an all-visible return", () => {
    const fixture = observedResetter();

    fixture.setForeignMode('single');
    expect(fixture.onForeignDeparture).toHaveBeenCalledOnce();
    expect(fixture.onForeignReset).not.toHaveBeenCalled();

    fixture.setForeignMode('multiple');
    expect(fixture.onForeignDeparture).toHaveBeenCalledOnce();
    expect(fixture.onForeignReset).toHaveBeenCalledOnce();
  });

  it('does not report its own reset as a foreign transition', async () => {
    const fixture = observedResetter();

    await fixture.resetter.reset();

    expect(fixture.onForeignDeparture).not.toHaveBeenCalled();
    expect(fixture.onForeignReset).not.toHaveBeenCalled();
  });

  it('ignores configuration events that leave the selection mode unchanged', () => {
    const fixture = observedResetter();

    fixture.setForeignMode('multiple');
    fixture.setForeignMode('single');
    fixture.setForeignMode('single');

    expect(fixture.onForeignDeparture).toHaveBeenCalledOnce();
    expect(fixture.onForeignReset).not.toHaveBeenCalled();
  });

  it('stops observing once disposed', () => {
    const fixture = observedResetter();

    fixture.resetter.dispose();

    expect(fixture.changed.listenerCount()).toBe(0);
  });
});

describe('finishInterruptedResets', () => {
  function interrupted(modes: Partial<Record<SelectionModeTarget, string>>, ...recordedTargets: SelectionModeTarget[]) {
    const record = memoryRecord(...recordedTargets);
    const values = { ...modes };
    const restoreMultiple = vi.fn(async (target: SelectionModeTarget) => {
      values[target] = target === 'workspace' ? 'multiple' : undefined;
    });
    return {
      ...record,
      values,
      restoreMultiple,
      finish: () => finishInterruptedResets({
        resetRecord: record.resetRecord,
        getTargetMode: target => values[target],
        restoreMultiple,
      }),
    };
  }

  it.each(['user', 'workspace'] as const)('returns a single its own reset left in the %s settings to multiple', async target => {
    const fixture = interrupted({ [target]: 'single' }, target);

    await expect(fixture.finish()).resolves.toEqual([target]);

    expect(fixture.restoreMultiple.mock.calls).toEqual([[target]]);
    expect(fixture.values[target]).toBe(target === 'workspace' ? 'multiple' : undefined);
    expect(fixture.recorded.size).toBe(0);
  });

  it.each([
    ['multiple', 'multiple'],
    ['removed', undefined],
  ])('clears a stale record without writing when the setting is %s', async (_case, mode) => {
    const fixture = interrupted({ user: mode, workspace: mode }, 'user', 'workspace');

    await expect(fixture.finish()).resolves.toEqual([]);

    expect(fixture.restoreMultiple).not.toHaveBeenCalled();
    expect(fixture.recorded.size).toBe(0);
  });

  it('leaves a single in settings no record names', async () => {
    const fixture = interrupted({ user: 'single', workspace: 'single' }, 'user');

    await fixture.finish();

    expect(fixture.restoreMultiple.mock.calls).toEqual([['user']]);
    expect(fixture.values.workspace).toBe('single');
  });

  it('writes nothing without a record', async () => {
    const fixture = interrupted({ user: 'single' });

    await expect(fixture.finish()).resolves.toEqual([]);

    expect(fixture.restoreMultiple).not.toHaveBeenCalled();
    expect(fixture.resetRecord.set).not.toHaveBeenCalled();
  });

  it('keeps the record when returning to multiple fails, so the next activation tries again', async () => {
    const fixture = interrupted({ user: 'single' }, 'user');
    fixture.restoreMultiple.mockRejectedValueOnce(new Error('settings.json has errors'));

    await expect(fixture.finish()).rejects.toThrow('settings.json has errors');

    expect([...fixture.recorded]).toEqual(['user']);
  });
});
