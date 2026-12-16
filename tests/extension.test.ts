import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import type { RepoFocusExtensionApi } from '../src/extension';
import { AlwaysShowMatcher } from '../src/alwaysShowMatcher';
import {
  defaultTranslate,
  describeAlwaysShowFailure,
  describeInvalidAlwaysShow,
  describeMappingState,
  describeOtherScmProvidersWarning,
  describeUncompilablePatterns,
  describeUnsavedFiltering,
} from '../src/userMessages';
import { selectionModeCommands, visibilityCommandPrefix } from '../src/visibilityCommandResolver';

const host = vi.hoisted(() => ({
  api: {} as unknown,
  stashPaths: new Set<string>(),
  stashError: undefined as Error | undefined,
  readStashes: undefined as ((signal: AbortSignal, path: string) => Promise<boolean>) | undefined,
  folderListeners: new Set<() => void>(),
  relative: (path: string) => path,
  errorSelection: undefined as string | undefined,
  errorActions: [] as string[][],
  outputShown: 0,
  homepage: 'https://example.invalid/docs' as string | undefined,
  openExternal: async () => true,
  clipboardText: '' as string,
  execute: async (_command: string, ..._args: unknown[]): Promise<void> => {},
  contextWrites: [] as [string, unknown][],
  commands: [] as string[],
  readCommands: undefined as (() => Promise<readonly string[]>) | undefined,
  mode: 'multiple',
  /** The selection mode the user settings set; VS Code removes the default. */
  userMode: undefined as string | undefined,
  /** The selection mode a workspace's shared settings file sets. */
  workspaceMode: undefined as string | undefined,
  /** Selection-mode writes made through the configuration API, as [value, target]. */
  settingWrites: [] as [unknown, unknown][],
  workspaceStore: new Map<string, unknown>(),
  globalStore: new Map<string, unknown>(),
  alwaysShow: undefined as unknown,
  workerPath: '',
  listeners: new Set<(event: { affectsConfiguration(key: string): boolean }) => unknown>(),
  handlers: new Map<string, () => Promise<void>>(),
  warnings: [] as string[],
  infos: [] as string[],
  errors: [] as string[],
  logs: [] as string[],
  l10nBundle: {} as Record<string, string>,
  saveStoredValue: async (_value: unknown): Promise<void> => {},
}));

vi.mock('../src/stashReader', () => ({
  hasStashes: async (_git: string, path: string, signal: AbortSignal) => {
    if (host.readStashes) return host.readStashes(signal, path);
    if (host.stashError) throw host.stashError;
    return host.stashPaths.has(path);
  },
}));

