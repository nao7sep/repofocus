import * as vscode from 'vscode';

export function checkHostVersion(): void {
  const target = process.env.REPOFOCUS_TEST_HOST_TARGET;
  if (!target) throw new Error('The integration runner must specify the VS Code host target.');
  console.log(`RepoFocus integration tests running on VS Code ${vscode.version} (target: ${target}).`);
  if (target !== 'explicit executable' && target !== 'stable' && !/^\d+\.\d+\.\d+$/.test(target)) {
    throw new Error(`Expected an exact VS Code version, "stable", or explicit executable target, received ${target}.`);
  }
  if (/^\d+\.\d+\.\d+$/.test(target) && vscode.version !== target) {
    throw new Error(`Expected VS Code ${target}, but the running host is ${vscode.version}. Check the cached VS Code build.`);
  }
}
