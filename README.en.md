<div align="center">

<h1 align="center">Vertical Tabs&nbsp;&nbsp;<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="icons/icon.svg">
  <img src="docs/vertical-tabs-logo.gif" width="64" height="64" align="absmiddle" alt="">
</picture></h1>

Vertical tabs for Firefox with nested groups, a media player, and session restore.

[**Download XPI**](https://github.com/Suchmypin/vertical-tabs/releases/latest/download/vertical-tabs.xpi) · [Install](#install) · [Firefox appearance](#firefox-appearance) · [Русский](README.md)

[![Release](https://img.shields.io/github/v/release/Suchmypin/vertical-tabs)](https://github.com/Suchmypin/vertical-tabs/releases/latest)
[![Tests](https://github.com/Suchmypin/vertical-tabs/actions/workflows/test.yml/badge.svg)](https://github.com/Suchmypin/vertical-tabs/actions/workflows/test.yml)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/firefox-sidebar-5.25.8-dark.png">
  <img src="docs/firefox-sidebar-5.25.8-light.png" alt="Firefox with the Vertical Tabs extension, showing nested tab groups and a media player">
</picture>

[Light theme](docs/firefox-sidebar-5.25.8-light.png) · [Dark theme](docs/firefox-sidebar-5.25.8-dark.png)

## Features

- **Tabs.** Nested groups, drag-and-drop ordering, and automatic grouping rules.
- **Audio.** A shared media player and per-tab controls for audio and microphone volume.
- **Sessions.** Automatic backups and restoration of windows, tabs, and groups.
- **Appearance.** Firefox themes, custom colors, and backgrounds.

## Install

The unsigned XPI requires **Firefox 140+ Developer Edition** or **Nightly**.

1. Download `vertical-tabs.xpi` from the [latest release](https://github.com/Suchmypin/vertical-tabs/releases/latest).
2. Set `xpinstall.signatures.required` to `false` in `about:config`.
3. Open `about:addons`, select **Install Add-on From File**, and choose the XPI.

## Firefox appearance

The screenshots show Firefox after running [`userchrome/install.sh`](userchrome/install.sh). It hides Firefox’s horizontal tab strip and the header above the extension sidebar on Linux and macOS.

```sh
git clone https://github.com/Suchmypin/vertical-tabs.git
cd vertical-tabs
./userchrome/install.sh
```

Select your profile if prompted, then restart Firefox. Run `./userchrome/install.sh --uninstall` to remove the customization.

## Get involved

[Discussions](https://github.com/Suchmypin/vertical-tabs/discussions) · [Report a bug](https://github.com/Suchmypin/vertical-tabs/issues/new/choose) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)