vi.mock('vscode', () => ({
  ExtensionMode: { Development: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  version: 'fixture',
  l10n: {
    t: (message: string, ...args: (string | number | boolean)[]) =>
      defaultTranslate(host.l10nBundle[message] ?? message, ...args),
  },
  extensions: { getExtension: () => ({ isActive: true, exports: { getAPI: () => host.api } }) },
  window: {
    createOutputChannel: () => ({ appendLine(line: string) { host.logs.push(line); }, show() { host.outputShown += 1; }, dispose() {} }),
    showErrorMessage: async (message: string, ...actions: string[]) => {
      host.errors.push(message);
      host.errorActions.push(actions);
      return host.errorSelection;
    },
    showInformationMessage: async (message: string) => { host.infos.push(message); return undefined; },
    showWarningMessage: async (message: string) => { host.warnings.push(message); },
  },
  commands: {
    executeCommand: (command: string, ...args: unknown[]) => {
      const handler = host.handlers.get(command);
      return handler ? handler() : host.execute(command, ...args);
    },
    getCommands: async () => host.readCommands ? host.readCommands() : host.commands,
    registerCommand: (command: string, handler: () => Promise<void>) => {
      host.handlers.set(command, handler);
      return { dispose: () => host.handlers.delete(command) };
    },
  },
  Uri: { parse: (url: string) => url },
  env: {
    openExternal: () => host.openExternal(),
    clipboard: {
      writeText: async (text: string) => { host.clipboardText = text; },
    },
  },
  workspace: {
    getConfiguration: (section: string) => ({
      get: (_key: string, fallback: unknown) => {
        if (section === 'scm') return host.mode;
        return section === 'repofocus' && host.alwaysShow !== undefined ? host.alwaysShow : fallback;
      },
      inspect: () => (section === 'scm'
        ? { globalValue: host.userMode, workspaceValue: host.workspaceMode }
        : undefined),
      update: async (_key: string, value: string | undefined, target: number) => {
        host.settingWrites.push([value, target]);
        setSelectionModeSetting(target === 2 ? 'workspace' : 'user', value);
      },
    }),
    onDidChangeWorkspaceFolders: (listener: () => void) => {
      host.folderListeners.add(listener);
      return { dispose: () => host.folderListeners.delete(listener) };
    },
    asRelativePath: (path: string) => host.relative(path),
    onDidChangeConfiguration: (listener: (event: { affectsConfiguration(key: string): boolean }) => unknown) => {
      host.listeners.add(listener);
      return { dispose: () => host.listeners.delete(listener) };
    },
  },
}));

/** Changes a settings file's selection mode as VS Code does, announcing the change. */
function setSelectionModeSetting(target: 'user' | 'workspace', value: string | undefined): void {
  if (target === 'workspace') host.workspaceMode = value;
  else host.userMode = value;
  host.mode = host.workspaceMode ?? host.userMode ?? 'multiple';
  host.listeners.forEach(listener => listener({
    affectsConfiguration: key => key === 'scm.repositories.selectionMode',
  }));
}

const resetRecordKey = 'repofocus.selectionModeResetInProgress';

let runtime: RepoFocusExtensionApi | undefined;
let subscriptions: { dispose(): void }[] = [];
/** VS Code disposes subscriptions synchronously, after it has cut the extension's connection. */
function stopLikeHost(): void {
  subscriptions.forEach(subscription => subscription.dispose());
}

afterEach(() => {
  try {
    stopLikeHost();
    host.stashPaths.clear();
    host.stashError = undefined;
    host.readStashes = undefined;
    host.listeners.clear();
    host.folderListeners.clear();
    host.relative = path => path;
    host.readCommands = undefined;
    host.errorSelection = undefined;
    host.errorActions = [];
    host.outputShown = 0;
    host.homepage = 'https://example.invalid/docs';
    host.openExternal = async () => true;
    host.clipboardText = '';
    vi.restoreAllMocks();
    host.warnings = [];
    host.infos = [];
    host.errors = [];
    host.logs = [];
    host.l10nBundle = {};
    host.saveStoredValue = async () => {};
    host.alwaysShow = undefined;
    host.userMode = undefined;
    host.workspaceMode = undefined;
    host.settingWrites = [];
    host.contextWrites = [];
    host.workspaceStore.clear();
    host.globalStore.clear();
    runtime = undefined;
  } finally {
    vi.useRealTimers();
  }
});

async function activateFixture({
  initiallyOpen = true,
  names = ['alpha', 'beta'],
  initialFilteringEnabled = true,
}: {
  initiallyOpen?: boolean;
  names?: readonly string[];
  initialFilteringEnabled?: boolean;
} = {}) {
  const visible = new Set(initiallyOpen ? names : []);
  let selected: string | undefined = names[0];
  const commands: string[] = [];
  const event = () => ({ dispose() {} });
  const changeListeners = names.map(() => new Set<() => void>());
  const repositories = names.map((name, index) => ({
    rootUri: { fsPath: `/${name}`, toString: () => `file:///${name}` },
    state: {
      HEAD: { name: 'main', commit: 'abc', upstream: { remote: 'origin', name: 'main' }, ahead: 0, behind: 0 },
      remotes: [{ name: 'origin' }], rebaseCommit: undefined,
      mergeChanges: [], indexChanges: [], workingTreeChanges: [], untrackedChanges: [],
      onDidChange: (listener: () => void) => {
        changeListeners[index].add(listener);
        return { dispose: () => changeListeners[index].delete(listener) };
      },
    },
    ui: { get selected() { return selected === name; }, onDidChange: event },
    status: async () => {},
  }));
  const openRepositories = initiallyOpen ? [...repositories] : [];
  const openListeners = new Set<(repository: (typeof repositories)[number]) => void>();
  const toggles = names.map((_, index) => `${visibilityCommandPrefix}scm${index}`);
  host.mode = host.workspaceMode ?? host.userMode ?? 'multiple';
  host.api = {
    git: { path: 'git' }, state: 'initialized', repositories: openRepositories,
    onDidChangeState: event, onDidCloseRepository: event,
    onDidOpenRepository: (listener: (repository: (typeof repositories)[number]) => void) => {
      openListeners.add(listener);
      return { dispose: () => openListeners.delete(listener) };
    },
  };
  host.commands = [selectionModeCommands.single, selectionModeCommands.multiple, ...toggles];
  host.execute = async (command, ...args) => {
    if (command === 'setContext') {
      host.contextWrites.push([args[0] as string, args[1]]);
      return;
    }
    commands.push(command);
    if (command === selectionModeCommands.single || command === selectionModeCommands.multiple) {
      host.mode = command === selectionModeCommands.single ? 'single' : 'multiple';
      // VS Code writes where the key is set, else to the user settings,
      // where the default multiple removes it.
      if (host.workspaceMode !== undefined) host.workspaceMode = host.mode;
      else host.userMode = host.mode === 'multiple' ? undefined : host.mode;
      visible.clear();
      (host.mode === 'single' ? names.slice(0, 1) : names).forEach(name => visible.add(name));
      selected = names[0];
      host.listeners.forEach(listener => listener({
        affectsConfiguration: key => key === 'scm.repositories.selectionMode',
      }));
      return;
    }
    const target = names[toggles.indexOf(command)];
    if (!target) throw new Error(`Unexpected command: ${command}`);
    if (visible.delete(target)) {
      if (selected === target) selected = names.find(name => visible.has(name));
    } else visible.add(target);
  };
  subscriptions = [];
  const context = {
    subscriptions, extensionMode: 1, asAbsolutePath: () => host.workerPath, extension: { packageJSON: { version: 'fixture', homepage: host.homepage } },
    workspaceState: {
      get: (key: string) => (key === resetRecordKey ? host.workspaceStore.get(key) : initialFilteringEnabled),
      update: async (key: string, value: unknown) => {
        if (key !== resetRecordKey) return host.saveStoredValue(value);
        if (value === undefined) host.workspaceStore.delete(key);
        else host.workspaceStore.set(key, value);
      },
    },
    globalState: {
      get: (key: string) => host.globalStore.get(key),
      update: async (key: string, value: unknown) => {
        if (value === undefined) host.globalStore.delete(key);
        else host.globalStore.set(key, value);
      },
    },
  } as unknown as ExtensionContext;
  const { activate } = await import('../src/extension');
  runtime = await activate(context);
  const discoverRepositories = () => {
    for (const [index, repository] of repositories.entries()) {
      visible.add(names[index]);
      openRepositories.push(repository);
      openListeners.forEach(listener => listener(repository));
    }
  };
  const setSelected = (name: string | undefined) => { selected = name; };
  return { names, visible, repositories, toggles, commands, changeListeners, discoverRepositories, setSelected };
}

it('shows stash-only repositories and hides them after their last stash is removed', async () => {
  vi.useFakeTimers();
  host.stashPaths.add('/alpha');
  const { repositories, visible, changeListeners } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['alpha']));
  expect(runtime!.getActionability(repositories[0])).toEqual({ actionable: true, reasons: [{ kind: 'stashes' }] });
  expect(runtime!.getActionability(repositories[1])).toEqual({ actionable: false, reasons: [] });

  host.stashPaths.clear();
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible.size).toBe(0);

  host.stashPaths.add('/beta');
  changeListeners[1].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['beta']));
});

