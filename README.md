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

## Install

Freeway needs three things it does not install for you:

- **Docker**: on Linux, Docker Engine with your user in the `docker` group; on Windows,
  [Docker Desktop](https://www.docker.com/products/docker-desktop/), running.
- **[Node.js](https://nodejs.org) 22.22+ or 24+**, for OmniRoute. nvm and nvm-windows work too.
- **[OpenCode](https://opencode.ai)**.

OmniRoute is installed with `npm i -g omniroute` on first run if it is missing.

### Windows

Download `Freeway-Setup-<version>.exe` from the
[latest release](https://github.com/JasperRosales/freeway/releases/latest) and run it. It
installs for your user only, so it needs no admin rights, and adds Freeway to the Start menu
and the desktop. The installer is not code-signed yet, so SmartScreen may warn you first: choose
**More info → Run anyway**.

The command-line version is `freeway.cmd` in the `resources\bin` folder of the install
(`%LOCALAPPDATA%\Programs\Freeway` unless you changed it). Add that folder to your `Path`
to run `freeway` from any terminal.

### Debian and Ubuntu

Download `freeway_<version>_amd64.deb` from the
[latest release](https://github.com/JasperRosales/freeway/releases/latest), then:

```bash
sudo apt install ./freeway_*_amd64.deb
```

This adds Freeway to the app grid and puts `freeway` on your PATH. The package is tested on
Debian 12 and 13 and on Ubuntu 22.04 and 24.04.

### From source (Linux)

```bash
npm install
npm run install-desktop   # adds "Freeway" to the app grid and `freeway` to ~/.local/bin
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

## Build the installers

```bash
npm run dist:deb   # dist/freeway_<version>_amd64.deb (on Linux)
npm run dist:win   # dist/Freeway-Setup-<version>.exe (on Windows)
npm run smoke      # checks Node/npm detection and command running on this OS
```

Pushing a tag like `v0.1.0` runs [`.github/workflows/release.yml`](.github/workflows/release.yml).
It builds both installers on GitHub's Linux and Windows runners, smoke-tests them, and publishes
them with a `SHA256SUMS.txt` to a GitHub release. Bump `version` in `package.json` first.

## Fair use

Freeway only uses providers' published free tiers and anonymous endpoints. It does not enable
OmniRoute's web-scraping providers, which OmniRoute itself flags as against those sites' terms.
Use one account per provider and follow each provider's terms.
