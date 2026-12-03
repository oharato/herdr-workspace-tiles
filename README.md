# herdr-workspace-tiles

A switchable **2-level tile overview layout** (`workspace-tiles`) and companion standard layout (`main-with-tiles`) for [Herdr App](https://herdr.dev/).

![Workspace Tiles preview](preview.png)

## Features

* **One-click switching**: Click `Tiles` in the top-right tab bar of `main-with-tiles` to open the overview, and click any agent tile (or the top-right button) to jump straight back to that agent's terminal.
* **2-level tile layout**: Outer cards group by Workspace (Space), inner cards show every agent in that workspace with:
  * Live status (`Needs you`, `Working`, `Done`, `Idle`)
  * Your **last prompt**
  * The agent's **recent work summary & tool calls**
  * Quick `Peek` button (`terminal.peek`) without leaving the tile view
* **Multi-machine**: Works seamlessly across your local machine (Windows / macOS / Linux) and SSH-connected remote machines via `exec(..., { on: space.machine })`.
* **Multi-agent**: Built-in log adapters for **Claude Code**, **Codex**, **Antigravity (`agy`)**, and **OpenCode** (v1 & v2 SQLite), plus a generic `hc read` terminal fallback for any other CLI agent.
* **Update-safe**: Never modifies Herdr's shipped `main` layout or `tabs` mod.

## Quick Install (via your coding agent)

Paste this prompt into any coding agent running on your machine:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/oharato/herdr-workspace-tiles
```

## Manual Install

1. Copy `layouts/workspace-tiles.json` and `layouts/main-with-tiles.json` into `~/.config/herdr-app/layouts/`.
2. Copy `mods/workspace-tiles/` and `mods/tabs-with-tiles/` into `~/.config/herdr-app/mods/`.
3. Verify:

```sh
herdr-app check ~/.config/herdr-app/mods/workspace-tiles
herdr-app check ~/.config/herdr-app/mods/tabs-with-tiles
herdr-app do layout.switch --name "main-with-tiles"
```

---

## 日本語ガイド

Herdr App で **標準レイアウト（右上に `Tiles` ボタン付き）** と **2 層タイル俯瞰レイアウト（ワークスペース → エージェント）** を 1 クリックで切り替えられるレイアウト＆Mod パックです。

* **対応エージェント**: Claude Code / Codex / Antigravity / OpenCode（その他は `hc read` で自動フォールバック）
* **対応環境**: Windows / macOS / Linux のローカル環境および SSH リモートマシン
* **導入方法**: Herdr 内のエージェントに上の英語プロンプトをそのまま投げるだけで導入できます。

## License

MIT
