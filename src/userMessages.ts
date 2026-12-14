/** The presentation owner quotes only masked messages beneath operation copy. */
import type { UncompilablePattern } from './alwaysShow';
import { maskCredentials } from './maskCredentials';

export type FailedOperation = 'compatibility' | 'copy-diagnostics' | 'open-documentation' | 'toggle';

export type Translate = (message: string, ...args: readonly (string | number | boolean)[]) => string;

export const defaultTranslate: Translate = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (token, index: string) => {
    const value = args[Number(index)];
    return value === undefined ? token : String(value);
  });

const incompatibleKey = 'RepoFocus couldn\'t finish updating repository visibility. '
  + 'See RepoFocus output for details. Reload the window to retry.';
const otherScmProvidersKey =
  'RepoFocus supports windows whose Source Control providers are all Git repositories.';
const otherScmProvidersWarningKey =
  `${otherScmProvidersKey} Filtering is paused while another provider is present. `
  + 'Show hidden repositories in Source Control\'s Repositories view.';

export function describeOtherScmProvidersWarning(t: Translate = defaultTranslate): string {
  return t(otherScmProvidersWarningKey);
}

export function describeMappingState(state: string, t: Translate = defaultTranslate): string | undefined {
  switch (state) {
    case 'awaiting-native-commands':
      return t('RepoFocus is waiting for VS Code to create its internal repository-visibility '
        + 'commands. Keep Source Control open and run RepoFocus: Refresh.');
    case 'loading-repositories':
      return t('RepoFocus is waiting for VS Code to finish its initial Git repository scan.');
    case 'other-scm-providers':
      return t(otherScmProvidersKey);
    case 'selection-mode-single':
      return t('RepoFocus isn\'t filtering because scm.repositories.selectionMode is "single", '
        + 'which shows one repository at a time. Set it to "multiple" or remove it to let RepoFocus filter.');
    case 'incompatible':
      return t(incompatibleKey);
    default:
      return undefined;
  }
}

export function describeFailure(
  operation: FailedOperation,
  error: unknown,
  t: Translate = defaultTranslate,
): string {
  return withFailureDetail(operationSentence(operation, t), error);
}

function withFailureDetail(sentence: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${sentence}\n\n"${maskCredentials(message)}"`;
}

function operationSentence(operation: FailedOperation, t: Translate): string {
  switch (operation) {
    case 'compatibility':
      return t(incompatibleKey);
    case 'copy-diagnostics':
      return t('Couldn\'t copy the diagnostics to the clipboard.');
    case 'open-documentation':
      return t('Couldn\'t open the documentation.');
    case 'toggle':
      return t('RepoFocus couldn\'t apply the filtering change. See RepoFocus output for details.');
  }
}

/** The filtering change took effect; only remembering it failed. */
export function describeUnsavedFiltering(
  enabled: boolean,
  error: unknown,
  t: Translate = defaultTranslate,
): string {
  const sentence = enabled
    ? t('Filtering is on, but VS Code couldn\'t save that choice. It may not be remembered after you reload the window.')
    : t('Filtering is off, but VS Code couldn\'t save that choice. It may not be remembered after you reload the window.');
  return withFailureDetail(sentence, error);
}

/** The alwaysShow setting is not a list of text patterns, so none of it applies. */
export function describeInvalidAlwaysShow(t: Translate = defaultTranslate): string {
  return t('RepoFocus is ignoring the alwaysShow setting because it is not a list of text patterns.');
}

export function describeAlwaysShowFailure(t: Translate = defaultTranslate): string {
  return t('RepoFocus couldn\'t check your always-show patterns. All repositories are visible. Run Refresh to try again.');
}

/** Compilation failed without establishing that the pattern itself is invalid. */
export function describeUncompilablePatterns(
  patterns: readonly UncompilablePattern[],
  t: Translate = defaultTranslate,
): string {
  return patterns.map(({ pattern, message }) => withFailureDetail(
    t('RepoFocus couldn\'t compile the alwaysShow pattern "{0}". It is being ignored.', maskCredentials(pattern)),
    message,
  )).join('\n\n');
}

export function describeDiagnosticsCopied(t: Translate = defaultTranslate): string {
  return t('RepoFocus diagnostics copied to the clipboard.');
}

export interface CompatibilityFailureActions {
  readonly copyDiagnostics: string;
  readonly openDocumentation: string;
  readonly showOutput: string;
}

export function compatibilityFailureActions(t: Translate = defaultTranslate): CompatibilityFailureActions {
  return {
    copyDiagnostics: t('Copy Diagnostics'),
    openDocumentation: t('Open Documentation'),
    showOutput: t('Show Output'),
  };
}
