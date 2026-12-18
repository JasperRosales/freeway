// @ts-check
'use strict';
// Command palette entries. The sidebar calls the same functions.

const fs = require('node:fs');
const vscode = require('vscode');
const pipeline = require('./engine/pipeline');
const { P, IS_WIN } = require('./engine/paths');
const { which } = require('./engine/run');

const plain = (err) => String((err && err.message) || err);

/**
 * Set up or sync, with a progress notification when the sidebar is not open.
 * @param {any} shared
 * @param {{ quiet?: boolean, announce?: boolean, errors?: boolean }} [opts]
 *   quiet: no progress notification. announce and errors (both default true):
 *   say when it is ready or failed. The sidebar shows both itself.
 */
async function setup(shared, opts = {}) {
  const skipTest = !vscode.workspace.getConfiguration('freeway').get('testRequest', true);
  const job = pipeline.setup(skipTest);
  shared.refresh();
  const watch = (progress) => {
    const on = (e) => {
      if (e.type === 'step' && e.status === 'run') {
        const s = pipeline.STEPS.find((x) => x.id === e.id);
        progress.report({ message: s ? s.label : e.id });
      }
    };
    pipeline.events.on('event', on);
    return job.finally(() => pipeline.events.off('event', on));
  };
  try {
    const summary = opts.quiet
      ? await job
      : await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Freeway' },
          (progress) => watch(progress),
        );
    if (opts.announce === false) return summary;
    const model = String(summary.model).replace('omniroute/', '');
    const pick = await vscode.window.showInformationMessage(
      `Free AI is ready: ${summary.available} free models, OpenCode uses ${model}.`,
      'Open OpenCode',
    );
    if (pick) await openOpenCode(shared);
    return summary;
  } catch (err) {
    if (opts.errors !== false) {
      vscode.window.showErrorMessage(`Freeway: ${plain(err)}`, 'Show Log').then((pick) => {
        if (pick) vscode.commands.executeCommand('freeway.showLog');
      });
    }
    throw err;
  }
}

/** Pick the folder OpenCode should work in. */
async function pickFolder() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length === 1) return folders[0].uri.fsPath;
  if (folders.length > 1) {
    const f = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Open OpenCode in which folder?' });
    return f ? f.uri.fsPath : null;
  }
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    openLabel: 'Open OpenCode here',
  });
  return picked && picked[0] ? picked[0].fsPath : null;
}

/** Start OpenCode in a terminal, in the workspace folder. */
async function openOpenCode(shared) {
  const bin = which('opencode');
  if (!bin) {
    const pick = await vscode.window.showWarningMessage(
      'OpenCode is not installed. Install it, then press Sync again so it picks up the free models.',
      'Get OpenCode',
    );
    if (pick) vscode.env.openExternal(vscode.Uri.parse('https://opencode.ai'));
    return { launched: false };
  }
  const s = shared.status || (await shared.refresh());
  if (s && !(s.freellmapi.serving && s.omniroute.serving)) {
    const pick = await vscode.window.showWarningMessage(
      'FreeLLMAPI or OmniRoute is not running, so OpenCode cannot reach the free models yet.',
      'Start them first',
      'Open anyway',
    );
    if (!pick) return { launched: false };
    if (pick === 'Start them first') {
      try {
        await setup(shared, { announce: false });
      } catch {
        return { launched: false };
      }
    }
  }
  const dir = await pickFolder();
  if (!dir) return { launched: false };
  const where = vscode.workspace.getConfiguration('freeway').get('openCodeLocation', /** @type {string} */ ('editor'));
  const viaCmd = IS_WIN && /\.(cmd|bat)$/i.test(bin);
  const term = vscode.window.createTerminal({
    name: 'OpenCode',
    cwd: dir,
    shellPath: viaCmd ? 'cmd.exe' : bin,
    shellArgs: viaCmd ? ['/d', '/c', bin] : [],
    iconPath: new vscode.ThemeIcon('sparkle'),
    location: where === 'panel' ? vscode.TerminalLocation.Panel : vscode.TerminalLocation.Editor,
  });
  term.show();
  return { launched: true, dir };
}

/** Provider quick pick, for adding or removing keys. */
async function pickProvider(configured) {
  const data = await pipeline.providerList();
  const list = [...data.recommended, ...data.others].filter((p) => Boolean(p.configured) === configured);
  if (!list.length) {
    vscode.window.showInformationMessage(configured ? 'No provider keys added yet.' : 'Every listed provider has a key.');
    return null;
  }
  const item = await vscode.window.showQuickPick(
    list.map((p) => ({ label: p.name, description: p.hint || '', provider: p })),
    { placeHolder: configured ? 'Remove the key of which provider?' : 'Add a free key for which provider?' },
  );
  return item ? item.provider : null;
}

