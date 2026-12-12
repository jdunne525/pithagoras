#!/usr/bin/env node
/**
 * chats.mjs — list the portal's chats on a project, and read what one of them said.
 *
 * Everything comes from the portal's own records, read-only:
 *   <data>/portal.db        which chat is in which folder, its title, status, kind
 *   <data>/sessions/<id>/   pi's session file: the transcript itself
 * Nothing here writes to either, and nothing here reads another chat's tool output
 * unless --tools is given.
 *
 * Commands
 *   where                       say which data directory and database were found
 *   list    [--project X] [--limit N] [--all] [--json]
 *   read    <session-id|--last> [--project X] [--role text|user|assistant|all]
 *           [--tools] [--thinking] [--grep TEXT] [--regex] [--tail N] [--max N]
 *           [--budget N] [--full] [--json]
 *   search  <text> [--project X] [--sessions N] [--hits N] [--tools] [--regex] [--all]
 *
 * `--project` takes a folder path (either G:/work/git/x or /g/work/git/x), a project
 * name found under $WORKSPACES_DIR, `home` for the agent's own home, or is left out
 * for the current folder. A chat in a subfolder counts as its project's.
 *
 * `--data <dir>` or `--db <file>` point at a portal this does not find by itself.
 */

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const WIN = process.platform === "win32";
const EXIT_USAGE = 2;

const USAGE = [
  "usage:",
  "  chats.mjs where",
  "  chats.mjs list   [--project X] [--limit N] [--all] [--json]",
  "  chats.mjs read   <session-id|--last> [--project X] [--role text|user|assistant|all] [--tools] [--thinking] [--grep TEXT] [--regex] [--tail N] [--max N] [--budget N] [--full] [--json]",
  "  chats.mjs search <text> [--project X] [--sessions N] [--hits N] [--tools] [--regex] [--all] [--json]",
  "  chats.mjs help",
  "",
  "  --project X   a folder (G:/work/git/x or /g/work/git/x), a name under $WORKSPACES_DIR,",
  "                \"home\" for the agent's own chats, or left out for the current folder",
  "  --data <dir> | --db <file>   where the portal keeps its records, when this does not find them",
  "",
  "Read-only: the database is opened read-only and no chat's files are written.",
].join("\n");

// ---------------------------------------------------------------- arguments

const FLAGS = new Set(["tools", "thinking", "full", "all", "json", "regex", "last", "help"]);
const VALUE_FLAGS = new Set(["project", "limit", "tail", "max", "budget", "grep", "role", "data", "db", "sessions", "hits"]);

function parseArgs(argv) {
  const opts = {
    command: "help",
    positional: [],
    project: undefined,
    limit: 20,
    tail: 8,
    max: 4000,
    budget: 16000,
    grep: undefined,
    role: "text",
    sessions: 15,
    hits: 4,
    tools: false,
    thinking: false,
    full: false,
    all: false,
    json: false,
    regex: false,
    last: false,
    data: undefined,
    db: undefined,
  };
  let command = undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (FLAGS.has(name)) { opts[name] = true; continue; }
      if (!VALUE_FLAGS.has(name)) die(`unknown option --${name}`, EXIT_USAGE);
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined) die(`--${name} needs a value`, EXIT_USAGE);
      if (name === "role") {
        if (!["all", "user", "assistant", "text"].includes(value)) die(`--role is one of all, user, assistant, text — not "${value}"`, EXIT_USAGE);
        opts.roleSet = true;
      }
      if (name === "limit" || name === "tail" || name === "max" || name === "budget" || name === "sessions" || name === "hits") {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) die(`--${name} wants a number, got "${value}"`, EXIT_USAGE);
        opts[name] = n;
        continue;
      }
      opts[name] = value;
      continue;
    }
    if (arg.startsWith("-")) die(`unknown option ${arg}`, EXIT_USAGE);
    if (command === undefined) command = arg;
    else opts.positional.push(arg);
  }
  opts.command = command || "help";
  // --tools and --thinking are only useful if their items are let through: say so rather than show nothing.
  if (!opts.roleSet && (opts.tools || opts.thinking)) opts.role = "all";
  if (opts.full) { opts.tail = Infinity; opts.budget = Infinity; }
  return opts;
}

