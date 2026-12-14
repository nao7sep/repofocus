import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Logger } from '../src/logger';
import {
  compatibilityFailureActions,
  defaultTranslate,
  describeAlwaysShowFailure,
  describeDiagnosticsCopied,
  describeFailure,
  describeInvalidAlwaysShow,
  describeMappingState,
  describeOtherScmProvidersWarning,
  describeUncompilablePatterns,
  describeUnsavedFiltering,
  type FailedOperation,
  type Translate,
} from '../src/userMessages';

const sentinel = 'SENTINEL-7f3a';

function hostileError(): Error {
  const error = new TypeError(
    `ENOENT: EACCES at /Users/someone/.vscode/extensions/internal/state.json ${sentinel} token=planted-secret`,
    { cause: new Error(`inner ${sentinel}`) },
  );
  (error as Error & { code?: string }).code = 'ERR_INTERNAL_ASSERTION';
  return error;
}

describe('describeFailure', () => {
  it.each([
    '{"cookie":"session=planted-secret"}',
    '{"Set-Cookie":"session=planted-secret; Secure"}',
    "{'Cookie':'session=planted-secret'}",
    '{"Authorization":"Custom planted-secret"}',
    '{"Proxy-Authorization":"Custom planted-secret"}',
    'https://planted-secret@example.invalid/repository',
    '{"password":"prefix\\\"planted-secret"}',
    'https://example.invalid/?sig=planted-secret&mode=read',
    'https://example.invalid/?mode=read&SIG=planted-secret',
    'https://example.invalid/?X-Amz-Signature=planted-secret',
    'https://example.invalid/?X-Goog-Signature=planted-secret',
    'https://example.invalid/?authorization=planted-secret&mode=read',
    'proxy-authorization=planted-secret&mode=read',
    'cookie=planted-secret',
  ])('masks credentials in notifications and logs: %s', detail => {
    const failure = new TypeError(`${sentinel} ${detail}`, { cause: new Error(detail) });
    const message = describeFailure('copy-diagnostics', failure);
    expect(message).toMatch(/^Couldn't copy the diagnostics to the clipboard\.\n\n"SENTINEL-7f3a /);
    expect(message.endsWith('"')).toBe(true);
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain('planted-secret');

    const lines: string[] = [];
    new Logger({ appendLine: line => lines.push(line) }).error('diagnostics.copy_failed', 'Copy failed', failure);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('planted-secret');
    expect(JSON.parse(lines[0]).error).toMatchObject({
      name: 'TypeError',
      message: expect.stringContaining(sentinel),
      stack: expect.stringContaining('[REDACTED]'),
      cause: { name: 'Error', message: expect.stringContaining('[REDACTED]') },
    });
    expect(failure.message).toContain('planted-secret');
  });

  it.each<FailedOperation>([
    'compatibility',
    'copy-diagnostics',
    'open-documentation',
    'toggle',
  ])('quotes masked unknown details for %s', operation => {
    const message = describeFailure(operation, hostileError());

    expect(message.split('\n\n')[0]).not.toContain(sentinel);
    expect(message).toContain(`\n\n"ENOENT: EACCES at /Users/someone/.vscode/extensions/internal/state.json ${sentinel} token=[REDACTED]"`);
    expect(message).not.toContain('planted-secret');
    expect(message).not.toContain('TypeError');
    const lines: string[] = [];
    new Logger({ appendLine: line => lines.push(line) }).error(`operation.${operation}`, operation, hostileError());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(sentinel);
    expect(lines[0]).not.toContain('planted-secret');
    expect(JSON.parse(lines[0]).error.cause.name).toBe('Error');
    expect(message.length).toBeGreaterThan(0);
  });

  it('explains the failed visibility update without inventing a cause', () => {
    const message = describeFailure('compatibility', hostileError());
    expect(message).toContain("couldn't finish updating repository visibility");
    expect(message).toContain('output for details');
    expect(message).toContain('Reload the window to retry');
    expect(message).not.toContain('contract changed');
    expect(message.startsWith(describeMappingState('incompatible')!)).toBe(true);
  });

  it('names the clipboard when diagnostics cannot be copied', () => {
    expect(describeFailure('copy-diagnostics', hostileError())).toContain('clipboard');
  });

  it('names the documentation when it cannot be opened', () => {
    expect(describeFailure('open-documentation', hostileError())).toContain('documentation');
  });

  it('points a failed toggle to the output channel', () => {
    expect(describeFailure('toggle', hostileError())).toContain('RepoFocus output');
  });
});

describe('describeUnsavedFiltering', () => {
  it('names the state that took effect', () => {
    expect(describeUnsavedFiltering(true, hostileError())).toContain('Filtering is on');
    expect(describeUnsavedFiltering(false, hostileError())).toContain('Filtering is off');
  });
});

describe('alwaysShow notices', () => {
  it('says an invalid value is not a list', () => {
    expect(describeInvalidAlwaysShow()).toContain('not a list');
  });

  it('names every pattern that cannot be read', () => {
    expect(describeUncompilablePatterns([{ pattern: 'a[b', message: 'failed' }])).toContain('"a[b"');
    const several = describeUncompilablePatterns(['one', 'two'].map(pattern => ({ pattern, message: 'failed' })));
    expect(several).toContain('"one"');
    expect(several).toContain('"two"');
  });
});

it('explains that filtering waits for the selection mode to leave single', () => {
  expect(describeMappingState('selection-mode-single')).toBe(
    'RepoFocus isn\'t filtering because scm.repositories.selectionMode is "single", '
    + 'which shows one repository at a time. Set it to "multiple" or remove it to let RepoFocus filter.',
  );
});

it('explains why other SCM providers pause filtering', () => {
  expect(describeMappingState('other-scm-providers')).toBe(
    'RepoFocus supports windows whose Source Control providers are all Git repositories.',
  );
  expect(describeOtherScmProvidersWarning()).toBe(
    'RepoFocus supports windows whose Source Control providers are all Git repositories. '
    + 'Filtering is paused while another provider is present. '
    + 'Show hidden repositories in Source Control\'s Repositories view.',
  );
});

describe('Japanese message translations', () => {
  const jaBundle = JSON.parse(
    readFileSync(new URL('../l10n/bundle.l10n.ja.json', import.meta.url), 'utf8'),
  ) as Record<string, string>;
  const jaTranslate: Translate = (message, ...args) =>
    defaultTranslate(jaBundle[message] ?? message, ...args);

  it('translates every operation notice, mapping state, and compatibility action into Japanese', () => {
    expect(describeFailure('compatibility', hostileError(), jaTranslate)).toContain('表示状態の更新を完了できませんでした');
    expect(describeFailure('copy-diagnostics', hostileError(), jaTranslate)).toContain('クリップボードにコピーできませんでした');
    expect(describeFailure('open-documentation', hostileError(), jaTranslate)).toContain('ドキュメントを開けませんでした');
    expect(describeFailure('toggle', hostileError(), jaTranslate)).toContain('フィルタリングの変更を適用できませんでした');
    expect(describeUnsavedFiltering(true, hostileError(), jaTranslate)).toContain('フィルタリングをオンにしました');
    expect(describeUnsavedFiltering(false, hostileError(), jaTranslate)).toContain('フィルタリングをオフにしました');
    expect(describeInvalidAlwaysShow(jaTranslate)).toContain('文字列パターンのリストではない');
    expect(describeAlwaysShowFailure(jaTranslate)).toContain('alwaysShow パターンを評価できなかった');
    expect(describeOtherScmProvidersWarning(jaTranslate)).toContain('ほかのプロバイダーが開いている間');
    expect(describeDiagnosticsCopied(jaTranslate)).toContain('診断情報をクリップボードにコピーしました');
    expect(describeMappingState('selection-mode-single', jaTranslate)).toContain('"single"');
    expect(describeMappingState('awaiting-native-commands', jaTranslate)).toContain('最新の情報に更新');
    expect(describeMappingState('loading-repositories', jaTranslate)).toContain('初回の Git リポジトリスキャン');
    expect(compatibilityFailureActions(jaTranslate)).toEqual({
      copyDiagnostics: '診断情報をコピー',
      openDocumentation: 'ドキュメントを開く',
      showOutput: '出力を表示',
    });
  });

  it('interpolates and masks credentials in localized pattern compilation notices', () => {
    const notice = describeUncompilablePatterns(
      [{ pattern: 'https://planted-secret@example.invalid/repo', message: 'token=planted-secret' }],
      jaTranslate,
    );
    expect(notice).toContain('alwaysShow パターン「https://[REDACTED]@example.invalid/repo」をコンパイルできなかった');
    expect(notice).toContain('"token=[REDACTED]"');
    expect(notice).not.toContain('planted-secret');
  });
});
