import { delay } from './delay';
import type { GitRepository } from './gitApi';
import { mapVisibilityCommandsInOrder } from './visibilityBaseline';
import {
  discoverVisibilityCommands,
  OtherScmProvidersError,
  VisibilityCompatibilityError,
} from './visibilityCommandResolver';
import { SelectionModeSingleError } from './nativeVisibilityReset';
import type { VisibilityReconciler } from './visibilityReconciler';

export interface VisibilityInitialization {
  readonly repositoryCount: number;
}

export type VisibilityUnavailableReason =
  | 'awaiting-native-commands'
  | 'loading-repositories'
  | 'other-scm-providers'
  | 'selection-mode-single';

export interface VisibilityMappingCoordinatorOptions {
  readonly filteringRequested: () => boolean;
  readonly getCommands: () => Promise<readonly string[]>;
  readonly getRepositories: () => readonly GitRepository[];
  readonly topologyReady: () => boolean;
  readonly resetNativeVisibility: () => Promise<void>;
  readonly reconciler: VisibilityReconciler;
  readonly onInitialized?: (event: VisibilityInitialization) => void;
  readonly onUnavailable?: (reason: VisibilityUnavailableReason) => void;
}

const minimumRepositoryCount = 2;
const topologySettleMilliseconds = 1_000;
const commandRetryMilliseconds = 50;
const commandRegistrationTimeoutMilliseconds = 5_000;
const commandUnavailableRetryMilliseconds = 1_000;

/**
 * The single owner of native visibility. Refresh and recovery requests are
 * applied by one drain, one run at a time; a newer refresh aborts the running
 * run, which stops before its next native command, and the drain coalesces the
 * requests that arrived meanwhile into one run.
 *
 * A change of the desired set, or of filtering, toggles only the repositories
 * whose visibility changes. The all-visible reset passes the selection mode
 * through single and back, which every other window answers by re-showing its
 * own repositories, so it runs only without a baseline: at the first mapping,
 * on a topology change, on Refresh and as recovery from a failed application.
 * Another window's completed reset supplies an all-visible baseline directly.
 * VS Code's toggle commands carry no desired state and it reports no visibility,
 * so a repository the user showed or hid by hand is not seen: its next toggle
 * inverts it until Refresh resets the view. Incremental toggles avoid flashing
 * every window on every change.
 */