it('keeps repositories visible when reading stashes fails', async () => {
  vi.useFakeTimers();
  host.stashError = new Error('Cannot read stash ref');
  const { visible } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(visible.size).toBe(2);
  expect(host.logs.some(line => line.includes('Cannot read stash ref'))).toBe(true);
});

it('keeps local-only committed and detached repositories visible while hiding empty unborn repositories', async () => {
  vi.useFakeTimers();
  const { repositories, visible, changeListeners } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(visible.size).toBe(0);

  // Local-only committed repository (no remote, no upstream) -> visible as unpublished.
  repositories[0].state.remotes = [];
  repositories[0].state.HEAD = { name: 'main', commit: 'abc' } as never;
  // Empty git init repository (name set, no commit or upstream) -> stays hidden as unborn.
  repositories[1].state.remotes = [];
  repositories[1].state.HEAD = { name: 'main' } as never;
  changeListeners[0].forEach(listener => listener());
  changeListeners[1].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['alpha']));
  expect(runtime!.getActionability(repositories[0])).toEqual({
    actionable: true,
    reasons: [{ kind: 'unpublished' }],
  });
  expect(runtime!.getActionability(repositories[1])).toEqual({ actionable: false, reasons: [] });

  // Detached HEAD on a clean repository -> visible as detached.
  repositories[1].state.HEAD = { commit: 'def' } as never;
  changeListeners[1].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['alpha', 'beta']));
  expect(runtime!.getActionability(repositories[1])).toEqual({
    actionable: true,
    reasons: [{ kind: 'detached' }],
  });
});

it('coalesces rapid repository change bursts into at most one queued follow-up stash read', async () => {
  vi.useFakeTimers();
  const { visible, changeListeners } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();

  let releaseFirst!: (value: boolean) => void;
  let reads = 0;
  host.readStashes = () => {
    reads += 1;
    if (reads === 1) return new Promise<boolean>(resolve => { releaseFirst = resolve; });
    return Promise.resolve(true);
  };

  // Trigger 10 rapid change events for alpha while the first stash read is in flight.
  for (let i = 0; i < 10; i += 1) {
    changeListeners[0].forEach(listener => listener());
  }
  expect(reads).toBe(1);

  releaseFirst(false);
  await runtime!.waitForSettled();

  // Only 1 in-flight read + 1 coalesced follow-up read, never 10.
  expect(reads).toBe(2);
  expect(visible).toEqual(new Set(['alpha']));
});

it('exposes sanitized diagnostics via API without touching the clipboard, and copies them on command', async () => {
  vi.useFakeTimers();
  await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();

  const snapshot = runtime!.getDiagnostics();
  expect(host.clipboardText).toBe('');
  const parsed = JSON.parse(snapshot) as Record<string, unknown>;
  expect(parsed).toMatchObject({
    repositoryCount: 2,
    actionableRepositoryCount: 0,
    hiddenByRepoFocusCount: 2,
    nativeMappingState: 'mapped',
  });
  expect(snapshot).not.toContain('alpha');
  expect(snapshot).not.toContain('beta');

  await host.handlers.get('repofocus.copyDiagnostics')!();
  expect(host.clipboardText).toBe(snapshot);
});

it('aborts the active stash read and discards queued evaluations when stopped', async () => {
  vi.useFakeTimers();
  let finishRead!: (value: boolean) => void;
  const read = new Promise<boolean>(resolve => { finishRead = resolve; });
  const signals: AbortSignal[] = [];
  host.readStashes = signal => { signals.push(signal); return read; };
  const names = Array.from({ length: 10 }, (_, index) => `repo-${index}`);
  const { repositories } = await activateFixture({ names });
  expect(signals).toHaveLength(6);
  stopLikeHost();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  finishRead(true);
  await runtime!.waitForSettled();
  expect(signals).toHaveLength(6);
  expect(repositories.every(repository => runtime!.getActionability(repository) === undefined)).toBe(true);
});

