# Freeway for VS Code

One button that gives [OpenCode](https://opencode.ai) a pool of free AI models, from inside VS Code.
**No Docker needed.**

```
OpenCode ──► OmniRoute :20128 ──► FreeLLMAPI :20140 ──► free providers
             combos + fallback    free-tier pool,       Kilo, OVH, AI Horde (no signup)
             one API key          quotas, catalog       + Google, NVIDIA, Groq, … (free keys)
```

- **[FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi)** pools free tiers, tracks every quota
  and syncs a signed catalog of free models twice a day. The extension downloads its source release
  once, builds it with npm and runs it on Node, on loopback only.
- **[OmniRoute](https://www.npmjs.com/package/omniroute)** is what OpenCode talks to. Freeway
  registers FreeLLMAPI as its provider, imports the models with their context windows and builds
  three combos: `free-auto` (smartest available), `free-fast` and `free-long`.
- **OpenCode** gets an `omniroute` provider in `~/.config/opencode/opencode.json`. Each model carries
  its real context window and an output budget, so OpenCode compacts before a provider rejects the
  prompt. Everything else in that file is kept, and the old file is backed up first.

With no accounts at all, about 47 free models are usable. Every free key you add (Google AI Studio,
NVIDIA NIM, Groq, Cerebras, OpenRouter, Mistral, …) unlocks more.

## What Freeway downloads and runs

Nothing until you press **Set up free AI** and agree. Before the first setup, Freeway shows this list
and asks once:

- **FreeLLMAPI 0.16.79**, as a source release from
  [github.com/tashfeenahmed/freellmapi](https://github.com/tashfeenahmed/freellmapi). Freeway installs its
  npm packages and builds it in `~/.local/share/freeway/freellmapi`. That is the release this version was
  tested with. **Freeway: Update FreeLLMAPI to the Newest Release** moves to a newer one, after asking.
- **OmniRoute 3.x**, from npm (`npm install -g omniroute@3`), if it is not installed yet.

Both run on `127.0.0.1` only. Freeway sends no telemetry. Your prompts go from OpenCode through OmniRoute
and FreeLLMAPI to the free providers they pick. Until you set it up, the extension starts no programs and
makes no network requests. In a folder you have not trusted (Restricted Mode), it does not open OpenCode.

Freeway is unofficial and is not affiliated with OpenCode, OmniRoute or FreeLLMAPI.

## What you need

- **[Node.js](https://nodejs.org) 22.22.2+ or 24**, with npm. nvm and nvm-windows installs are found
  on their own; set `freeway.nodePath` to use another one.
- **[OpenCode](https://opencode.ai)**.

OmniRoute is installed with `npm i -g omniroute` the first time if it is missing.

## Use

Open **Freeway** in the activity bar and press **Set up free AI**. It runs six steps, and each one is
safe to repeat. **Stop services** also stops a setup that is still running:

1. Start FreeLLMAPI. The first time, this downloads and builds it (a few minutes).
2. Fetch the free models.
3. Start OmniRoute.
4. Connect FreeLLMAPI to OmniRoute.
5. Configure OpenCode.
6. Send one small test request.

Then press **Open OpenCode here**: OpenCode starts in a terminal in your workspace folder. The default
model is `omniroute/free-auto`, and `/models` in OpenCode lists the rest.

To unlock more models, open **Unlock more free models**, follow **Get a free key** for a provider,
paste the key and press **Add**. Freeway has the provider check the key, refuses a rejected one, and
syncs OpenCode again. **Freeway: Add a Free Provider Key** in the Command Palette does the same.

FreeLLMAPI and OmniRoute keep running in the background after you close VS Code, so OpenCode keeps
working in other terminals. **Stop services** ends them. After a reboot, click **Free AI stopped** in
the status bar to start them again, or turn on `freeway.startServicesOnOpen`.

## Commands

| Command | What it does |
| --- | --- |
| Freeway: Set Up Free AI / Sync Again | Starts what is stopped, refreshes the models, rewrites the OpenCode config |
| Freeway: Open OpenCode in Terminal | OpenCode in the workspace folder |
| Freeway: Add a Free Provider Key / Remove a Provider Key | Manage provider keys in FreeLLMAPI |
| Freeway: Stop FreeLLMAPI and OmniRoute | Stops both services |
| Freeway: Update FreeLLMAPI to the Newest Release | Builds the newest release and restarts on it |
| Freeway: Open FreeLLMAPI Dashboard | Copies the generated admin password, then opens the dashboard |
| Freeway: Open OmniRoute Dashboard | Opens http://127.0.0.1:20128 |
| Freeway: Show Log / Show FreeLLMAPI Server Log | What happened |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `freeway.nodePath` | empty | A `node` binary to use instead of the newest nvm install or `PATH` |
| `freeway.startServicesOnOpen` | `false` | Start FreeLLMAPI and OmniRoute when VS Code opens, once set up |
| `freeway.openCodeLocation` | `editor` | OpenCode in an editor tab or in the terminal panel |
| `freeway.testRequest` | `true` | End each sync with one small request |

Ports can be changed with the `FREEWAY_FLA_PORT` and `FREEWAY_OMNI_PORT` environment variables.

## Where things live

| What | Where |
| --- | --- |
| Freeway secrets and last sync (0600) | `~/.config/freeway/state.json` |
| FreeLLMAPI build | `~/.local/share/freeway/freellmapi/app-<version>` (Windows: `%LOCALAPPDATA%\Freeway\freellmapi`) |
| FreeLLMAPI database (encrypted keys) | `…/freellmapi/data/freeapi.db` |
| FreeLLMAPI server log | `…/freellmapi/server.log` |
| OpenCode config backups (last 10) | `~/.config/freeway/backups/` |
| Activity log | `~/.config/freeway/freeway.log` |
| OmniRoute data | `~/.omniroute` (Windows: `%APPDATA%\omniroute`) |

The extension shares `state.json` with the [Freeway desktop app](https://github.com/JasperRosales/freeway).
If the app's Docker FreeLLMAPI is already running on port 20140, the extension uses it and leaves it alone.
If the app's container exists but is stopped, the first start copies its database, so the provider keys
you added there come along. Docker is never needed for this extension: without it, FreeLLMAPI starts fresh.

## Remove

Run **Freeway: Stop FreeLLMAPI and OmniRoute**, uninstall the extension, then delete
`~/.local/share/freeway/freellmapi` (Windows: `%LOCALAPPDATA%\Freeway`), `~/.config/freeway` and the
`omniroute` provider block in `~/.config/opencode/opencode.json` (or restore a backup).

## Fair use

Freeway only uses providers' published free tiers and anonymous endpoints. It does not enable
OmniRoute's web-scraping providers, which OmniRoute itself flags as against those sites' terms. Use
one account per provider and follow each provider's terms. FreeLLMAPI is for personal
experimentation, not production.
