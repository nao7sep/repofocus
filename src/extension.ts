import * as vscode from 'vscode';
import { Worker } from 'node:worker_threads';
import {
  classifyRepository,
  type RepositoryActionability,
  type RepositoryActionabilityInput,
} from './actionability';
import { AlwaysShowMatcher, validateAlwaysShowPatterns } from './alwaysShowMatcher';
import { createDiagnostics } from './diagnostics';
import { FilteringPreference, readStoredFilteringEnabled } from './filteringPreference';
import type { GitApi, GitExtension, GitRepository } from './gitApi';
import { GitRepositoryMonitor } from './gitRepositoryMonitor';
import { Logger } from './logger';
import {
  finishInterruptedResets,
  NativeVisibilityResetter,
  type ResetRecord,
  type SelectionModeTarget,
} from './nativeVisibilityReset';
import { toActionabilityInput } from './repositoryStateAdapter';
import { hasStashes } from './stashReader';
import {
  compatibilityFailureActions,
  describeAlwaysShowFailure,
  describeDiagnosticsCopied,
  describeFailure,
  describeInvalidAlwaysShow,
  describeMappingState,
  describeOtherScmProvidersWarning,
  describeUncompilablePatterns,
  describeUnsavedFiltering,
  type Translate,
} from './userMessages';
import { VisibilityMappingCoordinator } from './visibilityMappingCoordinator';
import { VisibilityReconciler } from './visibilityReconciler';

const gitExtensionId = 'vscode.git';
const filteringStateKey = 'repofocus.filteringEnabledByWorkspace';
const resetRecordKey = 'repofocus.selectionModeResetInProgress';
const selectionModeKey = 'repositories.selectionMode';
const maxStashCheckConcurrency = 6;

export interface RepoFocusExtensionApi {
  readonly git: GitApi;
  getActionability(repository: GitRepository): RepositoryActionability | undefined;
  getDiagnostics(): string;
  isFilteringEnabled(): boolean;
  isHiddenByRepoFocus(repository: GitRepository): boolean;
  waitForSettled(): Promise<void>;
}

async function activateGit(): Promise<GitApi> {
  const extension = vscode.extensions.getExtension<GitExtension['exports']>(gitExtensionId);
  if (!extension) throw new Error('The built-in Git extension is unavailable.');
  // VS Code activates an extension once; every later call joins that activation.
  const exports = extension.isActive ? extension.exports : await extension.activate();
  return exports.getAPI(1);
}

export async function activate(context: vscode.ExtensionContext): Promise<RepoFocusExtensionApi> {
  const output = vscode.window.createOutputChannel('RepoFocus');
  context.subscriptions.push(output);
  const logger = new Logger(output);
  try {
    return await start(context, output, logger);
  } catch (error) {
    logger.error('extension.activation_failed', 'RepoFocus activation failed.', error);
    throw error;
  }
}