it('runs stash checks with bounded concurrency within the settle window and awaits evaluateAll before repofocus.refresh', async () => {
  vi.useFakeTimers();
  let inFlight = 0;
  let maxInFlight = 0;
  host.readStashes = () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<boolean>(resolve => {
      setTimeout(() => {
        inFlight -= 1;
        resolve(false);
      }, 200);
    });
  };
  const names = Array.from({ length: 15 }, (_, index) => `repo-${index}`);
  const { visible, commands } = await activateFixture({ names });
  // 15 repos * 200ms serially would exceed 1s; bounded concurrency 6 finishes in 600ms.
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(maxInFlight).toBe(6);
  expect(visible.size).toBe(0);
  expect(commands.filter(command => command === selectionModeCommands.single)).toHaveLength(1);

  commands.length = 0;
  let releaseRefreshStashes!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefreshStashes = resolve; });
  host.readStashes = async (_signal, path) => {
    await refreshGate;
    return path === '/repo-0';
  };
  const refreshed = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(0);
  expect(commands).toEqual([]);

  releaseRefreshStashes();
  await refreshed;
  expect(visible).toEqual(new Set(['repo-0']));
  expect(commands.filter(command => command === selectionModeCommands.single)).toHaveLength(1);
});

it('captures selection and suppresses premature incremental toggles while repofocus.refresh evaluates stashes', async () => {
  vi.useFakeTimers();
  host.stashPaths.add('/alpha');
  const { visible, repositories, commands, setSelected } = await activateFixture({
    names: ['alpha', 'beta', 'gamma'],
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['alpha']));

  // Simulate manually revealing and selecting beta outside RepoFocus's ledger,
  // then adding an external stash to beta before running Refresh.
  visible.add('beta');
  setSelected('beta');
  host.stashPaths.add('/beta');
  commands.length = 0;

  let releaseRefreshStashes!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefreshStashes = resolve; });
  host.readStashes = async (_signal, path) => {
    await refreshGate;
    return host.stashPaths.has(path);
  };
  const refreshed = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(0);
  expect(commands).toEqual([]);

  releaseRefreshStashes();
  await refreshed;

  // No incremental toggle may run before the all-visible reset; selection of beta is preserved.
  expect(commands[0]).toBe(selectionModeCommands.single);
  expect(visible).toEqual(new Set(['alpha', 'beta']));
  expect(repositories[1].ui.selected).toBe(true);
});

it('issues no host command and leaves no timer once stopped', async () => {
  vi.useFakeTimers();
  const { visible, repositories, commands } = await activateFixture();
  const settled = runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(1_000);
  await settled;
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
  const issued = commands.length;

  stopLikeHost();
  await vi.advanceTimersByTimeAsync(60_000);

  // Repositories hidden at stop stay hidden: VS Code no longer runs this
  // extension's commands, so stopping cannot re-show them.
  expect(commands).toHaveLength(issued);
  expect(visible.size).toBe(0);
  expect(host.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels a pending mapping run when stopped before it starts', async () => {
  vi.useFakeTimers();
  const { commands } = await activateFixture();

  stopLikeHost();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(commands).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])('reports the final command read failure after pending registration (non-Error: %s)', async nonError => {
  vi.useFakeTimers();
  await activateFixture();
  const message = 'DISCOVERY-SENTINEL token=planted-secret';
  const failure = nonError ? message : new TypeError(message, { cause: new Error('discovery cause') });
  let reads = 0;
  host.readCommands = async () => {
    if (++reads === 1) return [selectionModeCommands.single, selectionModeCommands.multiple];
    throw failure;
  };
  await vi.advanceTimersByTimeAsync(10_000);
  await runtime!.waitForSettled();
  expect(host.errors).toHaveLength(1);
  expect(host.errors[0]).toMatch(/^RepoFocus couldn't finish updating repository visibility/);
  expect(host.errors[0]).toContain('\n\n"DISCOVERY-SENTINEL token=[REDACTED]"');
  const logs = host.logs.filter(line => line.includes('Native visibility compatibility failed.'));
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain('planted-secret');
  expect(JSON.parse(logs[0]).error).toMatchObject({ name: nonError ? 'Error' : 'TypeError', message: 'DISCOVERY-SENTINEL token=[REDACTED]' });
  expect(JSON.parse(logs[0]).error.cause).toMatchObject(nonError
    ? { name: 'string', message: 'DISCOVERY-SENTINEL token=[REDACTED]' }
    : { name: 'Error', message: 'discovery cause' });
});

it('keeps a repository visible when its actual Git-state evaluation throws', async () => {
  vi.useFakeTimers();
  const { repositories } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  const failure = new Error('Git state unavailable.');
  for (const repository of repositories) {
    Object.defineProperty(repository.state, 'workingTreeChanges', { get() { throw failure; } });
  }
  const refreshed = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(1_000);
  await refreshed;
  await runtime!.waitForSettled();

  expect(runtime!.getActionability(repositories[0])).toEqual({
    actionable: true, reasons: [{ kind: 'error', detail: 'Git state unavailable.' }],
  });
  expect(runtime!.isHiddenByRepoFocus(repositories[0])).toBe(false);
  expect(host.logs.some(line => line.includes('Repository evaluation failed;') && line.includes('Git state unavailable.'))).toBe(true);
  expect(host.logs.filter(line => line.includes('Repository evaluation failed;'))).toHaveLength(2);
});

it('starts nothing further when stopped during a reset', async () => {
  vi.useFakeTimers();
  const { repositories, commands } = await activateFixture();
  const execute = host.execute;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  host.execute = async command => {
    await execute(command);
    if (command === selectionModeCommands.single) await held;
  };
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commands).toEqual([selectionModeCommands.single]);

    stopLikeHost();
    release();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(commands).toEqual([selectionModeCommands.single]);
    expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release();
  }
});

