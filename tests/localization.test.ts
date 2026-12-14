import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compatibilityFailureActions,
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

const translatedLocales = ['de', 'es', 'fr', 'it', 'ja', 'ko', 'pt-br', 'ru', 'zh-cn'] as const;

function readText(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readText(relativePath)) as T;
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort();
}

function collectManifestNlsKeys(value: unknown, keys: string[] = []): string[] {
  if (typeof value === 'string') {
    const match = /^%([\w\d.]+)%$/i.exec(value);
    if (match) keys.push(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) collectManifestNlsKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectManifestNlsKeys(entry, keys);
  }
  return keys;
}

describe('10-language localization bundles and manifest NLS parity', () => {
  const manifest = readJson<{
    l10n?: string;
    files?: string[];
    description?: string;
    contributes?: unknown;
  }>('package.json');
  const nlsEn = readJson<Record<string, string>>('package.nls.json');
  const bundleEn = readJson<Record<string, string>>('l10n/bundle.l10n.json');

  it('declares l10n and ships all NLS and bundle files in package.json files', () => {
    expect(manifest.l10n).toBe('./l10n');
    expect(manifest.files).toEqual(expect.arrayContaining([
      'package.nls.json',
      'package.nls.*.json',
      'l10n/*.json',
    ]));
  });

  it('ships exactly the expected 10 locales across package.nls and l10n bundles', () => {
    const rootFiles = readdirSync(new URL('..', import.meta.url));
    const nlsFiles = rootFiles.filter(name => /^package\.nls(?:\.[^.]+)?\.json$/.test(name)).sort();
    expect(nlsFiles).toEqual([
      'package.nls.json',
      ...translatedLocales.map(locale => `package.nls.${locale}.json`),
    ].sort());

    const l10nFiles = readdirSync(new URL('../l10n', import.meta.url))
      .filter(name => name.endsWith('.json'))
      .sort();
    expect(l10nFiles).toEqual([
      'bundle.l10n.json',
      ...translatedLocales.map(locale => `bundle.l10n.${locale}.json`),
    ].sort());
  });

  it('matches every %key% placeholder in package.json with identical key sets across all 10 NLS files', () => {
    const manifestKeys = collectManifestNlsKeys(manifest);
    expect(manifestKeys.length).toBeGreaterThan(0);
    expect(Object.keys(nlsEn)).toEqual(manifestKeys);
    for (const file of ['package.nls.json', ...translatedLocales.map(locale => `package.nls.${locale}.json`)]) {
      const raw = readText(file);
      expect(raw, `${file} must escape non-breaking spaces as \\u00a0`).not.toContain('\u00a0');
      const catalog = JSON.parse(raw) as Record<string, string>;
      expect(Object.keys(catalog), file).toEqual(manifestKeys);
      for (const [key, value] of Object.entries(catalog)) {
        expect(value, `${file}:${key}`).toBe(value.trim());
        expect(value.length, `${file}:${key}`).toBeGreaterThan(0);
        expect(value, `${file}:${key}`).not.toContain('...');
        expect(value, `${file}:${key}`).not.toContain('…');
      }
    }
  });

  it('keeps identical key order, non-empty trimmed values, placeholder parity, and ellipsis ban across all 10 l10n bundles', () => {
    const enKeys = Object.keys(bundleEn);
    expect(enKeys.length).toBeGreaterThan(0);
    for (const key of enKeys) {
      expect(bundleEn[key]).toBe(key);
    }
    for (const file of ['l10n/bundle.l10n.json', ...translatedLocales.map(locale => `l10n/bundle.l10n.${locale}.json`)]) {
      const raw = readText(file);
      expect(raw, `${file} must escape non-breaking spaces as \\u00a0`).not.toContain('\u00a0');
      const catalog = JSON.parse(raw) as Record<string, string>;
      expect(Object.keys(catalog), file).toEqual(enKeys);
      for (const key of enKeys) {
        const value = catalog[key];
        expect(value, `${file}:${key}`).toBe(value.trim());
        expect(value.length, `${file}:${key}`).toBeGreaterThan(0);
        expect(extractPlaceholders(value), `${file}:${key}`).toEqual(extractPlaceholders(key));
        expect(value, `${file}:${key}`).not.toContain('...');
        expect(value, `${file}:${key}`).not.toContain('…');
      }
    }
  });

  it('covers every runtime message key emitted by src/userMessages.ts with no unused keys', () => {
    const emitted = new Set<string>();
    const capture: Translate = (message, ..._args) => {
      emitted.add(message);
      return message;
    };

    describeOtherScmProvidersWarning(capture);
    for (const state of [
      'awaiting-native-commands',
      'loading-repositories',
      'other-scm-providers',
      'selection-mode-single',
      'incompatible',
    ]) {
      describeMappingState(state, capture);
    }
    for (const operation of ['compatibility', 'copy-diagnostics', 'open-documentation', 'toggle'] satisfies FailedOperation[]) {
      describeFailure(operation, new Error('sample'), capture);
    }
    describeUnsavedFiltering(true, new Error('sample'), capture);
    describeUnsavedFiltering(false, new Error('sample'), capture);
    describeInvalidAlwaysShow(capture);
    describeAlwaysShowFailure(capture);
    describeUncompilablePatterns([{ pattern: 'a[b', message: 'failed' }], capture);
    describeDiagnosticsCopied(capture);
    compatibilityFailureActions(capture);

    expect([...emitted].sort()).toEqual(Object.keys(bundleEn).sort());
  });
});

