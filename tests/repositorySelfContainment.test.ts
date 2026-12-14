import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const privateRepository = 'com' + 'pany';
const forbiddenPatterns = [
  new RegExp(`(?:~|\\.\\.|[/\\\\]code)[/\\\\]${privateRepository}\\b`, 'i'),
  new RegExp(`\\b${privateRepository}[/\\\\](?:assets|blueprints|conventions|plans|research|scripts|tools|workflows|PLAYBOOK\\.md)\\b`, 'i'),
  new RegExp(`(?:github\\.com[:/]|git@[^:]+:)[^/\\s"']+/${privateRepository}\\b`, 'i'),
  /\b20\d{6}-\d{6}-utc-[a-z0-9-]+/i,
];
const skippedDirectories = new Set(['.git', '.vscode-test', 'coverage', 'dist', 'dist-tests', 'node_modules']);

function collectSourceFiles(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) collectSourceFiles(join(directory, entry.name), files);
    } else if (entry.isFile()) {
      files.push(relative(repositoryRoot, join(directory, entry.name)));
    }
  }
  return files;
}

function listFilesToScan(): string[] {
  // Scan tracked files when inside a Git checkout so untracked local notes do
  // not break packaging; fall back to walking the tree in source tarballs.
  if (existsSync(join(repositoryRoot, '.git'))) {
    return execFileSync('git', ['ls-files', '-z'], { cwd: repositoryRoot, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
  }
  return collectSourceFiles(repositoryRoot);
}

it('keeps all tracked files free of references to the private company repository', () => {
  const tracked = listFilesToScan();

  const violations: string[] = [];
  for (const relativePath of tracked) {
    const filePath = resolve(repositoryRoot, relativePath);
    if (!existsSync(filePath)) continue;
    const content = readFileSync(filePath);
    if (content.includes(0)) continue;
    const text = content.toString('utf8');
    if (forbiddenPatterns.some(pattern => pattern.test(text))) {
      violations.push(relativePath);
    }
  }

  expect(violations).toEqual([]);
});
