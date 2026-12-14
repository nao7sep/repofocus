import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** The stash ref exists exactly while the repository has saved stashes. */
export async function hasStashes(gitPath: string, repositoryPath: string, signal: AbortSignal): Promise<boolean> {
  // Use Git rather than reading .git: worktrees, packed refs and reftable all
  // share this interface. Only the ref name is read, never stash contents.
  const { stdout } = await execute(gitPath, ['for-each-ref', '--format=%(refname)', 'refs/stash'], {
    cwd: repositoryPath,
    signal,
    timeout: 30_000,
    encoding: 'utf8',
  });
  return stdout.split(/\r?\n/).includes('refs/stash');
}
