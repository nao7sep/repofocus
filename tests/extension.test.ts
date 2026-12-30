import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import type { RepoFocusExtensionApi } from '../src/extension';
import {
  defaultTranslate,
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
  mode: 'multiple',
  alwaysShow: undefined as unknown,
  configError: undefined as Error | undefined,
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
    getCommands: async () => host.commands,
    registerCommand: (command: string, handler: () => Promise<void>) => {
      host.handlers.set(command, handler);
      return { dispose: () => host.handlers.delete(command) };
    },
  },
  Uri: { parse: (url: string) => url },
  env: {
    openExternal: () => host.openExternal(),
    clipboard: { writeText: async (text: string) => { host.clipboardText = text; } },
  },
  workspace: {
    getConfiguration: (section: string) => ({
      get: (_key: string, fallback: unknown) => {
        if (section === 'scm') return host.mode;
        if (section === 'repofocus' && host.configError) throw host.configError;
        return section === 'repofocus' && host.alwaysShow !== undefined ? host.alwaysShow : fallback;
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

function setSelectionMode(mode: string): void {
  host.mode = mode;
  host.listeners.forEach(listener => listener({
    affectsConfiguration: key => key === 'scm.repositories.selectionMode',
  }));
}

let runtime: RepoFocusExtensionApi | undefined;
let subscriptions: { dispose(): void }[] = [];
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
    host.configError = undefined;
    host.mode = 'multiple';
    host.contextWrites = [];
    runtime = undefined;
  } finally {
    vi.useRealTimers();
  }
});

async function activateFixture({
  names = ['alpha', 'beta'],
  initialFilteringEnabled = true,
}: {
  names?: readonly string[];
  initialFilteringEnabled?: boolean;
} = {}) {
  const visible = new Set(names);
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
  const toggles = names.map((_, index) => `${visibilityCommandPrefix}scm${index}`);
  host.api = {
    git: { path: 'git' }, state: 'initialized', repositories: [...repositories],
    onDidChangeState: event, onDidCloseRepository: event, onDidOpenRepository: event,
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
    subscriptions,
    extension: { packageJSON: { version: 'fixture', homepage: host.homepage } },
    workspaceState: {
      get: () => initialFilteringEnabled,
      update: async (_key: string, value: unknown) => host.saveStoredValue(value),
    },
  } as unknown as ExtensionContext;
  const { activate } = await import('../src/extension');
  runtime = await activate(context);
  const setSelected = (name: string | undefined) => { selected = name; };
  return { names, visible, repositories, toggles, commands, changeListeners, setSelected };
}

async function settleInitial(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1_000);
  await runtime!.waitForSettled();
}

it('shows stash-only repositories, hides them when stashes clear, and stays visible on stash read failure', async () => {
  vi.useFakeTimers();
  host.stashPaths.add('/alpha');
  const { repositories, visible, changeListeners } = await activateFixture();
  await settleInitial();
  expect(visible).toEqual(new Set(['alpha']));
  expect(runtime!.getActionability(repositories[0])).toEqual({ actionable: true, reasons: [{ kind: 'stashes' }] });

  host.stashPaths.clear();
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible.size).toBe(0);

  host.stashError = new Error('Cannot read stash ref');
  changeListeners[1].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['beta']));
  expect(host.logs.some(line => line.includes('Cannot read stash ref'))).toBe(true);
});

it('coalesces rapid repository change bursts into at most one queued follow-up stash read', async () => {
  vi.useFakeTimers();
  const { visible, changeListeners } = await activateFixture();
  await settleInitial();

  let releaseFirst!: (value: boolean) => void;
  let reads = 0;
  host.readStashes = () => {
    reads += 1;
    if (reads === 1) return new Promise<boolean>(resolve => { releaseFirst = resolve; });
    return Promise.resolve(true);
  };

  for (let i = 0; i < 10; i += 1) {
    changeListeners[0].forEach(listener => listener());
  }
  expect(reads).toBe(1);

  releaseFirst(false);
  await runtime!.waitForSettled();
  expect(reads).toBe(2);
  expect(visible).toEqual(new Set(['alpha']));
});

