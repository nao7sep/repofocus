import * as vscode from 'vscode';
import {
  classifyRepository,
  type RepositoryActionability,
} from './actionability';
import {
  compileAlwaysShowConfiguration,
  validateAlwaysShowPatterns,
} from './alwaysShow';
import { createDiagnostics } from './diagnostics';
import { FilteringPreference, readStoredFilteringEnabled } from './filteringPreference';
import type { GitApi, GitExtension, GitRepository } from './gitApi';
import { GitRepositoryMonitor } from './gitRepositoryMonitor';
import { Logger } from './logger';
import { NativeVisibilityResetter } from './nativeVisibilityReset';
import { toActionabilityInput } from './repositoryStateAdapter';
import { hasStashes } from './stashReader';
import {
  compatibilityFailureActions,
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
const selectionModeKey = 'repositories.selectionMode';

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

  let alwaysShow = loadAlwaysShowConfiguration(logger, translate);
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

  const evaluationLifetime = new AbortController();
  const pendingEvaluations = new Set<GitRepository>();
  let evaluationRun: Promise<void> | undefined;
  let visibility!: VisibilityMappingCoordinator;
  context.subscriptions.push({
    dispose: () => {
      evaluationLifetime.abort();
      pendingEvaluations.clear();
    },
  });

  const publishClassification = (
    repository: GitRepository,
    value: RepositoryActionability,
    evaluationError?: unknown,
  ): void => {
    if (evaluationLifetime.signal.aborted || monitor.getRepository(repository.rootUri.toString()) !== repository) return;
    const errorDetails = value.reasons.flatMap(reason => reason.kind === 'error' ? [reason.detail] : []);
    if (errorDetails.length > 0) {
      logger.warn('repository.evaluation_failed', 'Repository evaluation failed; the repository stays visible.', {
        repository: repository.rootUri.fsPath,
        errors: errorDetails,
      }, evaluationError);
    }
    reconciler.setActionability(repository, value);
  };

  const evaluate = async (repository: GitRepository): Promise<void> => {
    if (evaluationLifetime.signal.aborted || monitor.getRepository(repository.rootUri.toString()) !== repository) return;
    try {
      const stashes = await hasStashes(git.git.path, repository.rootUri.fsPath, evaluationLifetime.signal);
      const value = classifyRepository({
        ...toActionabilityInput(repository.state),
        hasStashes: stashes,
        alwaysShow: alwaysShow.matches(vscode.workspace.asRelativePath(repository.rootUri.fsPath)),
      });
      publishClassification(repository, value);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      publishClassification(repository, { actionable: true, reasons: [{ kind: 'error', detail }] }, error);
    }
  };

  // Git's public state omits stashes. Drain evaluations serially through a
  // coalescing set so rapid change bursts run at most one follow-up check.
  const startEvaluations = (): void => {
    if (evaluationRun || evaluationLifetime.signal.aborted || pendingEvaluations.size === 0) return;
    evaluationRun = (async () => {
      while (!evaluationLifetime.signal.aborted && pendingEvaluations.size > 0) {
        const next = pendingEvaluations.values().next().value!;
        pendingEvaluations.delete(next);
        await evaluate(next);
      }
    })().finally(() => {
      evaluationRun = undefined;
      startEvaluations();
    });
  };
  const evaluateRepository = (repository: GitRepository): void => {
    if (evaluationLifetime.signal.aborted) return;
    pendingEvaluations.add(repository);
    startEvaluations();
  };
  const waitForEvaluations = async (): Promise<void> => {
    while (evaluationRun) await evaluationRun;
  };
  const evaluateAll = async (): Promise<void> => {
    for (const repository of monitor.repositories) evaluateRepository(repository);
    await waitForEvaluations();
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
    onRepositoryReplaced: () => {
      logger.info('repository.topology_changed', 'Git repository topology changed.', {
        change: 'replaced',
        repositoryCount: monitor.repositories.length,
      });
      visibility.requestRefresh();
    },
    onRepositoryChanged: evaluateRepository,
    onRepositoryClosed: repository => {
      pendingEvaluations.delete(repository);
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

  const nativeVisibilityResetter = new NativeVisibilityResetter({
    executeCommand: executeNativeCommand,
    getSelectionMode: () => vscode.workspace.getConfiguration('scm')
      .get<string>(selectionModeKey, 'multiple'),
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

  monitor.start();
  context.subscriptions.push(git.onDidChangeState(state => {
    logger.info('git.state_changed', 'Git repository discovery state changed.', {
      state,
      repositoryCount: monitor.repositories.length,
    });
    if (state === 'initialized') visibility.requestRefresh();
  }));
  visibility.requestRefresh();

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
      await visibility.waitForIdle();
      if (!evaluationRun && (evaluationLifetime.signal.aborted || pendingEvaluations.size === 0)) break;
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('repofocus.toggle', async () => {
      if (!reconciler.compatible && !filteringPreference.current) {
        const explanation = describeMappingState(visibility.mappingState, translate);
        if (explanation) void vscode.window.showInformationMessage(explanation);
        return;
      }
      try {
        const { enabled, saveError, contextError } = await filteringPreference.toggle();
        logger.info('filtering.changed', 'Filtering preference changed.', { enabled });
        if (contextError !== undefined) {
          logger.warn('filtering.context_failed', 'Filtering context update failed; the Refresh button may not match.', undefined, contextError);
        }
        if (saveError !== undefined) {
          logger.error('filtering.save_failed', 'Saving the filtering preference failed.', saveError, { enabled });
          if (enabled === filteringPreference.current) {
            void vscode.window.showWarningMessage(describeUnsavedFiltering(enabled, saveError, translate));
          }
        }
        await visibility.waitForIdle();
        if (!reconciler.compatible) return;
        if (!filteringPreference.current) {
          if (visibility.mappingState === 'other-scm-providers' && reconciler.hiddenRepositoryCount > 0) {
            void vscode.window.showInformationMessage(describeOtherScmProvidersWarning(translate));
          }
          return;
        }
        const explanation = describeMappingState(visibility.mappingState, translate);
        if (explanation) void vscode.window.showInformationMessage(explanation);
      } catch (error) {
        logger.error('filtering.failed', 'Filtering change failed.', error);
        void vscode.window.showErrorMessage(describeFailure('toggle', error, translate));
      }
    }),
    vscode.commands.registerCommand('repofocus.refresh', async () => {
      logger.info('refresh.requested', 'Manual visibility refresh requested.');
      alwaysShow = loadAlwaysShowConfiguration(logger, translate);
      visibility.prepareRefresh();
      try {
        await evaluateAll();
      } finally {
        visibility.requestRefresh(false);
      }
      await waitForSettled();
    }),
    vscode.commands.registerCommand('repofocus.copyDiagnostics', copyDiagnostics),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      for (const repository of monitor.repositories) evaluateRepository(repository);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('repofocus.alwaysShow')) return;
      alwaysShow = loadAlwaysShowConfiguration(logger, translate);
      for (const repository of monitor.repositories) evaluateRepository(repository);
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

function loadAlwaysShowConfiguration(logger: Logger, translate: Translate) {
  const value = vscode.workspace.getConfiguration('repofocus').get<unknown>('alwaysShow', []);
  const parsed = validateAlwaysShowPatterns(value);
  if (!parsed.valid) {
    logger.warn('always_show.invalid', 'The alwaysShow setting is invalid; it reads as its built-in empty list.', {
      alwaysShowPatterns: parsed.patternCount,
    });
    // The setting is edited in VS Code's own settings, which RepoFocus cannot
    // annotate, so the notice is the user's only sign it is being ignored.
    void vscode.window.showWarningMessage(describeInvalidAlwaysShow(translate));
  }
  const compiled = compileAlwaysShowConfiguration(parsed.patterns);
  if (compiled.uncompilable.length > 0) {
    logger.warn('always_show.compile_ignored', 'Some alwaysShow patterns could not be compiled; they are ignored.', {
      patterns: compiled.uncompilable,
    });
    void vscode.window.showWarningMessage(describeUncompilablePatterns(compiled.uncompilable, translate));
  }
  return {
    patternCount: parsed.patternCount,
    valid: parsed.valid,
    matches: compiled.matches,
  };
}
