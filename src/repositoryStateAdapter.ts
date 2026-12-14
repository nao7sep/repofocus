import type { BranchState, RepositoryActionabilityInput } from './actionability';
import { gitRefType, gitStatus, type GitBranch, type GitRepositoryState } from './gitApi';

function branchState(head: GitBranch | undefined): BranchState {
  if (!head) return { kind: 'unborn' };
  // A detached commit matching a tag carries both `name` and `type = Tag`.
  if (head.type === gitRefType.tag) return { kind: 'detached' };
  if (head.name) {
    // VS Code reports an empty `git init` branch with `name` set and no `commit` or `upstream`.
    if (!head.commit && !head.upstream) return { kind: 'unborn' };
    return head.upstream
      ? {
          kind: 'named',
          upstream: 'configured',
          ahead: head.ahead,
          behind: head.behind,
        }
      : { kind: 'named', upstream: 'missing' };
  }
  if (head.commit) return { kind: 'detached' };
  return { kind: 'unknown', detail: 'Git reported HEAD without a branch name or commit.' };
}

export function toActionabilityInput(state: GitRepositoryState): RepositoryActionabilityInput {
  const mixedUntrackedChanges = state.workingTreeChanges.filter(change => change.status === gitStatus.untracked);
  return {
    mergeChanges: state.mergeChanges.length,
    stagedChanges: state.indexChanges.length,
    unstagedChanges: state.workingTreeChanges.length - mixedUntrackedChanges.length,
    untrackedChanges: state.untrackedChanges.length + mixedUntrackedChanges.length,
    rebaseInProgress: state.rebaseCommit !== undefined,
    branch: branchState(state.HEAD),
  };
}
