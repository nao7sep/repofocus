import { resolve } from 'node:path';
import * as vscode from 'vscode';
import type { RepoFocusExtensionApi } from '../../src/extension';
import type { DisposableLike, GitApi, GitRepository } from '../../src/gitApi';

const defaultWaitTimeoutMilliseconds = 30_000;

/** Resolves on the next Git topology, repository-state or configuration change VS Code reports. */
function nextHostChange(git: GitApi): { readonly changed: Promise<void> } & DisposableLike {
  let fire!: () => void;
  const changed = new Promise<void>(resolve => { fire = resolve; });
  const subscriptions = [
    git.onDidChangeState(fire),
    git.onDidOpenRepository(fire),
    git.onDidCloseRepository(fire),
    ...git.repositories.map(repository => repository.state.onDidChange(fire)),
    vscode.workspace.onDidChangeConfiguration(fire),
  ];
  return { changed, dispose: () => subscriptions.forEach(subscription => subscription.dispose()) };
}

/**
 * Reads once RepoFocus has settled, and again after each change VS Code reports,
 * until the read returns a value. It subscribes before each read, so a change
 * that lands while RepoFocus settles is never missed.
 */
export async function whenSettled<T>(
  api: RepoFocusExtensionApi,
  read: () => T | undefined | Promise<T | undefined>,
  description = 'settled condition',
  timeoutMilliseconds = defaultWaitTimeoutMilliseconds,
): Promise<T> {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const next = nextHostChange(api.git);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await api.waitForSettled();
      const value = await read();
      if (value !== undefined) return value;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMilliseconds}ms waiting for ${description}.`);
      }
      await Promise.race([
        next.changed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out after ${timeoutMilliseconds}ms waiting for ${description}.`)),
            remaining,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      next.dispose();
    }
  }
}

/**
 * Polls where progress has no host event: VS Code reports no command
 * registration, and RepoFocus retries a missing native command on its own timer.
 */
export async function poll<T>(
  read: () => T | undefined | Promise<T | undefined>,
  description = 'polled condition',
  timeoutMilliseconds = defaultWaitTimeoutMilliseconds,
): Promise<T> {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMilliseconds}ms waiting for ${description}.`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export function gitRepositoryAt(git: GitApi, path: string): GitRepository | undefined {
  const expected = resolve(path);
  return git.repositories.find(repository => {
    const actual = resolve(repository.rootUri.fsPath);
    return process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
  });
}

export function repositoryAt(api: RepoFocusExtensionApi, path: string): GitRepository | undefined {
  return gitRepositoryAt(api.git, path);
}