function die(message, code = 1, hint) {
  process.stderr.write(`chats: ${message}${hint ? `\n  ${hint}` : ""}\n`);
  process.exit(code);
}

// ---------------------------------------------------------------- paths

/** A path in the form the filesystem here understands, with forward slashes kept. */
function toNative(p) {
  let s = String(p).trim();
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = path.join(os.homedir(), s === "~" ? "" : s.slice(2));
  s = s.replace(/\\/g, "/");
  if (WIN) {
    const m = /^\/([a-z])\/(.*)$/i.exec(s);
    if (m) s = m[1].toLowerCase() + ":/" + m[2];
    const w = /^\/mnt\/([a-z])\/(.*)$/i.exec(s);
    if (w) s = w[1].toLowerCase() + ":/" + w[2];
  }
  return path.normalize(s).replace(/\\/g, "/").replace(/\/+$/, "");
}

/** The form two paths are compared in: slashes, and lowercase where the filesystem is. */
function keyOf(p) {
  const s = toNative(p);
  return WIN ? s.toLowerCase() : s;
}

/**
 * Where the portal's records could be, most specific first.
 *
 * Pointed at on purpose with --data/--db: only that place is tried, so a typo says
 * so instead of quietly reading some other portal's database.
 */
function dataDirCandidates(opts) {
  if (opts.db) return [path.dirname(toNative(opts.db))];
  if (opts.data) return [toNative(opts.data)];
  const out = [];
  if (process.env.DATA_DIR) out.push(toNative(process.env.DATA_DIR));
  // A portal session knows its own transcript file, <data>/sessions/<id>/<file>.jsonl,
  // so the data directory is a few parents above it — but the depth is not guaranteed
  // (a container's session folder is mounted as /sessions), so walk up and take the
  // first that holds a portal.db.
  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) {
    let dir = path.dirname(toNative(sessionFile));
    for (let i = 0; i < 4 && dir !== path.dirname(dir); i++) {
      out.push(dir);
      dir = path.dirname(dir);
    }
  }
  out.push(toNative(path.join(process.cwd(), "data")));
  return out;
}

function findDataDir(opts) {
  for (const dir of dataDirCandidates(opts)) {
    if (existsSync(path.join(dir, "portal.db"))) return dir;
  }
  return null;
}

function openDb(opts) {
  if (opts.db) {
    const given = toNative(opts.db);
    if (!existsSync(given)) die(`no database at ${given}`, 1, "--db names the file itself; --data names the folder holding portal.db.");
    return open(given, path.dirname(given));
  }
  const dir = findDataDir(opts);
  if (!dir) {
    const looked = dataDirCandidates(opts).slice(0, 5).join(", ");
    die(
      `no portal database found — looked for portal.db in: ${looked}`,
      1,
      "The portal's records are not reachable from here: a task run in its own container gets only its workspace and its own session folder mounted, and a sandbox that denies <data>/portal.db says so as a permission error. Pass --data <dir> or --db <file> if they are somewhere else; otherwise say what is blocked rather than looking for another copy.",
    );
  }
  return open(path.join(dir, "portal.db"), dir);
}

/** The database opened read-only, with the failure a sandbox leaves said as that. */
function open(file, dir) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (e) {
    if (/readonly|permission|EACCES/i.test(String(e.message))) {
      die(`cannot read ${file}: ${e.message}`, 1, "That is the sandbox holding the portal's database off. Its policy is Settings → Sandbox; a chat run without that rule cannot read another chat's records.");
    }
    die(`cannot open ${file}: ${e.message}`);
  }
  return { handle: db, file, dir, prepare: (sql) => db.prepare(sql) };
}

