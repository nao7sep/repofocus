import { Minimatch } from 'minimatch';
import { describe, expect, it, vi } from 'vitest';
import { compileAlwaysShowConfiguration } from '../src/alwaysShow';
import { Logger } from '../src/logger';
import { describeUncompilablePatterns } from '../src/userMessages';

function matchesAlwaysShow(path: string, patterns: readonly string[]): boolean {
  return compileAlwaysShowConfiguration(patterns).matches(path);
}

describe('matchesAlwaysShow', () => {
  it.each([
    ['company', ['company']],
    ['clients/customer-a', ['clients/*']],
    ['clients/internal/tools', ['clients/**/tools']],
    ['.internal', ['.*']],
    ['company', ['./company']],
  ])('matches %s against workspace-relative patterns', (path, patterns) => {
    expect(matchesAlwaysShow(path, patterns)).toBe(true);
  });

  it('normalizes Windows separators', () => {
    expect(matchesAlwaysShow('clients\\customer-a', ['clients/customer-*'])).toBe(true);
    expect(matchesAlwaysShow('clients/customer-a', ['clients\\customer-*'])).toBe(true);
  });

  // Normalization is platform-neutral, so absolute Windows paths and patterns
  // behave the same on every test host.
  it('matches absolute Windows paths with either separator or drive-letter case', () => {
    expect(matchesAlwaysShow('C:\\work\\repofocus', ['C:\\work\\*'])).toBe(true);
    expect(matchesAlwaysShow('C:\\work\\repofocus', ['c:/work/repofocus'])).toBe(true);
    expect(matchesAlwaysShow('C:\\work\\repofocus', ['D:/work/*'])).toBe(false);
  });

  // A repository that IS a workspace folder has no relative form — VS Code hands
  // back its absolute path — so a bare name is the only pattern a person can
  // reasonably write for it. Matching the final path segment as well as the whole
  // path is what makes `alwaysShow` usable in a multi-root workspace at all.
  it.each([
    ['/Users/someone/work/repofocus', ['repofocus']],
    ['C:\\work\\repofocus', ['repofocus']],
    ['/Users/someone/work/repofocus', ['repo*']],
    ['clients/customer-a', ['customer-a']],
  ])('matches %s by its repository name', (path, patterns) => {
    expect(matchesAlwaysShow(path, patterns)).toBe(true);
  });

  // The accepted cost of matching on name: same-named repositories in different
  // roots both match a bare-name pattern. Usually the intent — a name names a
  // repository, not a location — and a longer path separates them when it is not.
  it('matches same-named repositories in different roots, by design', () => {
    expect(matchesAlwaysShow('/a/shared', ['shared'])).toBe(true);
    expect(matchesAlwaysShow('/b/shared', ['shared'])).toBe(true);
    // A longer pattern still discriminates.
    expect(matchesAlwaysShow('/a/shared', ['/a/shared'])).toBe(true);
    expect(matchesAlwaysShow('/b/shared', ['/a/shared'])).toBe(false);
  });

  it('does not match unrelated repositories or parent segments', () => {
    expect(matchesAlwaysShow('clients/customer-a', ['company', 'other-*'])).toBe(false);
    // A parent segment alone is not a repository and must not match one.
    expect(matchesAlwaysShow('clients/customer-a', ['clients'])).toBe(false);
  });

  it('returns false for an empty pattern list', () => {
    expect(matchesAlwaysShow('company', [])).toBe(false);
  });

  it('reuses one compiled matcher across repository state events', () => {
    const { matches } = compileAlwaysShowConfiguration(['clients/**', 'repofocus']);

    expect(matches('clients/api')).toBe(true);
    expect(matches('/work/repofocus')).toBe(true);
    expect(matches('company')).toBe(false);
  });

  it('applies long pattern lists and long patterns without a size limit', () => {
    const many = Array.from({ length: 1000 }, (_, index) => `repo-${index}`);
    const long = 'x'.repeat(2000);

    expect(compileAlwaysShowConfiguration(many).matches('repo-999')).toBe(true);
    expect(compileAlwaysShowConfiguration([long]).matches(long)).toBe(true);
  });

  it('leaves out and names a pattern minimatch cannot compile, keeping the rest', () => {
    const tooLong = 'x'.repeat(64 * 1024 + 1);
    const configuration = compileAlwaysShowConfiguration([tooLong, 'repofocus']);

    expect(configuration.uncompilable).toEqual([{ pattern: tooLong, message: expect.any(String), diagnostic: expect.any(TypeError) }]);
    expect(configuration.matches('repofocus')).toBe(true);
    expect(compileAlwaysShowConfiguration(['repofocus']).uncompilable).toEqual([]);
  });

  it('preserves unexpected compilation diagnostics across a cloned response and quotes masked detail', () => {
    const failure = new TypeError('COMPILE-SENTINEL token=planted-secret', {
      cause: new RangeError('inner password=planted-secret'),
    });
    const compile = vi.spyOn(Minimatch.prototype, 'make').mockImplementationOnce(() => { throw failure; });
    try {
      const configuration = compileAlwaysShowConfiguration(['broken', 'ordinary']);
      const response = structuredClone({ kind: 'ready', uncompilable: configuration.uncompilable });
      expect(configuration.matches('ordinary')).toBe(true);
      const message = describeUncompilablePatterns(response.uncompilable);
      expect(message).toBe('RepoFocus couldn\'t compile the alwaysShow pattern "broken". It is being ignored.\n\n"COMPILE-SENTINEL token=[REDACTED]"');
      const lines: string[] = [];
      new Logger({ appendLine: line => lines.push(line) }).warn('always_show.compile_ignored', 'Compilation failed', {
        patterns: response.uncompilable.map(({ pattern, diagnostic }) => ({ pattern, error: diagnostic })),
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('planted-secret');
      expect(JSON.parse(lines[0]).data.patterns[0].error).toMatchObject({
        name: 'TypeError', message: 'COMPILE-SENTINEL token=[REDACTED]', stack: expect.any(String),
        cause: { name: 'RangeError', message: 'inner password=[REDACTED]', stack: expect.any(String) },
      });
    } finally {
      compile.mockRestore();
    }
  });

  it('matches names starting with ! or # literally without negation or comment parsing', () => {
    expect(matchesAlwaysShow('!important', ['!important'])).toBe(true);
    expect(matchesAlwaysShow('unrelated', ['!important'])).toBe(false);
    expect(matchesAlwaysShow('#internal', ['#internal'])).toBe(true);
    expect(matchesAlwaysShow('unrelated', ['#internal'])).toBe(false);
  });

  it('ignores case on every platform', () => {
    const configuration = compileAlwaysShowConfiguration(['Alpha', 'Clients/*']);

    expect(configuration.matches('alpha')).toBe(true);
    expect(configuration.matches('/work/ALPHA')).toBe(true);
    expect(configuration.matches('clients/api')).toBe(true);
  });

  // minimatch takes its Windows root rules from the running process, so only a
  // Windows host exercises them; elsewhere this is reported as skipped.
  it.skipIf(process.platform !== 'win32')('treats extended-length Windows paths as their drive path on a Windows host', () => {
    expect(matchesAlwaysShow('\\\\?\\C:\\work\\repofocus', ['C:/work/*'])).toBe(true);
    expect(matchesAlwaysShow('C:\\work\\repofocus', ['//?/C:/work/*'])).toBe(true);
  });
});
