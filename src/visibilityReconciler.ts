import type { RepositoryActionability } from './actionability';
import type { GitRepository } from './gitApi';
import {
  DEFAULT_SELECTION_TIMEOUT_MILLISECONDS,
  waitForSelectedRepository,
} from './visibilityBaseline';
import type { RepositoryIdentity, VisibilityMapping } from './visibilityCommandResolver';

export type ToggleVisibility = (command: string) => Promise<void>;
export interface VisibilityFailure { readonly strandedCommandCount: number }
export interface VisibilityReconcilerOptions {
  readonly toggle: ToggleVisibility;
  readonly resetToAllVisible?: () => Promise<void>;
  readonly onSelectionRestoreFailed?: (repository: GitRepository) => void;
  readonly onError?: (error: Error, failure: VisibilityFailure) => void;
}

/** Native mutations, recovery included, run only inside the coordinator's drain.
 * The hide ledger records what RepoFocus hid since the last all-visible reset;
 * it does not see visibility the user changed by hand.
 * Verified provider identities survive visibility resets; uncertain probes do not.
 */
export class VisibilityReconciler {
  private readonly actionability = new Map<string, RepositoryActionability>();
  private readonly mappings = new Map<string, VisibilityMapping>();
  private readonly hiddenCommands = new Set<string>();
  private state: 'active' | 'failed' | 'disposed' = 'active';
  private filteringEnabled = false;
  private pendingToggles = 0;
  private onDesiredChange: (() => void) | undefined;

  constructor(private readonly options: VisibilityReconcilerOptions) {}
  get compatible(): boolean { return this.state === 'active'; }
  get enabled(): boolean { return this.compatible && this.filteringEnabled; }
  get hiddenRepositoryCount(): number { return this.hiddenCommands.size; }
  get toggling(): boolean { return this.pendingToggles > 0; }
  private get disposed(): boolean { return this.state === 'disposed'; }

  onDidChangeDesiredVisibility(listener: () => void): void { this.onDesiredChange = listener; }
  getActionability(repository: RepositoryIdentity): RepositoryActionability | undefined {
    return this.actionability.get(repository.rootUri.toString());
  }
  get repositoryStates(): readonly RepositoryActionability[] {
    return [...this.actionability.values()];
  }
  setActionability(repository: RepositoryIdentity, value: RepositoryActionability): void {
    if (this.disposed) return;
    const key = repository.rootUri.toString();
    const previous = this.actionability.get(key);
    this.actionability.set(key, value);
    if (this.compatible && previous?.actionable !== value.actionable) this.onDesiredChange?.();
  }
  setMappings(mappings: readonly VisibilityMapping[]): void {
    this.mappings.clear();
    for (const mapping of mappings) this.mappings.set(mapping.repository.rootUri.toString(), mapping);
  }
  /** Without `commands`, checks the repositories against the identities already verified. */
  hasMappings(repositories: readonly GitRepository[], commands?: readonly string[]): boolean {
    const available = commands && new Set(commands);
    return repositories.every(repository => {
      const mapping = this.mappings.get(repository.rootUri.toString());
      return mapping?.repository === repository && (!available || available.has(mapping.command));
    });
  }
  removeRepository(repository: RepositoryIdentity): void {
    const key = repository.rootUri.toString();
    const mapping = this.mappings.get(key);
    if (mapping) this.hiddenCommands.delete(mapping.command);
    this.mappings.delete(key);
    this.actionability.delete(key);
  }
  acceptAllVisible(): void { this.hiddenCommands.clear(); }
  isHiddenByRepoFocus(repository: RepositoryIdentity): boolean {
    const mapping = this.mappings.get(repository.rootUri.toString());
    return mapping !== undefined && this.hiddenCommands.has(mapping.command);
  }
  async hide(command: string, signal?: AbortSignal): Promise<void> {
    this.hiddenCommands.add(command);
    await this.toggle(command, signal);
  }
  async reveal(command: string, signal?: AbortSignal): Promise<void> {
    await this.toggle(command, signal);
    this.hiddenCommands.delete(command);
  }
  setFilteringEnabled(enabled: boolean): void { this.filteringEnabled = enabled; }