/** The folder the chats belong to, as a key: a path, a bare name, or "home". */
function projectKey(opts, dir) {
  const arg = opts.project ?? process.cwd();
  if (arg === "home" || arg === "agent-home") {
    const home = process.env.AGENT_HOME || (dir ? path.join(dir, "agent-home") : "agent-home");
    return keyOf(home);
  }
  const nat = toNative(arg);
  if (existsSync(nat)) {
    try { return keyOf(realpathSync(nat)); } catch { return keyOf(nat); }
  }
  const root = process.env.WORKSPACES_DIR || process.env.WORKSPACE_ROOT;
  if (root && existsSync(path.join(toNative(root), nat))) return keyOf(path.join(toNative(root), nat));
  // Not a folder that exists: matched as a name at the end of a workspace path.
  return keyOf(nat.replace(/^.*\/+/, ""));
}

function isBareName(key) {
  return !key.includes("/") && !/^[a-z]:(\/|$)/i.test(key);
}

/** Whether a chat's workspace sits in (or is) the project folder. */
function inProject(workspaceKey, project) {
  if (isBareName(project)) return workspaceKey === project || workspaceKey.endsWith("/" + project);
  return workspaceKey === project || workspaceKey.startsWith(project + "/");
}

// ---------------------------------------------------------------- sessions

function listSessions(db, opts, dir) {
  const rows = db
    .prepare("select id, title, workspace, kind, status, updated_at, pi_session_file from sessions")
    .all();
  const project = opts.all ? null : projectKey(opts, dir);
  const matched = project ? rows.filter((r) => inProject(keyOf(r.workspace ?? ""), project)) : rows;
  matched.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const shown = matched.slice(0, opts.limit === 0 ? matched.length : opts.limit);
  return { portal: rows.length, matched, shown, project };
}

/** How much each of these chats holds, from the event log. */
function counts(db, ids) {
  if (!ids.length) return new Map();
  const q = `select session_id as id, sum(type='portal_prompt') as prompts, sum(type='message_end') as msgs, count(*) as events
             from events where session_id in (${ids.map(() => "?").join(",")}) group by session_id`;
  const out = new Map();
  for (const r of db.prepare(q).all(...ids)) out.set(r.id, r);
  return out;
}

/** Where a chat's transcript is: the file the portal records, or the newest one in its folder. */
function transcriptFile(dir, row) {
  const recorded = row.pi_session_file ? toNative(row.pi_session_file) : null;
  if (recorded && existsSync(recorded)) return recorded;
  const folder = path.join(dir, "sessions", row.id);
  if (!existsSync(folder)) return null;
  const files = readdirSync(folder)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => ({ f, m: safeMtime(path.join(folder, f)) }))
    .sort((a, b) => b.m - a.m);
  return files.length ? path.join(folder, files[0].f) : null;
}

function safeMtime(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- transcript

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function toolSummary(block) {
  const args = block.arguments ?? block.args ?? {};
  let s;
  try { s = JSON.stringify(args); } catch { s = String(args); }
  if (s.length > 240) s = s.slice(0, 240) + "…";
  return `${block.name ?? "tool"} ${s}`;
}

/**
 * The messages of one chat, in order, as {kind, ts, text}. kind is user, assistant,
 * thinking, tool, tool-result, compaction. pi's file is what pi keeps: the same
 * conversation the page replays, including what a compaction left behind.
 */
async function itemsFromFile(file, opts) {
  const items = [];
  const rl = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const ts = entry.timestamp ?? "";
    if (entry.type === "compaction" && typeof entry.summary === "string") {
      items.push({ kind: "compaction", ts, text: entry.summary });
      continue;
    }
    if (entry.type !== "message") continue;
    const m = entry.message ?? {};
    if (m.role === "user") {
      const text = textOf(m.content);
      if (text) items.push({ kind: "user", ts, text });
    } else if (m.role === "assistant") {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const text = textOf(m.content);
      if (text) items.push({ kind: "assistant", ts, text });
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === "thinking" && opts.thinking && typeof b.thinking === "string" && b.thinking.trim()) {
          items.push({ kind: "thinking", ts, text: b.thinking.trim() });
        } else if ((b.type === "toolCall" || b.type === "tool_call") && opts.tools) {
          items.push({ kind: "tool", ts, text: toolSummary(b) });
        }
      }
    } else if (m.role === "toolResult" && opts.tools) {
      const text = textOf(m.content);
      if (text) items.push({ kind: "tool-result", ts, text });
    }
  }
  return items;
}

