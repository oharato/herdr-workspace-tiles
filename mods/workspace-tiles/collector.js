// Multi-agent, multi-machine session summary collector for Workspace Tiles.
// Supports Claude Code, Codex, Antigravity (agy), OpenCode (SQLite v1 & v2),
// and falls back to `hc read <address>` for any other agent or terminal.
// Runs one Python call per machine (local or remote via `exec(..., { on: machine })`).

import { exec, hc } from "herdr";

const PY_SCRIPT = String.raw`
import sys, os, json, re, glob, sqlite3
from urllib.parse import unquote

def norm_path(p):
    if not p:
        return ""
    s = str(p).strip()
    if s.startswith("file:///"):
        s = unquote(s[8:])
        if not re.match(r"^[A-Za-z]:", s) and not s.startswith("/"):
            s = "/" + s
    elif s.startswith("file://"):
        s = unquote(s[7:])
    s = s.replace("\\", "/").rstrip("/")
    if re.match(r"^[A-Za-z]:/", s) or re.match(r"^[A-Za-z]:$", s):
        s = s.lower()
    return s

def clean_text(s, limit=260):
    if not s:
        return ""
    s = re.sub(r"\r\n?", "\n", str(s))
    s = re.sub(r"\x60\x60\x60[\s\S]*?\x60\x60\x60", "[code]", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    s = re.sub(r"[#*\x60>_]+", "", s)
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    out = " ".join(lines)
    out = re.sub(r"\s+", " ", out).strip()
    if len(out) > limit:
        out = out[:limit - 1] + "…"
    return out

def read_tail_lines(path, max_bytes=524288):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
                f.readline()
            data = f.read().decode("utf-8", errors="replace")
        return data.splitlines()
    except Exception:
        return []

# ---------------------------------------------------------------------------
# 1. Antigravity (~/.gemini/antigravity-cli)
# ---------------------------------------------------------------------------
def extract_ag_user_request(content):
    if not content:
        return ""
    m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", content)
    raw = m.group(1) if m else content
    raw = re.sub(r"<ADDITIONAL_METADATA>[\s\S]*?</ADDITIONAL_METADATA>", "", raw)
    return clean_text(raw, 200)

def parse_antigravity_transcript(conv_id, brain_dir):
    tf = os.path.join(brain_dir, conv_id, ".system_generated", "logs", "transcript.jsonl")
    if not os.path.isfile(tf):
        return None
    events = []
    for line in read_tail_lines(tf):
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except Exception:
            continue

    last_user_idx = -1
    last_user = ""
    for i, ev in enumerate(events):
        if ev.get("type") == "USER_INPUT":
            txt = extract_ag_user_request(ev.get("content", ""))
            if txt:
                last_user_idx = i
                last_user = txt

    if last_user_idx < 0 and not events:
        return None

    tools, tool_seen = [], set()
    last_reply, last_thinking = "", ""
    for ev in events[max(0, last_user_idx + 1):]:
        if ev.get("type") == "PLANNER_RESPONSE":
            c = ev.get("content")
            if isinstance(c, str) and c.strip():
                last_reply = clean_text(c, 280)
            th = ev.get("thinking")
            if isinstance(th, str) and th.strip():
                last_thinking = clean_text(th, 180)
            for tc in (ev.get("tool_calls") or []):
                if not isinstance(tc, dict):
                    continue
                name = tc.get("name") or ""
                if not name:
                    continue
                args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
                detail = ""
                for k in ("Path", "path", "toolSummary", "CommandLine", "query"):
                    if args.get(k):
                        v = str(args[k]).strip()
                        if k in ("Path", "path"):
                            v = os.path.basename(v.replace("\\", "/"))
                        detail = v[:32]
                        break
                label = f"{name}({detail})" if detail else name
                if label not in tool_seen:
                    tool_seen.add(label)
                    tools.append(label)

    work = last_reply or (f"Thinking: {last_thinking}" if last_thinking else "")
    if not work and tools:
        work = "Running: " + ", ".join(tools[-4:])
    return {"lastUser": last_user, "lastWork": work, "tools": tools[-5:], "source": "antigravity"}

def load_antigravity_index():
    base = os.path.expanduser("~/.gemini/antigravity-cli")
    db = os.path.join(base, "conversation_summaries.db")
    brain_dir = os.path.join(base, "brain")
    if not os.path.isfile(db):
        return {}, brain_dir
    by_dir = {}
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2.0)
        cur = conn.cursor()
        rows = cur.execute(
            "SELECT conversation_id, title, workspace_uris, last_modified_time "
            "FROM conversation_summaries "
            "WHERE COALESCE(parent_conversation_id, '') = '' "
            "ORDER BY last_modified_time DESC LIMIT 120"
        ).fetchall()
        conn.close()
        for cid, title, uris_raw, mtime in rows:
            try:
                uris = json.loads(uris_raw) if uris_raw else []
            except Exception:
                uris = []
            for u in uris:
                np = norm_path(u)
                if np:
                    by_dir.setdefault(np, []).append({"id": cid, "title": title or "", "updated": mtime or ""})
    except Exception:
        pass
    return by_dir, brain_dir

# ---------------------------------------------------------------------------
# 2. OpenCode (~/.local/share/opencode/opencode.db or %APPDATA%/opencode/opencode.db)
# ---------------------------------------------------------------------------
def find_opencode_db():
    cands = [
        os.path.expanduser("~/.local/share/opencode/opencode.db"),
        os.path.join(os.environ.get("XDG_DATA_HOME", ""), "opencode", "opencode.db") if os.environ.get("XDG_DATA_HOME") else "",
        os.path.join(os.environ.get("APPDATA", ""), "opencode", "opencode.db") if os.environ.get("APPDATA") else "",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "opencode", "opencode.db") if os.environ.get("LOCALAPPDATA") else "",
    ]
    for p in cands:
        if p and os.path.isfile(p):
            return p
    return None

def load_opencode_index():
    db = find_opencode_db()
    if not db:
        return {}, None
    by_dir = {}
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2.0)
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "session_v2" in tables:
            rows = cur.execute(
                "SELECT id, directory, title, time_updated FROM session_v2 "
                "WHERE COALESCE(parent_id, '') = '' AND time_archived IS NULL "
                "ORDER BY time_updated DESC LIMIT 120"
            ).fetchall()
            for sid, d, title, updated in rows:
                np = norm_path(d)
                if np:
                    by_dir.setdefault(np, []).append({"id": sid, "title": title or "", "updated": updated or 0, "schema": "v2"})
        elif "session" in tables:
            rows = cur.execute(
                "SELECT id, directory, title, time_updated FROM session "
                "ORDER BY time_updated DESC LIMIT 120"
            ).fetchall()
            for sid, d, title, updated in rows:
                np = norm_path(d)
                if np:
                    by_dir.setdefault(np, []).append({"id": sid, "title": title or "", "updated": updated or 0, "schema": "v1"})
        conn.close()
    except Exception:
        pass
    return by_dir, db

def parse_opencode_session(db, sid, schema):
    if not db or not os.path.isfile(db):
        return None
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2.0)
        cur = conn.cursor()
        last_user, last_work = "", ""
        tools, tool_seen = [], set()
        if schema == "v2":
            rows = cur.execute(
                "SELECT type, data FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 40",
                (sid,)
            ).fetchall()
            rows.reverse()
            last_u_idx = -1
            for i, (typ, raw) in enumerate(rows):
                if typ == "user":
                    try:
                        d = json.loads(raw)
                        txt = d.get("text") or (d.get("content") if isinstance(d.get("content"), str) else "")
                        if txt.strip():
                            last_u_idx = i
                            last_user = clean_text(txt, 200)
                    except Exception:
                        pass
            for typ, raw in rows[max(0, last_u_idx + 1):]:
                if typ != "assistant":
                    continue
                try:
                    d = json.loads(raw)
                    c = d.get("content")
                    if isinstance(c, str) and c.strip():
                        last_work = clean_text(c, 280)
                    elif isinstance(c, list):
                        for item in c:
                            if not isinstance(item, dict):
                                continue
                            it = item.get("type")
                            if it == "text" and item.get("text"):
                                last_work = clean_text(item["text"], 280)
                            elif it in ("tool", "tool_use", "tool-invocation", "tool_call"):
                                tn = item.get("tool") or item.get("name") or item.get("toolName") or ""
                                if tn and tn not in tool_seen:
                                    tool_seen.add(tn)
                                    tools.append(tn)
                except Exception:
                    pass
        else:
            msgs = cur.execute(
                "SELECT id, data FROM message WHERE session_id=? ORDER BY time_created DESC LIMIT 30",
                (sid,)
            ).fetchall()
            msgs.reverse()
            last_u_idx = -1
            msg_roles = []
            for i, (mid, raw) in enumerate(msgs):
                role = ""
                try:
                    role = json.loads(raw).get("role", "")
                except Exception:
                    pass
                msg_roles.append((mid, role))
                if role == "user":
                    parts = cur.execute("SELECT data FROM part WHERE message_id=? ORDER BY time_created ASC", (mid,)).fetchall()
                    texts = []
                    for (pr,) in parts:
                        try:
                            pd = json.loads(pr)
                            if pd.get("type") == "text" and pd.get("text"):
                                texts.append(pd["text"])
                        except Exception:
                            pass
                    if texts:
                        last_u_idx = i
                        last_user = clean_text(" ".join(texts), 200)
            for mid, role in msg_roles[max(0, last_u_idx + 1):]:
                if role != "assistant":
                    continue
                parts = cur.execute("SELECT data FROM part WHERE message_id=? ORDER BY time_created ASC", (mid,)).fetchall()
                for (pr,) in parts:
                    try:
                        pd = json.loads(pr)
                        pt = pd.get("type")
                        if pt == "text" and pd.get("text"):
                            last_work = clean_text(pd["text"], 280)
                        elif pt in ("tool", "tool_use", "tool-invocation"):
                            tn = pd.get("tool") or pd.get("name") or ""
                            if tn and tn not in tool_seen:
                                tool_seen.add(tn)
                                tools.append(tn)
                    except Exception:
                        pass
        conn.close()
        if not last_work and tools:
            last_work = "Tools: " + ", ".join(tools[-4:])
        return {"lastUser": last_user, "lastWork": last_work, "tools": tools[-5:], "source": "opencode"}
    except Exception:
        return None

# ---------------------------------------------------------------------------
# 3. Claude Code (~/.claude/projects/<encoded>/*.jsonl)
# ---------------------------------------------------------------------------
def claude_encode_cwd(cwd):
    # Claude Code encodes paths by replacing path separators and ':' with '-'
    return re.sub(r"[:/\\]", "-", cwd)

def parse_claude_session(dirs, used_files):
    base = os.path.expanduser("~/.claude/projects")
    if not os.path.isdir(base):
        return None
    cand_files = []
    for d in dirs:
        if not d:
            continue
        enc = claude_encode_cwd(d.rstrip("/\\"))
        for folder in (os.path.join(base, enc), os.path.join(base, enc.lstrip("-"))):
            if os.path.isdir(folder):
                for fp in glob.glob(os.path.join(folder, "*.jsonl")):
                    if fp not in used_files:
                        try:
                            cand_files.append((os.path.getmtime(fp), fp))
                        except Exception:
                            pass
    if not cand_files:
        return None
    cand_files.sort(reverse=True)
    fp = cand_files[0][1]
    used_files.add(fp)

    events = []
    for line in read_tail_lines(fp):
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except Exception:
            continue

    last_user_idx = -1
    last_user = ""
    for i, ev in enumerate(events):
        if ev.get("type") == "user" and not ev.get("isMeta"):
            msg = ev.get("message") or {}
            c = msg.get("content")
            txt = ""
            if isinstance(c, str):
                txt = c
            elif isinstance(c, list):
                txt = " ".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text")
            txt = clean_text(txt, 200)
            if txt:
                last_user_idx = i
                last_user = txt

    tools, tool_seen = [], set()
    last_work = ""
    for ev in events[max(0, last_user_idx + 1):]:
        if ev.get("type") == "assistant":
            msg = ev.get("message") or {}
            c = msg.get("content")
            if isinstance(c, str) and c.strip():
                last_work = clean_text(c, 280)
            elif isinstance(c, list):
                for b in c:
                    if not isinstance(b, dict):
                        continue
                    bt = b.get("type")
                    if bt == "text" and b.get("text"):
                        last_work = clean_text(b["text"], 280)
                    elif bt == "tool_use" and b.get("name"):
                        tn = b["name"]
                        inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                        fp_arg = inp.get("file_path") or inp.get("path") or ""
                        label = f"{tn}({os.path.basename(str(fp_arg))})" if fp_arg else tn
                        if label not in tool_seen:
                            tool_seen.add(label)
                            tools.append(label)

    if not last_user and not last_work and not tools:
        return None
    if not last_work and tools:
        last_work = "Tools: " + ", ".join(tools[-4:])
    return {"lastUser": last_user, "lastWork": last_work, "tools": tools[-5:], "source": "claude"}

# ---------------------------------------------------------------------------
# 4. Codex (~/.codex/sessions/YYYY/MM/DD/*.jsonl)
# ---------------------------------------------------------------------------
def load_codex_index():
    base = os.path.expanduser("~/.codex/sessions")
    if not os.path.isdir(base):
        return {}
    files = glob.glob(os.path.join(base, "**", "*.jsonl"), recursive=True)
    dated = []
    for fp in files:
        try:
            dated.append((os.path.getmtime(fp), fp))
        except Exception:
            pass
    dated.sort(reverse=True)
    by_dir = {}
    for _, fp in dated[:60]:
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                for _ in range(8):
                    line = f.readline()
                    if not line:
                        break
                    ev = json.loads(line)
                    p = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
                    cwd = p.get("cwd") or ""
                    if cwd:
                        np = norm_path(cwd)
                        by_dir.setdefault(np, []).append({"id": fp, "title": "", "updated": 0})
                        break
        except Exception:
            continue
    return by_dir

def parse_codex_session(fp):
    events = []
    for line in read_tail_lines(fp):
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except Exception:
            continue
    last_user_idx = -1
    last_user = ""
    for i, ev in enumerate(events):
        p = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
        role = p.get("role") or ev.get("role")
        if role == "user" or ev.get("type") == "user_message":
            c = p.get("content") or p.get("message") or ""
            txt = c if isinstance(c, str) else " ".join(b.get("text", "") for b in (c or []) if isinstance(b, dict))
            txt = clean_text(txt, 200)
            if txt:
                last_user_idx = i
                last_user = txt

    tools, tool_seen = [], set()
    last_work = ""
    for ev in events[max(0, last_user_idx + 1):]:
        p = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
        role = p.get("role") or ev.get("role")
        typ = p.get("type") or ev.get("type")
        if role == "assistant" or typ == "agent_message":
            c = p.get("content") or p.get("message") or ""
            txt = c if isinstance(c, str) else " ".join(b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("text"))
            if txt.strip():
                last_work = clean_text(txt, 280)
        elif typ in ("function_call", "tool_call") and p.get("name"):
            tn = p["name"]
            if tn not in tool_seen:
                tool_seen.add(tn)
                tools.append(tn)

    if not last_user and not last_work and not tools:
        return None
    if not last_work and tools:
        last_work = "Tools: " + ", ".join(tools[-4:])
    return {"lastUser": last_user, "lastWork": last_work, "tools": tools[-5:], "source": "codex"}

# ---------------------------------------------------------------------------
# Matcher & Dispatcher
# ---------------------------------------------------------------------------
def pick_match(index, dirs, used_ids):
    for d in dirs:
        np = norm_path(d)
        if not np:
            continue
        for c in (index.get(np) or []):
            if c["id"] not in used_ids:
                used_ids.add(c["id"])
                return c
    for d in dirs:
        np = norm_path(d)
        if not np:
            continue
        for k, cands in index.items():
            if (np.startswith(k + "/") or k.startswith(np + "/")) and len(k) > 5:
                for c in cands:
                    if c["id"] not in used_ids:
                        used_ids.add(c["id"])
                        return c
    return None

def main():
    payload = json.loads(sys.argv[1]) if len(sys.argv) > 1 else []
    ag_idx, brain_dir = load_antigravity_index()
    oc_idx, oc_db = load_opencode_index()
    cx_idx = load_codex_index()
    used_ag, used_oc, used_cl, used_cx = set(), set(), set(), set()
    out = {}

    for item in payload:
        addr = item.get("address", "")
        key = (item.get("programKey") or "").lower()
        dirs = [item.get("cwd") or "", item.get("spaceFolder") or ""]
        res = None

        order = []
        if "antigravity" in key or key == "agy":
            order = ["antigravity", "opencode", "claude", "codex"]
        elif "opencode" in key:
            order = ["opencode", "antigravity", "claude", "codex"]
        elif "claude" in key:
            order = ["claude", "codex", "antigravity", "opencode"]
        elif "codex" in key:
            order = ["codex", "claude", "antigravity", "opencode"]
        else:
            order = ["claude", "codex", "antigravity", "opencode"]

        for kind in order:
            if kind == "antigravity":
                m = pick_match(ag_idx, dirs, used_ag)
                if m:
                    res = parse_antigravity_transcript(m["id"], brain_dir)
                    if res:
                        res["title"] = m["title"]
            elif kind == "opencode":
                m = pick_match(oc_idx, dirs, used_oc)
                if m:
                    res = parse_opencode_session(oc_db, m["id"], m["schema"])
                    if res:
                        res["title"] = m["title"]
            elif kind == "claude":
                res = parse_claude_session(dirs, used_cl)
            elif kind == "codex":
                m = pick_match(cx_idx, dirs, used_cx)
                if m:
                    res = parse_codex_session(m["id"])
            if res:
                break

        if res:
            out[addr] = res

    print(json.dumps(out, ensure_ascii=False))

if __name__ == "__main__":
    main()
`;