async function addKey(shared, provider) {
  const p = provider || (await pickProvider(false));
  if (!p) return null;
  const box = vscode.window.createInputBox();
  box.title = `Add a free ${p.name} key`;
  box.prompt = p.url ? `Get one at ${p.url} (button on the right), then paste it here.` : 'Paste the key.';
  box.placeholder = p.example ? `Key (${p.example})` : 'Key';
  box.password = true;
  box.ignoreFocusOut = true;
  if (p.url) box.buttons = [{ iconPath: new vscode.ThemeIcon('link-external'), tooltip: `Open ${p.url}` }];
  const key = await new Promise((resolve) => {
    box.onDidTriggerButton(() => vscode.env.openExternal(vscode.Uri.parse(p.url)));
    box.onDidAccept(() => {
      resolve(box.value.trim());
      box.hide();
    });
    box.onDidHide(() => resolve(''));
    box.show();
  });
  box.dispose();
  if (!key) return null;
  try {
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Checking the ${p.name} key…` },
      () => pipeline.addProviderKey(p.platform, key),
    );
    vscode.window.showInformationMessage(`Added ${p.name} (${r.status}). Syncing its models into OpenCode…`);
    setup(shared, { quiet: true }).catch(() => undefined);
    return r;
  } catch (err) {
    vscode.window.showErrorMessage(`${p.name}: ${plain(err)}`);
    return null;
  }
}

async function removeKey(shared, provider) {
  const p = provider || (await pickProvider(true));
  if (!p) return null;
  const ok = await vscode.window.showWarningMessage(
    `Remove your ${p.name} key from FreeLLMAPI?`,
    { modal: true, detail: 'Its models leave OpenCode at the next sync.' },
    'Remove',
  );
  if (ok !== 'Remove') return null;
  const r = await pipeline.removeProviderKeys(p.platform);
  const pick = await vscode.window.showInformationMessage(
    `Removed ${r.removed} ${p.name} key${r.removed === 1 ? '' : 's'}.`,
    'Sync OpenCode now',
  );
  if (pick) setup(shared).catch(() => undefined);
  return r;
}

async function stop(shared) {
  const r = await pipeline.stopAll();
  shared.refresh();
  const msg =
    r.freellmapi === 'not-ours'
      ? `Stopped OmniRoute. The FreeLLMAPI on port ${P.flaPort} was not started by Freeway in VS Code (the Freeway app's Docker container?), so it keeps running.`
      : 'Stopped FreeLLMAPI and OmniRoute. OpenCode needs them running: press Set up free AI to start them again.';
  vscode.window.showInformationMessage(msg);
  return r;
}

async function openDashboard(which) {
  if (which === 'omniroute') {
    await vscode.env.openExternal(vscode.Uri.parse(P.omniUrl()));
    return;
  }
  const login = pipeline.dashboardLogin();
  await vscode.env.clipboard.writeText(login.password);
  vscode.window.showInformationMessage(`Sign in as ${login.email}. The password is on your clipboard.`);
  await vscode.env.openExternal(vscode.Uri.parse(login.url));
}

async function updateFreeLlmApi(shared) {
  try {
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Updating FreeLLMAPI…' },
      () => pipeline.updateFreeLlmApi(),
    );
    vscode.window.showInformationMessage(
      r.updated ? `FreeLLMAPI ${r.version} is installed and running.` : `FreeLLMAPI ${r.version} is already the newest.`,
    );
  } catch (err) {
    vscode.window.showErrorMessage(`Freeway: ${plain(err)}`);
  }
  shared.refresh();
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {any} shared
 * @param {vscode.OutputChannel} output
 */
function registerCommands(context, shared, output) {
  const quietly = (fn) => (...args) => fn(...args).catch(() => undefined);
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('freeway.setup', quietly(() => setup(shared)));
  reg('freeway.openOpenCode', () => openOpenCode(shared));
  reg('freeway.addKey', () => addKey(shared));
  reg('freeway.removeKey', () => removeKey(shared));
  reg('freeway.stop', () => stop(shared));
  reg('freeway.openFreeLLMAPIDashboard', () => openDashboard('freellmapi'));
  reg('freeway.openOmniRouteDashboard', () => openDashboard('omniroute'));
  reg('freeway.updateFreeLLMAPI', () => updateFreeLlmApi(shared));
  reg('freeway.showLog', () => output.show());
  reg('freeway.showServerLog', async () => {
    if (!fs.existsSync(P.flaLogFile)) {
      vscode.window.showInformationMessage('FreeLLMAPI has not written a log yet.');
      return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(P.flaLogFile), { preview: true });
  });
}

module.exports = { registerCommands, setup, openOpenCode, addKey, removeKey, stop, openDashboard, updateFreeLlmApi };