/** For a chat whose file is gone: what the portal's own event log still holds. */
function itemsFromEvents(db, id, opts) {
  const rows = db
    .prepare("select type, payload, created_at from events where session_id = ? and type in ('portal_prompt','message_end') order by seq")
    .all(id);
  const items = [];
  for (const r of rows) {
    let payload;
    try { payload = JSON.parse(r.payload); } catch { continue; }
    if (r.type === "portal_prompt") {
      const text = typeof payload.message === "string" ? payload.message
        : typeof payload.text === "string" ? payload.text
        : typeof payload.prompt === "string" ? payload.prompt : "";
      if (text.trim()) items.push({ kind: "user", ts: r.created_at, text: text.trim() });
      continue;
    }
    const m = payload.message ?? payload;
    if (m.role === "user") {
      const text = textOf(m.content);
      if (text) items.push({ kind: "user", ts: r.created_at, text });
    } else if (m.role === "assistant") {
      const text = textOf(m.content);
      if (text) items.push({ kind: "assistant", ts: r.created_at, text });
      const blocks = Array.isArray(m.content) ? m.content : [];
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === "thinking" && opts.thinking && typeof b.thinking === "string") items.push({ kind: "thinking", ts: r.created_at, text: b.thinking.trim() });
        else if ((b.type === "toolCall" || b.type === "tool_call") && opts.tools) items.push({ kind: "tool", ts: r.created_at, text: toolSummary(b) });
      }
    } else if (m.role === "toolResult" && opts.tools) {
      const text = textOf(m.content);
      if (text) items.push({ kind: "tool-result", ts: r.created_at, text });
    }
  }
  return items;
}

function roleAllows(kind, role) {
  if (role === "all") return true;
  if (role === "user") return kind === "user";
  if (role === "assistant") return kind === "assistant" || kind === "thinking";
  // "text": what was asked and what was answered, not the tool traffic.
  return kind === "user" || kind === "assistant" || kind === "compaction";
}

let reKey = null, reValue = null;

/** The search compiled once, and said plainly when it is not a regular expression. */
function regexOf(needle) {
  if (reKey !== needle) {
    try {
      reValue = new RegExp(needle, "i");
    } catch {
      die(`"${needle}" is not a regular expression`, EXIT_USAGE);
    }
    reKey = needle;
  }
  return reValue;
}

function matches(item, needle, useRegex) {
  if (!needle) return true;
  return useRegex ? regexOf(needle).test(item.text) : item.text.toLowerCase().includes(needle.toLowerCase());
}

// ---------------------------------------------------------------- commands

async function commandWhere(db) {
  process.stdout.write(
    [
      `database   ${db.file}`,
      `data dir   ${db.dir}`,
      `sessions   ${path.join(db.dir, "sessions")}`,
      `agent home ${process.env.AGENT_HOME || path.join(db.dir, "agent-home")}`,
      `workspace root ${process.env.WORKSPACES_DIR || process.env.WORKSPACE_ROOT || "(unset)"}`,
      `cwd        ${toNative(process.cwd())}`,
    ].join("\n") + "\n",
  );
}

