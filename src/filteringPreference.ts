export interface FilteringPreferenceOptions {
  readonly initialValue: boolean;
  /** Requests native visibility for the live preference; the reconciler reports its own failures. */
  readonly apply: () => void;
  readonly persist: (enabled: boolean) => PromiseLike<void>;
  readonly publishContext: (enabled: boolean) => PromiseLike<void>;
}

export interface FilteringToggleResult {
  readonly enabled: boolean;
  /** Set when the stored preference was not confirmed, so it may not survive a reload. */
  readonly saveError?: unknown;
  /** Set when the context key was not confirmed, so the Refresh button may not match. */
  readonly contextError?: unknown;
}

/** A stored value that is not a boolean reads as the default, enabled, and is rewritten only by a toggle. */
export function readStoredFilteringEnabled(stored: unknown): boolean {
  return typeof stored === 'boolean' ? stored : true;
}

/**
 * Owns the user's filtering preference, the single authority for whether
 * RepoFocus filters. Native visibility follows it through the reconciler; the
 * stored value and the context key are projections. A projection that fails
 * is reported and never compensated by reverting the preference: the user's
 * newest choice stays in effect for this window.
 */
export class FilteringPreference {
  private value: boolean;

  constructor(private readonly options: FilteringPreferenceOptions) {
    this.value = options.initialValue;
  }

  get current(): boolean {
    return this.value;
  }

  /** Flips the preference at once, so rapid toggles alternate from the latest value. */
  async toggle(): Promise<FilteringToggleResult> {
    const enabled = !this.value;
    this.value = enabled;
    const [applied, saved, published] = await Promise.allSettled([
      Promise.resolve().then(() => this.options.apply()),
      Promise.resolve().then(() => this.options.persist(enabled)),
      Promise.resolve().then(() => this.options.publishContext(enabled)),
    ]);
    if (applied.status === 'rejected') throw applied.reason;
    return {
      enabled,
      ...saved.status === 'rejected' ? { saveError: saved.reason } : {},
      ...published.status === 'rejected' ? { contextError: published.reason } : {},
    };
  }
}
