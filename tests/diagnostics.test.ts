import { describe, expect, it } from 'vitest';
import { createDiagnostics } from '../src/diagnostics';

describe('createDiagnostics', () => {
  it('summarizes state and reasons without repository identifiers or error details', () => {
    const diagnostics = createDiagnostics({
      extensionVersion: '1.0.0',
      vscodeVersion: '1.131.0',
      platform: 'darwin-arm64',
      gitApiState: 'initialized',
      filteringEnabled: true,
      filteringActive: true,
      compatible: true,
      baselineEstablished: true,
      nativeMappingState: 'mapped',
      repositoryStates: [
        { actionable: false, reasons: [] },
        { actionable: true, reasons: [{ kind: 'unstaged', count: 2 }, { kind: 'stashes' }] },
        { actionable: true, reasons: [{ kind: 'unpublished' }, { kind: 'detached' }] },
        { actionable: true, reasons: [{ kind: 'error', detail: '/private/repo: https://user:token@example.test' }] },
      ],
      hiddenByRepoFocusCount: 1,
      alwaysShowPatternCount: 2,
    });
    const parsed = JSON.parse(diagnostics) as Record<string, unknown>;

    expect(parsed).toMatchObject({
      formatVersion: 1,
      gitApiState: 'initialized',
      repositoryCount: 4,
      actionableRepositoryCount: 3,
      hiddenByRepoFocusCount: 1,
      reasonCounts: { unstaged: 1, stashes: 1, unpublished: 1, detached: 1, error: 1 },
      settings: { alwaysShowPatternCount: 2 },
    });
    expect(diagnostics).not.toContain('/private/repo');
    expect(diagnostics).not.toContain('example.test');
    expect(diagnostics).not.toContain('token');
  });
});