async function commandList(db, opts) {
  const { portal, matched, shown, project } = listSessions(db, opts, db.dir);
  const c = counts(db, shown.map((r) => r.id));
  if (opts.json) {
    process.stdout.write(JSON.stringify({
      database: db.file,
      project: opts.all ? null : project,
      total: portal,
      matched: matched.length,
      shown: shown.map((r) => ({ ...r, ...c.get(r.id) })),
    }, null, 2) + "\n");
    return;
  }
  if (!shown.length) {
    process.stdout.write(`no chats on ${project ?? "(any project)"} — of ${portal} chats in this portal.\n`);
    process.stdout.write(`Try: chats.mjs list --all --limit 20, or chats.mjs list --project <path> (a folder that exists, a project name, or "home").\n`);
    return;
  }
  process.stdout.write(
    `Chats on ${opts.all ? "all projects" : project} — ${matched.length} of ${portal} in this portal, ${shown.length} shown (newest first)\n`,
  );
  for (const r of shown) {
    const n = c.get(r.id) ?? {};
    const title = (r.title ?? "").replace(/\s+/g, " ").slice(0, 70);
    process.stdout.write(
      `${r.id}  ${r.updated_at}  ${r.status.padEnd(9)} ${title}\n` +
      `    ${r.workspace ?? "?"}  [kind=${r.kind}, prompts=${n.prompts ?? 0}, messages=${n.msgs ?? 0}, events=${n.events ?? 0}]\n`,
    );
  }
  if (matched.length > shown.length) process.stdout.write(`\n${matched.length - shown.length} more; raise --limit or narrow with --project.\n`);
  process.stdout.write(`\nRead one: chats.mjs read <id>            (the last few messages)\n`);
  process.stdout.write(`           chats.mjs read <id> --grep \"phrase\"\n`);
  process.stdout.write(`           chats.mjs read --last             (the newest chat on this project)\n`);
}

function pickSession(db, opts, dir) {
  const { matched } = listSessions(db, opts, dir);
  if (opts.positional.length) {
    const want = opts.positional[0].trim().toLowerCase();
    const exact = matched.find((r) => r.id.toLowerCase() === want);
    const prefix = matched.filter((r) => r.id.toLowerCase().startsWith(want));
    const byTitle = matched.filter((r) => (r.title ?? "").toLowerCase().includes(want));
    if (exact) return exact;
    if (prefix.length === 1) return prefix[0];
    if (prefix.length > 1) die(`"${opts.positional[0]}" is the start of ${prefix.length} of these chats: ${prefix.map((r) => r.id).join(", ")}`);
    if (byTitle.length === 1) return byTitle[0];
    if (byTitle.length > 1) die(`"${opts.positional[0]}" is in the title of ${byTitle.length} chats here — list them and pick an id`, 1, "chats.mjs list --project <x>");
    const any = db.prepare("select id, title, workspace, kind, status, updated_at, pi_session_file from sessions where id = ?").all(opts.positional[0].trim());
    if (any.length) return any[0];
    die(`no chat "${opts.positional[0]}" on ${opts.project ?? "this project"}`, 1, "chats.mjs list --project <x> --limit 30");
  }
  if (opts.last || opts.limit === 1) {
    if (!matched.length) die(`no chats on ${opts.project ?? "this folder"}`, 1, "chats.mjs list --project <x>");
    return matched[0];
  }
  die("say which chat: an id from list, a prefix of one, a word of its title, or --last", EXIT_USAGE, "chats.mjs list --project <x>");
}

async function commandRead(db, opts) {
  const row = pickSession(db, opts, db.dir);
  const file = transcriptFile(db.dir, row);
  const items = file ? await itemsFromFile(file, opts) : itemsFromEvents(db, row.id, opts);
  const kept = items.filter((i) => roleAllows(i.kind, opts.role) && matches(i, opts.grep, opts.regex));
  const picked = opts.tail === Infinity ? kept : kept.slice(-opts.tail);

  if (opts.json) {
    process.stdout.write(JSON.stringify({
      id: row.id, title: row.title, workspace: row.workspace, kind: row.kind, status: row.status,
      updated_at: row.updated_at, source: file ?? "events", items_total: items.length, kept: kept.length,
      items: picked.map((i) => ({ kind: i.kind, ts: i.ts, text: i.text })),
    }, null, 2) + "\n");
    return;
  }

  process.stdout.write(
    `Chat ${row.id} — ${row.title ?? ""}\n` +
    `  folder ${row.workspace ?? "?"}\n  kind=${row.kind} status=${row.status} updated=${row.updated_at}\n` +
    `  source ${file ?? "portal event log (no session file on disk)"}\n` +
    `  ${items.length} items, ${kept.length} kept${opts.grep ? ` matching "${opts.grep}"` : ""}, ${picked.length} shown\n\n`,
  );

  let used = 0;
  let cut = false;
  for (const item of picked) {
    if (used >= opts.budget) { cut = true; break; }
    const label = item.kind === "compaction" ? "compaction summary" : item.kind;
    let text = item.text;
    if (text.length > opts.max) text = text.slice(0, opts.max) + `\n[… cut, ${item.text.length} chars — --max N or --full]`;
    if (used + text.length > opts.budget) {
      text = text.slice(0, Math.max(0, opts.budget - used)) + `\n[… cut at the ${opts.budget}-char budget — --grep, --tail N, --max N, --budget]`;
      cut = true;
    }
    used += text.length;
    process.stdout.write(`===== ${label} ${item.ts ?? ""}\n${text}\n\n`);
  }

  if (cut || picked.length < kept.length) {
    process.stdout.write(
      `[${kept.length - picked.length} kept messages not shown${cut ? " and some cut off" : ""}. ` +
      `Narrow it: --grep \"phrase\", --role user|assistant, --tail N, --budget N; --full shows everything and is large.]\n`,
    );
  }
}

