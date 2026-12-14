import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const extensionDevelopmentPath = resolve(
  process.env.REPOFOCUS_INTEGRATION_EXTENSION_PATH ?? projectRoot,
);
const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH;
// The default run uses the oldest VS Code the manifest accepts.
const { engines } = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
const minimumVscodeVersion = /^\^(\d+\.\d+\.\d+)$/.exec(engines.vscode)?.[1];
if (!minimumVscodeVersion) {
  throw new Error(`engines.vscode must be a caret range such as ^MAJOR.MINOR.PATCH, not ${engines.vscode}.`);
}
const requestedVscodeVersion = process.env.REPOFOCUS_INTEGRATION_VSCODE_VERSION ?? minimumVscodeVersion;
const stableResolveTimeoutMs = 15_000;

function createProxyAgent(url) {
  const proxyUrl =
    process.env.npm_config_https_proxy
    ?? process.env.npm_config_proxy
    ?? process.env.HTTPS_PROXY
    ?? process.env.https_proxy;
  if (!proxyUrl || !url.startsWith('https:')) return undefined;
  const rootRequire = createRequire(import.meta.url);
  const testElectronRequire = createRequire(rootRequire.resolve('@vscode/test-electron/package.json'));
  const { HttpsProxyAgent } = testElectronRequire('https-proxy-agent');
  return new HttpsProxyAgent(proxyUrl);
}

function fetchJsonWithTimeout(url, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const agent = createProxyAgent(url);
    const req = https.get(url, { agent, signal: AbortSignal.timeout(timeoutMs) }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        rejectPromise(new Error(`Failed to resolve latest stable VS Code version: HTTP ${response.statusCode}.`));
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          rejectPromise(error);
        }
      });
      response.on('error', rejectPromise);
    });
    req.on('error', rejectPromise);
  });
}

async function resolveVscodeVersion(requested) {
  if (requested !== 'stable') {
    if (!/^\d+\.\d+\.\d+$/.test(requested)) {
      throw new Error(`REPOFOCUS_INTEGRATION_VSCODE_VERSION must be "stable" or MAJOR.MINOR.PATCH, not "${requested}".`);
    }
    return requested;
  }
  const versions = await fetchJsonWithTimeout(
    'https://update.code.visualstudio.com/api/releases/stable?released=true',
    stableResolveTimeoutMs,
  );
  const latest = Array.isArray(versions) ? versions[0] : undefined;
  if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+$/.test(latest)) {
    throw new Error(`Unexpected stable VS Code version payload: ${JSON.stringify(latest)}.`);
  }
  return latest;
}
// Resolve channels such as "stable" to an exact release here so @vscode/test-electron
// cannot fall back silently to a cached minimum host on network errors.
const vscodeVersion = vscodeExecutablePath ? undefined : await resolveVscodeVersion(requestedVscodeVersion);
const hostTarget = vscodeExecutablePath ? 'explicit executable' : vscodeVersion;
// VS Code puts a Unix socket in its profile. The macOS temp path already
// uses much of the socket's path-length allowance.
const runRoot = await mkdtemp(join(tmpdir(), 'rf-'));
Object.assign(process.env, { TMPDIR: runRoot, TMP: runRoot, TEMP: runRoot });

async function temporaryRoot(prefix) {
  return mkdtemp(join(runRoot, prefix));
}

function git(repositoryPath, ...args) {
  execFileSync('git', args, { cwd: repositoryPath, stdio: 'ignore' });
}

async function createSynchronizedRepositoryAt(repositoryPath, bareRemotePath) {
  const name = basename(repositoryPath);
  await mkdir(repositoryPath, { recursive: true });
  await mkdir(bareRemotePath, { recursive: true });
  git(bareRemotePath, 'init', '--bare');
  git(repositoryPath, 'init', '-b', 'main');
  await writeFile(join(repositoryPath, 'tracked.txt'), `${name}\n`, 'utf8');
  git(repositoryPath, 'add', 'tracked.txt');
  git(repositoryPath, 'commit', '-m', 'fixture');
  git(repositoryPath, 'remote', 'add', 'origin', bareRemotePath);
  git(repositoryPath, 'push', '--set-upstream', 'origin', 'main');
  git(bareRemotePath, 'symbolic-ref', 'HEAD', 'refs/heads/main');
}

async function cloneSynchronizedRepositoryAt(repositoryPath, bareRemotePath) {
  await mkdir(resolve(repositoryPath, '..'), { recursive: true });
  execFileSync('git', ['clone', '-q', bareRemotePath, repositoryPath], { stdio: 'ignore' });
}

