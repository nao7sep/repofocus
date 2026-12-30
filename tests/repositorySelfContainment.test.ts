import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const privateRepositories = ['com' + 'pany', 'per' + 'sonal', 'j-' + 'vila', 'p' + 'ub', 'ta' + 'sks'];
const privateRepoGroup = `(?:${privateRepositories.join('|')})`;
const forbiddenPatterns = [
  new RegExp(`(?:~|\\.\\.|[/\\\\]code)[/\\\\]${privateRepoGroup}\\b`, 'i'),
  new RegExp(`\\b${privateRepoGroup}[/\\\\](?:assets|blueprints|conventions|plans|research|scripts|tools|workflows|secrets|sns|apps|drafts|PLAYBOOK\\.md)\\b`, 'i'),
  new RegExp(`(?:github\\.com[:/]|git@[^:]+:)[^/\\s"']+/${privateRepoGroup}\\b`, 'i'),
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