it('keeps a toggle that VS Code cannot save and warns that it may not be remembered', async () => {
  vi.useFakeTimers();
  const { repositories } = await activateFixture();
  const settled = runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(1_000);
  await settled;
  const failure = new TypeError('SAVE-SENTINEL token=planted-secret', { cause: new Error('save cause') });
  host.saveStoredValue = async () => { throw failure; };

  const toggle = host.handlers.get('repofocus.toggle')!();
  await vi.advanceTimersByTimeAsync(1_000);
  await toggle;

  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);
  expect(host.warnings).toEqual([describeUnsavedFiltering(false, failure)]);
  expect(host.warnings[0]).toContain('\n\n"SAVE-SENTINEL token=[REDACTED]"');
  const logs = host.logs.filter(line => line.includes('Saving the filtering preference failed.'));
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0]).error).toMatchObject({ name: 'TypeError', cause: { message: 'save cause' } });
  expect(logs[0]).not.toContain('planted-secret');
  expect(host.errors).toEqual([]);
});

it('shows no message for a toggle that a later toggle has already replaced', async () => {
  vi.useFakeTimers();
  await activateFixture();
  const settled = runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(1_000);
  await settled;
  let saves = 0;
  host.saveStoredValue = async () => {
    saves += 1;
    if (saves === 1) throw new Error('storage failed');
  };

  const toggle = host.handlers.get('repofocus.toggle')!;
  const first = toggle();
  const second = toggle();
  await vi.advanceTimersByTimeAsync(1_000);
  await Promise.all([first, second]);

  expect(runtime!.isFilteringEnabled()).toBe(true);
  expect(saves).toBe(2);
  expect(host.warnings).toEqual([]);
  expect(host.errors).toEqual([]);
});

it('suppresses an old failed-save warning when three toggles return to the same value', async () => {
  vi.useFakeTimers();
  const { toggles } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  const execute = host.execute;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  host.execute = async command => {
    await execute(command);
    if (command === toggles[0]) await held;
  };
  let saves = 0;
  let stored: unknown;
  host.saveStoredValue = async value => {
    saves += 1;
    if (saves === 1) { await held; throw new Error('first save failed'); }
    stored = value;
  };

  const toggle = host.handlers.get('repofocus.toggle')!;
  const first = toggle();
  await vi.advanceTimersByTimeAsync(0);
  const second = toggle();
  const third = toggle();
  await vi.advanceTimersByTimeAsync(0);
  release();
  await vi.advanceTimersByTimeAsync(0);
  await Promise.all([first, second, third]);

  expect(stored).toBe(false);
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(host.warnings).toEqual([]);
  expect(host.errors).toEqual([]);
});

it('awaits visibility settlement before showing mappingState explanations on repofocus.toggle', async () => {
  vi.useFakeTimers();
  setSelectionModeSetting('user', 'single');
  await activateFixture({ initialFilteringEnabled: false });
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(host.infos).toEqual([]);

  await host.handlers.get('repofocus.toggle')!();
  expect(host.infos).toEqual([describeMappingState('selection-mode-single')]);
});

it('shows no stale unavailability explanation when repofocus.toggle enables filtering after provider recovery', async () => {
  vi.useFakeTimers();
  const { visible } = await activateFixture({ initialFilteringEnabled: true });
  host.commands = [...host.commands, `${visibilityCommandPrefix}scm99`];
  await vi.advanceTimersByTimeAsync(6_000);
  await runtime!.waitForSettled();

  await host.handlers.get('repofocus.toggle')!();
  host.commands = host.commands.slice(0, -1);
  await host.handlers.get('repofocus.toggle')!();
  expect(host.infos).toEqual([]);
  expect(visible.size).toBe(0);
});

it('allows repofocus.toggle off for all-visible recovery when incompatible, and refuses toggling back on', async () => {
  vi.useFakeTimers();
  const { visible, repositories, commands, changeListeners } = await activateFixture();
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  expect(visible.size).toBe(0);
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);

  const healthyExecute = host.execute;
  host.execute = async (command, ...args) => {
    if (command === 'setContext') {
      host.contextWrites.push([args[0] as string, args[1]]);
      return;
    }
    throw new Error('native unavailable');
  };
  host.stashPaths.add('/alpha');
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(host.contextWrites).toContainEqual(['repofocus.compatible', false]);
  expect(visible.size).toBe(0);

  // Restore native commands and toggle filtering OFF to retry the all-visible recovery reset.
  host.execute = healthyExecute;
  commands.length = 0;
  host.contextWrites = [];
  host.infos = [];

  await host.handlers.get('repofocus.toggle')!();
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(host.contextWrites).toContainEqual(['repofocus.filteringEnabled', false]);
  expect(commands).toEqual([selectionModeCommands.single, selectionModeCommands.multiple]);
  expect(visible).toEqual(new Set(['alpha', 'beta']));
  expect(repositories.every(repository => !runtime!.isHiddenByRepoFocus(repository))).toBe(true);
  expect(host.infos).toEqual([]);

  // While incompatible and already OFF, toggling back ON is refused with an explanation.
  let saveCalls = 0;
  host.saveStoredValue = async () => { saveCalls += 1; };
  commands.length = 0;
  host.contextWrites = [];
  host.infos = [];

  await host.handlers.get('repofocus.toggle')!();
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(saveCalls).toBe(0);
  expect(host.contextWrites).toEqual([]);
  expect(commands).toEqual([]);
  expect(host.infos).toEqual([describeMappingState('incompatible')]);

  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { contributes: { menus: { commandPalette?: { command: string; when?: string }[] } } };
  expect(manifest.contributes.menus.commandPalette).toContainEqual({
    command: 'repofocus.toggle',
    when: 'repofocus.compatible || repofocus.filteringEnabled',
  });
});


