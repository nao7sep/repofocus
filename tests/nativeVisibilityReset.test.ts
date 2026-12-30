import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventLike } from '../src/gitApi';
import {
  NativeVisibilityResetter,
  resetNativeRepositoryVisibility,
  SelectionModeSingleError,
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

function resetterFixture(executeImpl?: (command: string, observe: (next: string) => void) => Promise<void>) {
  const changed = modeEvent();
  let mode = 'multiple';
  const observe = (next: string): void => { mode = next; changed.fire(); };
  const onForeignDeparture = vi.fn();
  const onForeignReset = vi.fn();
  const executeCommand = vi.fn(async (command: string) => {
    if (executeImpl) return executeImpl(command, observe);
    observe(command === selectionModeCommands.single ? 'single' : 'multiple');
  });
  const resetter = new NativeVisibilityResetter({
    executeCommand,
    getSelectionMode: () => mode,
    onDidChangeSelectionMode: changed.event,
    onForeignDeparture,
    onForeignReset,
  });
  return { changed, executeCommand, observe, onForeignDeparture, onForeignReset, resetter };
}

describe('resetNativeRepositoryVisibility', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('never overwrites a single selection mode', async () => {
    const changed = modeEvent();
    const executeCommand = vi.fn(async () => {});

    await expect(resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => 'single',
      onDidChangeSelectionMode: changed.event,
    })).rejects.toBeInstanceOf(SelectionModeSingleError);

    expect(executeCommand).not.toHaveBeenCalled();
    expect(changed.listenerCount()).toBe(0);
  });

  it('fails within the bound when VS Code never reports the requested mode', async () => {
    const changed = modeEvent();

    const result = expect(resetNativeRepositoryVisibility({
      executeCommand: async () => {},
      getSelectionMode: () => 'multiple',
      onDidChangeSelectionMode: changed.event,
    })).rejects.toThrow('did not settle repository selection mode "single"');

    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(changed.listenerCount()).toBe(0);
  });

  it('coalesces concurrent reset requests into one native transition', async () => {
    const f = resetterFixture();
    const first = f.resetter.reset();
    const second = f.resetter.reset();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(f.executeCommand).toHaveBeenCalledTimes(2);
    expect(f.onForeignDeparture).not.toHaveBeenCalled();
    expect(f.onForeignReset).not.toHaveBeenCalled();

    await f.resetter.reset();
    expect(f.executeCommand).toHaveBeenCalledTimes(4);
  });

  it('shares one timeout across both selection-mode transitions', async () => {
    const changed = modeEvent();
    let mode = 'multiple';
    const executeCommand = vi.fn(async (command: string) => {
      if (command !== selectionModeCommands.single) return;
      setTimeout(() => { mode = 'single'; changed.fire(); }, 40_000);
    });
    const result = expect(resetNativeRepositoryVisibility({
      executeCommand,
      getSelectionMode: () => mode,
      onDidChangeSelectionMode: changed.event,
    })).rejects.toThrow('did not settle repository selection mode "multiple"');

    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(executeCommand).toHaveBeenCalledTimes(2);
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
    const gates = new Map<string, () => void>();
    const promises: Promise<unknown>[] = [];
    const f = resetterFixture(command => new Promise<void>(resolve => { gates.set(command, resolve); }));
    cleanup.push(async () => {
      f.resetter.dispose();
      for (const resolve of gates.values()) resolve();
      await Promise.allSettled(promises);
    });
    return {
      ...f,
      begin: () => {
        const reset = f.resetter.reset();
        promises.push(reset);
        void reset.catch(() => {});
        return reset;
      },
      settle: (command: string) => { gates.get(command)?.(); },
    };
  }

  it('waits for raw command settlement when the effective mode arrives first', async () => {
    const f = heldCommands();
    const reset = f.begin();
    await vi.advanceTimersByTimeAsync(0);
    f.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.executeCommand).toHaveBeenCalledTimes(1);

    f.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.executeCommand.mock.calls.map(([command]) => command)).toEqual([
      selectionModeCommands.single, selectionModeCommands.multiple,
    ]);
    let done = false;
    void reset.then(() => { done = true; });
    f.observe('multiple');
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    f.settle(selectionModeCommands.multiple);
    await reset;
    expect(done).toBe(true);
    expect(f.onForeignDeparture).not.toHaveBeenCalled();
    expect(f.onForeignReset).not.toHaveBeenCalled();
  });

  it('waits for the effective mode when raw command settlement arrives first', async () => {
    const f = heldCommands();
    const reset = f.begin();
    await vi.advanceTimersByTimeAsync(0);
    f.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.executeCommand).toHaveBeenCalledTimes(1);
    f.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    f.settle(selectionModeCommands.multiple);
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    void reset.then(() => { done = true; });
    expect(done).toBe(false);
    f.observe('multiple');
    await reset;
    expect(done).toBe(true);
  });

  it('waits for its native command beyond the reset bound, which only observes settings', async () => {
    const f = heldCommands();
    const reset = f.begin();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.executeCommand).toHaveBeenCalledTimes(1);

    f.observe('single');
    f.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    f.observe('multiple');
    f.settle(selectionModeCommands.multiple);
    await reset;
    expect(f.executeCommand).toHaveBeenCalledTimes(2);
    expect(f.onForeignDeparture).not.toHaveBeenCalled();
    expect(f.onForeignReset).not.toHaveBeenCalled();
  });

  it('disposal ends a pending mode wait and prevents a follow-up command', async () => {
    const f = heldCommands();
    const reset = f.begin();
    await vi.advanceTimersByTimeAsync(0);
    f.settle(selectionModeCommands.single);
    await vi.advanceTimersByTimeAsync(0);
    f.resetter.dispose();
    await expect(reset).rejects.toThrow('disposed');
    expect(vi.getTimerCount()).toBe(0);
    f.observe('single');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.executeCommand).toHaveBeenCalledTimes(1);
    expect(f.changed.listenerCount()).toBe(0);
    await expect(f.resetter.reset()).rejects.toThrow('disposed');
  });
});

describe('NativeVisibilityResetter selection-mode observation', () => {
  it("reports another window's brief single selection as a departure and an all-visible return", () => {
    const f = resetterFixture();
    f.observe('single');
    expect(f.onForeignDeparture).toHaveBeenCalledOnce();
    expect(f.onForeignReset).not.toHaveBeenCalled();

    f.observe('multiple');
    expect(f.onForeignDeparture).toHaveBeenCalledOnce();
    expect(f.onForeignReset).toHaveBeenCalledOnce();
  });

  it('ignores unchanged selection-mode events and stops observing once disposed', () => {
    const f = resetterFixture();
    f.observe('multiple');
    f.observe('single');
    f.observe('single');
    expect(f.onForeignDeparture).toHaveBeenCalledOnce();
    expect(f.onForeignReset).not.toHaveBeenCalled();

    f.resetter.dispose();
    expect(f.changed.listenerCount()).toBe(0);
  });
});
