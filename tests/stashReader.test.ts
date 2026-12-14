import { beforeEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ stdout: '', error: null as Error | null }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn((_file, _args, _options, callback) => callback(host.error, { stdout: host.stdout, stderr: '' })),
}));
import { execFile } from 'node:child_process';
import { hasStashes } from '../src/stashReader';

beforeEach(() => { host.stdout = ''; host.error = null; vi.clearAllMocks(); });

it.each([
  ['', false],
  ['refs/stash\n', true],
  ['refs/stash\r\n', true],
  ['refs/stash/other\n', false],
])('recognizes only the stash ref in %j', async (stdout, expected) => {
  host.stdout = stdout;
  const signal = new AbortController().signal;
  expect(await hasStashes('/chosen/git', '/repository with spaces', signal)).toBe(expected);
  expect(execFile).toHaveBeenCalledWith('/chosen/git', ['for-each-ref', '--format=%(refname)', 'refs/stash'], {
    cwd: '/repository with spaces', signal, timeout: 30_000, encoding: 'utf8',
  }, expect.any(Function));
});

it('propagates read failures rather than reporting no stashes', async () => {
  host.error = new Error('Git unavailable');
  await expect(hasStashes('git', '/repository', new AbortController().signal)).rejects.toBe(host.error);
});
