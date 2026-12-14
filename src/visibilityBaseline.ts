import type { DisposableLike, GitRepository } from './gitApi';
import type { VisibilityMapping } from './visibilityCommandResolver';

export class VisibilityProbeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VisibilityProbeError';
  }
}

export interface VisibilityProbeLedger {
  hide(command: string, signal?: AbortSignal): Promise<void>;
  reveal(command: string, signal?: AbortSignal): Promise<void>;
}

export interface VisibilityProbeTimings {
  readonly selectionTimeoutMilliseconds?: number;
}

/**
 * How long a probe watches for native selection to follow a visibility change.
 * Selection is how the probe learns which repository a command toggled, so a
 * command that does not move it is detected only by this observation bound.
 */
export const DEFAULT_SELECTION_TIMEOUT_MILLISECONDS = 10_000;

function selectedRepository(repositories: readonly GitRepository[]): GitRepository | undefined {
  const selected = repositories.filter(repository => repository.ui.selected);
  return selected.length === 1 ? selected[0] : undefined;
}

function matchSelectedRepository(
  repositories: readonly GitRepository[],
  previousKey?: string,
): GitRepository | undefined {
  const selected = selectedRepository(repositories);
  return selected && (previousKey === undefined || selected.rootUri.toString() !== previousKey)
    ? selected
    : undefined;
}

export async function waitForSelectedRepository(
  repositories: readonly GitRepository[],
  timeoutMilliseconds: number,
  signal: AbortSignal | undefined,
  previousKey?: string,
): Promise<GitRepository | undefined> {
  signal?.throwIfAborted();
  const immediate = matchSelectedRepository(repositories, previousKey);
  if (immediate) return immediate;
  if (timeoutMilliseconds <= 0) return undefined;

  const subscriptions: DisposableLike[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<GitRepository | undefined>((resolve, reject) => {
      let settled = false;
      const done = (selected: GitRepository | undefined) => {
        if (settled) return;
        settled = true;
        resolve(selected);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      abort = () => {
        try {
          signal?.throwIfAborted();
        } catch (error) {
          fail(error);
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => done(undefined), timeoutMilliseconds);
      for (const repository of repositories) {
        if (settled) break;
        subscriptions.push(repository.ui.onDidChange(() => {
          const selected = matchSelectedRepository(repositories, previousKey);
          if (selected) done(selected);
        }));
      }
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    for (const subscription of subscriptions) subscription.dispose();
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

/**
 * Maps opaque visibility commands to Git repositories with linearly many native calls without
 * assuming that the Git API and SCM command registry use the same order.
 *
 * First, all commands except one are hidden, which identifies the sole visible
 * repository. Then one unknown command is revealed at a time and the previously
 * identified repository is hidden, leaving exactly one repository visible again.
 * This reconstructs any permutation in 3N - 3 toggles rather than N squared.
 */
export async function mapVisibilityCommandsInOrder(
  repositories: readonly GitRepository[],
  candidateCommands: readonly string[],
  ledger: VisibilityProbeLedger,
  timings: VisibilityProbeTimings = {},
  signal?: AbortSignal,
): Promise<readonly VisibilityMapping[]> {
  if (repositories.length !== candidateCommands.length || repositories.length === 0) {
    throw new VisibilityProbeError(
      'Every Git repository must have exactly one native visibility command.',
    );
  }

  const selectionTimeoutMilliseconds = timings.selectionTimeoutMilliseconds
    ?? DEFAULT_SELECTION_TIMEOUT_MILLISECONDS;
  if (!Number.isSafeInteger(selectionTimeoutMilliseconds) || selectionTimeoutMilliseconds < 1) {
    throw new Error('Selection timeout must be a positive safe integer.');
  }

  const mappings = new Array<VisibilityMapping>(repositories.length);
  for (const command of candidateCommands.slice(0, -1)) {
    signal?.throwIfAborted();
    await ledger.hide(command, signal);
    signal?.throwIfAborted();
  }

  let current = await waitForSelectedRepository(repositories, selectionTimeoutMilliseconds, signal);
  if (!current) throw new VisibilityProbeError('Native repository focus did not settle.');

  const seenRepositories = new Set([current.rootUri.toString()]);
  let currentCommand = candidateCommands[candidateCommands.length - 1];
  mappings[candidateCommands.length - 1] = { repository: current, command: currentCommand };

  for (let index = candidateCommands.length - 2; index >= 0; index -= 1) {
    const command = candidateCommands[index];
    await ledger.reveal(command, signal);
    signal?.throwIfAborted();

    const currentKey = current.rootUri.toString();
    await ledger.hide(currentCommand, signal);
    signal?.throwIfAborted();
    const next = await waitForSelectedRepository(
      repositories,
      selectionTimeoutMilliseconds,
      signal,
      currentKey,
    );
    if (!next) {
      await ledger.reveal(currentCommand, signal);
      throw new VisibilityProbeError(
        'Native repository focus did not transfer to the sole visible repository.',
      );
    }
    const nextKey = next.rootUri.toString();
    if (seenRepositories.has(nextKey)) {
      await ledger.reveal(currentCommand, signal);
      throw new VisibilityProbeError('Native visibility mapping selected a repository twice.');
    }
    seenRepositories.add(nextKey);
    mappings[index] = { repository: next, command };
    current = next;
    currentCommand = command;
  }

  return mappings;
}
