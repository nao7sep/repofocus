import { delay } from './delay';
import type { DisposableLike, EventLike } from './gitApi';
import { selectionModeCommands } from './visibilityCommandResolver';

type RepositorySelectionMode = 'multiple' | 'single';

const resetTimeoutMilliseconds = 60_000;

export interface NativeVisibilityResetOptions {
  readonly executeCommand: (command: string) => Promise<void>;
  readonly getSelectionMode: () => string;
  readonly onDidChangeSelectionMode: EventLike<void>;
  readonly signal?: AbortSignal;
}

export interface NativeVisibilityResetterOptions extends NativeVisibilityResetOptions {
  /** Another window, or the user, moved this window's selection mode away from multiple. */
  readonly onForeignDeparture: () => void;
  /**
   * Another window, or the user, returned this window's selection mode to
   * multiple, which VS Code answers by showing every repository.
   */
  readonly onForeignReset: () => void;
}

/**
 * Owns this window's selection-mode transitions. It coalesces automatic and
 * user-requested resets into one transition, and reports every selection-mode
 * transition it did not make: VS Code applies the user setting in every open
 * window, so another window's reset arrives here as a departure from multiple
 * and a return to it.
 */
export class NativeVisibilityResetter implements DisposableLike {
  private active: Promise<void> | undefined;
  private observedMode: string;
  private readonly subscription: DisposableLike;
  private readonly lifetime = new AbortController();

  constructor(private readonly options: NativeVisibilityResetterOptions) {
    this.observedMode = options.getSelectionMode();
    this.subscription = options.onDidChangeSelectionMode(() => this.observeSelectionMode());
  }

  dispose(): void {
    this.lifetime.abort();
    this.subscription.dispose();
  }

  reset(): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.reject(disposedError());
    if (this.active) return this.active;
    // Claimed before the first command starts, so every transition it causes
    // is observed as this window's own.
    const tracked = Promise.resolve()
      .then(() => resetNativeRepositoryVisibility({ ...this.options, signal: this.lifetime.signal }))
      .finally(() => {
        if (this.active === tracked) this.active = undefined;
      });
    this.active = tracked;
    return tracked;
  }

  private observeSelectionMode(): void {
    const previous = this.observedMode;
    const mode = this.options.getSelectionMode();
    this.observedMode = mode;
    // This listener is registered before a reset's own transition listener, so
    // the reset is still active when its final transition is observed.
    if (this.active || mode === previous) return;
    if (mode === 'multiple') this.options.onForeignReset();
    else if (previous === 'multiple') this.options.onForeignDeparture();
  }
}

/**
 * The selection mode is single, which shows one repository at a time, so no
 * set of repositories can be shown and the reset would overwrite that choice.
 */
export class SelectionModeSingleError extends Error {
  constructor() {
    super('scm.repositories.selectionMode is "single", so RepoFocus leaves it alone.');
    this.name = 'SelectionModeSingleError';
  }
}

/**
 * Reveals every native SCM repository by passing through single selection and
 * back to multiple. VS Code exposes no public all-visible operation, while its
 * internal multiple-mode transition deterministically performs that reset.
 */
export async function resetNativeRepositoryVisibility(
  options: NativeVisibilityResetOptions,
): Promise<void> {
  if (options.getSelectionMode() === 'single') {
    throw new SelectionModeSingleError();
  }
  const deadline = performance.now() + resetTimeoutMilliseconds;
  await setSelectionMode(options, 'single', deadline);
  await setSelectionMode(options, 'multiple', deadline);
}

function disposedError(): Error {
  return new Error('Native visibility reset was disposed.');
}

async function setSelectionMode(
  options: NativeVisibilityResetOptions,
  mode: RepositorySelectionMode,
  deadline: number,
): Promise<void> {
  if (options.signal?.aborted) throw disposedError();
  // VS Code offers no setting-free way to reach a known all-visible state.
  await options.executeCommand(selectionModeCommands[mode]);
  if (options.signal?.aborted) throw disposedError();
  if (options.getSelectionMode() === mode) return;

  const timeoutMilliseconds = Math.max(0, Math.ceil(deadline - performance.now()));
  if (timeoutMilliseconds === 0) throw modeTimeout(mode, timeoutMilliseconds);

  const wait = new AbortController();
  const combined = options.signal ? AbortSignal.any([options.signal, wait.signal]) : wait.signal;
  let settled = false;
  const subscription = options.onDidChangeSelectionMode(() => {
    if (options.getSelectionMode() === mode) {
      settled = true;
      wait.abort();
    }
  });
  try {
    await delay(timeoutMilliseconds, combined).catch(() => {});
    if (options.signal?.aborted) throw disposedError();
    if (!settled) throw modeTimeout(mode, timeoutMilliseconds);
  } finally {
    wait.abort();
    subscription.dispose();
  }
}

function modeTimeout(mode: RepositorySelectionMode, milliseconds: number): Error {
  return new Error(
    `VS Code did not settle repository selection mode "${mode}" within ${milliseconds} milliseconds.`,
  );
}
