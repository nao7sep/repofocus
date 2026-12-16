export type BranchState =
  | { readonly kind: 'named'; readonly upstream: 'configured' | 'missing'; readonly ahead?: number; readonly behind?: number }
  | { readonly kind: 'detached' | 'unborn' }
  | { readonly kind: 'unknown'; readonly detail: string };

export interface RepositoryActionabilityInput {
  readonly mergeChanges: number;
  readonly stagedChanges: number;
  readonly unstagedChanges: number;
  readonly untrackedChanges: number;
  readonly hasStashes?: boolean;
  readonly rebaseInProgress: boolean;
  readonly branch: BranchState;
  readonly alwaysShow?: boolean;
}

export type ActionabilityReason =
  | { readonly kind: 'conflicts'; readonly count: number }
  | { readonly kind: 'staged'; readonly count: number }
  | { readonly kind: 'unstaged'; readonly count: number }
  | { readonly kind: 'untracked'; readonly count: number }
  | { readonly kind: 'stashes' }
  | { readonly kind: 'rebase' }
  | { readonly kind: 'incoming'; readonly count: number }
  | { readonly kind: 'outgoing'; readonly count: number }
  | { readonly kind: 'unpublished' }
  | { readonly kind: 'detached' }
  | { readonly kind: 'always-show' }
  | { readonly kind: 'error'; readonly detail: string };

export interface RepositoryActionability {
  readonly actionable: boolean;
  readonly reasons: readonly ActionabilityReason[];
}

function invalidCount(name: string, value: number | undefined): string | undefined {
  return value === undefined || !Number.isSafeInteger(value) || value < 0
    ? `${name} must be a non-negative safe integer.`
    : undefined;
}

export function classifyRepository(
  input: RepositoryActionabilityInput,
): RepositoryActionability {
  const reasons: ActionabilityReason[] = [];
  const errors: string[] = [];

  if (input.branch.kind === 'named' && input.branch.upstream === 'configured') {
    const aheadError = invalidCount('branch.ahead', input.branch.ahead);
    if (aheadError) errors.push(aheadError);
    const behindError = invalidCount('branch.behind', input.branch.behind);
    if (behindError) errors.push(behindError);
  } else if (input.branch.kind === 'unknown' && input.branch.detail) {
    errors.push(input.branch.detail);
  }
  for (const detail of errors) {
    reasons.push({ kind: 'error', detail });
  }

  if (input.mergeChanges > 0) reasons.push({ kind: 'conflicts', count: input.mergeChanges });
  if (input.stagedChanges > 0) reasons.push({ kind: 'staged', count: input.stagedChanges });
  if (input.unstagedChanges > 0) reasons.push({ kind: 'unstaged', count: input.unstagedChanges });
  if (input.untrackedChanges > 0) reasons.push({ kind: 'untracked', count: input.untrackedChanges });
  if (input.hasStashes) reasons.push({ kind: 'stashes' });
  if (input.rebaseInProgress) reasons.push({ kind: 'rebase' });
  if (input.alwaysShow) reasons.push({ kind: 'always-show' });

  if (input.branch.kind === 'named') {
    if (input.branch.upstream === 'configured') {
      if ((input.branch.behind ?? 0) > 0) {
        reasons.push({ kind: 'incoming', count: input.branch.behind ?? 0 });
      }
      if ((input.branch.ahead ?? 0) > 0) {
        reasons.push({ kind: 'outgoing', count: input.branch.ahead ?? 0 });
      }
    } else {
      // Any committed branch without an upstream — including a local-only repo
      // with no remote yet — represents unpushed work.
      reasons.push({ kind: 'unpublished' });
    }
  } else if (input.branch.kind === 'detached') {
    reasons.push({ kind: 'detached' });
  }

  return { actionable: reasons.length > 0, reasons };
}