it('reevaluates workspace-relative candidates when non-Git roots are added, renamed, or removed', async () => {
  vi.useFakeTimers();
  // The matcher owns cache/worker invalidation tests; this boundary test checks
  // that workspace events publish the new path through the real visibility owner.
  const evaluate = vi.spyOn(AlwaysShowMatcher.prototype, 'evaluate').mockImplementation((_key, path) => ({
    kind: 'matched', matches: path === 'workspace/alpha',
  }));
  await activateFixture();
  await vi.advanceTimersByTimeAsync(1000); await runtime!.waitForSettled();
  expect(runtime!.git.repositories.every(r => runtime!.isHiddenByRepoFocus(r))).toBe(true);
  for (const prefix of ['workspace', 'renamed', '']) {
    host.relative = path => prefix + path;
    host.folderListeners.forEach(listener => listener());
    await runtime!.waitForSettled();
    const alpha = runtime!.git.repositories[0];
    expect(runtime!.isHiddenByRepoFocus(alpha)).toBe(prefix !== 'workspace');
    expect(evaluate).toHaveBeenCalledWith(alpha.rootUri.toString(), prefix + '/alpha', expect.any(Function));
  }
});

it.each([false, true, 'reject'])('reports only unsuccessful documentation opening (%s)', async result => {
  vi.useFakeTimers(); await activateFixture();
  host.errorSelection = 'Open Documentation';
  host.openExternal = async () => {
    // Avoid selecting an action on the follow-up notification in the mock.
    host.errorSelection = undefined;
    if (result === 'reject') throw new Error('browser unavailable');
    return result === true;
  };
  host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
  await vi.advanceTimersByTimeAsync(1000); await runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.errorActions[0]).toEqual(['Copy Diagnostics', 'Open Documentation', 'Show Output']);
  expect(host.errors.some(message => message.includes('documentation'))).toBe(result !== true);
  expect(host.logs.some(line => line.includes('Opening the documentation failed.'))).toBe(result !== true);
});

it('offers Copy Diagnostics and Show Output on compatibility failures even without documentation homepage', async () => {
  vi.useFakeTimers();
  host.homepage = undefined;
  await activateFixture();
  host.errorSelection = 'Show Output';
  host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.errorActions[0]).toEqual(['Copy Diagnostics', 'Show Output']);
  expect(host.outputShown).toBe(1);
});

it('copies diagnostics when Copy Diagnostics is chosen from a compatibility error notice', async () => {
  vi.useFakeTimers();
  await activateFixture();
  host.errorSelection = 'Copy Diagnostics';
  host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(host.clipboardText)).toMatchObject({ nativeMappingState: 'incompatible' });
});

it('uses vscode.l10n translations for compatibility notices, actions, and confirmation messages', async () => {
  vi.useFakeTimers();
  host.l10nBundle = JSON.parse(
    readFileSync(new URL('../l10n/bundle.l10n.ja.json', import.meta.url), 'utf8'),
  ) as Record<string, string>;
  await activateFixture();
  host.errorSelection = '診断情報をコピー';
  host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.errors[0]).toContain('表示状態の更新を完了できませんでした');
  expect(host.errorActions[0]).toEqual(['診断情報をコピー', 'ドキュメントを開く', '出力を表示']);
  expect(JSON.parse(host.clipboardText)).toMatchObject({ nativeMappingState: 'incompatible' });
  expect(host.infos).toEqual(['RepoFocus の診断情報をクリップボードにコピーしました。']);
});

it('warns once when another SCM provider is present and resumes on Refresh after it leaves', async () => {
  vi.useFakeTimers();
  const { commands, repositories } = await activateFixture();
  host.commands = [...host.commands, `${visibilityCommandPrefix}scm99`];
  await vi.advanceTimersByTimeAsync(6_000);
  await runtime!.waitForSettled();

  expect(host.warnings).toEqual([describeOtherScmProvidersWarning()]);
  expect(commands).toEqual([]);
  expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);

  const firstRefresh = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(5_000);
  await firstRefresh;
  expect(host.warnings).toEqual([describeOtherScmProvidersWarning()]);

  host.commands = host.commands.slice(0, -1);
  await host.handlers.get('repofocus.refresh')!();
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
});

