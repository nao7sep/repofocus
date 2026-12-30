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
    ['{"cookie":"session=planted-secret"}', '{"cookie":"[REDACTED]"}'],
    ['{"Set-Cookie":"session=planted-secret; Secure"}', '{"Set-Cookie":"[REDACTED]"}'],
    ["{'Cookie':'session=planted-secret'}", "{'Cookie':'[REDACTED]'}"],
    ['{"Authorization":"Bearer planted-secret"}', '{"Authorization":"Bearer [REDACTED]"}'],
    ['{"Authorization":"Custom planted-secret"}', '{"Authorization":"[REDACTED]"}'],
    ['{"Proxy-Authorization":"Custom planted-secret"}', '{"Proxy-Authorization":"[REDACTED]"}'],
    ['Authorization: Basic planted-secret', 'Authorization: Basic [REDACTED]'],
    ['https://planted-secret@example.invalid/repository', 'https://[REDACTED]@example.invalid/repository'],
    ['https://user:p@planted-secret@example.invalid/repository', 'https://[REDACTED]@example.invalid/repository'],
    ["https://user:let'mein@example.invalid/repo", 'https://[REDACTED]@example.invalid/repo'],
    ['ssh://user:p@planted-secret@example.invalid/repository.git', 'ssh://[REDACTED]@example.invalid/repository.git'],
    ['git://user:p@planted-secret@example.invalid/repository.git', 'git://[REDACTED]@example.invalid/repository.git'],
    ['{"password":"prefix\\\"planted-secret"}', '{"password":"[REDACTED]"}'],
    ['{"password":"Basic prefix\\\"planted-secret"}', '{"password":"[REDACTED]"}'],
    ['Invalid Bearer token: planted-secret', 'Invalid Bearer [REDACTED] [REDACTED]'],
    ['{"url":"https://example.invalid","password":"p@planted-secret"}', '{"url":"https://example.invalid","password":"[REDACTED]"}'],
    ['https://example.invalid?token=left@right', 'https://example.invalid?token=[REDACTED]'],
    ['token: Bearer planted-secret', 'token: [REDACTED]'],
    ['https://example.invalid/?sig=planted-secret&mode=read', 'https://example.invalid/?sig=[REDACTED]&mode=read'],
    ['https://example.invalid/?mode=read&SIG=planted-secret', 'https://example.invalid/?mode=read&SIG=[REDACTED]'],
    ['https://example.invalid/?X-Amz-Signature=planted-secret', 'https://example.invalid/?X-Amz-Signature=[REDACTED]'],
    ['https://example.invalid/?X-Goog-Signature=planted-secret', 'https://example.invalid/?X-Goog-Signature=[REDACTED]'],
    ['https://example.invalid/?authorization=planted-secret&mode=read', 'https://example.invalid/?authorization=[REDACTED]&mode=read'],
    ['authorization=Bearer planted-secret&mode=read', 'authorization=Bearer [REDACTED]&mode=read'],
    ['proxy-authorization=planted-secret&mode=read', 'proxy-authorization=[REDACTED]&mode=read'],
    ['Cookie: sid=left&right', 'Cookie: [REDACTED]'],
    ['Cookie: theme="dark"; session=secret', 'Cookie: [REDACTED]'],
    ['Cookie: "theme=dark"; session=planted-secret', 'Cookie: [REDACTED]'],
    ['cookie=planted-secret', 'cookie=[REDACTED]'],
    ['cookie=session=planted-secret; other=planted-secret', 'cookie=[REDACTED]'],
  ])('masks credentials in notifications and logs: %s', (detail, expected) => {
    const failure = new TypeError(`${sentinel} ${detail}`, { cause: new Error(detail) });
    const message = describeFailure('copy-diagnostics', failure);
    expect(message).toBe(`Couldn't copy the diagnostics to the clipboard.\n\n"${sentinel} ${expected}"`);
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
    expect(failure.message).toBe(`${sentinel} ${detail}`);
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
      { pattern: 'https://planted-secret@example.invalid/repo', error: 'token=planted-secret' },
      { pattern: 'a[b', error: 'failed' },
    ]);
    expect(notice).toContain('"https://[REDACTED]@example.invalid/repo"');
    expect(notice).toContain('"token=[REDACTED]"');
    expect(notice).toContain('"a[b"');
    expect(notice).not.toContain('planted-secret');
  });
});
