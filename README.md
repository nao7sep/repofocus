# RepoFocus

[日本語](README.ja.md)

Show only the Git repositories that need attention in VS Code's Source Control view. Clean repositories stay hidden while remaining open in VS Code's built-in Git extension.

![VS Code's Source Control view with filtering off showing eight Git repositories alongside the same view with RepoFocus on showing only the three repositories with pending work: ferry-timetable (unstaged edit), harbor-api (unpushed commit), and pier-map (saved stash).](images/source-control.png)

*Left: all eight repositories with filtering off. Right: RepoFocus on—only `ferry-timetable` (unstaged edit), `harbor-api` (outgoing commit), and `pier-map` (saved stash) stay visible.*

It requires **desktop VS Code 1.131.0 or newer**, Git available to the built-in Git extension, and a trusted workspace. VS Code for the Web, virtual workspaces, and untrusted workspaces are unsupported. Filtering pauses automatically when another Source Control provider is open in the same window or when `scm.repositories.selectionMode` is `"single"`. Commands, settings descriptions, and notices are available in English, German, Spanish, French, Italian, Portuguese, Russian, Japanese, Korean, and Simplified Chinese.

RepoFocus uses VS Code's internal repository-visibility commands, so a VS Code update can affect filtering. If filtering stops or repositories stay hidden, see [Visibility and recovery](#visibility-and-recovery).

## Install and use

In VS Code's Extensions view, search for `@id:nao7sep.repofocus`. To install a downloaded `.vsix` file, open **Extensions → … → Install from VSIX…** and choose `repofocus-<version>.vsix` (published alongside its `repofocus-<version>.vsix.sha256` digest).

Open a trusted folder containing Git repositories, or a multi-root workspace with several repository folders, and open Source Control. Filtering is on by default per workspace with no setup step.

- **RepoFocus: Toggle Filtering** (the filter button in the Source Control title bar, or via the Command Palette) turns filtering off or on and shows any repositories RepoFocus hid. The choice is saved per workspace; if VS Code cannot save it, RepoFocus keeps the active choice and warns that it may not survive a reload.
- **RepoFocus: Refresh** (the refresh button when filtering is on, or via the Command Palette) rereads `repofocus.alwaysShow`, re-checks repository and stash state, and resets and reapplies visibility. It never fetches from remotes or alters Git state.
- **RepoFocus: Copy Diagnostics** (Command Palette) copies aggregate JSON diagnostics to the clipboard on request.

### What stays visible

RepoFocus updates visibility when VS Code's built-in Git extension reports repository changes. A repository stays visible if it has any of the following:

- Merge conflicts, staged changes, unstaged changes, or untracked files (including inside a newly initialized repository with zero commits).
- Saved stashes (`refs/stash`) or a rebase in progress.
- Incoming or outgoing commits reported by VS Code.
- A named branch with commits and no upstream tracking branch (including local-only repositories with no remote).
- A detached `HEAD` (including a checked-out tag).
- A match in `repofocus.alwaysShow`, or a repository state RepoFocus cannot evaluate.

Clean synchronized branches and empty `git init` repositories with zero commits and no files stay hidden while filtering is active. Incoming and outgoing counts follow what VS Code's Git extension already knows; RepoFocus never fetches remotes. If an external stash change has not appeared in Source Control, run **RepoFocus: Refresh**.

## Keep selected repositories visible

Add patterns to `repofocus.alwaysShow` in user or workspace settings:

```json
{
  "repofocus.alwaysShow": ["my-repo", "clients/*", "experiments/**"]
}
```

Each glob pattern matches either the path VS Code reports (workspace-relative inside a workspace folder, or absolute path when the repository itself is a workspace folder) or the repository's directory name. A bare name such as `"my-repo"` works in both single-folder and multi-root workspaces, and matches same-named repositories across roots unless you specify a longer path.

Matching **ignores upper and lower case on every platform** (macOS, Windows, and Linux), matches dot-prefixed names, and accepts both `/` and `\` separators. Brace expansion (`{api,web}`), negation (`!`), and `#` comments are disabled so repository names starting with `!` or `#` match literally; list multiple patterns separately.

Pattern matching runs in an isolated worker thread so slow or malformed patterns cannot freeze VS Code's Extension Host. A non-list setting (or one containing non-strings) is ignored as a whole with a warning. Individual patterns that cannot be compiled are ignored with a warning while the remaining patterns still apply. If pattern evaluation fails or times out, affected repositories stay visible; changing the setting or running **RepoFocus: Refresh** tries again.

## Visibility and recovery

### Why `"single"` selection mode pauses filtering

RepoFocus requires `scm.repositories.selectionMode` to be `"multiple"` or unset. Because `"single"` mode instructs VS Code to display only one repository at a time, RepoFocus cannot keep a multi-repository filtered set visible and never overwrites a `"single"` mode you chose (except if you manually set `"single"` in the same settings scope while an earlier interrupted reset is still recorded as pending, in which case the next activation finishes returning that scope to `"multiple"`). If `"single"` is active, filtering stands down with a message; set `scm.repositories.selectionMode` back to `"multiple"` or remove it to resume.

### How resets and incremental updates work

Once RepoFocus maps the open repositories, ordinary changes to pending work and toggling filtering off or on toggle only the repositories whose visibility changes.

At initial mapping, when repositories are opened, closed, or replaced, on **RepoFocus: Refresh**, or during failure recovery, RepoFocus resets all repositories to visible by temporarily switching `scm.repositories.selectionMode` through `"single"` and back to `"multiple"`. VS Code writes that transition to workspace settings when they set the key (including `.vscode/settings.json` or a `.code-workspace` file), and otherwise to user settings (which can temporarily affect open Source Control views in other windows). If a window closes mid-reset, RepoFocus records the pending switch in extension state and finishes returning to `"multiple"` on the next activation.

Manual show/hide changes in Source Control's **Repositories** view are not exposed by VS Code's API, so RepoFocus does not observe them until the next **RepoFocus: Refresh** resets the view.

### How to show hidden repositories again

Disabling or uninstalling RepoFocus, or pausing when incompatible or when another Source Control provider is open, leaves already-hidden repositories hidden—VS Code provides no deactivation hook that can issue visibility commands or update settings after shutdown starts.

To reveal hidden repositories:

1. **If RepoFocus is still enabled and compatible:** run **RepoFocus: Toggle Filtering** (or click the filter icon in Source Control) to turn filtering off and show all repositories.
2. **If filtering is waiting on discovery:** open the **Source Control** view and run **RepoFocus: Refresh**.
3. **If RepoFocus paused or reported an error:** inspect **RepoFocus** in VS Code's Output panel (**Show Output** on the notification) and reload the window to retry, or run **RepoFocus: Toggle Filtering** off to retry an all-visible recovery reset.
4. **If RepoFocus is disabled, uninstalled, or paused while repositories are hidden:** open Source Control, open the **Repositories** view (via **Views and More Actions (`…`) → Repositories** if hidden), and select the hidden repositories again—or temporarily switch `scm.repositories.selectionMode` to `"single"` and back to `"multiple"` in VS Code Settings to reveal all repositories at once.

## Storage, reach, and privacy

RepoFocus stores the workspace filtering preference in VS Code `workspaceState`, temporary reset flags in `workspaceState` or `globalState`, and `repofocus.alwaysShow` in ordinary VS Code settings. Logs write to the **RepoFocus** Output channel. RepoFocus creates no custom data directory, needs no API keys, performs no background network requests, and never checks for or installs updates.

RepoFocus reads repository metadata from VS Code's built-in Git extension and runs that extension's Git executable with read-only `git for-each-ref --format=%(refname) refs/stash` to detect stashes. It never reads stash contents, mutates Git repositories, fetches or pushes remotes, or executes workspace files.

- **RepoFocus: Copy Diagnostics** runs only when invoked and outputs aggregate JSON counts, versions, platform, and mapping state; it omits repository paths, branch names, remote URLs, pattern text, and error messages.
- **Open Documentation** on a compatibility error opens this README on GitHub only when selected.
- **Output logs** write structured JSON Lines (`time`, `level`, `event`, `message`, optional `data` and `error`) with recognized credential fields and tokens replaced by `[REDACTED]`. Logs may contain local repository paths, pattern text, and error stacks, so review them before sharing.

## Build and test

Use Node.js LTS and the npm version declared by `packageManager` in [package.json](package.json):

```sh
npm ci
npm run build
```

This bundles the extension and worker into `dist/` and integration tests into `dist-tests/` (`npm run watch` rebuilds on edits without launching VS Code).

- `npm test` runs TypeScript typechecks (`tsconfig.json` and `tsconfig.test.json`) and unit tests.
- `npm run test:integration` builds and runs Extension Host tests against temporary Git fixtures and isolated profiles (requires `git` on `PATH`; downloads VS Code `1.131.0` unless `VSCODE_EXECUTABLE_PATH` points to a local installation or `REPOFOCUS_INTEGRATION_VSCODE_VERSION=stable` resolves the latest stable VS Code release).
- `npm run test:full` runs both suites.
- `npm exec vsce package -- --out repofocus-local.vsix` runs `npm test`, builds, and packages a local `.vsix` installable via **Extensions → … → Install from VSIX…**.

See [CHANGELOG.md](CHANGELOG.md) for release history and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled third-party notices.

## License

[MIT License](LICENSE) © 2026 Yoshinao Inoguchi

## Links

- **Repository:** [nao7sep/repofocus](https://github.com/nao7sep/repofocus)
- **Developer:** Yoshinao Inoguchi
- **Email:** [yoshinao@inoguchi.com](mailto:yoshinao@inoguchi.com)
- **X:** [@nao7sep](https://x.com/nao7sep)