describe('alwaysShow setting notices', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'repofocus-extension-test-'));
    host.workerPath = join(root, 'alwaysShowWorker.cjs');
    await build({ entryPoints: ['src/alwaysShowWorker.ts'], outfile: host.workerPath, bundle: true, platform: 'node', format: 'cjs' });
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  async function changeAlwaysShow(value: unknown): Promise<void> {
    host.alwaysShow = value;
    host.listeners.forEach(listener => listener({ affectsConfiguration: key => key === 'repofocus.alwaysShow' }));
    await runtime!.waitForSettled();
  }

  it('shows no notice for a valid setting', async () => {
    host.alwaysShow = ['alpha', 'clients/*'];
    await activateFixture();
    await runtime!.waitForSettled();
    await changeAlwaysShow(['beta']);
    expect(host.warnings).toEqual([]);
  });

  it('reuses cached Git and stash state when alwaysShow worker results or pattern changes arrive', async () => {
    let stashReads = 0;
    host.readStashes = async () => { stashReads += 1; return false; };
    host.alwaysShow = ['alpha'];
    const { repositories } = await activateFixture();
    await runtime!.waitForSettled();

    // Only one initial stash read per repository (2 total), NOT repeated when the worker responds.
    expect(stashReads).toBe(2);
    expect(runtime!.getActionability(repositories[0])?.actionable).toBe(true);
    expect(runtime!.getActionability(repositories[1])?.actionable).toBe(false);

    // Changing alwaysShow reclassifies from cached Git+stash state without spawning git again.
    await changeAlwaysShow(['beta']);
    expect(stashReads).toBe(2);
    expect(runtime!.getActionability(repositories[0])?.actionable).toBe(false);
    expect(runtime!.getActionability(repositories[1])?.actionable).toBe(true);
  });

  it('warns once per failed attempt before or after Git discovers repositories and recovers on Refresh', async () => {
    const notice = "RepoFocus couldn't check your always-show patterns. All repositories are visible. Run Refresh to try again.";
    const unavailableWorkerPath = 'REPOFOCUS-WORKER-PATH-SENTINEL';
    const availableWorkerPath = host.workerPath;
    host.alwaysShow = ['alpha'];
    vi.useFakeTimers();
    try {
      // Node rejects a worker path that is neither absolute nor explicitly relative.
      host.workerPath = unavailableWorkerPath;
      const { names, visible, repositories, changeListeners, discoverRepositories } =
        await activateFixture({ initiallyOpen: false });
      await vi.advanceTimersByTimeAsync(1_000);
      await runtime!.waitForSettled();
      expect(host.warnings).toEqual([notice]);

      discoverRepositories();
      await vi.advanceTimersByTimeAsync(1_000);
      await runtime!.waitForSettled();
      expect(visible).toEqual(new Set(names));
      expect(repositories.every(repository => runtime!.getActionability(repository)?.actionable)).toBe(true);

      const changeGitState = () => changeListeners.forEach(listeners => listeners.forEach(listener => listener()));
      changeGitState();
      await runtime!.waitForSettled();
      expect(host.warnings).toEqual([notice]);
      expect(host.logs.filter(line => line.includes(unavailableWorkerPath))).toHaveLength(1);
      expect(host.logs.filter(line => line.includes('always_show.prepare_failed'))).toHaveLength(1);

      const refresh = host.handlers.get('repofocus.refresh')!;
      await refresh();
      expect(host.warnings).toEqual([notice, notice]);
      expect(visible).toEqual(new Set(names));
      changeGitState();
      await runtime!.waitForSettled();
      expect(host.warnings).toEqual([notice, notice]);
      expect(host.logs.filter(line => line.includes(unavailableWorkerPath))).toHaveLength(2);

      vi.useRealTimers();
      host.workerPath = availableWorkerPath;
      await refresh();
      expect(visible).toEqual(new Set(['alpha']));
      expect(host.warnings).toEqual([notice, notice]);
    } finally {
      host.workerPath = availableWorkerPath;
    }
  });

  it.each([['alpha'], [['alpha', 42]]])('warns once per read that %j is not a list of patterns', async value => {
    host.alwaysShow = value;
    const { names } = await activateFixture();
    await runtime!.waitForSettled();
    expect(names.length).toBeGreaterThan(1);
    expect(host.warnings).toEqual([describeInvalidAlwaysShow()]);
    expect(host.logs.some(line => line.includes('The alwaysShow setting is invalid'))).toBe(true);

    await changeAlwaysShow(value);
    expect(host.warnings).toEqual([describeInvalidAlwaysShow(), describeInvalidAlwaysShow()]);
    await changeAlwaysShow(['alpha']);
    expect(host.warnings).toHaveLength(2);
  });

  it('names a pattern that fails to compile once per read or change, not per repository', async () => {
    const tooLong = 'x'.repeat(64 * 1024 + 1);
    host.alwaysShow = [tooLong, 'alpha'];
    const { repositories } = await activateFixture();
    await runtime!.waitForSettled();
    const notice = describeUncompilablePatterns([{ pattern: tooLong, message: 'pattern is too long' }]);
    expect(notice).toContain(tooLong);
    expect(host.warnings).toEqual([notice]);
    expect(host.logs.some(line => line.includes('could not be compiled'))).toBe(true);
    // The remaining pattern still applies.
    expect(runtime!.getActionability(repositories[0])?.actionable).toBe(true);
    expect(runtime!.getActionability(repositories[1])?.actionable).toBe(false);

    await changeAlwaysShow([tooLong, 'beta']);
    expect(host.warnings).toEqual([notice, notice]);
    await host.handlers.get('repofocus.refresh')!();
    expect(host.warnings).toEqual([notice, notice]);
    await changeAlwaysShow(['beta']);
    expect(host.warnings).toHaveLength(2);
  });

  it('warns once and fails fast across multiple repositories when alwaysShow matching fails in the worker', async () => {
    const availableWorkerPath = host.workerPath;
    const failingMatchWorkerPath = join(root, 'failingMatchWorker.cjs');
    const spawnLogPath = join(root, 'failingMatchSpawns.txt');
    await writeFile(
      failingMatchWorkerPath,
      [
        "const { appendFileSync } = require('node:fs');",
        "const { parentPort } = require('node:worker_threads');",
        `appendFileSync(${JSON.stringify(spawnLogPath)}, 'spawn\\n');`,
        "parentPort.on('message', req => {",
        "  if (req.kind === 'configure') parentPort.postMessage({ kind: 'ready', uncompilable: [] });",
        "  else parentPort.postMessage({ kind: 'failure', error: { name: 'Error', message: 'match failed' } });",
        '});',
      ].join('\n'),
      'utf8',
    );
    host.alwaysShow = ['alpha'];
    host.workerPath = failingMatchWorkerPath;
    try {
      const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
      const { visible, repositories } = await activateFixture({ names });
      await runtime!.waitForSettled();

      expect(host.warnings).toEqual([describeAlwaysShowFailure()]);
      expect(host.logs.filter(line => line.includes('always_show.match_failed'))).toHaveLength(1);
      expect(host.logs.filter(line => line.includes('Matching alwaysShow patterns failed.'))).toHaveLength(1);
      expect(host.logs.filter(line => line.includes('always_show.prepare_failed'))).toHaveLength(0);
      expect(host.logs.filter(line => line.includes('repository.evaluation_failed'))).toHaveLength(0);
      expect(readFileSync(spawnLogPath, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(visible.size).toBe(5);
      expect(repositories.every(repository => runtime!.getActionability(repository)?.actionable)).toBe(true);

      host.workerPath = availableWorkerPath;
      await host.handlers.get('repofocus.refresh')!();
      expect(visible).toEqual(new Set(['alpha']));
    } finally {
      host.workerPath = availableWorkerPath;
    }
  });
});


