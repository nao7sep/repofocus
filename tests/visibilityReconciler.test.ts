import { describe, expect, it, vi } from 'vitest';
import type { GitRepository } from '../src/gitApi';
import { VisibilityReconciler } from '../src/visibilityReconciler';

function fixture() {
  const visible = new Set(['a', 'b']);
  let selected: string | undefined = 'a';
  const repositories = ['a', 'b'].map(name => ({
    rootUri: { toString: () => name }, ui: { get selected() { return selected === name; } },
  })) as GitRepository[];
  const reset = vi.fn(async () => { visible.add('a'); visible.add('b'); selected = 'a'; });
  const toggle = vi.fn(async (name: string) => {
    if (visible.delete(name)) {
      if (selected === name) selected = [...visible][0];
    } else { visible.add(name); selected ??= name; }
  });
  const onError = vi.fn();
  const reconciler = new VisibilityReconciler({ toggle, resetToAllVisible: reset, onError });
  reconciler.setMappings(repositories.map(repository => ({ repository, command: repository.rootUri.toString() })));
  return { visible, repositories, reset, toggle, reconciler, onError, selected: () => selected };
}

describe('VisibilityReconciler batch application', () => {
  it('hides every clean repository, including the last one', async () => {
    const f = fixture(); f.reconciler.setFilteringEnabled(true);
    f.repositories.forEach(r => f.reconciler.setActionability(r, { actionable: false, reasons: [] }));
    await f.reconciler.apply(f.repositories, undefined, new AbortController().signal);
    expect(f.visible.size).toBe(0); expect(f.reconciler.hiddenRepositoryCount).toBe(2);
  });
  it('restores eligible selection from the probe state before showing the rest', async () => {
    const f = fixture(); await f.reconciler.hide('b');
    await f.reconciler.apply(f.repositories, f.repositories[1], new AbortController().signal);
    expect(f.visible).toEqual(new Set(['a', 'b'])); expect(f.selected()).toBe('b');
  });
  it('does not restore a filtered selection', async () => {
    const f = fixture(); f.reconciler.setFilteringEnabled(true);
    f.reconciler.setActionability(f.repositories[1], { actionable: false, reasons: [] });
    await f.reconciler.apply(f.repositories, f.repositories[1], new AbortController().signal);
    expect(f.visible).toEqual(new Set(['a'])); expect(f.selected()).toBe('a');
  });
  it('notifies only a changed desired visibility, without issuing commands', () => {
    const f = fixture(); const changed = vi.fn(); f.reconciler.onDidChangeDesiredVisibility(changed);
    f.reconciler.setActionability(f.repositories[0], { actionable: true, reasons: [] });
    f.reconciler.setActionability(f.repositories[0], { actionable: true, reasons: [{ kind: 'unstaged', count: 3 }] });
    expect(changed).toHaveBeenCalledOnce(); expect(f.toggle).not.toHaveBeenCalled();
  });
  it('retains identities across resets and removes closed providers', async () => {
    const f = fixture(); await f.reconciler.hide('a'); f.reconciler.acceptAllVisible();
    expect(f.reconciler.hasMappings(f.repositories, ['a', 'b'])).toBe(true);
    expect(f.reconciler.hiddenRepositoryCount).toBe(0);
    f.reconciler.removeRepository(f.repositories[0]);
    expect(f.reconciler.hasMappings([f.repositories[1]], ['b'])).toBe(true);
    expect(f.reconciler.hasMappings(f.repositories, ['a', 'b'])).toBe(false);
  });
  it('rejects replacement wrappers and retired commands even at equal counts', () => {
    const f = fixture();
    expect(f.reconciler.hasMappings([{ ...f.repositories[0] }, f.repositories[1]], ['a', 'b'])).toBe(false);
    expect(f.reconciler.hasMappings(f.repositories, ['retired', 'b'])).toBe(false);
  });
  it('stops an aborted application before its next mutation', async () => {
    const f = fixture(); f.reconciler.setFilteringEnabled(true);
    f.repositories.forEach(r => f.reconciler.setActionability(r, { actionable: false, reasons: [] }));
    const run = new AbortController(); const toggle = f.toggle.getMockImplementation()!;
    f.toggle.mockImplementation(async name => { await toggle(name); run.abort(); });
    await expect(f.reconciler.apply(f.repositories, undefined, run.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.toggle).toHaveBeenCalledOnce();
  });
  it.each([false, true])('recovers ambiguous toggles by reset, never inversion (effect: %s)', async effect => {
    const f = fixture();
    const toggle = vi.fn(async () => { if (effect) f.visible.delete('a'); throw new Error('failed'); });
    const reconciler = new VisibilityReconciler({ toggle, resetToAllVisible: f.reset, onError: f.onError });
    await expect(reconciler.hide('a')).rejects.toThrow('failed'); await reconciler.restoreOwned();
    expect(toggle).toHaveBeenCalledOnce(); expect(f.reset).toHaveBeenCalledOnce();
    expect(f.visible.size).toBe(2); expect(reconciler.compatible).toBe(false); expect(f.onError).toHaveBeenCalledOnce();
  });
  it('continues applying visibility and stays compatible if selection restoration times out', async () => {
    vi.useFakeTimers();
    try {
      const visible = new Set(['a', 'b', 'c']);
      const repositories = ['a', 'b', 'c'].map(name => ({
        rootUri: { toString: () => name },
        // Simulates a host whose native ui.selected never flips to the target before timeout.
        ui: { get selected() { return false; }, onDidChange: () => ({ dispose() {} }) },
      })) as unknown as GitRepository[];
      const toggle = vi.fn(async (name: string) => {
        if (!visible.delete(name)) visible.add(name);
      });
      const onError = vi.fn();
      const onSelectionRestoreFailed = vi.fn();
      const reconciler = new VisibilityReconciler({ toggle, onError, onSelectionRestoreFailed });
      reconciler.setMappings(repositories.map(repository => ({ repository, command: repository.rootUri.toString() })));
      reconciler.setFilteringEnabled(true);
      reconciler.setActionability(repositories[0], { actionable: true, reasons: [{ kind: 'unstaged', count: 1 }] });
      reconciler.setActionability(repositories[1], { actionable: true, reasons: [{ kind: 'unpublished' }] });
      reconciler.setActionability(repositories[2], { actionable: false, reasons: [] });

      const applied = reconciler.apply(repositories, repositories[1], new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10_000);
      await applied;

      expect(onSelectionRestoreFailed).toHaveBeenCalledOnce();
      expect(onSelectionRestoreFailed).toHaveBeenCalledWith(repositories[1]);
      expect(onError).not.toHaveBeenCalled();
      expect(reconciler.compatible).toBe(true);
      expect(visible).toEqual(new Set(['a', 'b']));
      expect(reconciler.hiddenRepositoryCount).toBe(1);
      expect(reconciler.isHiddenByRepoFocus(repositories[2])).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('allows explicit retry after recovery failure, but never acts on dispose', async () => {
    const reset = vi.fn().mockRejectedValueOnce(new Error('reset failed')).mockResolvedValue(undefined);
    const onError = vi.fn();
    const reconciler = new VisibilityReconciler({ toggle: async () => { throw new Error('failed'); }, resetToAllVisible: reset, onError });
    await expect(reconciler.hide('a')).rejects.toThrow(); expect(reset).not.toHaveBeenCalled();
    await reconciler.restoreOwned(); expect(onError).toHaveBeenCalledTimes(2);
    await reconciler.restoreOwned(); expect(reset).toHaveBeenCalledTimes(2); expect(onError).toHaveBeenCalledTimes(2);
    reconciler.dispose(); await reconciler.restoreOwned(); expect(reset).toHaveBeenCalledTimes(2);
  });
});
