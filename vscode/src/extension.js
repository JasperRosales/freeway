// @ts-check
'use strict';
// Freeway for VS Code: one button that gives OpenCode a pool of free AI
// models. FreeLLMAPI runs on Node (no Docker), OmniRoute routes, OpenCode
// gets an `omniroute` provider.

const vscode = require('vscode');
const pipeline = require('./engine/pipeline');
const state = require('./engine/state');
const { setNodeOverride } = require('./engine/run');
const { Sidebar } = require('./sidebar');
const { registerCommands } = require('./commands');

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const output = vscode.window.createOutputChannel('Freeway');
  const applySettings = () => setNodeOverride(vscode.workspace.getConfiguration('freeway').get('nodePath', ''));
  applySettings();

  const bar = vscode.window.createStatusBarItem('freeway.status', vscode.StatusBarAlignment.Right, 100);
  bar.name = 'Freeway';
  bar.text = '$(sparkle) Free AI';
  bar.show();

  /** The latest status, shared by the status bar, sidebar and commands. */
  const shared = {
    /** Remembers the user's yes to downloading FreeLLMAPI and OmniRoute. */
    memento: context.globalState,
    /** @type {any} */
    status: null,
    /** Step states and log of the current or last setup, for a reopened sidebar. */
    run: { steps: /** @type {Record<string, any>} */ ({}), log: /** @type {string[]} */ ([]) },
    async refresh() {
      try {
        shared.status = await pipeline.status();
      } catch (err) {
        output.appendLine(`Status check failed: ${err.message}`);
        return shared.status;
      }
      paintBar(shared.status);
      sidebar.post({ type: 'status', status: shared.status });
      return shared.status;
    },
  };

  const sidebar = new Sidebar(context, shared);
  context.subscriptions.push(
    output,
    bar,
    vscode.window.registerWebviewViewProvider('freeway.panel', sidebar),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('freeway.nodePath')) {
        applySettings();
        shared.refresh();
      }
    }),
  );

  /** @param {any} s null before the first check */
  function paintBar(s) {
    if (pipeline.isRunning()) {
      bar.text = '$(sync~spin) Free AI: setting up…';
      bar.tooltip = 'Freeway is starting FreeLLMAPI and OmniRoute and syncing OpenCode.';
      bar.command = 'freeway.panel.focus';
      bar.backgroundColor = undefined;
      return;
    }
    const ready = s && s.freellmapi.serving && s.omniroute.serving && s.opencode.configured;
    if (ready) {
      const n = s.lastSync ? `${s.lastSync.available} free models` : 'free models';
      bar.text = '$(sparkle) Free AI';
      bar.tooltip = `Freeway: ${n} ready for OpenCode (${String(s.opencode.model || '').replace('omniroute/', '')}). Click for details.`;
      bar.command = 'freeway.panel.focus';
      bar.backgroundColor = undefined;
    } else if (s && s.lastSync) {
      bar.text = '$(debug-pause) Free AI stopped';
      bar.tooltip = 'FreeLLMAPI or OmniRoute is not running, so OpenCode cannot reach the free models. Click to start them.';
      bar.command = 'freeway.setup';
      bar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      bar.text = '$(sparkle) Set up free AI';
      bar.tooltip = 'Freeway gives OpenCode a pool of free AI models. Click to set it up (no Docker needed).';
      bar.command = 'freeway.setup';
      bar.backgroundColor = undefined;
    }
  }

  pipeline.events.on('event', (e) => {
    if (e.type === 'log') {
      output.appendLine(e.line);
      shared.run.log.push(e.line);
      if (shared.run.log.length > 300) shared.run.log.splice(0, shared.run.log.length - 300);
    } else if (e.type === 'step') {
      shared.run.steps[e.id] = { status: e.status, detail: e.detail };
      if (e.status === 'run' && e.id === pipeline.STEPS[0].id) {
        for (const k of Object.keys(shared.run.steps)) if (k !== e.id) delete shared.run.steps[k];
      }
    }
    sidebar.post({ type: 'event', event: e });
    if (e.type === 'step' && e.status === 'run' && shared.status) paintBar(shared.status);
    if (e.type === 'done') shared.refresh();
  });

  registerCommands(context, shared, output);

  // Until Freeway has been set up once, it checks nothing and runs nothing on
  // its own: the status bar offers setup, and the sidebar checks when opened.
  const setUpBefore = () => Boolean(shared.status || (state.load().opencode || {}).lastSync);
  paintBar(null);
  if (setUpBefore()) {
    shared.refresh().then((s) => {
      const cfg = vscode.workspace.getConfiguration('freeway');
      const stopped = s && s.lastSync && !(s.freellmapi.serving && s.omniroute.serving);
      if (stopped && cfg.get('startServicesOnOpen', false)) {
        output.appendLine('Starting FreeLLMAPI and OmniRoute (freeway.startServicesOnOpen)…');
        pipeline.setup(true).catch((err) => output.appendLine(`Start failed: ${err.message}`));
      }
    });
  }
  const timer = setInterval(() => {
    if (vscode.window.state.focused && !pipeline.isRunning() && setUpBefore()) shared.refresh();
  }, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

function deactivate() {
  // FreeLLMAPI and OmniRoute keep running for OpenCode; "Stop services" ends them.
}

module.exports = { activate, deactivate };