export class VisibilityMappingCoordinator {
  private refreshPending = false;
  private refreshPreparing = false;
  private recoveryRequested = false;
  private runAbort: AbortController | undefined;
  private settleAbort: AbortController | undefined;
  private requestedAt = 0;
  private run: Promise<void> | undefined;
  private disposed = false;
  private hasBaseline = false;
  private applyingInitialBaseline = false;
  private desiredChangeDuringInitialApply = false;
  private touched = false;
  private savedSelection: GitRepository | undefined;
  private selectionCaptured = false;
  /**
   * Native visibility is known to be all-visible and nothing has touched it
   * since, so the pending refresh can map without a reset of its own.
   */
  private nativeAllVisible = false;
  private unavailableReason: VisibilityUnavailableReason | undefined;
  private reportedReason: VisibilityUnavailableReason | undefined;
  private commandRegistrationRetry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: VisibilityMappingCoordinatorOptions) {
    options.reconciler.onDidChangeDesiredVisibility(() => {
      if (this.refreshPreparing || !this.shouldFilter()) return;
      if (this.hasBaseline) this.requestApplication();
      else if (this.applyingInitialBaseline) this.desiredChangeDuringInitialApply = true;
    });
  }

  get baselineEstablished(): boolean {
    return this.hasBaseline;
  }

  get mappingState(): 'mapped' | 'incompatible' | VisibilityUnavailableReason | 'idle' {
    if (!this.options.reconciler.compatible) return 'incompatible';
    if (this.hasBaseline) return 'mapped';
    return this.unavailableReason ?? 'idle';
  }

  /**
   * Captures selection and pauses incremental desired-visibility applications
   * without invalidating `hasBaseline`, so callers refreshing upstream state
   * avoid premature native toggles while still letting an explicit Toggle Off
   * reveal hidden repositories incrementally if it arrives mid-refresh.
   */
  prepareRefresh(): void {
    if (this.disposed || !this.options.reconciler.compatible) return;
    if (this.commandRegistrationRetry) {
      clearTimeout(this.commandRegistrationRetry);
      this.commandRegistrationRetry = undefined;
    }
    this.refreshPreparing = true;
    this.refreshPending = false;
    this.runAbort?.abort();
    if (!this.selectionCaptured) {
      this.savedSelection = this.options.getRepositories().find(repository => repository.ui.selected);
      this.selectionCaptured = true;
    }
    this.settleAbort?.abort();
  }

  requestRefresh(settleTopology = true): void {
    if (this.disposed || !this.options.reconciler.compatible) return;
    this.prepareRefresh();
    this.refreshPreparing = false;
    this.hasBaseline = false;
    this.nativeAllVisible = false;
    this.refreshPending = true;
    this.requestedAt = settleTopology ? performance.now() : -Infinity;
    this.startDrain();
  }

  /**
   * Another window's reset passed this window's selection mode through single
   * and back to multiple, and VS Code answers the return to multiple by
   * showing every repository here too. That is the state RepoFocus's own reset
   * produces, so mapping restarts from it without a reset that would in turn
   * pass every other window through the same transition. A toggle still in
   * flight may have landed after the transition, so it forces a real reset.
   */
  acceptForeignReset(): void {
    if (this.disposed || !this.options.reconciler.compatible) return;
    const allVisible = !this.options.reconciler.toggling;
    this.requestRefresh();
    if (!allVisible) return;
    this.options.reconciler.acceptAllVisible();
    this.nativeAllVisible = true;
  }

  /**
   * Aborts discovery at once; the drain still lets an issued command finish.
   * With a baseline, On and Off toggle only the repositories that change.
   * After a failure, turning filtering off asks the drain to retry the
   * all-visible reset.
   */
  updateFiltering(): void {
    if (this.options.reconciler.compatible) {
      this.requestApplication();
    } else if (!this.disposed && !this.shouldFilter()) {
      this.recoveryRequested = true;
      this.startDrain();
    }
  }

  /**
   * Reapplies the desired set from the current baseline, which the ledger
   * describes; without one the drain makes a full run, reset included.
   */
  private requestApplication(): void {
    if (this.disposed || !this.options.reconciler.compatible) return;
    if (!this.hasBaseline) {
      this.requestRefresh(false);
      return;
    }
    this.refreshPending = true;
    this.runAbort?.abort();
    this.requestedAt = -Infinity;
    this.settleAbort?.abort();
    this.startDrain();
  }

  async waitForIdle(): Promise<void> {
    while (this.run) await this.run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runAbort?.abort();
    this.settleAbort?.abort();
    if (this.commandRegistrationRetry) clearTimeout(this.commandRegistrationRetry);
    this.commandRegistrationRetry = undefined;
  }

  private shouldFilter(repositories = this.options.getRepositories()): boolean {
    return this.options.filteringRequested() && repositories.length >= minimumRepositoryCount;
  }

  private hasPendingWork(): boolean {
    if (this.disposed) return false;
    return this.options.reconciler.compatible ? this.refreshPending : this.recoveryRequested;
  }

  private async waitForSettle(milliseconds: number): Promise<boolean> {
    this.settleAbort?.abort();
    const controller = new AbortController();
    this.settleAbort = controller;
    try {
      await delay(milliseconds, controller.signal);
      return true;
    } catch {
      return false;
    } finally {
      if (this.settleAbort === controller) this.settleAbort = undefined;
    }
  }

  private async drain(): Promise<void> {
    while (this.hasPendingWork()) {
      if (!this.options.reconciler.compatible) {
        this.recoveryRequested = false;
        await this.options.reconciler.restoreOwned();
        continue;
      }
      const remaining = topologySettleMilliseconds - (performance.now() - this.requestedAt);
      // A newer request cancels the wait and restarts it from its own time.
      if (remaining > 0 && !await this.waitForSettle(remaining)) continue;
      this.refreshPending = false;
      const run = new AbortController();
      this.runAbort = run;
      await this.refreshOnce(run.signal);
    }
  }

  private reportUnavailable(reason: VisibilityUnavailableReason): void {
    this.unavailableReason = reason;
    if (this.reportedReason === reason) return;
    this.reportedReason = reason;
    this.options.onUnavailable?.(reason);
  }

  private standDown(reason: VisibilityUnavailableReason, signal: AbortSignal): void {
    if (signal.aborted) return;
    this.selectionCaptured = false;
    this.savedSelection = undefined;
    this.reportUnavailable(reason);
    this.options.reconciler.setFilteringEnabled(false);
    if (reason === 'awaiting-native-commands') this.scheduleCommandRegistrationRetry();
  }

  private scheduleCommandRegistrationRetry(): void {
    if (this.commandRegistrationRetry || this.disposed) return;
    this.commandRegistrationRetry = setTimeout(() => {
      this.commandRegistrationRetry = undefined;
      if (this.mappingState === 'awaiting-native-commands') this.requestRefresh(false);
    }, commandUnavailableRetryMilliseconds);
  }

  private async refreshOnce(signal: AbortSignal): Promise<void> {
    const repositories = [...this.options.getRepositories()];
    const filtering = this.shouldFilter(repositories);
    if (this.hasBaseline && this.options.reconciler.hasMappings(repositories)) {
      if (filtering) {
        try {
          const registeredCommands = await this.options.getCommands();
          if (signal.aborted) return;
          if (discoverVisibilityCommands(repositories.length, registeredCommands).kind === 'excess') {
            this.hasBaseline = false;
            this.standDown('other-scm-providers', signal);
            return;
          }
        } catch (error) {
          if (this.disposed || signal.aborted) return;
          this.hasBaseline = false;
          this.options.reconciler.fail(error);
          await this.options.reconciler.restoreOwned();
          return;
        }
      }
      await this.applyChanges(repositories, filtering, signal);
      return;
    }
    this.options.reconciler.setFilteringEnabled(false);
    // Preserve no-reset startup when filtering is ineligible. Once a batch has
    // mutated visibility, Off/closure must restore it through a fresh baseline.
    if (!filtering && !this.touched) {
      this.nativeAllVisible = false;
      this.selectionCaptured = false;
      this.savedSelection = undefined;
      return;
    }
    if (!this.options.topologyReady()) {
      this.standDown('loading-repositories', signal);
      return;
    }
    let commands: readonly string[] | undefined;
    try {
      commands = await this.resolveSettledCommands(repositories.length, signal);
    } catch (error) {
      if (error instanceof OtherScmProvidersError) {
        this.standDown('other-scm-providers', signal);
      } else if (!signal.aborted) this.options.reconciler.fail(error);
      return;
    }
    if (signal.aborted) return;
    if (!commands) {
      this.standDown('awaiting-native-commands', signal);
      return;
    }
    try {
      if (!this.nativeAllVisible && !await this.resetBaseline(signal)) return;
      if (signal.aborted) return;
      this.nativeAllVisible = false;
      this.options.reconciler.acceptAllVisible();
      if (!filtering) {
        // Off needs no identity discovery. Retained identities can restore a
        // selection that the reset moved without probing new providers, and
        // they make the all-visible state a baseline for the next On.
        if (this.options.reconciler.hasMappings(repositories, commands)) {
          await this.options.reconciler.apply(repositories, this.savedSelection, signal);
          this.hasBaseline = true;
        }
        // Every repository is visible again, so later topology changes while
        // filtering remains off do not need another selection-mode reset.
        this.touched = false;
        this.selectionCaptured = false;
        this.savedSelection = undefined;
        return;
      }
      // A foreign reset skips resetBaseline; mark touched before probing or
      // hiding so Off or dropping below two repositories restores visibility.
      this.touched = true;
      if (!this.options.reconciler.hasMappings(repositories, commands)) {
        const mappings = await mapVisibilityCommandsInOrder(
          repositories, commands, this.options.reconciler, signal,
        );
        if (signal.aborted) return;
        this.options.reconciler.setMappings(mappings);
      }
      this.options.reconciler.setFilteringEnabled(true);
      this.desiredChangeDuringInitialApply = false;
      this.applyingInitialBaseline = true;
      let changedDuringApply = false;
      try {
        await this.options.reconciler.apply(repositories, this.savedSelection, signal);
      } finally {
        this.applyingInitialBaseline = false;
        changedDuringApply = this.desiredChangeDuringInitialApply;
        this.desiredChangeDuringInitialApply = false;
      }
      this.selectionCaptured = false;
      this.savedSelection = undefined;
      this.hasBaseline = true;
      this.unavailableReason = undefined;
      this.reportedReason = undefined;
      this.options.onInitialized?.({ repositoryCount: repositories.length });
      if (changedDuringApply && this.shouldFilter()) this.requestApplication();
    } catch (error) {
      this.hasBaseline = false;
      if (this.disposed) {
        this.selectionCaptured = false;
        this.savedSelection = undefined;
        return;
      }
      if (this.options.reconciler.compatible && signal.aborted) return;
      this.selectionCaptured = false;
      this.savedSelection = undefined;
      if (this.options.reconciler.compatible) {
        this.options.reconciler.fail(error);
      }
      // A failed toggle or focus probe left native visibility unknown; an
      // all-visible reset, never an inverted ledger, makes it known again.
      await this.options.reconciler.restoreOwned();
    }
  }

  /**
   * Toggles only the repositories whose desired visibility differs from the
   * ledger. An abort is checked only between commands, each awaited to its
   * end, so an aborted application leaves the ledger true and the baseline
   * usable. The selection stays where VS Code puts it: nothing reset it.
   */
  private async applyChanges(
    repositories: readonly GitRepository[],
    filtering: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (filtering) this.touched = true;
    this.options.reconciler.setFilteringEnabled(filtering);
    try {
      await this.options.reconciler.apply(repositories, undefined, signal);
      if (!filtering) this.touched = false;
    } catch (error) {
      if (this.disposed) return;
      if (this.options.reconciler.compatible && signal.aborted) {
        // An AbortError between commands leaves the ledger accurate; a failed
        // in-flight toggle leaves native visibility unknown, so drop the
        // baseline and let the superseding refresh reset cleanly.
        if (!(error instanceof Error && error.name === 'AbortError')) {
          this.hasBaseline = false;
        }
        return;
      }
      this.hasBaseline = false;
      this.options.reconciler.fail(error);
      await this.options.reconciler.restoreOwned();
    }
  }

  private async resetBaseline(signal: AbortSignal): Promise<boolean> {
    try {
      this.touched = true;
      await this.options.resetNativeVisibility();
    } catch (error) {
      this.hasBaseline = false;
      // The reset refused before writing anything, so native visibility is as
      // it was. Leaving single is a return to multiple, which the resetter
      // reports as a foreign reset, and filtering resumes from it.
      if (error instanceof SelectionModeSingleError) {
        this.standDown('selection-mode-single', signal);
        return false;
      }
      // Even an obsolete reset may have changed native visibility before
      // failing. Only the user's off request may retry an untrusted ledger.
      if (!this.disposed) this.options.reconciler.fail(error);
      return false;
    }
    if (this.disposed) return false;
    this.options.reconciler.acceptAllVisible();
    return this.options.reconciler.compatible;
  }

  private async resolveSettledCommands(
    repositoryCount: number,
    signal: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    const singleAttempt = this.unavailableReason === 'awaiting-native-commands';
    const deadline = performance.now() + commandRegistrationTimeoutMilliseconds;
    let lastError: unknown;
    let registrationPending = true;
    for (;;) {
      if (signal.aborted) return undefined;
      try {
        // Each read runs inside this drain turn, so reads never overlap and a
        // superseded run discards its own result below.
        registrationPending = false;
        const registeredCommands = await this.options.getCommands();
        if (signal.aborted) return undefined;
        const discovery = discoverVisibilityCommands(
          repositoryCount,
          registeredCommands,
        );
        registrationPending = discovery.kind === 'pending';
        if (discovery.kind === 'ready') return discovery.commands;
        if (discovery.kind === 'unsupported') {
          throw new VisibilityCompatibilityError(
            'VS Code no longer registers its native repository selection-mode commands, '
            + 'so the internal visibility contract RepoFocus depends on has changed.',
          );
        }
        if (discovery.kind !== 'pending') {
          throw new OtherScmProvidersError(discovery.commandCount, repositoryCount);
        }
        lastError = undefined;
      } catch (error) {
        if (error instanceof OtherScmProvidersError || error instanceof VisibilityCompatibilityError) {
          throw error;
        }
        lastError = error;
      }
      if (singleAttempt) break;
      const retryRemaining = deadline - performance.now();
      if (retryRemaining < 1) break;
      try {
        await delay(Math.min(commandRetryMilliseconds, retryRemaining), signal);
      } catch {
        return undefined;
      }
    }
    if (registrationPending) return undefined;
    throw lastError;
  }

  private startDrain(): void {
    if (this.run) return;
    this.run = this.drain().finally(() => {
      this.run = undefined;
      // A request made after the loop's last check found this run still set.
      if (this.hasPendingWork()) this.startDrain();
    });
  }
}