it('aborts active stash reads and issues no commands or timers once stopped', async () => {
  vi.useFakeTimers();
  let finishRead!: (value: boolean) => void;
  const read = new Promise<boolean>(resolve => { finishRead = resolve; });
  const signals: AbortSignal[] = [];
  host.readStashes = signal => { signals.push(signal); return read; };
  const { repositories, commands } = await activateFixture({ names: ['alpha', 'beta', 'gamma'] });
  expect(signals).toHaveLength(1);

  stopLikeHost();
  expect(signals[0].aborted).toBe(true);
  finishRead(true);
  await vi.advanceTimersByTimeAsync(60_000);
  await runtime!.waitForSettled();

  expect(signals).toHaveLength(1);
  expect(commands).toEqual([]);
  expect(repositories.every(repository => runtime!.getActionability(repository) === undefined)).toBe(true);
  expect(host.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('exposes sanitized diagnostics via API without touching clipboard, and copies them on command', async () => {
  vi.useFakeTimers();
  await activateFixture();
  await settleInitial();

  const snapshot = runtime!.getDiagnostics();
  expect(host.clipboardText).toBe('');
  expect(JSON.parse(snapshot)).toMatchObject({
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

it('awaits stash reads on repofocus.refresh and still lets mid-refresh Toggle Off reveal repos when another SCM provider registers', async () => {
  vi.useFakeTimers();
  const { visible, commands } = await activateFixture();
  await settleInitial();
  expect(visible.size).toBe(0);
  commands.length = 0;

  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  host.readStashes = async () => { await refreshGate; return false; };

  const refreshed = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(0);
  expect(commands).toEqual([]);

  // Another SCM provider registers while Refresh is awaiting stash reads, and the user toggles Off.
  host.commands = [...host.commands, `${visibilityCommandPrefix}scm99`];
  await host.handlers.get('repofocus.toggle')!();
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(visible).toEqual(new Set(['alpha', 'beta']));

  releaseRefresh();
  await refreshed;
  expect(visible).toEqual(new Set(['alpha', 'beta']));
});

it('captures selection and suppresses premature incremental toggles while repofocus.refresh evaluates stashes', async () => {
  vi.useFakeTimers();
  host.stashPaths.add('/alpha');
  const { visible, repositories, commands, setSelected } = await activateFixture({
    names: ['alpha', 'beta', 'gamma'],
  });
  await settleInitial();
  expect(visible).toEqual(new Set(['alpha']));

  visible.add('beta');
  setSelected('beta');
  host.stashPaths.add('/beta');
  commands.length = 0;

  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  host.readStashes = async (_signal, path) => {
    await refreshGate;
    return host.stashPaths.has(path);
  };
  const refreshed = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(0);
  expect(commands).toEqual([]);

  releaseRefresh();
  await refreshed;
  expect(commands[0]).toBe(selectionModeCommands.single);
  expect(visible).toEqual(new Set(['alpha', 'beta']));
  expect(repositories[1].ui.selected).toBe(true);
});

it('suppresses a superseded failed-save warning after a newer toggle changes the preference', async () => {
  vi.useFakeTimers();
  await activateFixture();
  await settleInitial();
  let failFirstSave!: (error: Error) => void;
  let saves = 0;
  host.saveStoredValue = async () => {
    saves += 1;
    if (saves === 1) return new Promise<void>((_, reject) => { failFirstSave = reject; });
  };

  const toggle = host.handlers.get('repofocus.toggle')!;
  const first = toggle();
  await vi.advanceTimersByTimeAsync(0);
  const second = toggle();
  failFirstSave(new Error('first save failed'));
  await Promise.all([first, second]);

  expect(runtime!.isFilteringEnabled()).toBe(true);
  expect(host.warnings).toEqual([]);
});

it('keeps a toggle that VS Code cannot save and warns with masked detail', async () => {
  vi.useFakeTimers();
  const { repositories } = await activateFixture();
  await settleInitial();
  const failure = new TypeError('SAVE-SENTINEL token=planted-secret', { cause: new Error('save cause') });
  host.saveStoredValue = async () => { throw failure; };

  await host.handlers.get('repofocus.toggle')!();

  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);
  expect(host.warnings).toEqual([describeUnsavedFiltering(false, failure)]);
  expect(host.warnings[0]).toContain('\n\n"SAVE-SENTINEL token=[REDACTED]"');
  expect(host.errors).toEqual([]);
});

it('allows repofocus.toggle off for all-visible recovery when incompatible, and refuses toggling back on', async () => {
  vi.useFakeTimers();
  const { visible, repositories, commands, changeListeners } = await activateFixture();
  await settleInitial();
  expect(visible.size).toBe(0);

  const healthyExecute = host.execute;
  host.execute = async (command, ...args) => {
    if (command === 'setContext') { host.contextWrites.push([args[0] as string, args[1]]); return; }
    throw new Error('native unavailable');
  };
  host.stashPaths.add('/alpha');
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(host.contextWrites).toContainEqual(['repofocus.compatible', false]);

  host.execute = healthyExecute;
  commands.length = 0;
  host.contextWrites = [];
  host.infos = [];

  await host.handlers.get('repofocus.toggle')!();
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(host.contextWrites).toContainEqual(['repofocus.filteringEnabled', false]);
  expect(commands).toEqual([selectionModeCommands.single, selectionModeCommands.multiple]);
  expect(visible).toEqual(new Set(['alpha', 'beta']));

  let saveCalls = 0;
  host.saveStoredValue = async () => { saveCalls += 1; };
  commands.length = 0;
  await host.handlers.get('repofocus.toggle')!();
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(saveCalls).toBe(0);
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

it('shows mappingState explanation on toggle when selectionMode is single and resumes when changed to multiple', async () => {
  vi.useFakeTimers();
  host.mode = 'single';
  const { repositories } = await activateFixture({ initialFilteringEnabled: false });
  await settleInitial();
  expect(host.infos).toEqual([]);

  await host.handlers.get('repofocus.toggle')!();
  expect(host.infos).toEqual([describeMappingState('selection-mode-single')]);
  expect(repositories.some(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(false);

  setSelectionMode('multiple');
  await settleInitial();
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
});

it('warns once when another SCM provider is present and resumes on Refresh after it leaves', async () => {
  vi.useFakeTimers();
  const { commands, repositories } = await activateFixture();
  host.commands = [...host.commands, `${visibilityCommandPrefix}scm99`];
  await vi.advanceTimersByTimeAsync(6_000);
  await runtime!.waitForSettled();

  expect(host.warnings).toEqual([describeOtherScmProvidersWarning()]);
  expect(commands).toEqual([]);

  const firstRefresh = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(5_000);
  await firstRefresh;
  expect(host.warnings).toEqual([describeOtherScmProvidersWarning()]);

  host.commands = host.commands.slice(0, -1);
  await host.handlers.get('repofocus.refresh')!();
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);
});

it('shows non-intrusive info when Toggle Off cannot restore hidden repos due to another SCM provider', async () => {
  vi.useFakeTimers();
  const { repositories, visible, changeListeners } = await activateFixture();
  await settleInitial();
  expect(visible.size).toBe(0);

  host.commands = [...host.commands, `${visibilityCommandPrefix}scm99`];
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  // Trigger stand-down via Refresh (leaving previously hidden repos hidden).
  const refresh = host.handlers.get('repofocus.refresh')!();
  await vi.advanceTimersByTimeAsync(5_000);
  await refresh;
  expect(JSON.parse(runtime!.getDiagnostics()).nativeMappingState).toBe('other-scm-providers');
  expect(repositories.every(repository => runtime!.isHiddenByRepoFocus(repository))).toBe(true);

  host.infos = [];
  const toggle = host.handlers.get('repofocus.toggle')!();
  await vi.advanceTimersByTimeAsync(5_000);
  await toggle;
  expect(runtime!.isFilteringEnabled()).toBe(false);
  expect(host.infos).toEqual([describeOtherScmProvidersWarning()]);
});

it('does not leave refreshPreparing stuck true if reading alwaysShow throws during Refresh', async () => {
  vi.useFakeTimers();
  const { visible, changeListeners } = await activateFixture();
  await settleInitial();
  expect(visible.size).toBe(0);

  host.configError = new Error('config read failed');
  await expect(host.handlers.get('repofocus.refresh')!()).rejects.toThrow('config read failed');
  host.configError = undefined;

  host.stashPaths.add('/alpha');
  changeListeners[0].forEach(listener => listener());
  await runtime!.waitForSettled();
  expect(visible).toEqual(new Set(['alpha']));
});

describe('compatibility notice actions and localization', () => {
  it.each([false, true, 'reject'])('reports only unsuccessful documentation opening (%s)', async result => {
    vi.useFakeTimers();
    await activateFixture();
    host.errorSelection = 'Open Documentation';
    host.openExternal = async () => {
      host.errorSelection = undefined;
      if (result === 'reject') throw new Error('browser unavailable');
      return result === true;
    };
    host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
    await settleInitial();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.errorActions[0]).toEqual(['Copy Diagnostics', 'Open Documentation', 'Show Output']);
    expect(host.errors.some(message => message.includes('documentation'))).toBe(result !== true);
  });

  it('offers Copy Diagnostics and Show Output even without homepage, and opens output on selection', async () => {
    vi.useFakeTimers();
    host.homepage = undefined;
    await activateFixture();
    host.errorSelection = 'Show Output';
    host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
    await settleInitial();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.errorActions[0]).toEqual(['Copy Diagnostics', 'Show Output']);
    expect(host.outputShown).toBe(1);
  });

  it('uses vscode.l10n translations for compatibility notices, actions, and clipboard confirmation', async () => {
    vi.useFakeTimers();
    host.l10nBundle = JSON.parse(
      readFileSync(new URL('../l10n/bundle.l10n.ja.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    await activateFixture();
    host.errorSelection = '診断情報をコピー';
    host.execute = async command => { if (command !== 'setContext') throw new Error('native unavailable'); };
    await settleInitial();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.errors[0]).toContain('表示状態の更新を完了できませんでした');
    expect(host.errorActions[0]).toEqual(['診断情報をコピー', 'ドキュメントを開く', '出力を表示']);
    expect(JSON.parse(host.clipboardText)).toMatchObject({ nativeMappingState: 'incompatible' });
    expect(host.infos).toEqual(['RepoFocusの診断情報をクリップボードにコピーしました。']);
  });
});

describe('alwaysShow configuration and workspace folders', () => {
  async function changeAlwaysShow(value: unknown): Promise<void> {
    host.alwaysShow = value;
    host.listeners.forEach(listener => listener({ affectsConfiguration: key => key === 'repofocus.alwaysShow' }));
    await runtime!.waitForSettled();
  }

  it('applies valid patterns, re-evaluates on workspace folder changes, and warns on invalid or uncompilable patterns', async () => {
    vi.useFakeTimers();
    host.alwaysShow = ['workspace/alpha'];
    const { repositories } = await activateFixture();
    await settleInitial();
    expect(repositories.every(r => runtime!.isHiddenByRepoFocus(r))).toBe(true);
    expect(host.warnings).toEqual([]);

    host.relative = path => `workspace${path}`;
    host.folderListeners.forEach(listener => listener());
    await runtime!.waitForSettled();
    expect(runtime!.isHiddenByRepoFocus(repositories[0])).toBe(false);
    expect(runtime!.isHiddenByRepoFocus(repositories[1])).toBe(true);

    await changeAlwaysShow(['alpha', 42]);
    expect(host.warnings).toEqual([describeInvalidAlwaysShow()]);

    const tooLong = 'x'.repeat(64 * 1024 + 1);
    await changeAlwaysShow([tooLong, 'beta']);
    expect(host.warnings).toEqual([
      describeInvalidAlwaysShow(),
      describeUncompilablePatterns([{ pattern: tooLong, error: 'pattern is too long' }]),
    ]);
    expect(runtime!.getActionability(repositories[0])?.actionable).toBe(false);
    expect(runtime!.getActionability(repositories[1])?.actionable).toBe(true);
  });
});
