import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryActionability } from '../src/actionability';
import type { GitRepository } from '../src/gitApi';
import { SelectionModeSingleError } from '../src/nativeVisibilityReset';
import { selectionModeCommands, visibilityCommandPrefix } from '../src/visibilityCommandResolver';
import {
  VisibilityMappingCoordinator,
  type VisibilityMappingCoordinatorOptions,
} from '../src/visibilityMappingCoordinator';
import { VisibilityReconciler } from '../src/visibilityReconciler';

const clean: RepositoryActionability = { actionable: false, reasons: [] };

interface NativeRepositoryFixture {
  readonly commands: readonly string[];
  readonly discoveryCommands: readonly string[];
  readonly execute: (command: string) => Promise<void>;
  readonly repositories: readonly GitRepository[];
  readonly reset: () => Promise<void>;
  readonly visible: Set<string>;
  readonly close: (name: string) => void;
}

function nativeRepositories(
  names: readonly string[],
  commandOrder: readonly string[] = names,
  selectedAfterReset = commandOrder[0],
  staleFocusOnToggle?: number,
): NativeRepositoryFixture {
  const visible = new Set(names);
  const open = new Set(names);
  let selected: string | undefined = commandOrder[0];
  const repositories = names.map(name => ({
    rootUri: { fsPath: `/${name}`, toString: () => `file:///${name}` },
    ui: {
      get selected() { return selected === name; },
      onDidChange: () => ({ dispose() {} }),
    },
  })) as unknown as readonly GitRepository[];
  const commands = commandOrder.map((_, index) => `${visibilityCommandPrefix}scm${index}`);
  const targets = new Map(commands.map((command, index) => [command, commandOrder[index]]));
  let toggleCount = 0;
  return {
    get commands() { return commands.filter(command => open.has(targets.get(command)!)); },
    get discoveryCommands() { return [selectionModeCommands.single, selectionModeCommands.multiple, ...this.commands]; },
    get repositories() { return repositories.filter(repository => open.has(repository.rootUri.fsPath.slice(1))); },
    visible,
    reset: async () => {
      for (const name of open) visible.add(name);
      selected = open.has(selectedAfterReset) ? selectedAfterReset : commandOrder.find(name => open.has(name));
    },
    execute: async command => {
      toggleCount += 1;
      const target = targets.get(command);
      if (!target || !open.has(target)) throw new Error(`Unexpected command: ${command}`);
      if (visible.delete(target)) {
        if (selected === target && toggleCount !== staleFocusOnToggle) {
          selected = commandOrder.find(name => visible.has(name));
        }
      } else {
        visible.add(target);
      }
    },
    close: name => {
      open.delete(name);
      visible.delete(name);
      if (selected === name) selected = commandOrder.find(candidate => visible.has(candidate));
    },
  };
}

interface FixtureOptions extends Partial<VisibilityMappingCoordinatorOptions> {
  readonly commandOrder?: readonly string[];
  readonly selectedAfterReset?: string;
  readonly staleFocusOnToggle?: number;
  readonly markClean?: boolean;
  readonly toggle?: (command: string) => Promise<void>;
  readonly resetToAllVisible?: () => Promise<void>;
  readonly onError?: (error: Error) => void;
}

function coordinatorFixture(names: readonly string[], options: FixtureOptions = {}) {
  const native = nativeRepositories(
    names,
    options.commandOrder,
    options.selectedAfterReset,
    options.staleFocusOnToggle,
  );
  const execute = vi.fn(options.toggle ?? native.execute);
  const resetNativeVisibility = vi.fn(options.resetNativeVisibility ?? native.reset);
  const getCommands = vi.fn(options.getCommands ?? (() => Promise.resolve(native.discoveryCommands)));
  const onError = vi.fn(options.onError);
  const onUnavailable = vi.fn(options.onUnavailable);
  const onInitialized = vi.fn(options.onInitialized);
  const reconciler = options.reconciler ?? new VisibilityReconciler({
    toggle: execute,
    resetToAllVisible: options.resetToAllVisible ?? native.reset,
    onError,
  });
  if (options.markClean !== false) {
    for (const repository of native.repositories) reconciler.setActionability(repository, clean);
  }
  const coordinator = new VisibilityMappingCoordinator({
    filteringRequested: options.filteringRequested ?? (() => true),
    getCommands,
    getRepositories: options.getRepositories ?? (() => native.repositories),
    topologyReady: options.topologyReady ?? (() => true),
    resetNativeVisibility,
    reconciler,
    onInitialized,
    onUnavailable,
  });
  return {
    coordinator,
    execute,
    getCommands,
    native,
    onError,
    onInitialized,
    onUnavailable,
    reconciler,
    resetNativeVisibility,
  };
}

