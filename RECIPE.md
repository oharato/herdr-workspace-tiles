# Workspace Tiles

A two-level tile overview layout for Herdr App that shows every workspace as a card and every coding agent inside it as a sub-tile, displaying your last prompt and what the agent did or is doing across local and remote SSH machines. Includes a cloned standard layout (`main-with-tiles`) with a top-right `Tiles` button so you can toggle between working in terminals and monitoring your whole fleet in one click.

![Workspace Tiles](preview.png)

## What you see

* **Top header bar (48 px)**: Title, live status filter pills (`Needs you`, `Working`, `Done`, `Idle`), machine filter pills (`All`, `Local`, and each connected remote machine), an empty-space visibility toggle, a manual refresh button with last-updated timestamp, a primary button to switch back to `main-with-tiles`, and native window controls on Windows/Linux.
* **Responsive 2-level tile grid**:
  * **Outer tiles (Workspaces / Spaces)**: 1 to 3 columns depending on logical window width (1320 px+ → 3 columns, 820 px+ → 2 columns, narrower → 1 column). Each header shows the machine badge (`Local` or remote hostname), space name, Git branch, short folder path, and agent count. Clicking the header jumps to that space in `main-with-tiles`.
  * **Inner tiles (Agents)**: Each agent card shows its program icon, name, conversation title, animated status pill (`working` / `blocked` pulse natively via `.loop("opacity")`), a `Peek` button (`terminal.peek`), a **last user prompt** block, and an **agent work summary** block with recent tool chips and response excerpt. Clicking a card focuses that agent and switches back to `main-with-tiles`.
* **Companion standard layout (`main-with-tiles`)**: A clone of Herdr's shipped `main` layout using `tabs-with-tiles`, which adds a `Tiles` button next to `Files` and `Changes` in the top-right tab bar. Shipped `main` and `tabs` remain untouched so app updates never overwrite your setup.

## How agent activity is collected

`mods/workspace-tiles/collector.js` groups live agents by `space.machine` and runs **one Python call per machine** via `exec(python3|python, ["-c", script, payload], { on: machine, timeout: 12000 })`, reading local and remote logs read-only:

1. **Claude Code**: Latest `.jsonl` under `~/.claude/projects/{encoded-cwd}/` (tail 512 KB).
2. **Codex**: Matching session `.jsonl` under `~/.codex/sessions/`.
3. **Antigravity (`agy`)**: `~/.gemini/antigravity-cli/conversation_summaries.db` (`?mode=ro`) matched by `workspace_uris` + `~/.gemini/antigravity-cli/brain/{id}/.system_generated/logs/transcript.jsonl` (tail 512 KB).
4. **OpenCode**: `~/.local/share/opencode/opencode.db` (also `%APPDATA%/opencode/opencode.db` on Windows, `?mode=ro`), supporting both `session_v2`/`session_message` and legacy `session`/`message`/`part`.
5. **Fallback for any other agent**: `hc read {address} --lines 30` to display the latest non-empty terminal lines.

Polling runs every 5 seconds and automatically pauses while `window()?.visible === false`.

## Install

Copy these files into `~/.config/herdr-app/` (or `$HERDR_APP_HOME`):

* `layouts/workspace-tiles.json`
* `layouts/main-with-tiles.json`
* `mods/workspace-tiles/` (`mod.json`, `main.js`, `collector.js`)
* `mods/tabs-with-tiles/` (`mod.json`, `main.js`, `win-*.svg`)

Then verify both mods and switch to the layout:

```sh
herdr-app check ~/.config/herdr-app/mods/workspace-tiles
herdr-app check ~/.config/herdr-app/mods/tabs-with-tiles
herdr-app do layout.switch --name "main-with-tiles"
```

## Notes for agents rebuilding from scratch

* Do not edit shipped `layouts/main.json` or `mods/tabs/`; always clone them (`layout.clone` / `mod.clone`) or ship `main-with-tiles` + `tabs-with-tiles`.
* Guard side effects in `init()` with `if (checking()) return;` so `herdr-app check` stays clean.
* Use `theme()` colors or `#rrggbbaa` hex literals (never `"transparent"`; use `"#00000000"`).
* Avoid raw backticks inside JS template literals embedding Python regexes (use `\x60`).