describe('README.md and README.ja.md alignment and Japanese conventions', () => {
  const readmeEn = readText('README.md');
  const readmeJa = readText('README.ja.md');
  const nlsEn = readJson<Record<string, string>>('package.nls.json');
  const nlsJa = readJson<Record<string, string>>('package.nls.ja.json');
  const bundleJa = readText('l10n/bundle.l10n.ja.json');
  const nlsJaText = readText('package.nls.ja.json');

  it('links English and Japanese READMEs mutually right under H1 and matches manifest descriptions', () => {
    expect(readmeEn).toContain('# RepoFocus\n\n[日本語](README.ja.md)\n\n' + nlsEn.description);
    expect(readmeJa).toContain('# RepoFocus\n\n[English](README.md)\n\n' + nlsJa.description);
  });

  it('never links the unlaunched personal website domain while keeping the public email', () => {
    for (const doc of [readmeEn, readmeJa]) {
      expect(doc).not.toMatch(/https?:\/\/(?:www\.)?inoguchi\.com/i);
      expect(doc).toContain('mailto:yoshinao@inoguchi.com');
    }
  });

  it('follows Japanese long-vowel conventions across Japanese UI strings and README.ja.md', () => {
    const japaneseTexts = [
      ['package.nls.ja.json', nlsJaText],
      ['l10n/bundle.l10n.ja.json', bundleJa],
      ['README.ja.md', readmeJa],
    ] as const;
    const forbidden = [
      /フォルダ(?!ー)/,
      /フィルタ(?!ー|リ)/,
      /プロバイダ(?!ー)/,
      /ワーカ(?!ー)/,
      /ユーザ(?!ー)/,
      /ヘッダ(?!ー)/,
      /バナ(?!ー)/,
      /サードパーティ(?!ー)/,
      /パラメータ(?!ー)/,
      /カテゴリ(?!ー)/,
      /エントリ(?!ー)/,
      /リカバリ(?!ー)/,
      /リポジトリー/,
      /ディレクトリー/,
      /ブラウザー/,
      /プロパティー/,
      /セキュリティー/,
      /アクティビティー/,
    ];
    for (const [file, text] of japaneseTexts) {
      for (const pattern of forbidden) {
        expect(text, `${file} matched forbidden spelling ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