  /** Applies from the visibility recorded in the ledger since the last all-visible reset. */
  async apply(
    repositories: readonly GitRepository[],
    selected: GitRepository | undefined,
    signal: AbortSignal,
    selectionTimeoutMilliseconds = DEFAULT_SELECTION_TIMEOUT_MILLISECONDS,
  ): Promise<void> {
    const visible = repositories.filter(repository => !this.enabled
      || this.actionability.get(repository.rootUri.toString())?.actionable !== false);
    selected = selected && repositories.find(repository => repository.rootUri.toString() === selected!.rootUri.toString());
    if (selected && visible.includes(selected) && !selected.ui.selected) {
      // Isolate the saved target to restore native selection without relying on
      // a command that changes a different notion of "active provider".
      const target = this.mappings.get(selected.rootUri.toString())!;
      signal.throwIfAborted();
      if (this.hiddenCommands.has(target.command)) await this.reveal(target.command, signal);
      for (const repository of repositories) {
        signal.throwIfAborted();
        const mapping = this.mappings.get(repository.rootUri.toString())!;
        if (repository !== selected && !this.hiddenCommands.has(mapping.command)) await this.hide(mapping.command, signal);
      }
      if (!await waitForSelectedRepository([selected], selectionTimeoutMilliseconds, signal)) {
        // Restoring the previously selected row is best-effort: never disable
        // filtering for the entire window if selection did not settle in time.
        this.options.onSelectionRestoreFailed?.(selected);
      }
    }
    // Reveal first: restoring selection must not pass through an all-hidden set.
    for (const repository of visible) {
      signal.throwIfAborted();
      const mapping = this.mappings.get(repository.rootUri.toString())!;
      if (this.hiddenCommands.has(mapping.command)) await this.reveal(mapping.command, signal);
    }
    const desired = new Set(visible);
    for (const repository of repositories) {
      signal.throwIfAborted();
      const mapping = this.mappings.get(repository.rootUri.toString())!;
      if (!desired.has(repository) && !this.hiddenCommands.has(mapping.command)) await this.hide(mapping.command, signal);
    }
    signal.throwIfAborted();
  }

  failAllVisibleReset(error: unknown): void { this.fail(error); }
  failCompatibility(error: unknown): void { this.fail(error); }
  /**
   * Reveals every repository after a failure left native visibility unknown,
   * never by inverting the untrusted hide ledger. A failed reset is reported,
   * and the user's next off request retries it.
   */
  async restoreOwned(): Promise<void> {
    if (this.disposed || !this.options.resetToAllVisible) return;
    try {
      await this.options.resetToAllVisible();
      this.acceptAllVisible();
    } catch (error) {
      if (!this.disposed) this.options.onError?.(
        new Error('Failed to establish an all-visible baseline after a native visibility failure.', { cause: error }),
        { strandedCommandCount: this.hiddenCommands.size },
      );
    }
  }
  dispose(): void { this.state = 'disposed'; this.onDesiredChange = undefined; }

  private fail(error: unknown): void {
    if (!this.compatible) return;
    this.state = 'failed';
    this.options.onError?.(error instanceof Error ? error : new Error(String(error), { cause: error }), {
      strandedCommandCount: this.hiddenCommands.size,
    });
  }
  private async toggle(command: string, signal?: AbortSignal): Promise<void> {
    this.pendingToggles += 1;
    try {
      await this.options.toggle(command);
    } catch (error) {
      // A topology change aborts the active run; let the coordinator reset and
      // remap rather than permanently disabling filtering for an obsolete command.
      if (!signal?.aborted) this.fail(error);
      throw error;
    } finally { this.pendingToggles -= 1; }
  }
}
