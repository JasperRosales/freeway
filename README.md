# Freeway

One button that gives [OpenCode](https://opencode.ai) a pool of free AI models.

![Freeway after a sync: three guide signs for OpenCode, OmniRoute and FreeLLMAPI above the six setup steps](docs/screenshot.webp)

```
OpenCode ──► OmniRoute :20128 ──► FreeLLMAPI :20140 ──► free providers
             combos + fallback    free-tier pool,       Kilo, OVH, AI Horde (no signup)
             one API key          quotas, catalog       + Google, NVIDIA, Groq, … (free keys)
```

- **[FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi)** pools free tiers, tracks
  every quota and syncs a signed catalog of free models twice a day. Freeway runs it in Docker
  on loopback and provisions it with no browser step.
- **[OmniRoute](https://www.npmjs.com/package/omniroute)** is what OpenCode talks to. Freeway
  registers FreeLLMAPI as its provider, imports the models with their context windows and
  builds three combos: `free-auto` (smartest available), `free-fast` and `free-long`.
- **OpenCode** gets an `omniroute` provider in `~/.config/opencode/opencode.json`. Each model
  carries its real context window and an output budget, so OpenCode compacts before a provider
  rejects the prompt. Everything else in that file is kept, and the old file is backed up first.

Out of the box, with no accounts at all, about 47 free models are usable. Every free key you
add (Google AI Studio, NVIDIA NIM, Groq, Cerebras, OpenRouter, Mistral, …) unlocks more.

Freeway itself is written in Rust: a [Tauri](https://tauri.app) window and a `freeway` command
that share one engine. The installers are under 10 MB.

## Install

### VS Code extension (no Docker)

**Freeway for VS Code** does the same setup from a sidebar in VS Code, and runs FreeLLMAPI on Node
instead of in Docker: it downloads FreeLLMAPI's source release once and builds it with npm. It needs
Node.js 22.22.2+ or 24 and OpenCode. Install `jasperrosales.freeway-opencode` from the VS Code Marketplace, or
the `.vsix` from a [`vscode-v*` release](https://github.com/JasperRosales/freeway/releases). See
[vscode/README.md](vscode/README.md).

### Desktop app

The desktop app needs three things it does not install for you:

- **Docker**: on Linux, Docker Engine with your user in the `docker` group; on Windows,
  [Docker Desktop](https://www.docker.com/products/docker-desktop/), running.
- **[Node.js](https://nodejs.org) 22.22+ or 24+**, for OmniRoute. nvm and nvm-windows work too.
- **[OpenCode](https://opencode.ai)**.

OmniRoute is installed with `npm i -g omniroute` on first run if it is missing.

#### Windows

Download `Freeway_<version>_x64-setup.exe` from the
[latest release](https://github.com/JasperRosales/freeway/releases/latest) and run it. It
installs for your user only, so it needs no admin rights, and adds Freeway to the Start menu.
On Windows 10 it also installs Microsoft's WebView2 runtime if it is missing. The installer is
not code-signed yet, so SmartScreen may warn you first: choose **More info → Run anyway**.

The command-line version is `freeway.exe` in the install folder (`%LOCALAPPDATA%\Freeway`
unless you changed it). Add that folder to your `Path` to run `freeway` from any terminal.

#### Debian and Ubuntu

Download `Freeway_<version>_amd64.deb` from the
[latest release](https://github.com/JasperRosales/freeway/releases/latest), then:

```bash
sudo apt install ./Freeway_*_amd64.deb
```

This adds Freeway to the app grid and puts `freeway` on your PATH. The package is tested on
Debian 12 and 13 and on Ubuntu 22.04 and 24.04.

#### From source (Linux)

You need [Rust](https://rustup.rs) 1.92+, Node.js (for the Tauri build tool) and Tauri's
build libraries:

```bash
sudo apt install build-essential libwebkit2gtk-4.1-dev libxdo-dev libssl-dev \
  libayatana-appindicator3-dev librsvg2-dev
npm run install-desktop   # builds, adds "Freeway" to the app grid and `freeway` to ~/.local/bin
```

## Use

Open **Freeway** from the app grid or Start menu and press **Set up free AI**. It runs six steps, and each one
is safe to repeat. Later presses say **Sync again**, which refreshes the model list and restarts
anything that stopped. Then use **Open OpenCode in a folder…** or just run `opencode`. The
default model is `omniroute/free-auto`, and `/models` in OpenCode lists the rest.

To unlock more models, open **Get a free key** next to a provider, paste the key and press
**Add key**. Freeway has the provider check the key, refuses a rejected one, and re-syncs
OpenCode.

The same things from a terminal:

```bash
freeway up            # set up / sync (add --no-test to skip the test request)
freeway status
freeway providers     # free providers and where to get keys
freeway add-key groq  # prompts for the key (or pipe it in)
freeway remove-key groq
freeway stop          # stop FreeLLMAPI and OmniRoute
freeway gui
```

After a reboot, press **Sync again** (or run `freeway up`) to start the two services. Freeway
does not add itself to startup.

## Where things live

| What | Where |
| --- | --- |
| Freeway secrets and last sync (0600) | `~/.config/freeway/state.json` |
| FreeLLMAPI container env (0600) | `~/.config/freeway/freellmapi.env` |
| OpenCode config backups (last 10) | `~/.config/freeway/backups/` |
| Activity log | `~/.config/freeway/freeway.log` |
| FreeLLMAPI data (encrypted keys) | Docker volume `freeway-freellmapi-data` |
| OmniRoute data | `~/.omniroute` (Windows: `%APPDATA%\omniroute`) |

`~` is your home folder, `%USERPROFILE%` on Windows.

**FreeLLMAPI dashboard** copies its generated admin password to the clipboard and opens
http://127.0.0.1:20140. Ports can be changed with `FREEWAY_FLA_PORT` / `FREEWAY_OMNI_PORT`.

## Remove

Stop the services and delete FreeLLMAPI's container and data:

```bash
freeway stop
docker rm -f freeway-freellmapi && docker volume rm freeway-freellmapi-data
```

Then remove the app:

- **Debian/Ubuntu package:** `sudo apt remove freeway`
- **Windows:** uninstall Freeway in **Settings → Apps**.
- **From source:** `rm -rf ~/.local/share/applications/freeway.desktop ~/.local/bin/freeway`

Last, delete `~/.config/freeway` and the `omniroute` provider block from
`~/.config/opencode/opencode.json`, or restore a backup.

## Develop

| Where | What |
| --- | --- |
| `crates/freeway-core` | The engine and the CLI: Docker, FreeLLMAPI, OmniRoute, OpenCode config, model picking |
| `src-tauri` | The window (`freeway-app`) and the installed `freeway` command |
| `ui` | The window's page: HTML, CSS and a little JavaScript, talking to Rust through `bridge.js` |
| `vscode` | The VS Code extension: a JavaScript port of the engine, with FreeLLMAPI on Node instead of Docker |

```bash
npm install                                          # the Tauri build tool
cargo run -p freeway-core --example freeway -- status   # the CLI, without building the window
cargo test -p freeway-core                           # add `-- --include-ignored` to also check Node/npm detection
npm run dev                                          # the window, with the page reloading on edits
```

For the extension: `cd vscode && npm ci && npm test && npm run check`, then `npx vsce package`. To
release it, bump `version` in `vscode/package.json` and push a tag `vscode-v<version>`;
[`.github/workflows/vscode.yml`](.github/workflows/vscode.yml) attaches the `.vsix` to a GitHub
release and publishes it to the Marketplace.

The engine and the CLI build anywhere Rust does. The window needs Tauri's build libraries
(see [From source](#from-source-linux)).

## Build the installers

```bash
npm run build:deb   # target/release/bundle/deb/Freeway_<version>_amd64.deb (on Linux)
npm run build:win   # target/release/bundle/nsis/Freeway_<version>_x64-setup.exe (on Windows)
```

A `.deb` runs on systems at least as new as the one that built it, so release builds come from
Ubuntu 22.04.

Every push and pull request runs [`.github/workflows/release.yml`](.github/workflows/release.yml):
it builds both installers on GitHub's runners (the `.deb` in an Ubuntu 22.04 container) and tests
them. To release, bump `version` in `Cargo.toml` (and `package.json`) and push to `main`. When
that version has no release yet, the workflow tags `v<version>` and publishes both installers with
a `SHA256SUMS.txt` to a GitHub release. Pushes that keep the version only build and test.

## Fair use

Freeway only uses providers' published free tiers and anonymous endpoints. It does not enable
OmniRoute's web-scraping providers, which OmniRoute itself flags as against those sites' terms.
Use one account per provider and follow each provider's terms.