async function settleRefresh(coordinator: VisibilityMappingCoordinator, settle = false): Promise<void> {
  coordinator.requestRefresh(settle);
  if (settle) await vi.advanceTimersByTimeAsync(1_000);
  await coordinator.waitForIdle();
}

describe('VisibilityMappingCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a single repository visible without reading or mutating native visibility', async () => {
    const f = coordinatorFixture(['alpha']);
    await settleRefresh(f.coordinator);

    expect(f.getCommands).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.reconciler.enabled).toBe(false);
  });

  it.each([2, 50])('maps and filters %i clean repositories with linear native work', async count => {
    const f = coordinatorFixture(Array.from({ length: count }, (_, index) => `repo-${index}`));
    await settleRefresh(f.coordinator);

    expect(f.coordinator.baselineEstablished).toBe(true);
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    // 3N - 3 mapping toggles plus one reconciliation hide for the last visible repository.
    expect(f.execute).toHaveBeenCalledTimes(3 * count - 2);
    expect(f.reconciler.hiddenRepositoryCount).toBe(count);
    expect(f.native.visible.size).toBe(0);
  });

  it('waits for the initial Git scan before reading commands or changing visibility', async () => {
    let ready = false;
    const f = coordinatorFixture(['alpha', 'beta'], { topologyReady: () => ready });

    await settleRefresh(f.coordinator);
    expect(f.coordinator.mappingState).toBe('loading-repositories');
    expect(f.onUnavailable).toHaveBeenCalledWith('loading-repositories');
    expect(f.getCommands).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).not.toHaveBeenCalled();

    ready = true;
    await settleRefresh(f.coordinator);
    expect(f.coordinator.baselineEstablished).toBe(true);
  });

  it('bounds the initial command-registration wait and then retries slowly until ready', async () => {
    let commandsReady = false;
    const native = nativeRepositories(['alpha', 'beta']);
    const getCommands = vi.fn(() => Promise.resolve(commandsReady
      ? native.discoveryCommands
      : [selectionModeCommands.single, selectionModeCommands.multiple]));
    const reconciler = new VisibilityReconciler({ toggle: native.execute });
    for (const repository of native.repositories) reconciler.setActionability(repository, clean);
    const coordinator = new VisibilityMappingCoordinator({
      filteringRequested: () => true,
      getCommands,
      getRepositories: () => native.repositories,
      topologyReady: () => true,
      resetNativeVisibility: native.reset,
      reconciler,
    });

    coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await coordinator.waitForIdle();
    const initialReads = getCommands.mock.calls.length;
    expect(initialReads).toBeGreaterThan(1);
    expect(coordinator.mappingState).toBe('awaiting-native-commands');

    commandsReady = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.waitForIdle();
    expect(coordinator.baselineEstablished).toBe(true);
    expect(getCommands).toHaveBeenCalledTimes(initialReads + 1);

    coordinator.requestRefresh(false);
    await coordinator.waitForIdle();
    expect(getCommands).toHaveBeenCalledTimes(initialReads + 2);
    coordinator.dispose();
  });

  it('discards command enumeration that settles after its topology revision becomes stale', async () => {
    let resolveFirst!: (commands: readonly string[]) => void;
    let markStarted!: () => void;
    const first = new Promise<readonly string[]>(resolve => { resolveFirst = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let call = 0;
    const f = coordinatorFixture(['alpha', 'beta'], {
      getCommands: () => {
        call += 1;
        if (call === 1) { markStarted(); return first; }
        return Promise.resolve(f.native.discoveryCommands);
      },
    });

    f.coordinator.requestRefresh(false);
    await started;
    f.coordinator.requestRefresh(false);
    resolveFirst(f.native.discoveryCommands);
    await f.coordinator.waitForIdle();

    expect(f.getCommands).toHaveBeenCalledTimes(2);
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    expect(f.coordinator.baselineEstablished).toBe(true);
  });

  it('runs a refresh requested just as the drain finishes', async () => {
    let requested = false;
    let markRequested!: () => void;
    const lateRequest = new Promise<void>(resolve => { markRequested = resolve; });
    const f = coordinatorFixture(['alpha', 'beta'], {
      onInitialized: () => {
        if (requested) return;
        requested = true;
        queueMicrotask(() => { f.coordinator.requestRefresh(false); markRequested(); });
      },
    });

    f.coordinator.requestRefresh(false);
    await lateRequest;
    await f.coordinator.waitForIdle();

    expect(f.coordinator.baselineEstablished).toBe(true);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
  });

  it('coalesces refreshes requested before a mapping transaction begins', async () => {
    const f = coordinatorFixture(['alpha', 'beta']);

    f.coordinator.requestRefresh(false);
    f.coordinator.requestRefresh(false);
    f.coordinator.requestRefresh(false);
    await f.coordinator.waitForIdle();

    expect(f.onInitialized).toHaveBeenCalledOnce();
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
  });

  it('restores visibility while filtering is off and reuses the verified mapping when re-enabled', async () => {
    let filteringRequested = true;
    const f = coordinatorFixture(['alpha', 'beta'], { filteringRequested: () => filteringRequested });
    await settleRefresh(f.coordinator);

    filteringRequested = false;
    f.coordinator.updateFiltering();
    await f.coordinator.waitForIdle();
    expect(f.native.visible.size).toBe(2);

    filteringRequested = true;
    f.coordinator.updateFiltering();
    await f.coordinator.waitForIdle();
    expect(f.native.visible.size).toBe(0);
    // Off and On toggle only the changed repositories from the first baseline
    // without another reset; turning On rechecks registered commands for foreign SCM providers.
    expect(f.getCommands).toHaveBeenCalledTimes(2);
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
  });

  it('turns off during command enumeration without touching native visibility', async () => {
    let resolveCommands!: (commands: readonly string[]) => void;
    let markStarted!: () => void;
    const gate = new Promise<readonly string[]>(resolve => { resolveCommands = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let filteringRequested = true;
    const f = coordinatorFixture(['alpha', 'beta'], {
      filteringRequested: () => filteringRequested,
      getCommands: () => { markStarted(); return gate; },
    });

    f.coordinator.requestRefresh(false);
    await started;
    expect(f.coordinator.baselineEstablished).toBe(false);

    filteringRequested = false;
    f.coordinator.updateFiltering();
    resolveCommands(f.native.discoveryCommands);
    await f.coordinator.waitForIdle();

    expect(f.coordinator.baselineEstablished).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).not.toHaveBeenCalled();
    expect(f.reconciler.enabled).toBe(false);
  });

  it('stands down without a failure when the selection mode is single', async () => {
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      resetNativeVisibility: async () => { throw new SelectionModeSingleError(); },
    });

    await settleRefresh(f.coordinator);
    expect(f.coordinator.mappingState).toBe('selection-mode-single');
    expect(f.onUnavailable).toHaveBeenCalledWith('selection-mode-single');
    expect(f.reconciler.compatible).toBe(true);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('stands down recoverably when another SCM provider is present', async () => {
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      getCommands: () => Promise.resolve([...f.native.discoveryCommands, `${visibilityCommandPrefix}scm9`]),
    });

    f.coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await f.coordinator.waitForIdle();

    expect(f.coordinator.mappingState).toBe('other-scm-providers');
    expect(f.onUnavailable).toHaveBeenCalledWith('other-scm-providers');
    expect(f.reconciler.compatible).toBe(true);
    expect(f.resetNativeVisibility).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('abandons a stale transaction and completes only the newest topology revision', async () => {
    let interrupted = false;
    const f = coordinatorFixture(['alpha', 'beta'], {
      resetNativeVisibility: async () => {
        await f.native.reset();
        if (!interrupted) {
          interrupted = true;
          f.coordinator.requestRefresh(false);
        }
      },
    });

    await settleRefresh(f.coordinator);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
    expect(f.onInitialized).toHaveBeenCalledOnce();
    expect(f.coordinator.baselineEstablished).toBe(true);
  });

  it.each([true, false])('recovers a closed probe command before applying the latest filtering request: %s', async enabled => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const issued = new Promise<void>(resolve => { started = resolve; });
    let filteringRequested = true;
    const f = coordinatorFixture(['alpha', 'beta', 'gamma'], {
      filteringRequested: () => filteringRequested,
      toggle: async command => {
        await f.native.execute(command);
        if (f.execute.mock.calls.length === 1) {
          started();
          await held;
        }
      },
    });
    const closed = f.native.repositories[0];
    const retiredCommand = f.native.commands[0];
    try {
      f.coordinator.requestRefresh(false);
      await issued;
      f.native.close('alpha');
      f.reconciler.removeRepository(closed);
      filteringRequested = enabled;
      f.coordinator.requestRefresh(false);
      release();
      await f.coordinator.waitForIdle();

      expect(f.execute.mock.calls.filter(([command]) => command === retiredCommand)).toHaveLength(1);
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.reconciler.compatible).toBe(true);
      expect(f.coordinator.baselineEstablished).toBe(enabled);
      expect(f.native.visible).toEqual(new Set(enabled ? [] : ['beta', 'gamma']));
      expect(f.reconciler.hiddenRepositoryCount).toBe(enabled ? 2 : 0);
    } finally {
      release();
      f.coordinator.dispose();
      f.reconciler.dispose();
    }
  });

  it('keeps a newer foreign all-visible hint when an older reset finishes', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const f = coordinatorFixture(['alpha', 'beta'], {
      resetNativeVisibility: async () => {
        markStarted();
        await gate;
        await f.native.reset();
      },
    });
    try {
      f.coordinator.requestRefresh(false);
      await started;
      expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
      await f.native.reset();
      f.coordinator.acceptForeignReset();
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      await f.coordinator.waitForIdle();

      expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
      expect(f.coordinator.baselineEstablished).toBe(true);
      expect(f.native.visible.size).toBe(0);
      expect(f.reconciler.hiddenRepositoryCount).toBe(2);
    } finally {
      f.coordinator.dispose();
      release();
      await f.coordinator.waitForIdle();
      f.reconciler.dispose();
    }
  });

  it('uses a foreign all-visible reset when it interrupts a probe waiting for focus', async () => {
    let markThirdToggle!: () => void;
    const thirdToggle = new Promise<void>(resolve => { markThirdToggle = resolve; });
    const f = coordinatorFixture(['alpha', 'beta'], {
      selectedAfterReset: 'beta',
      staleFocusOnToggle: 3,
      toggle: async command => {
        await f.native.execute(command);
        if (f.execute.mock.calls.length === 3) markThirdToggle();
      },
    });
    try {
      f.coordinator.requestRefresh(false);
      await thirdToggle;
      await vi.advanceTimersByTimeAsync(0);
      await f.native.reset();
      f.coordinator.acceptForeignReset();
      await vi.advanceTimersByTimeAsync(1_000);
      await f.coordinator.waitForIdle();

      expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.coordinator.baselineEstablished).toBe(true);
      expect(f.native.visible.size).toBe(0);
    } finally {
      f.coordinator.dispose();
      f.reconciler.dispose();
    }
  });

  it('fails compatibility without hiding anything when the native reset fails', async () => {
    const failure = new Error('native reset failed');
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      resetNativeVisibility: () => Promise.reject(failure),
    });

    await settleRefresh(f.coordinator);
    expect(f.reconciler.compatible).toBe(false);
    expect(f.reconciler.hiddenRepositoryCount).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.onError.mock.calls[0][0]).toBe(failure);
  });

  it.each([false, true])('retries a partial reset without inverting the old ledger (mapped: %s)', async mapped => {
    let filteringRequested = true;
    let failReset = !mapped;
    const resetToAllVisible = vi.fn(async () => f.native.reset());
    const f = coordinatorFixture(['alpha', 'beta'], {
      filteringRequested: () => filteringRequested,
      resetToAllVisible,
      resetNativeVisibility: async () => {
        if (!failReset) return f.native.reset();
        // The single-selection half succeeds; returning to multiple fails.
        f.native.visible.clear();
        f.native.visible.add('alpha');
        throw new Error('return to multiple failed');
      },
    });
    if (mapped) {
      await settleRefresh(f.coordinator);
      expect(f.native.visible.size).toBe(0);
      f.execute.mockClear();
      failReset = true;
    }
    await settleRefresh(f.coordinator);
    expect(f.coordinator.baselineEstablished).toBe(false);
    expect(f.reconciler.compatible).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect(resetToAllVisible).not.toHaveBeenCalled();

    filteringRequested = false;
    f.coordinator.updateFiltering();
    await f.coordinator.waitForIdle();
    expect(resetToAllVisible).toHaveBeenCalledOnce();
    expect(f.native.visible).toEqual(new Set(['alpha', 'beta']));
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.reconciler.hiddenRepositoryCount).toBe(0);
    f.coordinator.dispose();
    f.reconciler.dispose();
  });

  it('fails visible when native focus stops following isolated visibility changes', async () => {
    const f = coordinatorFixture(['alpha', 'beta', 'gamma'], {
      markClean: false,
      selectedAfterReset: 'alpha',
      staleFocusOnToggle: 2,
    });

    f.coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await f.coordinator.waitForIdle();

    expect(f.reconciler.compatible).toBe(false);
    expect(f.native.visible.size).toBe(3);
    expect(f.execute).toHaveBeenCalledTimes(5);
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it('fails compatibility when the native selection-mode command family disappears', async () => {
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      getCommands: () => Promise.resolve(f.native.commands),
    });

    f.coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await f.coordinator.waitForIdle();

    expect(f.reconciler.compatible).toBe(false);
    expect((f.onError.mock.calls[0][0] as Error).message).toContain('selection-mode commands');
  });

  it('surfaces command-registry failures instead of treating them as lazy registration', async () => {
    const failure = new Error('command registry unavailable');
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      getCommands: () => Promise.reject(failure),
    });

    f.coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await f.coordinator.waitForIdle();

    expect(f.reconciler.compatible).toBe(false);
    expect(f.onError.mock.calls[0][0]).toBe(failure);
  });

  it("re-maps without a reset of its own after another window's brief single selection", async () => {
    const f = coordinatorFixture(['alpha', 'beta']);
    await settleRefresh(f.coordinator);
    expect(f.native.visible.size).toBe(0);

    // VS Code shows every repository when the selection mode returns to multiple.
    f.coordinator.requestRefresh();
    void f.native.reset();
    f.coordinator.acceptForeignReset();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.coordinator.waitForIdle();

    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    expect(f.coordinator.baselineEstablished).toBe(true);
    expect(f.reconciler.hiddenRepositoryCount).toBe(2);
    expect(f.native.visible.size).toBe(0);

    await settleRefresh(f.coordinator);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
  });

  it('resets for itself when a toggle was in flight across a foreign return to multiple', async () => {
    let release: (() => void) | undefined;
    let markHeld!: () => void;
    const held = new Promise<void>(resolve => { markHeld = resolve; });
    const f = coordinatorFixture(['alpha', 'beta'], {
      toggle: async command => {
        if (release === undefined) {
          await new Promise<void>(resolve => { release = resolve; markHeld(); });
        }
        await f.native.execute(command);
      },
    });

    f.coordinator.requestRefresh(false);
    await held;
    expect(f.reconciler.toggling).toBe(true);
    f.coordinator.acceptForeignReset();
    release?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.coordinator.waitForIdle();

    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
    expect(f.coordinator.baselineEstablished).toBe(true);
    expect(f.native.visible.size).toBe(0);
  });

  it('suppresses incremental toggles between prepareRefresh and requestRefresh', async () => {
    const f = coordinatorFixture(['alpha', 'beta', 'gamma']);
    await settleRefresh(f.coordinator);
    f.execute.mockClear();
    f.resetNativeVisibility.mockClear();

    f.coordinator.prepareRefresh();
    f.reconciler.setActionability(f.native.repositories[1], { actionable: true, reasons: [] });
    await vi.advanceTimersByTimeAsync(0);
    await f.coordinator.waitForIdle();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).not.toHaveBeenCalled();

    await settleRefresh(f.coordinator);
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    expect(f.native.visible).toEqual(new Set(['beta']));
  });

  it('ends a pending settle wait and clears its timer when disposed', async () => {
    const f = coordinatorFixture(['alpha', 'beta'], { markClean: false });

    f.coordinator.requestRefresh();
    f.coordinator.dispose();
    await f.coordinator.waitForIdle();

    expect(vi.getTimerCount()).toBe(0);
    expect(f.getCommands).not.toHaveBeenCalled();
  });

  it('applies only the repositories whose visibility changed, without a reset', async () => {
    const f = coordinatorFixture(['alpha', 'beta', 'gamma']);
    await settleRefresh(f.coordinator);
    expect(f.native.visible.size).toBe(0);
    f.execute.mockClear();
    f.getCommands.mockClear();

    f.reconciler.setActionability(f.native.repositories[1], { actionable: true, reasons: [] });
    await f.coordinator.waitForIdle();
    expect(f.execute.mock.calls).toEqual([[f.native.commands[1]]]);
    expect(f.native.visible).toEqual(new Set(['beta']));

    f.reconciler.setActionability(f.native.repositories[1], clean);
    await f.coordinator.waitForIdle();
    expect(f.execute.mock.calls).toEqual([[f.native.commands[1]], [f.native.commands[1]]]);
    expect(f.native.visible.size).toBe(0);

    // Repeating an unchanged visibility decision issues nothing.
    f.getCommands.mockClear();
    f.reconciler.setActionability(f.native.repositories[0], { actionable: false, reasons: [] });
    await f.coordinator.waitForIdle();
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.getCommands).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
  });

  it('reapplies from a reset on Refresh after a manual native change', async () => {
    const f = coordinatorFixture(['alpha', 'beta']);
    await settleRefresh(f.coordinator);
    await f.native.execute(f.native.commands[0]); // A native manual reveal bypasses RepoFocus.
    expect(f.native.visible).toEqual(new Set(['alpha']));
    await settleRefresh(f.coordinator);
    expect(f.native.visible.size).toBe(0);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
  });

  it('recovers with an all-visible reset when an incremental toggle fails', async () => {
    const f = coordinatorFixture(['alpha', 'beta']);
    await settleRefresh(f.coordinator);
    f.execute.mockRejectedValueOnce(new Error('toggle failed'));
    f.reconciler.setActionability(f.native.repositories[0], { actionable: true, reasons: [] });
    await f.coordinator.waitForIdle();
    expect(f.reconciler.compatible).toBe(false);
    expect(f.onError).toHaveBeenCalledOnce();
    expect(f.native.visible.size).toBe(2);
    expect(f.coordinator.baselineEstablished).toBe(false);
  });

  it('retains surviving identities on closure and a settled foreign reset', async () => {
    const f = coordinatorFixture(['alpha', 'beta', 'gamma']);
    await settleRefresh(f.coordinator);
    const closed = f.native.repositories[0];
    f.native.close('alpha');
    f.reconciler.removeRepository(closed);
    f.execute.mockClear();
    await settleRefresh(f.coordinator);
    expect(f.execute).toHaveBeenCalledTimes(2); // Only the final hides, no probe.
    const resets = f.resetNativeVisibility.mock.calls.length;
    await f.native.reset();
    f.execute.mockClear();
    f.coordinator.acceptForeignReset();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.coordinator.waitForIdle();
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(resets);
  });

  it('never consumes a superseded command snapshot after equal-count provider replacement', async () => {
    const old = nativeRepositories(['old', 'beta']);
    const next = nativeRepositories(['new', 'beta']);
    let repositories = old.repositories;
    let release!: (commands: readonly string[]) => void;
    const held = new Promise<readonly string[]>(resolve => { release = resolve; });
    const fresh = next.discoveryCommands.map(command => command.replace(/scm(\d+)$/, (_match, number) => `scm${Number(number) + 10}`));
    const getCommands = vi.fn().mockImplementationOnce(() => held).mockResolvedValue(fresh);
    const toggle = vi.fn(async (command: string) => next.execute(command.replace(/scm(\d+)$/, (_match, number) => `scm${Number(number) - 10}`)));
    const reconciler = new VisibilityReconciler({ toggle });
    next.repositories.forEach(r => reconciler.setActionability(r, clean));
    const coordinator = new VisibilityMappingCoordinator({
      filteringRequested: () => true,
      getCommands,
      getRepositories: () => repositories,
      topologyReady: () => true,
      resetNativeVisibility: next.reset,
      reconciler,
    });
    coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(0);
    repositories = next.repositories;
    coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCommands).toHaveBeenCalledOnce();
    release(old.discoveryCommands);
    await coordinator.waitForIdle();
    expect(getCommands).toHaveBeenCalledTimes(2);
    expect(toggle.mock.calls.every(([command]) => /scm1[01]$/.test(command))).toBe(true);
    expect(next.visible.size).toBe(0);
    coordinator.dispose();
  });

  it('cancels Off during a held probe command and restores after settlement', async () => {
    let enabled = true;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      filteringRequested: () => enabled,
      toggle: async command => {
        await f.native.execute(command);
        if (f.execute.mock.calls.length === 1) await held;
      },
    });
    f.coordinator.requestRefresh(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.execute).toHaveBeenCalledOnce();
    enabled = false;
    f.coordinator.updateFiltering();
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    release();
    await f.coordinator.waitForIdle();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
    expect(f.native.visible.size).toBe(2);
    expect(f.coordinator.baselineEstablished).toBe(false);
  });

  it('restores a selected eligible repository after discovery and skips a filtered selection', async () => {
    const f = coordinatorFixture(['alpha', 'beta'], {
      markClean: false,
      commandOrder: ['beta', 'alpha'],
      selectedAfterReset: 'alpha',
    });
    await settleRefresh(f.coordinator);
    expect(f.native.repositories.find(r => r.ui.selected)?.rootUri.fsPath).toBe('/beta');
    f.reconciler.setActionability(f.native.repositories[1], clean);
    await f.coordinator.waitForIdle();
    expect(f.native.visible).toEqual(new Set(['alpha']));
    expect(f.native.repositories.find(r => r.ui.selected)?.rootUri.fsPath).toBe('/alpha');
  });

  it.each(['reset', 'focus', 'apply'])('honors Off during %s and a subsequent On request', async boundary => {
    let enabled = true;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let issued!: () => void;
    const started = new Promise<void>(resolve => { issued = resolve; });
    let holdReset = boundary === 'reset';
    const f = coordinatorFixture(['alpha', 'beta'], {
      selectedAfterReset: 'beta',
      staleFocusOnToggle: boundary === 'focus' ? 3 : undefined,
      filteringRequested: () => enabled,
      resetNativeVisibility: async () => {
        await f.native.reset();
        if (holdReset) { holdReset = false; issued(); await held; }
      },
      toggle: async command => {
        await f.native.execute(command);
        if ((boundary === 'focus' && f.execute.mock.calls.length === 3)
          || (boundary === 'apply' && f.execute.mock.calls.length === 4)) {
          issued();
          if (boundary === 'apply') await held;
        }
      },
    });
    f.coordinator.requestRefresh(false);
    await started;
    const calls = f.execute.mock.calls.length;
    enabled = false;
    f.coordinator.updateFiltering();
    release();
    await vi.advanceTimersByTimeAsync(10);
    await f.coordinator.waitForIdle();
    expect(f.execute).toHaveBeenCalledTimes(calls + (boundary === 'apply' ? 2 : 0));
    expect(f.native.visible.size).toBe(2);
    enabled = true;
    f.coordinator.updateFiltering();
    await f.coordinator.waitForIdle();
    expect(f.native.visible.size).toBe(0);
    expect(f.coordinator.baselineEstablished).toBe(true);
  });

  it('stands down without a reset when a topology refresh or incremental toggle finds another provider', async () => {
    const f = coordinatorFixture(['alpha', 'beta']);
    await settleRefresh(f.coordinator);
    expect(f.native.visible.size).toBe(0);
    f.execute.mockClear();
    f.getCommands.mockResolvedValue([...f.native.discoveryCommands, `${visibilityCommandPrefix}scm99`]);

    f.reconciler.setActionability(f.native.repositories[0], { actionable: true, reasons: [] });
    await f.coordinator.waitForIdle();

    expect(f.coordinator.mappingState).toBe('other-scm-providers');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();

    f.coordinator.requestRefresh();
    await vi.advanceTimersByTimeAsync(6_000);
    await f.coordinator.waitForIdle();
    expect(f.coordinator.mappingState).toBe('other-scm-providers');
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
  });

  it('does not reset selection settings on topology changes after filtering is turned off', async () => {
    let enabled = true;
    const f = coordinatorFixture(['alpha', 'beta', 'gamma'], { filteringRequested: () => enabled });

    await settleRefresh(f.coordinator);
    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    expect(f.native.visible.size).toBe(0);

    enabled = false;
    f.coordinator.updateFiltering();
    await f.coordinator.waitForIdle();
    expect(f.native.visible.size).toBe(3);

    // Closing a repository while filtering is Off must not run another selection-mode reset.
    const closed = f.native.repositories[0];
    f.native.close('alpha');
    f.reconciler.removeRepository(closed);
    await settleRefresh(f.coordinator);

    expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
    expect(f.native.visible.size).toBe(2);
  });

  it('remaps cleanly instead of failing compatibility when a repository closes mid-toggle', async () => {
    let rejectStaleToggle!: (error: Error) => void;
    let waitingOnToggle = false;
    let resolveToggleStarted!: () => void;
    const toggleStarted = new Promise<void>(resolve => { resolveToggleStarted = resolve; });
    const f = coordinatorFixture(['alpha', 'beta', 'gamma'], {
      toggle: async command => {
        if (waitingOnToggle && command === f.native.commands[0]) {
          waitingOnToggle = false;
          resolveToggleStarted();
          await new Promise<void>((_, reject) => { rejectStaleToggle = reject; });
        }
        await f.native.execute(command);
      },
    });

    await settleRefresh(f.coordinator);
    expect(f.native.visible.size).toBe(0);

    waitingOnToggle = true;
    f.reconciler.setActionability(f.native.repositories[0], { actionable: true, reasons: [] });
    await toggleStarted;

    const closed = f.native.repositories[0];
    f.native.close('alpha');
    f.reconciler.removeRepository(closed);
    f.coordinator.requestRefresh(false);
    rejectStaleToggle(new Error('command not found'));
    await f.coordinator.waitForIdle();

    expect(f.onError).not.toHaveBeenCalled();
    expect(f.reconciler.compatible).toBe(true);
    expect(f.coordinator.baselineEstablished).toBe(true);
    expect(f.native.visible.size).toBe(0);
    expect(f.resetNativeVisibility).toHaveBeenCalledTimes(2);
  });

  it.each(['drop-below-two', 'turn-off-without-baseline'] as const)(
    'marks touched after acceptForeignReset skips resetBaseline (%s)',
    async scenario => {
      let filteringRequested = true;
      const f = coordinatorFixture(['alpha', 'beta'], { filteringRequested: () => filteringRequested });

      // Another window's reset runs before RepoFocus has ever run its own reset.
      f.coordinator.acceptForeignReset();
      await vi.advanceTimersByTimeAsync(1_000);
      await f.coordinator.waitForIdle();
      expect(f.resetNativeVisibility).not.toHaveBeenCalled();
      expect(f.coordinator.baselineEstablished).toBe(true);
      expect(f.native.visible.size).toBe(0);

      if (scenario === 'drop-below-two') {
        const closed = f.native.repositories[1];
        f.native.close('beta');
        f.reconciler.removeRepository(closed);
        await settleRefresh(f.coordinator);
        expect(f.native.visible).toEqual(new Set(['alpha']));
      } else {
        f.coordinator.requestRefresh();
        filteringRequested = false;
        f.coordinator.updateFiltering();
        await f.coordinator.waitForIdle();
        expect(f.native.visible).toEqual(new Set(['alpha', 'beta']));
      }
      expect(f.reconciler.hiddenRepositoryCount).toBe(0);
      expect(f.resetNativeVisibility).toHaveBeenCalledOnce();
      f.coordinator.dispose();
      f.reconciler.dispose();
    },
  );
});
