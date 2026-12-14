import type { DisposableLike, EventLike } from './gitApi';
import { selectionModeCommands } from './visibilityCommandResolver';

type RepositorySelectionMode = 'multiple' | 'single';

/**
 * The settings VS Code writes the selection mode to: the workspace's when they
 * set the key, otherwise the user's. A reset records itself where it can be
 * found again by whoever next opens those settings: the workspace's own state
 * for the workspace's settings, the state shared by every window for the
 * user's.
 */
export type SelectionModeTarget = 'user' | 'workspace';

/** Whether a reset of this extension is switching the selection mode in a target. */
export interface ResetRecord {
  has(target: SelectionModeTarget): boolean;
  set(target: SelectionModeTarget, inProgress: boolean): Promise<void>;
}

const defaultTimeoutMilliseconds = 60_000;

export interface NativeVisibilityResetOptions {
  readonly executeCommand: (command: string) => Promise<void>;
  readonly getSelectionMode: () => string;
  readonly getSelectionModeTarget: () => SelectionModeTarget;
  readonly resetRecord: ResetRecord;
  readonly onDidChangeSelectionMode: EventLike<void>;
  readonly signal?: AbortSignal;
  /**
   * Bounds the wait for VS Code to report each requested mode, across both
   * transitions. A command's reply does not confirm the setting, so this
   * observes host state; the commands themselves run to their end.
   */
  readonly timeoutMilliseconds?: number;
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
 *
 * VS Code writes each mode to the workspace's settings when they set the key,
 * otherwise to the user's, where the return to multiple, the default, removes
 * the key again. The reset is recorded in that target before its first write
 * and cleared after its last, so a reset cut short by a closed window, or by
 * the wait below, stays recorded. A single in a target with no record is
 * someone's choice and is never overwritten; a single in a recorded target is
 * a cut-short reset's leftover, which this reset completes, as
 * `finishInterruptedResets` does at activation. Another window's reset in
 * progress also shows here as a recorded single, and completing it writes the
 * multiple that reset is about to write. Windows share the user record, so of two
 * windows' resets running at the same moment the first to finish clears it;
 * the other then cut short leaves a single that reads as a choice. That takes
 * two resets at once and a closed window, and choosing multiple recovers it,
 * so the record stays one flag rather than one per window.
 */
export async function resetNativeRepositoryVisibility(
  options: NativeVisibilityResetOptions,
): Promise<void> {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? defaultTimeoutMilliseconds;
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 1) {
    throw new Error('Native visibility reset timeout must be a positive safe integer.');
  }
  const target = options.getSelectionModeTarget();
  if (options.getSelectionMode() === 'single' && !options.resetRecord.has(target)) {
    throw new SelectionModeSingleError();
  }
  await options.resetRecord.set(target, true);
  const deadline = performance.now() + timeoutMilliseconds;
  await setSelectionMode(options, 'single', deadline);
  await setSelectionMode(options, 'multiple', deadline);
  await options.resetRecord.set(target, false);
}

export interface InterruptedResetOptions {
  readonly resetRecord: ResetRecord;
  /** The selection mode the target's own settings hold, if any. */
  readonly getTargetMode: (target: SelectionModeTarget) => unknown;
  /** Writes to the target what a completed reset's return to multiple writes there. */
  readonly restoreMultiple: (target: SelectionModeTarget) => Promise<void>;
}

/**
 * Finishes the resets an earlier session of this extension recorded and never
 * completed. A recorded target still holding single holds this extension's own
 * leftover, even if the user has since chosen single again, which cannot be
 * told apart: it is returned to multiple. A recorded target holding anything
 * else needs nothing, and its record is cleared. Returns the targets returned
 * to multiple.
 *
 * Only the recorded target is read and written, so a single another target
 * sets, such as a workspace's own, is untouched. Two windows running this at
 * once write the same value; a window that finds another window's reset still
 * running writes the multiple that reset is about to write.
 */
export async function finishInterruptedResets(
  options: InterruptedResetOptions,
): Promise<SelectionModeTarget[]> {
  const restored: SelectionModeTarget[] = [];
  for (const target of ['workspace', 'user'] as const) {
    if (!options.resetRecord.has(target)) continue;
    if (options.getTargetMode(target) === 'single') {
      await options.restoreMultiple(target);
      restored.push(target);
    }
    await options.resetRecord.set(target, false);
  }
  return restored;
}

function remainingTime(deadline: number): number {
  return Math.max(0, Math.ceil(deadline - performance.now()));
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

  const timeoutMilliseconds = remainingTime(deadline);
  if (timeoutMilliseconds === 0) throw modeTimeout(mode, timeoutMilliseconds);
  let subscription: DisposableLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      subscription = options.onDidChangeSelectionMode(() => {
        if (options.getSelectionMode() === mode) resolve();
      });
      abort = () => reject(disposedError());
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(modeTimeout(mode, timeoutMilliseconds)), timeoutMilliseconds);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    subscription?.dispose();
    if (abort) options.signal?.removeEventListener('abort', abort);
  }
}

function modeTimeout(mode: RepositorySelectionMode, milliseconds: number): Error {
  return new Error(
    `VS Code did not settle repository selection mode "${mode}" within ${milliseconds} milliseconds.`,
  );
}
