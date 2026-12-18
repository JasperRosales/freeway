// @ts-check
'use strict';
// The Freeway sidebar: a webview with the same pieces as the Freeway app's
// window. The page asks for things with {id, method, args}; replies come back
// as {type: 'reply', id, ok, value | error}. Setup progress is pushed as
// {type: 'event'} and health as {type: 'status'}.

const crypto = require('node:crypto');
const vscode = require('vscode');
const pipeline = require('./engine/pipeline');
const commands = require('./commands');

class Sidebar {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {any} shared
   */
  constructor(context, shared) {
    this.context = context;
    this.shared = shared;
    /** @type {vscode.WebviewView | null} */
    this.view = null;
  }

  /** @param {any} message */
  post(message) {
    if (this.view) this.view.webview.postMessage(message);
  }

  /** @param {vscode.WebviewView} view */
  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.handle(m));
    view.onDidDispose(() => {
      this.view = null;
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) this.shared.refresh();
    });
  }

  /** @param {{ id: number, method: string, args?: any[] }} m */
  async handle(m) {
    const args = Array.isArray(m.args) ? m.args : [];
    try {
      const value = await this.call(m.method, args);
      this.post({ type: 'reply', id: m.id, ok: true, value });
    } catch (err) {
      this.post({ type: 'reply', id: m.id, ok: false, error: String((err && err.message) || err) });
    }
  }

  /**
   * @param {string} method
   * @param {any[]} args
   */
  async call(method, args) {
    const shared = this.shared;
    switch (method) {
      case 'snapshot':
        return {
          steps: pipeline.STEPS,
          status: shared.status || (await shared.refresh()),
          run: shared.run,
          running: pipeline.isRunning(),
        };
      case 'status':
        return shared.refresh();
      case 'setup':
        return commands.setup(shared, { quiet: true, announce: false, errors: false });
      case 'providers':
        return pipeline.providerList();
      case 'addKey': {
        const r = await pipeline.addProviderKey(String(args[0]), String(args[1]));
        commands.setup(shared, { quiet: true, announce: false, errors: false }).catch(() => undefined);
        return r;
      }
      case 'removeKey':
        return commands.removeKey(shared, args[0]);
      case 'openOpenCode':
        return commands.openOpenCode(shared);
      case 'stop':
        return commands.stop(shared);
      case 'dashboard':
        return commands.openDashboard(args[0] === 'omniroute' ? 'omniroute' : 'freellmapi');
      case 'openUrl': {
        const url = String(args[0] || '');
        if (/^https:\/\//.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
        return null;
      }
      case 'command': {
        const allowed = ['freeway.showLog', 'freeway.showServerLog', 'freeway.updateFreeLLMAPI', 'workbench.action.openSettings'];
        const id = String(args[0]);
        if (!allowed.includes(id)) throw new Error(`Unknown command ${id}`);
        return vscode.commands.executeCommand(id, ...(id === 'workbench.action.openSettings' ? ['freeway'] : []));
      }
      default:
        throw new Error(`Unknown request ${method}`);
    }
  }

  /**
   * @param {vscode.Webview} webview
   * @param {vscode.Uri} media
   */
  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (file) => webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${uri('sidebar.css')}">
  <title>Freeway</title>
</head>
<body>
  <header class="gantry">
    <div class="beam" aria-hidden="true"></div>
    <ul class="signs" aria-label="How a request travels">
      <li class="sign" id="sign-opencode"><span class="shield">CLI</span><span class="sign-text"><b>OpenCode</b><small data-sub>Checking…</small></span><span class="plate" data-plate>…</span></li>
      <li class="sign" id="sign-omniroute"><span class="shield" data-port>20128</span><span class="sign-text"><b>OmniRoute</b><small data-sub>Checking…</small></span><span class="plate" data-plate>…</span></li>
      <li class="sign" id="sign-freellmapi"><span class="shield" data-port>20140</span><span class="sign-text"><b>FreeLLMAPI</b><small data-sub>Checking…</small></span><span class="plate" data-plate>…</span></li>
    </ul>
  </header>

  <main>
    <button class="go" id="go" type="button" disabled>Set up free AI</button>
    <p class="note" id="go-note">Starts FreeLLMAPI and OmniRoute, fetches every free model and points OpenCode at them. No Docker needed.</p>
    <div class="error" id="error" role="alert" hidden></div>
    <ol class="exits" id="steps" aria-live="polite"></ol>

    <button class="btn primary wide" id="launch" type="button" disabled>Open OpenCode here</button>
    <div class="row">
      <button class="link" id="open-fla" type="button">FreeLLMAPI dashboard</button>
      <button class="link" id="open-omni" type="button">OmniRoute dashboard</button>
      <button class="link" id="stop" type="button">Stop services</button>
    </div>

    <details class="panel" id="models-panel">
      <summary>Models in OpenCode</summary>
      <div id="models"><p class="empty">Press Set up free AI to fetch the free models.</p></div>
    </details>

    <details class="panel" id="keys-panel">
      <summary>Unlock more free models</summary>
      <p class="note">Some providers need a free account. Get a key once and paste it here; Freeway checks it and syncs the new models into OpenCode. Keys stay encrypted in FreeLLMAPI.</p>
      <div id="providers"><p class="empty">Available once FreeLLMAPI is running.</p></div>
    </details>

    <details class="panel">
      <summary>Activity log</summary>
      <pre id="log"></pre>
      <div class="row">
        <button class="link" data-command="freeway.showLog" type="button">Open in Output</button>
        <button class="link" data-command="freeway.showServerLog" type="button">FreeLLMAPI server log</button>
        <button class="link" data-command="freeway.updateFreeLLMAPI" type="button">Update FreeLLMAPI</button>
        <button class="link" data-command="workbench.action.openSettings" type="button">Settings</button>
      </div>
    </details>
  </main>

  <div class="toast" id="toast" role="status" hidden></div>
  <script nonce="${nonce}" src="${uri('render.js')}"></script>
  <script nonce="${nonce}" src="${uri('sidebar.js')}"></script>
</body>
</html>`;
  }
}

module.exports = { Sidebar };