describe('repository selection mode', () => {
  async function settle(): Promise<void> {
    const settled = runtime!.waitForSettled();
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
  }

  const store = (target: 'user' | 'workspace') => (target === 'workspace' ? host.workspaceStore : host.globalStore);

  it.each(['user', 'workspace'] as const)('filters with multiple set in the %s settings, recording the switch there', async target => {
    vi.useFakeTimers();
    setSelectionModeSetting(target, 'multiple');
    const recordedAtSingle: unknown[] = [];
    const { repositories, commands } = await activateFixture();
    const execute = host.execute;
    host.execute = async command => {
      if (command === selectionModeCommands.single) {
        recordedAtSingle.push(host.workspaceStore.get(resetRecordKey), host.globalStore.get(resetRecordKey));
      }
      await execute(command);
    };
    await settle();

    expect(commands.slice(0, 2)).toEqual([selectionModeCommands.single, selectionModeCommands.multiple]);
    expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
    // VS Code writes the return to multiple where the key is set; in the user
    // settings, multiple is the default and the key is removed.
    expect(host.workspaceMode).toBe(target === 'workspace' ? 'multiple' : undefined);
    expect(host.userMode).toBeUndefined();
    expect(recordedAtSingle).toEqual(target === 'workspace' ? [true, undefined] : [undefined, true]);
    expect(store(target).has(resetRecordKey)).toBe(false);
  });

  it.each(['user', 'workspace'] as const)('never overwrites single chosen in the %s settings, and filters once it changes', async target => {
    vi.useFakeTimers();
    setSelectionModeSetting(target, 'single');
    const { repositories, commands } = await activateFixture();
    await settle();

    expect(commands).toEqual([]);
    expect(target === 'workspace' ? host.workspaceMode : host.userMode).toBe('single');
    expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);
    expect(host.logs.some(line => line.includes('Visibility filtering is not active.')
      && line.includes('selection-mode-single'))).toBe(true);

    setSelectionModeSetting(target, target === 'workspace' ? 'multiple' : undefined);
    await settle();

    expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
    expect(host.settingWrites).toEqual([]);
  });

  it.each(['user', 'workspace'] as const)('finishes a reset interrupted in the %s settings at the next activation', async target => {
    vi.useFakeTimers();
    setSelectionModeSetting(target, 'single');
    store(target).set(resetRecordKey, true);
    const { repositories } = await activateFixture();

    expect(host.settingWrites).toEqual([
      target === 'workspace' ? ['multiple', 2] : [undefined, 1],
    ]);
    expect(store(target).has(resetRecordKey)).toBe(false);
    await settle();

    expect(host.mode).toBe('multiple');
    expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
    expect(host.logs.some(line => line.includes('Finished an interrupted repository selection-mode reset.'))).toBe(true);
  });

  it('clears a stale record without writing settings when the mode is already multiple', async () => {
    vi.useFakeTimers();
    setSelectionModeSetting('workspace', 'multiple');
    host.workspaceStore.set(resetRecordKey, true);
    host.globalStore.set(resetRecordKey, true);
    await activateFixture();

    expect(host.settingWrites).toEqual([]);
    expect(host.workspaceStore.has(resetRecordKey)).toBe(false);
    expect(host.globalStore.has(resetRecordKey)).toBe(false);
  });
});