async function start(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  logger: Logger,
): Promise<RepoFocusExtensionApi> {
  const git = await activateGit();
  let disposed = false;
  // VS Code cuts this extension's connection to the workbench before it
  // disposes these subscriptions, so stopping cannot re-show repositories or
  // write settings. Each owner only stops its local timers and work.
  context.subscriptions.push({ dispose: () => { disposed = true; } });
  const executeNativeCommand = async (command: string): Promise<void> => {
    if (disposed) throw new Error('Native visibility command executor is disposed.');
    await vscode.commands.executeCommand(command);
  };
  const manifest = context.extension.packageJSON as { version?: unknown; homepage?: unknown };
  const extensionVersion = typeof manifest.version === 'string' ? manifest.version : 'unknown';
  const documentationUrl = typeof manifest.homepage === 'string' ? manifest.homepage : undefined;
  const translate: Translate = (message, ...args) => vscode.l10n.t(message, ...args);

  let alwaysShow = readAlwaysShowConfiguration(logger, translate);
  const loggedMatcherFailures = new WeakSet<Error>();
  const alwaysShowMatcher = new AlwaysShowMatcher({
    createWorker: () => new Worker(context.asAbsolutePath('dist/alwaysShowWorker.js')),
    onConfigurationFailure: (error, phase) => {
      const event = phase === 'match' ? 'always_show.match_failed' : 'always_show.prepare_failed';
      const message = phase === 'match'
        ? 'Matching alwaysShow patterns failed.'
        : 'Preparing alwaysShow patterns failed.';
      logger.warn(event, message, { alwaysShowPatterns: alwaysShow.patternCount }, error);
      loggedMatcherFailures.add(error);
      void vscode.window.showWarningMessage(describeAlwaysShowFailure(translate));
    },
    onUncompilablePatterns: patterns => {
      logger.warn('always_show.compile_ignored', 'Some alwaysShow patterns could not be compiled; they are ignored.', {
        patterns: patterns.map(({ pattern, message, diagnostic }) => ({ pattern, error: diagnostic ?? message })),
      });
      void vscode.window.showWarningMessage(describeUncompilablePatterns(patterns, translate));
    },
  });
  alwaysShowMatcher.configure(alwaysShow);
  context.subscriptions.push(alwaysShowMatcher);
  let compatibilityFailureReported = false;

  const reconciler = new VisibilityReconciler({
    toggle: executeNativeCommand,
    resetToAllVisible: async () => {
      logger.warn('visibility.recovery_reset', 'Recovering a failed native visibility application with an all-visible reset.');
      await nativeVisibilityResetter.reset();
    },
    onSelectionRestoreFailed: repository => {
      logger.warn('visibility.selection_restore_failed', 'Native repository selection could not be restored; continuing visibility update.', {
        repository: repository.rootUri.fsPath,
      });
    },
    onError: (error, failure) => {
      logger.error('visibility.compatibility_failed', 'Native visibility compatibility failed.', error, {
        strandedCommandCount: failure.strandedCommandCount,
      });
      void vscode.commands.executeCommand('setContext', 'repofocus.compatible', false);
      if (compatibilityFailureReported) return;
      compatibilityFailureReported = true;
      const actions = compatibilityFailureActions(translate);
      void vscode.window.showErrorMessage(
        describeFailure('compatibility', error, translate),
        actions.copyDiagnostics,
        ...(documentationUrl ? [actions.openDocumentation] : []),
        actions.showOutput,
      ).then(async selection => {
        if (selection === actions.copyDiagnostics) {
          void vscode.commands.executeCommand('repofocus.copyDiagnostics');
        } else if (selection === actions.openDocumentation && documentationUrl) {
          try {
            if (!await vscode.env.openExternal(vscode.Uri.parse(documentationUrl))) {
              throw new Error('VS Code could not open the documentation URL.');
            }
          } catch (openError) {
            logger.error('documentation.open_failed', 'Opening the documentation failed.', openError);
            void vscode.window.showErrorMessage(describeFailure('open-documentation', openError, translate));
          }
        } else if (selection === actions.showOutput) {
          output.show(true);
        }
      });
    },
  });
  context.subscriptions.push(reconciler);

  const initialFilteringEnabled = readStoredFilteringEnabled(context.workspaceState.get<unknown>(filteringStateKey));
  const filteringPreference = new FilteringPreference({
    initialValue: initialFilteringEnabled,
    apply: () => visibility.updateFiltering(),
    persist: enabled => context.workspaceState.update(filteringStateKey, enabled),
    publishContext: async enabled => {
      await vscode.commands.executeCommand('setContext', 'repofocus.filteringEnabled', enabled);
    },
  });
  await vscode.commands.executeCommand('setContext', 'repofocus.compatible', true);
  await vscode.commands.executeCommand('setContext', 'repofocus.filteringEnabled', initialFilteringEnabled);

  interface CachedGitEvaluation {
    readonly input: RepositoryActionabilityInput;
    readonly hasStashes: boolean;
  }
  const evaluationLifetime = new AbortController();
  const pendingEvaluations = new Set<GitRepository>();
  const activeEvaluations = new Set<GitRepository>();
  const activeWorkers = new Set<Promise<void>>();
  const cachedGitEvaluations = new Map<GitRepository, CachedGitEvaluation>();
  context.subscriptions.push({
    dispose: () => {
      evaluationLifetime.abort();
      pendingEvaluations.clear();
      cachedGitEvaluations.clear();
    },
  });
  let evaluationDrain: Promise<void> | undefined;
  let resolveEvaluationDrain: (() => void) | undefined;
  let visibility!: VisibilityMappingCoordinator;
  // Git's public state omits stashes. Run at most one check at a time per
  // repository to coalesce change bursts, while bounding total git subprocess
  // concurrency across repositories so large workspaces stay within settle.
  const takeNextPendingRepository = (): GitRepository | undefined => {
    for (const repository of pendingEvaluations) {
      if (activeEvaluations.has(repository)) continue;
      pendingEvaluations.delete(repository);
      activeEvaluations.add(repository);
      return repository;
    }
    return undefined;
  };
  const hasRunnableEvaluation = (): boolean => {
    if (evaluationLifetime.signal.aborted) return false;
    for (const repository of pendingEvaluations) {
      if (!activeEvaluations.has(repository)) return true;
    }
    return false;
  };
  const runEvaluationWorker = async (): Promise<void> => {
    while (!evaluationLifetime.signal.aborted) {
      const next = takeNextPendingRepository();
      if (!next) break;
      try {
        await evaluate(next);
      } finally {
        activeEvaluations.delete(next);
      }
    }
  };
  const scheduleEvaluationWorkers = (): void => {
    if (evaluationLifetime.signal.aborted) return;
    while (activeWorkers.size < maxStashCheckConcurrency && hasRunnableEvaluation()) {
      if (!evaluationDrain) {
        evaluationDrain = new Promise<void>(resolve => {
          resolveEvaluationDrain = resolve;
        });
      }
      const worker = runEvaluationWorker().finally(() => {
        activeWorkers.delete(worker);
        if (hasRunnableEvaluation()) scheduleEvaluationWorkers();
        if (activeWorkers.size === 0) {
          const resolve = resolveEvaluationDrain;
          evaluationDrain = undefined;
          resolveEvaluationDrain = undefined;
          resolve?.();
        }
      });
      activeWorkers.add(worker);
    }
  };
  const evaluateRepository = (repository: GitRepository): void => {
    if (evaluationLifetime.signal.aborted) return;
    pendingEvaluations.add(repository);
    scheduleEvaluationWorkers();
  };
  const waitForEvaluations = async (): Promise<void> => {
    while (evaluationDrain) await evaluationDrain;
  };
  const publishClassification = (
    repository: GitRepository,
    value: RepositoryActionability,
    evaluationError?: unknown,
    matchingFailure?: Error,
  ): void => {
    if (evaluationLifetime.signal.aborted || monitor.getRepository(repository.rootUri.toString()) !== repository) return;
    const errorDetails = value.reasons.flatMap(reason => reason.kind === 'error' ? [reason.detail] : []);
    const repeatedMatcherFailure = matchingFailure !== undefined
      && loggedMatcherFailures.has(matchingFailure);
    if (errorDetails.length > 0 && !repeatedMatcherFailure) {
      logger.warn('repository.evaluation_failed', 'Repository evaluation failed; the repository stays visible.', {
        repository: repository.rootUri.fsPath,
        errors: errorDetails,
      }, evaluationError);
      if (matchingFailure) loggedMatcherFailures.add(matchingFailure);
    }
    reconciler.setActionability(repository, value);
  };
  const applyPatternAndClassify = (repository: GitRepository, gitEvaluation: CachedGitEvaluation): void => {
    const key = repository.rootUri.toString();
    if (evaluationLifetime.signal.aborted || monitor.getRepository(key) !== repository) return;
    let value: RepositoryActionability;
    let evaluationError: unknown;
    let matchingFailure: Error | undefined;
    try {
      const patternResult = alwaysShowMatcher.evaluate(
        key,
        vscode.workspace.asRelativePath(repository.rootUri.fsPath),
        () => {
          // Combine the worker match with the latest cached Git+stash state
          // instead of spawning a redundant git subprocess.
          if (evaluationLifetime.signal.aborted || monitor.getRepository(key) !== repository) return;
          const latest = cachedGitEvaluations.get(repository);
          if (latest) applyPatternAndClassify(repository, latest);
          else evaluateRepository(repository);
        },
      );
      if (patternResult.kind === 'failed') {
        matchingFailure = patternResult.error;
        throw matchingFailure;
      }
      value = classifyRepository({
        ...gitEvaluation.input,
        hasStashes: gitEvaluation.hasStashes,
        alwaysShow: patternResult.kind === 'matched' && patternResult.matches,
      });
      // Unknown matching is provisional visibility, not an evaluation failure.
      if (patternResult.kind === 'pending') value = { ...value, actionable: true };
    } catch (error) {
      evaluationError = error;
      const detail = error instanceof Error ? error.message : String(error);
      value = { actionable: true, reasons: [{ kind: 'error', detail }] };
    }
    publishClassification(repository, value, evaluationError, matchingFailure);
  };
  const evaluate = async (repository: GitRepository): Promise<void> => {
    const key = repository.rootUri.toString();
    if (evaluationLifetime.signal.aborted || monitor.getRepository(key) !== repository) return;
    let gitEvaluation: CachedGitEvaluation;
    try {
      const stashes = await hasStashes(git.git.path, repository.rootUri.fsPath, evaluationLifetime.signal);
      if (evaluationLifetime.signal.aborted || monitor.getRepository(key) !== repository) return;
      gitEvaluation = { input: toActionabilityInput(repository.state), hasStashes: stashes };
      cachedGitEvaluations.set(repository, gitEvaluation);
    } catch (error) {
      cachedGitEvaluations.delete(repository);
      const detail = error instanceof Error ? error.message : String(error);
      publishClassification(repository, { actionable: true, reasons: [{ kind: 'error', detail }] }, error);
      return;
    }
    applyPatternAndClassify(repository, gitEvaluation);
  };

  const monitor = new GitRepositoryMonitor(git, {
    onRepositoryOpened: () => {
      if (git.state !== 'initialized') return;
      logger.info('repository.topology_changed', 'Git repository topology changed.', {
        change: 'opened',
        repositoryCount: monitor.repositories.length,
      });
      visibility.requestRefresh();
    },
    onRepositoryReplaced: repository => {
      cachedGitEvaluations.delete(repository);
      alwaysShowMatcher.forget(repository.rootUri.toString());
      logger.info('repository.topology_changed', 'Git repository topology changed.', {
        change: 'replaced',
        repositoryCount: monitor.repositories.length,
      });
      visibility.requestRefresh();
    },
    onRepositoryChanged: evaluateRepository,
    onRepositoryClosed: repository => {
      pendingEvaluations.delete(repository);
      cachedGitEvaluations.delete(repository);
      alwaysShowMatcher.forget(repository.rootUri.toString());
      reconciler.removeRepository(repository);
      if (git.state !== 'initialized') return;
      logger.info('repository.topology_changed', 'Git repository topology changed.', {
        change: 'closed',
        repositoryCount: monitor.repositories.length,
      });
      visibility.requestRefresh();
    },
  });
  context.subscriptions.push(monitor);

  visibility = new VisibilityMappingCoordinator({
    filteringRequested: () => filteringPreference.current,
    getCommands: async () => await vscode.commands.getCommands(true),
    getRepositories: () => monitor.repositories,
    topologyReady: () => git.state === 'initialized',
    resetNativeVisibility: async () => {
      logger.info('visibility.baseline_reset', 'Establishing an all-visible native repository baseline.');
      await nativeVisibilityResetter.reset();
    },
    reconciler,
    onUnavailable: reason => {
      logger.info('visibility.unavailable', 'Visibility filtering is not active.', { reason });
      if (reason === 'other-scm-providers') {
        void vscode.window.showWarningMessage(describeOtherScmProvidersWarning(translate));
      }
    },
    onInitialized: event => {
      logger.info('visibility.initialized', 'Visibility filtering initialized.', {
        repositoryCount: event.repositoryCount,
        actionableRepositoryCount: reconciler.repositoryStates
          .filter(value => value.actionable).length,
        hiddenRepositoryCount: reconciler.hiddenRepositoryCount,
      });
    },
  });
  context.subscriptions.push(visibility);

  // The workspace's state for a switch of the workspace's settings, which only
  // a window of that workspace can find again; the state every window shares
  // for a switch of the user's.
  const resetRecordStore = (target: SelectionModeTarget): vscode.Memento =>
    target === 'workspace' ? context.workspaceState : context.globalState;
  const resetRecord: ResetRecord = {
    has: target => resetRecordStore(target).get<unknown>(resetRecordKey) === true,
    set: async (target, inProgress) => {
      await resetRecordStore(target).update(resetRecordKey, inProgress ? true : undefined);
    },
  };
  const inspectSelectionMode = () => vscode.workspace.getConfiguration('scm').inspect<string>(selectionModeKey);
  const nativeVisibilityResetter = new NativeVisibilityResetter({
    executeCommand: executeNativeCommand,
    getSelectionMode: () => vscode.workspace.getConfiguration('scm')
      .get<string>(selectionModeKey, 'multiple'),
    getSelectionModeTarget: () => inspectSelectionMode()?.workspaceValue !== undefined ? 'workspace' : 'user',
    resetRecord,
    onDidChangeSelectionMode: listener => vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('scm.repositories.selectionMode')) listener();
    }),
    onForeignDeparture: () => visibility.requestRefresh(),
    onForeignReset: () => {
      logger.info('visibility.selection_mode_foreign_reset', 'Repository selection mode returned to multiple outside RepoFocus.');
      visibility.acceptForeignReset();
    },
  });
  context.subscriptions.push(nativeVisibilityResetter);
  try {
    const restored = await finishInterruptedResets({
      resetRecord,
      getTargetMode: target => {
        const values = inspectSelectionMode();
        return target === 'workspace' ? values?.workspaceValue : values?.globalValue;
      },
      // The value VS Code's own return to multiple writes to that target.
      restoreMultiple: target => Promise.resolve(vscode.workspace.getConfiguration('scm').update(
        selectionModeKey,
        target === 'workspace' ? 'multiple' : undefined,
        target === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global,
      )),
    });
    for (const target of restored) {
      logger.info('visibility.reset_interrupted_restored', 'Finished an interrupted repository selection-mode reset.', { settings: target });
    }
  } catch (error) {
    // The record stays, so the next activation tries again; meanwhile the
    // single left behind keeps filtering off with its explanation.
    logger.error('visibility.reset_interrupted_failed', 'Finishing an interrupted repository selection-mode reset failed.', error);
  }

  monitor.start();
  context.subscriptions.push(git.onDidChangeState(state => {
    logger.info('git.state_changed', 'Git repository discovery state changed.', {
      state,
      repositoryCount: monitor.repositories.length,
    });
    if (state === 'initialized') visibility.requestRefresh();
  }));
  visibility.requestRefresh();

  const evaluateAll = async (): Promise<void> => {
    for (const repository of monitor.repositories) evaluateRepository(repository);
    await waitForEvaluations();
  };
  const reclassifyAll = (): void => {
    for (const repository of monitor.repositories) {
      const cached = cachedGitEvaluations.get(repository);
      if (cached) applyPatternAndClassify(repository, cached);
      else evaluateRepository(repository);
    }
  };

  const buildDiagnostics = (): string => createDiagnostics({
    extensionVersion,
    vscodeVersion: vscode.version,
    platform: `${process.platform}-${process.arch}`,
    gitApiState: git.state,
    filteringEnabled: filteringPreference.current,
    filteringActive: reconciler.enabled,
    compatible: reconciler.compatible,
    baselineEstablished: visibility.baselineEstablished,
    nativeMappingState: visibility.mappingState,
    repositoryStates: reconciler.repositoryStates,
    hiddenByRepoFocusCount: reconciler.hiddenRepositoryCount,
    alwaysShowPatternCount: alwaysShow.patternCount,
  });

  const copyDiagnostics = async (): Promise<void> => {
    logger.info('diagnostics.copy_requested', 'Copy diagnostics requested.');
    const diagnostics = buildDiagnostics();
    try {
      await vscode.env.clipboard.writeText(diagnostics);
    } catch (error) {
      logger.error('diagnostics.copy_failed', 'Copy diagnostics failed.', error);
      void vscode.window.showErrorMessage(describeFailure('copy-diagnostics', error, translate));
      return;
    }
    logger.info('diagnostics.copied', 'Copy diagnostics completed.', { characterCount: diagnostics.length });
    void vscode.window.showInformationMessage(describeDiagnosticsCopied(translate));
  };

  const waitForSettled = async (): Promise<void> => {
    for (;;) {
      await waitForEvaluations();
      await alwaysShowMatcher.waitForIdle();
      await visibility.waitForIdle();
      if (!evaluationDrain && (evaluationLifetime.signal.aborted || pendingEvaluations.size === 0)) break;
    }
  };

  let toggleRevision = 0;
  context.subscriptions.push(
    vscode.commands.registerCommand('repofocus.toggle', async () => {
      if (!reconciler.compatible && !filteringPreference.current) {
        const explanation = describeMappingState(visibility.mappingState, translate);
        if (explanation) void vscode.window.showInformationMessage(explanation);
        return;
      }
      const revision = ++toggleRevision;
      try {
        const { enabled, saveError, contextError } = await filteringPreference.toggle();
        logger.info('filtering.changed', 'Filtering preference changed.', { enabled });
        if (contextError !== undefined) {
          logger.warn('filtering.context_failed', 'Filtering context update failed; the Refresh button may not match.', undefined, contextError);
        }
        if (saveError !== undefined) {
          logger.error('filtering.save_failed', 'Saving the filtering preference failed.', saveError, { enabled });
        }
        // A later request owns the result even if it returns to the same value.
        if (revision !== toggleRevision) return;
        if (saveError !== undefined) void vscode.window.showWarningMessage(describeUnsavedFiltering(enabled, saveError, translate));
        await visibility.waitForIdle();
        if (revision !== toggleRevision || !enabled || !reconciler.compatible) return;
        const explanation = describeMappingState(visibility.mappingState, translate);
        if (explanation) void vscode.window.showInformationMessage(explanation);
      } catch (error) {
        logger.error('filtering.failed', 'Filtering change failed.', error);
        if (revision !== toggleRevision) return;
        void vscode.window.showErrorMessage(describeFailure('toggle', error, translate));
      }
    }),
    vscode.commands.registerCommand('repofocus.refresh', async () => {
      logger.info('refresh.requested', 'Manual visibility refresh requested.');
      visibility.prepareRefresh();
      alwaysShow = readAlwaysShowConfiguration(logger, translate);
      alwaysShowMatcher.configure(alwaysShow);
      try {
        await evaluateAll();
        await alwaysShowMatcher.waitForIdle();
      } finally {
        visibility.refresh();
      }
      await waitForSettled();
    }),
    vscode.commands.registerCommand('repofocus.copyDiagnostics', copyDiagnostics),
    vscode.workspace.onDidChangeWorkspaceFolders(() => reclassifyAll()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('repofocus.alwaysShow')) return;
      alwaysShow = readAlwaysShowConfiguration(logger, translate);
      alwaysShowMatcher.configure(alwaysShow);
      reclassifyAll();
      logger.info('always_show.changed', 'Always-show patterns changed.', {
        alwaysShowPatterns: alwaysShow.patternCount,
        valid: alwaysShow.valid,
      });
    }),
  );

  logger.info('extension.started', 'RepoFocus started.', {
    version: extensionVersion,
    gitState: git.state,
    repositoryCount: monitor.repositories.length,
    filteringEnabled: filteringPreference.current,
    alwaysShowPatterns: alwaysShow.patternCount,
    alwaysShowConfigurationValid: alwaysShow.valid,
  });

  return {
    git,
    getActionability: repository => reconciler.getActionability(repository),
    getDiagnostics: buildDiagnostics,
    isFilteringEnabled: () => filteringPreference.current,
    isHiddenByRepoFocus: repository => reconciler.isHiddenByRepoFocus(repository),
    waitForSettled,
  };
}

function readAlwaysShowConfiguration(logger: Logger, translate: Translate) {
  const value = vscode.workspace.getConfiguration('repofocus').get<unknown>('alwaysShow', []);
  const configuration = validateAlwaysShowPatterns(value);
  if (!configuration.valid) {
    logger.warn('always_show.invalid', 'The alwaysShow setting is invalid; it reads as its built-in empty list.', {
      alwaysShowPatterns: configuration.patternCount,
    });
    // The setting is edited in VS Code's own settings, which RepoFocus cannot
    // annotate, so the notice is the user's only sign it is being ignored.
    void vscode.window.showWarningMessage(describeInvalidAlwaysShow(translate));
  }
  return configuration;
}
