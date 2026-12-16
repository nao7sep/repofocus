import { describe, expect, it } from 'vitest';
import { Logger } from '../src/logger';
import {
  describeFailure,
  describeUncompilablePatterns,
  type FailedOperation,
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
});

describe('describeUncompilablePatterns', () => {
  it('names every pattern and masks credentials in both pattern and detail', () => {
    const notice = describeUncompilablePatterns([
      { pattern: 'https://planted-secret@example.invalid/repo', message: 'token=planted-secret' },
      { pattern: 'a[b', message: 'failed' },
    ]);
    expect(notice).toContain('"https://[REDACTED]@example.invalid/repo"');
    expect(notice).toContain('"token=[REDACTED]"');
    expect(notice).toContain('"a[b"');
    expect(notice).not.toContain('planted-secret');
  });
});
