# Changelog

## 0.1.3

Published under a new ID, `jasperrosales.freeway-opencode`, because `jasperrosales.freeway` was removed
from the VS Code Marketplace. If you have the old one installed, uninstall it and install this one: both
register the same commands. Your setup, keys and OpenCode config stay as they are, because they live in
`~/.config/freeway`, not in the extension.

## 0.1.2

- **Stop services** now also stops a setup that is still running. Before, pressing it while OmniRoute
  was starting left the setup waiting for two minutes, then failing with "Timed out waiting for
  OmniRoute to answer".
- Before the first download, Freeway lists what it will download, install and run, and goes on only
  if you agree. It asks again before **Update FreeLLMAPI**.
- A first setup installs FreeLLMAPI 0.16.79 and OmniRoute 3.x, the versions this release was tested
  with, instead of whatever is newest.
- Until Freeway has been set up, it starts no programs and makes no network requests when VS Code opens.
- In Restricted Mode (an untrusted folder), Freeway does not open OpenCode.
- Renamed to "Freeway: Free AI Models for OpenCode". The README says what is downloaded and run, and
  that Freeway is not affiliated with OpenCode, OmniRoute or FreeLLMAPI.

## 0.1.1

Renamed to "Freeway: OmniRoute & FreeLLMAPI configurator for OpenCode". First release on the VS Code Marketplace.

## 0.1.0

First release.

- Sidebar with the Freeway app's six setup steps, the models OpenCode gets, and provider keys.
- FreeLLMAPI runs on Node, built from its source release: no Docker needed.
- Open OpenCode in a terminal in the workspace folder.
- Status bar item that shows whether the free models are reachable and starts the services.