async function commandSearch(db, opts) {
  const needle = opts.positional[0] ?? opts.grep;
  if (!needle) die("search wants a text to look for", EXIT_USAGE);
  const { matched } = listSessions(db, opts, db.dir);
  const targets = matched.slice(0, opts.sessions === 0 ? matched.length : opts.sessions);
  if (!targets.length) {
    process.stdout.write(`no chats to search${opts.all ? "" : ` on ${opts.project ?? "this folder"}`}.\n`);
    return;
  }
  const hits = [];
  for (const row of targets) {
    const file = transcriptFile(db.dir, row);
    const items = file ? await itemsFromFile(file, opts) : itemsFromEvents(db, row.id, opts);
    let found = 0;
    for (const item of items) {
      if (!roleAllows(item.kind, opts.role) || !matches(item, needle, opts.regex)) continue;
      const line = item.text.replace(/\s+/g, " ");
      const at = opts.regex ? (regexOf(needle).exec(line)?.index ?? 0) : line.toLowerCase().indexOf(needle.toLowerCase());
      const from = Math.max(0, at - 120);
      hits.push({
        id: row.id, title: (row.title ?? "").slice(0, 50), kind: item.kind, ts: item.ts,
        snippet: (from > 0 ? "…" : "") + line.slice(from, from + 320),
      });
      if (++found >= opts.hits) break;
    }
  }
  if (opts.json) { process.stdout.write(JSON.stringify({ searched: targets.length, hits }, null, 2) + "\n"); return; }
  process.stdout.write(`Searched ${targets.length} chat${targets.length === 1 ? "" : "s"}${opts.all ? " across every project" : ` on ${opts.project ?? "this folder"}`} for "${needle}" — ${hits.length} hit(s).\n\n`);
  for (const h of hits) process.stdout.write(`${h.id}  ${h.kind}  ${h.ts}\n  ${h.title}\n  ${h.snippet}\n\n`);
  if (hits.length) process.stdout.write(`Read one in full: chats.mjs read <id> --grep "${needle}"\n`);
  else process.stdout.write(`Nothing on these chats. Widen with --sessions N, --all, or --role all / --tools.\n`);
}

// ---------------------------------------------------------------- main

let DatabaseSync;

const opts = parseArgs(process.argv.slice(2));
if (opts.command === "help" || opts.command === "-h") {
  process.stdout.write(USAGE + "\n");
  process.exit(0);
}
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  die("this node has no node:sqlite (needs node 22 or newer). Read the chats in the portal's own app instead.", 1);
}

const db = openDb(opts);
try {
  if (opts.command === "where") await commandWhere(db);
  else if (opts.command === "list") await commandList(db, opts);
  else if (opts.command === "read") await commandRead(db, opts);
  else if (opts.command === "search") await commandSearch(db, opts);
  else die(`unknown command "${opts.command}"`, EXIT_USAGE, USAGE.split("\n")[1]);
} finally {
  db.handle.close();
}