function cleanTerminalTail(raw) {
  if (!raw) return "";
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^[─━═\-╭╰│┌└]+$/.test(l));
  const tail = lines.slice(-4).join(" / ");
  return tail.length > 220 ? tail.slice(0, 219) + "…" : tail;
}

export async function collectMachineSummaries(machine, items) {
  if (!items.length) return {};
  const payload = JSON.stringify(items);
  const cmds = machine ? ["python3", "python"] : ["python", "python3"];
  let parsed = {};

  for (const cmd of cmds) {
    try {
      const r = await exec(cmd, ["-c", PY_SCRIPT, payload], {
        on: machine,
        timeout: 12000,
      });
      if (r.code === 0 && r.stdout.trim()) {
        parsed = JSON.parse(r.stdout.trim());
        break;
      }
    } catch {
      // try next python binary
    }
  }

  // Fallback for any agent whose session log couldn't be matched: read last terminal lines via hc
  const missing = items.filter((it) => !parsed[it.address]);
  for (const it of missing.slice(0, 8)) {
    try {
      const r = await hc(["read", it.address, "--lines", "30"]);
      if (r.code === 0 && r.stdout.trim()) {
        const tail = cleanTerminalTail(r.stdout);
        if (tail) {
          parsed[it.address] = {
            lastUser: "",
            lastWork: tail,
            tools: [],
            source: "terminal",
          };
        }
      }
    } catch {
      // ignore fallback errors
    }
  }

  return parsed;
}
