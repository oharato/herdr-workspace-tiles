// Workspace Tiles: 2-level tile overview (Workspaces -> Agents with last user prompt & agent work)
// Supports local and SSH remote machines across Claude Code, Codex, Antigravity & OpenCode.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  spaces,
  agents,
  terminals,
  panes,
  machines,
  theme,
  run,
  window,
  settings,
  checking,
  setAgentOrder,
} from "herdr";
import { collectMachineSummaries } from "./collector.js";

const STATUS_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const STATUS_LABEL = {
  blocked: "Needs you",
  done: "Done",
  working: "Working",
  idle: "Idle",
};

function statusColor(t, status) {
  if (status === "blocked") return t.blocked ?? "#ef4444";
  if (status === "done") return t.done ?? "#22c55e";
  if (status === "working") return t.working ?? t.accent;
  return t.idle ?? t.dim;
}

function programIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function shortFolder(folder) {
  if (!folder) return "";
  const norm = folder.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = norm.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : norm;
}

function stopDrag(_e, cx) {
  cx.stop_propagation();
}

export default class WorkspaceTiles extends View {
  init(_props, cx) {
    this.summaries = {}; // address -> { lastUser, lastWork, tools, title, source }
    this.loading = false;
    this.lastUpdated = "";
    this.machineFilter = "all"; // "all" | "local" | "<machine>"
    this.statusFilter = "all"; // "all" | "blocked" | "working" | "done" | "idle"
    this.hideEmptySpaces = false;
    this.winWidth = 1280;
    this.refreshing = false;

    if (checking()) return;

    this.refresh(cx);
    cx.timer.every(5000, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.refreshing || checking()) return;
    this.refreshing = true;
    this.loading = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const spList = spaces();
        const spById = new Map(spList.map((s) => [s.id, s]));
        const termByAddr = new Map(terminals().map((t) => [t.address, t]));
        const paneByTerm = new Map(
          panes()
            .filter((p) => p.terminal)
            .map((p) => [p.terminal, p])
        );

        // Group agents by machine (null = local)
        const byMachine = new Map();
        for (const a of agents()) {
          const sp = spById.get(a.space);
          const machine = sp?.machine ?? null;
          const key = machine ?? "__local__";
          const term = termByAddr.get(a.address);
          const pane = paneByTerm.get(a.address);
          if (!byMachine.has(key)) byMachine.set(key, { machine, items: [] });
          byMachine.get(key).items.push({
            address: a.address,
            programKey: a.program?.key ?? term?.program?.key ?? "",
            cwd: pane?.cwd ?? term?.cwd ?? "",
            spaceFolder: sp?.folder ?? "",
          });
        }

        const results = await Promise.all(
          [...byMachine.values()].map(async ({ machine, items }) => {
            try {
              return await collectMachineSummaries(machine, items);
            } catch {
              return {};
            }
          })
        );

        const merged = { ...this.summaries };
        for (const r of results) {
          for (const [addr, info] of Object.entries(r)) {
            merged[addr] = info;
          }
        }
        // Prune dead addresses
        const alive = new Set(agents().map((a) => a.address));
        for (const addr of Object.keys(merged)) {
          if (!alive.has(addr)) delete merged[addr];
        }
        this.summaries = merged;

        const now = new Date();
        const hh = String(now.getHours()).padStart(2, "0");
        const mm = String(now.getMinutes()).padStart(2, "0");
        const ss = String(now.getSeconds()).padStart(2, "0");
        this.lastUpdated = `${hh}:${mm}:${ss}`;
      } finally {
        this.refreshing = false;
        this.loading = false;
        cx.notify();
      }
    });
  }

  jumpToAgent(address) {
    run("agent.focus", { terminal: address });
    run("layout.switch", { name: "main-with-tiles" });
  }

  jumpToSpace(spaceId) {
    run("space.select", { id: spaceId });
    run("layout.switch", { name: "main-with-tiles" });
  }

  renderWindowButtons(t) {
    const w = window();
    if (!w || w.platform === "macos" || w.buttons === false) return null;
    const btn = (id, label, danger, action) =>
      div()
        .id(id)
        .w(34)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_size(12)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((s) =>
          s
            .bg(danger ? "#e11d48" : t.hover)
            .text_color(danger ? "#ffffff" : t.foreground)
        )
        .on_mouse_down("left", stopDrag)
        .on_click(action)
        .child(label);

    return h_flex()
      .gap(2)
      .ml(6)
      .items_center()
      .child(btn("wt-win-min", "─", false, () => run("window.minimize")))
      .child(btn("wt-win-max", w.maximized ? "❐" : "□", false, () => run("window.maximize")))
      .child(btn("wt-win-close", "✕", true, () => run("window.close")));
  }

  renderHeader(t, allAgents, machineNames) {
    const counts = { blocked: 0, working: 0, done: 0, idle: 0 };
    for (const a of allAgents) {
      if (counts[a.status] != null) counts[a.status]++;
    }

    const filterPill = (id, label, count, statusKey) => {
      const active = this.statusFilter === statusKey;
      const dotColor = statusKey === "all" ? t.accent : statusColor(t, statusKey);
      return h_flex()
        .id(id)
        .h(26)
        .px(9)
        .gap(5)
        .items_center()
        .rounded(999)
        .border(1)
        .border_color(active ? dotColor : t.border)
        .bg(active ? t.selected : t.surface)
        .text_size(11.5)
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stopDrag)
        .on_click((_e, cx) => {
          this.statusFilter = active ? "all" : statusKey;
          cx.notify();
        })
        .when(statusKey !== "all", (el) =>
          el.child(div().size(7).rounded_full().bg(dotColor))
        )
        .child(label)
        .child(
          div()
            .text_size(11)
            .text_color(active ? t.foreground : t.dim)
            .child(String(count))
        );
    };

    const machinePill = (id, label, value) => {
      const active = this.machineFilter === value;
      return h_flex()
        .id(id)
        .h(26)
        .px(9)
        .items_center()
        .rounded(6)
        .border(1)
        .border_color(active ? t.accent : t.border)
        .bg(active ? t.selected : "#00000000")
        .text_size(11.5)
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stopDrag)
        .on_click((_e, cx) => {
          this.machineFilter = value;
          cx.notify();
        })
        .child(label);
    };

    return h_flex()
      .w_full()
      .h(48)
      .px(14)
      .gap(10)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .when(window()?.platform === "macos" && !window()?.fullscreen, (el) => el.pl(78))
      .child(
        // Left: title + status filter pills
        h_flex()
          .gap(8)
          .items_center()
          .child(image("frame/welcome/herdr.png").size(20).rounded(5).flex_none())
          .child(
            div()
              .font_semibold()
              .text_size(13.5)
              .text_color(t.foreground)
              .mr(6)
              .child("Workspace Tiles")
          )
          .child(filterPill("wt-st-blocked", "Needs you", counts.blocked, "blocked"))
          .child(filterPill("wt-st-working", "Working", counts.working, "working"))
          .child(filterPill("wt-st-done", "Done", counts.done, "done"))
          .child(filterPill("wt-st-idle", "Idle", counts.idle, "idle"))
      )
      .child(
        // Right: machine filter, empty toggle, refresh, switch to standard layout, window controls
        h_flex()
          .gap(6)
          .items_center()
          .when(machineNames.length > 0, (el) =>
            el
              .child(machinePill("wt-m-all", "All", "all"))
              .child(machinePill("wt-m-local", "Local", "local"))
              .children(
                machineNames.map((m) => machinePill(`wt-m-${m}`, m, m))
              )
          )
          .child(
            h_flex()
              .id("wt-hide-empty")
              .h(26)
              .px(8)
              .items_center()
              .rounded(6)
              .border(1)
              .border_color(this.hideEmptySpaces ? t.accent : t.border)
              .bg(this.hideEmptySpaces ? t.selected : "#00000000")
              .text_size(11.5)
              .text_color(this.hideEmptySpaces ? t.foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopDrag)
              .on_click((_e, cx) => {
                this.hideEmptySpaces = !this.hideEmptySpaces;
                cx.notify();
              })
              .child(this.hideEmptySpaces ? "エージェント有のみ" : "全スペース")
          )
          .child(
            h_flex()
              .id("wt-refresh")
              .h(26)
              .px(8)
              .gap(4)
              .items_center()
              .rounded(6)
              .border(1)
              .border_color(t.border)
              .text_size(11.5)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopDrag)
              .on_click((_e, cx) => this.refresh(cx))
              .child(this.loading ? "…" : "↻")
              .when(Boolean(this.lastUpdated), (el) =>
                el.child(div().text_size(10.5).text_color(t.dim).child(this.lastUpdated))
              )
          )
          .child(
            h_flex()
              .id("wt-to-main")
              .h(28)
              .px(11)
              .gap(5)
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_size(12)
              .font_semibold()
              .text_color(t.solid_foreground)
              .cursor_pointer()
              .hover((s) => s.opacity(0.9))
              .on_mouse_down("left", stopDrag)
              .on_click(() => run("layout.switch", { name: "main-with-tiles" }))
              .child("標準レイアウトへ")
          )
          .when(Boolean(this.renderWindowButtons(t)), (el) =>
            el.child(this.renderWindowButtons(t))
          )
      );
  }

  renderAgentTile(t, agent, tabName) {
    const info = this.summaries[agent.address];
    const stColor = statusColor(t, agent.status);
    const stLabel = STATUS_LABEL[agent.status] ?? agent.status ?? "Idle";
    const progName = agent.program?.name ?? agent.app ?? "Agent";
    const displayTitle = info?.title || tabName || agent.address;
    const lastUser = info?.lastUser || "";
    const lastWork = info?.lastWork || "";
    const tools = info?.tools || [];

    const dot = div().size(7).rounded_full().bg(stColor).flex_none();
    const animatedDot =
      agent.status === "working"
        ? dot.loop("opacity", { from: 0.3, to: 1, period: 1000 })
        : agent.status === "blocked"
          ? dot.loop("opacity", { from: 0.4, to: 1, period: 700 })
          : dot;

    return v_flex()
      .id(`wt-agent-${agent.address}`)
      .w_full()
      .p(10)
      .gap(7)
      .rounded(9)
      .bg(t.background)
      .border(1)
      .border_color(agent.status === "blocked" ? stColor : t.border)
      .cursor_pointer()
      .hover((s) => s.border_color(t.accent).bg(t.raised))
      .on_click(() => this.jumpToAgent(agent.address))
      .child(
        // Agent tile header
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .when(Boolean(programIcon(agent.program, 14, t.foreground)), (el) =>
                el.child(programIcon(agent.program, 14, t.foreground))
              )
              .child(
                div()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .flex_none()
                  .child(progName)
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .child(displayTitle)
              )
          )
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .flex_none()
              .child(
                h_flex()
                  .h(20)
                  .px(7)
                  .gap(5)
                  .items_center()
                  .rounded(999)
                  .bg(t.surface)
                  .border(1)
                  .border_color(t.border)
                  .child(animatedDot)
                  .child(
                    div()
                      .text_size(10.5)
                      .font_semibold()
                      .text_color(stColor)
                      .child(stLabel)
                  )
              )
              .child(
                div()
                  .id(`wt-peek-${agent.address}`)
                  .h(20)
                  .px(6)
                  .flex()
                  .items_center()
                  .rounded(5)
                  .border(1)
                  .border_color(t.border)
                  .text_size(10.5)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stopDrag)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    run("terminal.peek", { terminal: agent.address });
                  })
                  .child("Peek")
              )
          )
      )
      .child(
        // Last user comment
        v_flex()
          .w_full()
          .pl(8)
          .py(2)
          .gap(2)
          .border_l(2)
          .border_color(t.accent)
          .child(
            div()
              .text_size(10.5)
              .font_semibold()
              .text_color(t.accent)
              .child("自分の最後のコメント")
          )
          .child(
            div()
              .w_full()
              .text_size(12)
              .text_color(lastUser ? t.foreground : t.dim)
              .child(
                lastUser ||
                  (this.loading
                    ? "ログを読み込み中…"
                    : "（最後のコメント未取得）")
              )
          )
      )
      .child(
        // Agent work summary
        v_flex()
          .w_full()
          .pl(8)
          .py(2)
          .gap(4)
          .border_l(2)
          .border_color(stColor)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(t.muted)
                  .child("エージェントの作業内容")
              )
              .when(Boolean(info?.source), (el) =>
                el.child(
                  div()
                    .text_size(10)
                    .text_color(t.dim)
                    .child(`[${info.source}]`)
                )
              )
          )
          .when(tools.length > 0, (el) =>
            el.child(
              h_flex()
                .flex_wrap()
                .gap(4)
                .children(
                  tools.map((tl, idx) =>
                    div()
                      .id(`wt-tl-${agent.address}-${idx}`)
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .bg(t.surface)
                      .border(1)
                      .border_color(t.border)
                      .text_size(10)
                      .text_color(t.muted)
                      .child(tl)
                  )
                )
            )
          )
          .child(
            div()
              .w_full()
              .text_size(11.5)
              .text_color(lastWork ? t.muted : t.dim)
              .child(
                lastWork ||
                  (this.loading
                    ? "作業内容を取得中…"
                    : "（作業ログなし・クリックしてターミナルを確認）")
              )
          )
      );
  }

  renderSpaceTile(t, sp, spAgents, tabById) {
    const machineLabel = sp.machine ?? "Local";
    const worstRank = spAgents.reduce(
      (max, a) => Math.max(max, STATUS_RANK[a.status] ?? 0),
      0
    );
    const hasBlocked = worstRank === 4;
    const folderLabel = shortFolder(sp.folder);
    const tabCount = sp.tabs?.length ?? 0;

    return v_flex()
      .id(`wt-space-${sp.id}`)
      .flex_1()
      .min_w(0)
      .p(12)
      .gap(10)
      .rounded(12)
      .bg(t.surface)
      .border(1)
      .border_color(hasBlocked ? (t.blocked ?? "#ef4444") : t.border)
      .child(
        // Space card header
        h_flex()
          .id(`wt-space-hdr-${sp.id}`)
          .w_full()
          .gap(8)
          .items_center()
          .justify_between()
          .pb(6)
          .border_b(1)
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.opacity(0.85))
          .on_click(() => this.jumpToSpace(sp.id))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(7)
              .items_center()
              .child(
                div()
                  .px(6)
                  .py(2)
                  .rounded(5)
                  .bg(sp.machine ? t.selected : t.raised)
                  .border(1)
                  .border_color(sp.machine ? t.accent : t.border)
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(sp.machine ? t.accent : t.muted)
                  .flex_none()
                  .child(machineLabel)
              )
              .child(
                div()
                  .text_size(13.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .truncate()
                  .child(sp.name || "Workspace")
              )
              .when(Boolean(sp.branch), (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.background)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .truncate()
                    .child(sp.branch)
                )
              )
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_none()
              .when(Boolean(folderLabel), (el) =>
                el.child(
                  div()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(folderLabel)
                )
              )
              .child(
                div()
                  .px(6)
                  .py(1)
                  .rounded(999)
                  .bg(t.background)
                  .border(1)
                  .border_color(t.border)
                  .text_size(10.5)
                  .text_color(t.muted)
                  .child(`${spAgents.length} agents`)
              )
          )
      )
      .child(
        spAgents.length > 0
          ? v_flex()
              .w_full()
              .gap(8)
              .children(
                spAgents.map((a) =>
                  this.renderAgentTile(t, a, tabById.get(a.tab)?.name ?? "")
                )
              )
          : div()
              .w_full()
              .py(14)
              .px(8)
              .rounded(8)
              .bg(t.background)
              .text_size(11.5)
              .text_color(t.dim)
              .child(`稼働中エージェントなし（タブ ${tabCount} 件・ヘッダークリックで開く）`)
      );
  }

  render(_cx) {
    const t = theme();
    const allSpaces = spaces();
    const allAgents = agents();
    const machineNames = machines()
      .map((m) => m.name)
      .filter(Boolean);

    // Build tab lookup & space -> agents mapping
    const tabById = new Map();
    for (const sp of allSpaces) {
      for (const tb of sp.tabs ?? []) {
        tabById.set(tb.id, tb);
      }
    }

    const agentsBySpace = new Map();
    for (const a of allAgents) {
      if (this.statusFilter !== "all" && a.status !== this.statusFilter) continue;
      if (!agentsBySpace.has(a.space)) agentsBySpace.set(a.space, []);
      agentsBySpace.get(a.space).push(a);
    }

    // Sort agents within each space by urgency
    const orderedAddresses = [];
    for (const list of agentsBySpace.values()) {
      list.sort(
        (a, b) =>
          (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0)
      );
    }

    // Filter spaces by machine & empty toggle
    let visibleSpaces = allSpaces.filter((sp) => {
      if (this.machineFilter === "local" && sp.machine != null) return false;
      if (
        this.machineFilter !== "all" &&
        this.machineFilter !== "local" &&
        sp.machine !== this.machineFilter
      ) {
        return false;
      }
      const spAgents = agentsBySpace.get(sp.id) ?? [];
      if (this.hideEmptySpaces && spAgents.length === 0) return false;
      if (this.statusFilter !== "all" && spAgents.length === 0) return false;
      return true;
    });

    // Put spaces with active/urgent agents first, preserving order within ties
    visibleSpaces.sort((a, b) => {
      const la = agentsBySpace.get(a.id) ?? [];
      const lb = agentsBySpace.get(b.id) ?? [];
      const ra = la.reduce((m, x) => Math.max(m, STATUS_RANK[x.status] ?? 0), 0);
      const rb = lb.reduce((m, x) => Math.max(m, STATUS_RANK[x.status] ?? 0), 0);
      if (rb !== ra) return rb - ra;
      return lb.length - la.length;
    });

    for (const sp of visibleSpaces) {
      for (const a of agentsBySpace.get(sp.id) ?? []) {
        orderedAddresses.push(a.address);
      }
    }
    if (!checking()) setAgentOrder(orderedAddresses);

    // Responsive grid columns based on logical width
    const zoom = settings()?.zoom || 1;
    const logicalW = this.winWidth / zoom;
    const cols = logicalW >= 1320 ? 3 : logicalW >= 820 ? 2 : 1;

    const rows = [];
    for (let i = 0; i < visibleSpaces.length; i += cols) {
      const chunk = visibleSpaces.slice(i, i + cols);
      const rowChildren = chunk.map((sp) =>
        this.renderSpaceTile(t, sp, agentsBySpace.get(sp.id) ?? [], tabById)
      );
      // Fill empty slots so cards keep uniform width
      while (rowChildren.length < cols) {
        rowChildren.push(div().flex_1().min_w(0));
      }
      rows.push(
        h_flex()
          .w_full()
          .gap(12)
          .items_start()
          .children(rowChildren)
      );
    }

    return v_flex()
      .id("workspace-tiles-root")
      .size_full()
      .bg(t.canvas)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.winWidth) > 20) {
          this.winWidth = size.width;
          cx.notify();
        }
      })
      .child(this.renderHeader(t, allAgents, machineNames))
      .child(
        div()
          .id("wt-scroll-area")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .w_full()
              .p(14)
              .gap(12)
              .when(rows.length > 0, (el) => el.children(rows))
              .when(rows.length === 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .py(48)
                    .items_center()
                    .gap(8)
                    .child(
                      div()
                        .text_size(14)
                        .font_semibold()
                        .text_color(t.muted)
                        .child("条件に一致するワークスペースがありません")
                    )
                    .child(
                      div()
                        .text_size(12)
                        .text_color(t.dim)
                        .child("フィルタを解除するか、標準レイアウトから新しいエージェントを起動してください。")
                    )
                )
              )
          )
      );
  }
}