try {
  const repositoryCount = Number(process.env.REPOFOCUS_INTEGRATION_REPOSITORY_COUNT ?? '50');
  if (!Number.isSafeInteger(repositoryCount) || repositoryCount < 4) {
    throw new Error('REPOFOCUS_INTEGRATION_REPOSITORY_COUNT must be an integer of at least 4.');
  }

  // Every Git process below, the Extension Host and its built-in Git extension
  // inherit this environment, so the developer's global and system Git
  // configuration (hooks, signing, ignores, attributes) never applies. Git finds
  // these files through its own variables, on Windows as on macOS.
  const gitConfigRoot = await temporaryRoot('repofocus-git-');
  const gitConfigPath = join(gitConfigRoot, 'config');
  process.env.GIT_CONFIG_GLOBAL = gitConfigPath;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const [key, value] of [
    ['user.name', 'RepoFocus Tests'],
    ['user.email', 'repofocus-tests@example.invalid'],
    ['core.excludesFile', join(gitConfigRoot, 'ignore')],
    ['core.attributesFile', join(gitConfigRoot, 'attributes')],
  ]) {
    execFileSync('git', ['config', '--file', gitConfigPath, key, value], { stdio: 'ignore' });
  }

  const fixtureRoot = await temporaryRoot('repofocus-integration-');
  const remoteRoot = await temporaryRoot('repofocus-remotes-');
  // A shared bare upstream lets clean read-only-upstream fixtures start
  // synchronized with origin/main without creating 50 separate bare repos.
  const cleanSeedPath = join(remoteRoot, 'clean-seed');
  const cleanRemotePath = join(remoteRoot, 'clean-origin.git');
  await createSynchronizedRepositoryAt(cleanSeedPath, cleanRemotePath);

  const alphaPath = join(fixtureRoot, 'alpha');
  const alphaRemotePath = join(remoteRoot, 'alpha.git');
  const alphaUpdaterPath = join(remoteRoot, 'alpha-updater');
  await createSynchronizedRepositoryAt(alphaPath, alphaRemotePath);
  execFileSync('git', ['clone', '-q', alphaRemotePath, alphaUpdaterPath], { stdio: 'ignore' });

  await cloneSynchronizedRepositoryAt(join(fixtureRoot, 'beta'), cleanRemotePath);
  // repo-03 commits and pushes during the merge-conflict test, so it owns its own bare remote.
  await createSynchronizedRepositoryAt(join(fixtureRoot, 'repo-03'), join(remoteRoot, 'repo-03.git'));
  for (let index = 4; index <= repositoryCount; index += 1) {
    await cloneSynchronizedRepositoryAt(join(fixtureRoot, `repo-${String(index).padStart(2, '0')}`), cleanRemotePath);
  }

  await runTests({
    ...(vscodeExecutablePath ? { vscodeExecutablePath } : { version: vscodeVersion }),
    extensionDevelopmentPath,
    extensionTestsPath: join(projectRoot, 'dist-tests', 'integration.js'),
    extensionTestsEnv: {
      REPOFOCUS_TEST_HOST_TARGET: hostTarget,
      REPOFOCUS_INTEGRATION_ROOT: fixtureRoot,
      REPOFOCUS_INTEGRATION_REMOTES: remoteRoot,
      REPOFOCUS_INTEGRATION_UPDATER: alphaUpdaterPath,
      REPOFOCUS_INTEGRATION_REPOSITORY_COUNT: String(repositoryCount),
      REPOFOCUS_VISUAL_PAUSE_MS: process.env.REPOFOCUS_VISUAL_PAUSE_MS ?? '0',
    },
    launchArgs: [
      fixtureRoot,
      `--user-data-dir=${await temporaryRoot('user-')}`,
      `--extensions-dir=${await temporaryRoot('repofocus-extensions-')}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
    ],
  });

  // Second run: the multi-root shape. Two repositories with the SAME directory
  // name, in unrelated parent directories, opened as sibling workspace folders
  // through a .code-workspace file — the only way to put VS Code into a genuine
  // multi-root workspace, and the shape the single-folder run above cannot cover.
  // The two folders live under genuinely separate parents: the point of the
  // shape is that they share no common workspace root.
  const multiRootRoot = await temporaryRoot('repofocus-multiroot-');
  const multiRootFirst = join(multiRootRoot, 'first-parent');
  const multiRootSecond = join(multiRootRoot, 'second-parent');
  const firstMultiRootFolder = join(multiRootFirst, 'shared');
  const secondMultiRootFolder = join(multiRootSecond, 'shared');
  await cloneSynchronizedRepositoryAt(firstMultiRootFolder, cleanRemotePath);
  await cloneSynchronizedRepositoryAt(secondMultiRootFolder, cleanRemotePath);
  const workspaceFile = join(multiRootRoot, 'multi-root.code-workspace');
  await writeFile(
    workspaceFile,
    JSON.stringify({ folders: [{ path: firstMultiRootFolder }, { path: secondMultiRootFolder }] }, null, 2),
    'utf8',
  );

  await runTests({
    ...(vscodeExecutablePath ? { vscodeExecutablePath } : { version: vscodeVersion }),
    extensionDevelopmentPath,
    extensionTestsPath: join(projectRoot, 'dist-tests', 'multiRoot.js'),
    extensionTestsEnv: {
      REPOFOCUS_TEST_HOST_TARGET: hostTarget,
      REPOFOCUS_MULTIROOT_FIRST: firstMultiRootFolder,
      REPOFOCUS_MULTIROOT_SECOND: secondMultiRootFolder,
    },
    launchArgs: [
      workspaceFile,
      `--user-data-dir=${await temporaryRoot('user-')}`,
      `--extensions-dir=${await temporaryRoot('repofocus-extensions-')}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
    ],
  });
} finally {
  // runTests settles only once its Extension Host has exited, so no profile
  // file is still open here, which matters on Windows.
  await rm(runRoot, { recursive: true, force: true });
}
