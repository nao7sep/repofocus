import { describe, expect, it } from 'vitest';
import { gitRefType, type GitRepositoryState } from '../src/gitApi';
import { toActionabilityInput } from '../src/repositoryStateAdapter';

function state(overrides: Partial<GitRepositoryState> = {}): GitRepositoryState {
  return {
    HEAD: { name: 'main', commit: 'abc', upstream: { remote: 'origin', name: 'main' }, ahead: 0, behind: 0 },
    remotes: [{ name: 'origin' }],
    rebaseCommit: undefined,
    mergeChanges: [],
    indexChanges: [],
    workingTreeChanges: [],
    untrackedChanges: [],
    onDidChange: () => ({ dispose() {} }),
    ...overrides,
  };
}

describe('toActionabilityInput', () => {
  it('adapts every Git state field used by the classifier', () => {
    const input = toActionabilityInput(state({
      HEAD: { name: 'topic', upstream: { remote: 'origin', name: 'topic' }, ahead: 2, behind: 3 },
      remotes: [{ name: 'origin' }, { name: 'backup' }],
      rebaseCommit: {},
      mergeChanges: [{} as never],
      indexChanges: [{} as never, {} as never],
      workingTreeChanges: [{} as never, {} as never, {} as never],
      untrackedChanges: [{} as never, {} as never, {} as never, {} as never],
    }));

    expect(input).toEqual({
      mergeChanges: 1,
      stagedChanges: 2,
      unstagedChanges: 3,
      untrackedChanges: 4,
      rebaseInProgress: true,
      branch: { kind: 'named', upstream: 'configured', ahead: 2, behind: 3 },
    });
  });

  it.each([
    ['unpublished', { name: 'topic', commit: 'abc' }, { kind: 'named', upstream: 'missing' }],
    ['local-only named', { name: 'main', commit: 'abc' }, { kind: 'named', upstream: 'missing' }],
    ['unborn named', { name: 'main' }, { kind: 'unborn' }],
    ['detached', { commit: 'abc' }, { kind: 'detached' }],
    ['tagged detached', { type: gitRefType.tag, name: 'v1.0.0', commit: 'abc' }, { kind: 'detached' }],
    ['unknown', {}, { kind: 'unknown', detail: 'Git reported HEAD without a branch name or commit.' }],
  ] as const)('adapts a %s HEAD', (_name, HEAD, expected) => {
    expect(toActionabilityInput(state({ HEAD, remotes: [] })).branch).toEqual(expected);
  });

  it('treats an absent HEAD as unborn', () => {
    expect(toActionabilityInput(state({ HEAD: undefined })).branch).toEqual({ kind: 'unborn' });
  });

  it('separates untracked files from unstaged changes in VS Code mixed mode', () => {
    const modified = { status: 5 } as never;
    const untracked = { status: 7 } as never;
    const input = toActionabilityInput(state({ workingTreeChanges: [modified, untracked] }));

    expect(input.unstagedChanges).toBe(1);
    expect(input.untrackedChanges).toBe(1);
  });
});
