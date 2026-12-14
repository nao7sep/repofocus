/** The presentation owner quotes only masked messages beneath operation copy. */
import type { UncompilablePattern } from './alwaysShow';
import { maskCredentials } from './maskCredentials';

export type FailedOperation = 'compatibility' | 'copy-diagnostics' | 'open-documentation' | 'toggle';

const incompatibleMessage = 'RepoFocus couldn\'t finish updating repository visibility. '
  + 'See RepoFocus output for details. Reload the window to retry.';
const otherScmProvidersMessage =
  'RepoFocus supports windows whose Source Control providers are all Git repositories.';

export const otherScmProvidersWarningMessage =
  `${otherScmProvidersMessage} Filtering is paused while another provider is present. `
  + 'Show hidden repositories in Source Control\'s Repositories view.';

export function describeMappingState(state: string): string | undefined {
  switch (state) {
    case 'awaiting-native-commands':
      return 'RepoFocus is waiting for VS Code to create its internal repository-visibility '
        + 'commands. Keep Source Control open and run RepoFocus: Refresh.';
    case 'loading-repositories':
      return 'RepoFocus is waiting for VS Code to finish its initial Git repository scan.';
    case 'other-scm-providers':
      return otherScmProvidersMessage;
    case 'selection-mode-single':
      return 'RepoFocus isn\'t filtering because scm.repositories.selectionMode is "single", '
        + 'which shows one repository at a time. Set it to "multiple" or remove it to let RepoFocus filter.';
    case 'incompatible':
      return incompatibleMessage;
    default:
      return undefined;
  }
}

export function describeFailure(operation: FailedOperation, error: unknown): string {
  return withFailureDetail(operationSentence(operation), error);
}

function withFailureDetail(sentence: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${sentence}\n\n"${maskCredentials(message)}"`;
}

function operationSentence(operation: FailedOperation): string {
  switch (operation) {
    case 'compatibility':
      return incompatibleMessage;
    case 'copy-diagnostics':
      return 'Couldn\'t copy the diagnostics to the clipboard.';
    case 'open-documentation':
      return 'Couldn\'t open the documentation.';
    case 'toggle':
      return 'RepoFocus couldn\'t apply the filtering change. See RepoFocus output for details.';
  }
}

/** The filtering change took effect; only remembering it failed. */
export function describeUnsavedFiltering(enabled: boolean, error: unknown): string {
  return withFailureDetail(`Filtering is ${enabled ? 'on' : 'off'}, but VS Code couldn't save that choice. `
    + 'It may not be remembered after you reload the window.', error);
}

/** The alwaysShow setting is not a list of text patterns, so none of it applies. */
export function describeInvalidAlwaysShow(): string {
  return 'RepoFocus is ignoring the alwaysShow setting because it is not a list of text patterns.';
}

export const alwaysShowFailureMessage =
  'RepoFocus couldn\'t check your always-show patterns. All repositories are visible. Run Refresh to try again.';

/** Compilation failed without establishing that the pattern itself is invalid. */
export function describeUncompilablePatterns(patterns: readonly UncompilablePattern[]): string {
  return patterns.map(({ pattern, message }) => withFailureDetail(
    `RepoFocus couldn't compile the alwaysShow pattern "${maskCredentials(pattern)}". It is being ignored.`,
    message,
  )).join('\n\n');
}
