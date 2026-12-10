// 從各平台的本機紀錄找出 skill 使用事件
// 事件格式：{ platform, skill, ts, session, project }
// 只取 skill 名稱、時間、專案資料夾名，不保留任何對話內容。
import fs from 'node:fs';
import path from 'node:path';

// 動態載入 Node 22.5+ 內建的 node:sqlite；載入時暫時過濾 SQLite 的 ExperimentalWarning，避免干擾使用者輸出
let defaultDatabaseSync = null;
{
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...args) {
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type || warning?.name;
    const msg = typeof warning === 'string' ? warning : warning?.message || '';
    if (type === 'ExperimentalWarning' && /sqlite/i.test(msg)) return;
    return origEmitWarning.call(this, warning, ...args);
  };
  try {
    ({ DatabaseSync: defaultDatabaseSync } = await import('node:sqlite'));
  } catch {
    // Node 22.5 以下沒有內建 node:sqlite
  } finally {
    process.emitWarning = origEmitWarning;
  }
}

const ANTIGRAVITY_NODE_NOTE = 'Antigravity 需要 Node 22.5 以上才能讀取';

function* walkJsonl(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkJsonl(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

function* lines(file, mustInclude) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (!line || (mustInclude && !mustInclude.some((s) => line.includes(s)))) continue;
    try { yield JSON.parse(line); } catch { /* 寫到一半的行 */ }
  }
}

/** "anthropic-skills:dev-standard" → "dev-standard" */
export const normalizeSkill = (s) => String(s).trim().replace(/^\//, '').split(':').pop();

/** cwd 可能是一般路徑或 file:///D:/x%20y 這種網址，統一成路徑；專案名稱由 projects.mjs 判斷 */
export const cwdPath = (cwd) => {
  if (!cwd) return null;
  const s = String(cwd).replace(/^file:\/\/\/?/, '');
  try { return decodeURIComponent(s); } catch { return s; }
};

// Claude Code 內建的斜線指令，不是 skill
const BUILTIN_COMMANDS = new Set(('add-dir agents bug clear compact config context cost doctor exit export fast help hooks ide init '
  + 'login logout mcp memory model output-style permissions plugin pr-comments release-notes resume review rewind status '
  + 'terminal-setup theme upgrade usage vim').split(' '));

/**
 * 逐檔解析並快取：紀錄檔沒變（大小與修改時間相同）就直接用上次的結果。
 * 對話紀錄只會往後追加，所以「沒變」的檔案通常佔絕大多數。
 */
function eventsFromFiles(dir, parseFile, cache, scope) {
  const events = [];
  const seen = new Set();
  for (const file of walkJsonl(dir)) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const key = `${scope}\x1f${file}`;
    seen.add(key);
    const hit = cache?.files[key];
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
      events.push(...hit.events);
      continue;
    }
    const found = parseFile(file);
    if (cache) { cache.files[key] = { size: st.size, mtimeMs: st.mtimeMs, events: found }; cache.dirty = true; }
    events.push(...found);
  }
  // 已刪除的紀錄檔不再保留
  if (cache) for (const k of Object.keys(cache.files)) if (k.startsWith(`${scope}\x1f`) && !seen.has(k)) { delete cache.files[k]; cache.dirty = true; }
  return events;
}

// ---- Claude Code：~/.claude/projects/**/*.jsonl ----
function parseClaudeFile(file) {
  const events = [];
  for (const o of lines(file, ['"name":"Skill"', '<command-name>'])) {
    const base = { platform: 'claude-code', ts: o.timestamp, session: o.sessionId || path.basename(file, '.jsonl'), cwd: cwdPath(o.cwd) };
    const content = o.message?.content;
    if (o.type === 'assistant' && Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === 'tool_use' && c.name === 'Skill' && c.input?.skill) events.push({ ...base, skill: normalizeSkill(c.input.skill) });
      }
    } else if (o.type === 'user') {
      // 使用者直接打 /skill-name
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => c?.text || '').join('\n') : '';
      for (const m of text.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) {
        const skill = normalizeSkill(m[1]);
        if (!BUILTIN_COMMANDS.has(skill)) events.push({ ...base, skill });
      }
    }
  }
  return events;
}

export function claudeCodeEvents(dir, cache) {
  // 打 /x 之後通常緊接著一次 Skill 呼叫，同一對話 2 分鐘內的同名事件只算一次
  return dedupe(eventsFromFiles(dir, parseClaudeFile, cache, 'claude-code'), 2 * 60 * 1000);
}

// ---- Codex：~/.codex/sessions/**/rollout-*.jsonl ----
// Codex 沒有 Skill 工具，是用指令讀 skills/<name>/SKILL.md，所以從工具呼叫的參數找路徑
const CODEX_CALL = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const SKILL_PATH = /skills[\\/]+([a-z0-9][a-z0-9_-]*)[\\/]+SKILL\.md/gi;

function parseCodexFile(file) {
  const events = [];
  let cwd = null;
  const session = path.basename(file, '.jsonl');
  for (const o of lines(file, ['session_meta', 'turn_context', 'SKILL.md'])) {
    if (o.type === 'session_meta' || o.type === 'turn_context') { cwd = o.payload?.cwd ?? cwd; continue; }
    if (o.type !== 'response_item' || !CODEX_CALL.has(o.payload?.type)) continue;
    const args = JSON.stringify(o.payload);
    for (const m of args.matchAll(SKILL_PATH)) {
      events.push({ platform: 'codex', skill: m[1], ts: o.timestamp, session, cwd: cwdPath(cwd) });
    }
  }
  return events;
}

export function codexEvents(dir, cache) {
  return dedupe(eventsFromFiles(dir, parseCodexFile, cache, 'codex'), Infinity); // 同一個 session 讀幾次都算用了一次
}

// ---- Google Antigravity：~/.gemini/antigravity*/conversations/<id>.db ----
// 只從真正讀檔（step_type 132）與看檔（step_type 8）步驟判定 skill 使用，避免對話內容與改檔誤判
const ANTIGRAVITY_JSON_PATH_RE = /"(?:Path|AbsolutePath|FilePath|path)"\s*:\s*"([^"]+)"/g;
const ANTIGRAVITY_SKILL_END_RE = /skills[\\/]+([^\\/\s"\x00-\x1f]+)[\\/]+SKILL\.md$/;
const ANTIGRAVITY_VALID_SKILL_RE = /^[\w.:-]+$/;
const ANTIGRAVITY_CACHE_VER = 2;
// 從 step_payload 找本機絕對路徑：略過 http(s) 網址，支援 file:///、Windows 磁碟路徑與常見 POSIX 絕對路徑
const ANTIGRAVITY_PATH_RE = /https?:\/\/[^\s"'`<>|\x00-\x1f\ufffd]+|file:\/\/\/[^\s"'`<>|\x00-\x1f\ufffd,;)}\]，。、；：（）「」『』【】！？]+|[A-Za-z]:(?:\/(?!\/)|\\)[^\s"'`<>|\x00-\x1f\ufffd,;)}\]，。、；：（）「」『』【】！？]+|(?<![A-Za-z0-9_.:/-])\/(?:Users|home|workspace|workspaces|var|opt|srv|mnt|tmp|Volumes|root)\/[^\s"'`<>|\x00-\x1f\ufffd,;)}\]，。、；：（）「」『』【】！？]+/g;

function* walkDb(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkDb(p);
    else if (e.name.endsWith('.db') && e.name !== 'conversation_summaries.db') yield p;
  }
}

function uriToLocalPath(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^file:\/\//i.test(s)) return s.replace(/\\\\/g, '\\');
  let rest = s.replace(/^file:\/\//i, '');
  try { rest = decodeURIComponent(rest); } catch { /* 維持原字串 */ }
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) rest = rest.slice(1);
  return rest || null;
}

function firstWorkspacePath(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        const first = arr.find((x) => typeof x === 'string' && x.trim());
        return first ? uriToLocalPath(first) : null;
      }
    } catch { /* 非 JSON 陣列，改用分隔符切 */ }
  }
  const first = s.split(/[\r\n,;]+|\s+(?=file:\/\/)/i).map((x) => x.trim()).find(Boolean);
  return first ? uriToLocalPath(first) : null;
}

function extractFirstLocalPath(text) {
  for (const m of text.matchAll(ANTIGRAVITY_PATH_RE)) {
    const token = m[0];
    if (/^https?:\/\//i.test(token)) continue;
    const p = uriToLocalPath(token);
    if (!p || /[\\/]SKILL\.md$/i.test(p)) continue;
    return p;
  }
  return null;
}

function extractFirstStepPath(text) {
  for (const m of text.matchAll(ANTIGRAVITY_PATH_RE)) {
    const token = m[0];
    if (/^https?:\/\//i.test(token)) continue;
    return token;
  }
  return null;
}

function skillFromPath(raw) {
  if (!raw || /^https?:\/\//i.test(raw)) return null;
  const p = uriToLocalPath(raw);
  if (!p) return null;
  const m = p.match(ANTIGRAVITY_SKILL_END_RE);
  if (!m || !ANTIGRAVITY_VALID_SKILL_RE.test(m[1])) return null;
  const skill = normalizeSkill(m[1]);
  return skill && ANTIGRAVITY_VALID_SKILL_RE.test(skill) ? skill : null;
}

function extractAntigravitySkills(stepType, text) {
  const skills = [];
  if (stepType === 132) {
    // 讀檔工具：只看工具參數 JSON 裡的檔案路徑，略過同一步的網址與頁面文字
    for (const m of text.matchAll(ANTIGRAVITY_JSON_PATH_RE)) {
      const skill = skillFromPath(m[1]);
      if (skill) skills.push(skill);
    }
  } else if (stepType === 8) {
    // 看檔：第一個路徑才是打開的檔案，後面的檔案內容不看
    const skill = skillFromPath(extractFirstStepPath(text));
    if (skill) skills.push(skill);
  }
  return skills;
}

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, next: pos };
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

function skipField(buf, pos, wire) {
  if (wire === 0n) { const v = readVarint(buf, pos); return v ? v.next : -1; }
  if (wire === 1n) return pos + 8 <= buf.length ? pos + 8 : -1;
  if (wire === 2n) {
    const len = readVarint(buf, pos);
    if (!len) return -1;
    const n = Number(len.val);
    return Number.isSafeInteger(n) && len.next + n <= buf.length ? len.next + n : -1;
  }
  if (wire === 5n) return pos + 4 <= buf.length ? pos + 4 : -1;
  return -1;
}

// 解 metadata（protobuf）field 1（wire 2）的 Timestamp，取其中的 field 1（秒，varint）
function decodeStepTimestamp(raw) {
  if (!(raw instanceof Uint8Array) || !raw.length) return null;
  let pos = 0;
  while (pos < raw.length) {
    const tag = readVarint(raw, pos);
    if (!tag) return null;
    const field = tag.val >> 3n;
    const wire = tag.val & 7n;
    pos = tag.next;
    if (field === 1n && wire === 2n) {
      const len = readVarint(raw, pos);
      if (!len) return null;
      const n = Number(len.val);
      if (!Number.isSafeInteger(n) || len.next + n > raw.length) return null;
      const sub = raw.subarray(len.next, len.next + n);
      let sp = 0;
      while (sp < sub.length) {
        const st = readVarint(sub, sp);
        if (!st) return null;
        const sf = st.val >> 3n;
        const sw = st.val & 7n;
        sp = st.next;
        if (sf === 1n && sw === 0n) {
          const sec = readVarint(sub, sp);
          if (!sec) return null;
          const s = Number(sec.val);
          if (!Number.isFinite(s) || s <= 0) return null;
          const d = new Date(s * 1000);
          return Number.isNaN(d.getTime()) ? null : d.toISOString();
        }
        sp = skipField(sub, sp, sw);
        if (sp < 0) return null;
      }
      return null;
    }
    pos = skipField(raw, pos, wire);
    if (pos < 0) return null;
  }
  return null;
}

function payloadText(raw) {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  return '';
}

function loadAntigravitySummaries(convDir, DatabaseSync) {
  const map = new Map();
  const file = path.join(path.dirname(convDir), 'conversation_summaries.db');
  if (!fs.existsSync(file)) return map;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all();
    for (const r of rows) {
      if (r?.conversation_id == null) continue;
      const cwd = firstWorkspacePath(r.workspace_uris);
      if (cwd) map.set(String(r.conversation_id), cwd);
    }
  } catch {
    // 讀不到摘要庫就略過，之後改從 steps 找本機路徑
  } finally {
    try { db?.close(); } catch { /* 忽略關閉失敗 */ }
  }
  return map;
}

function parseAntigravityFile(file, session, summaryCwd, DatabaseSync) {
  let db;
  try {
    // 直接唯讀開啟原檔（不複製 .db，避免漏掉 WAL 裡的資料）
    db = new DatabaseSync(file, { readOnly: true });
    // 只讀 steps，不讀 executor_metadata（那是可用技能清單，不是實際使用）
    const rows = db.prepare('SELECT idx, step_type, metadata, step_payload FROM steps ORDER BY idx').all();
    let lastTs = null;
    let fallbackCwd = null;
    const hits = [];
    for (const row of rows) {
      const stepTs = decodeStepTimestamp(row.metadata);
      if (stepTs) lastTs = stepTs;
      const ts = stepTs || lastTs;
      const text = payloadText(row.step_payload);
      if (!text) continue;
      if (!summaryCwd && !fallbackCwd) fallbackCwd = extractFirstLocalPath(text);
      if (!ts) continue;
      const stepType = Number(row.step_type);
      for (const skill of extractAntigravitySkills(stepType, text)) {
        hits.push({ skill, ts });
      }
    }
    const cwd = summaryCwd || fallbackCwd || null;
    return hits.map(({ skill, ts }) => ({ platform: 'antigravity', skill, ts, session, cwd }));
  } catch {
    // 單檔開不了、損毀或缺少 steps 表就略過
    return [];
  } finally {
    try { db?.close(); } catch { /* 忽略關閉失敗 */ }
  }
}

export function antigravityEvents(dirs, cache, { DatabaseSync = defaultDatabaseSync, notes } = {}) {
  if (!DatabaseSync) {
    if (Array.isArray(notes)) notes.push(ANTIGRAVITY_NODE_NOTE);
    return [];
  }
  const list = Array.isArray(dirs) ? dirs : dirs ? [dirs] : [];
  const events = [];
  const seen = new Set();
  for (const dir of list) {
    if (!dir || !fs.existsSync(dir)) continue;
    const summaries = loadAntigravitySummaries(dir, DatabaseSync);
    for (const file of walkDb(dir)) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      const session = path.basename(file, '.db');
      const summaryCwd = summaries.get(session) ?? null;
      const key = `antigravity\x1f${file}`;
      seen.add(key);
      const hit = cache?.files[key];
      if (hit && hit.ver === ANTIGRAVITY_CACHE_VER && hit.size === st.size && hit.mtimeMs === st.mtimeMs && (hit.summaryCwd ?? null) === summaryCwd) {
        events.push(...hit.events);
        continue;
      }
      const found = parseAntigravityFile(file, session, summaryCwd, DatabaseSync);
      if (cache) { cache.files[key] = { ver: ANTIGRAVITY_CACHE_VER, size: st.size, mtimeMs: st.mtimeMs, summaryCwd, events: found }; cache.dirty = true; }
      events.push(...found);
    }
  }
  if (cache) for (const k of Object.keys(cache.files)) if (k.startsWith('antigravity\x1f') && !seen.has(k)) { delete cache.files[k]; cache.dirty = true; }
  // 跨資料夾去重：同一對話 id 出現在多個資料夾時，同技能仍只算一次
  return dedupe(events, Infinity);
}

// ---- 匯入檔（Grok Bot 或任何平台）：每行一筆 {"ts","skill","platform","session","project"|"cwd"} ----
export function importEvents({ file, platform }) {
  const events = [];
  if (!fs.existsSync(file)) return { events, missing: true };
  for (const o of lines(file)) {
    if (!o.skill || !o.ts || Number.isNaN(Date.parse(o.ts))) continue;
    events.push({ platform: o.platform || platform || 'import', skill: normalizeSkill(o.skill), ts: o.ts, session: o.session ?? null, project: o.project ?? null, cwd: cwdPath(o.cwd) });
  }
  return { events, missing: false };
}

function dedupe(events, windowMs) {
  events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const last = new Map();
  return events.filter((e) => {
    if (!e.ts || Number.isNaN(Date.parse(e.ts))) return false;
    const key = `${e.session}\x1f${e.skill}`;
    const prev = last.get(key);
    const t = Date.parse(e.ts);
    if (prev !== undefined && t - prev <= windowMs) return false;
    last.set(key, t);
    return true;
  });
}

const CACHE_VERSION = 1;

function loadCache(file) {
  if (!file) return null;
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c.version === CACHE_VERSION && c.files) return { ...c, dirty: false };
  } catch { /* 沒有或壞掉就重建 */ }
  return { version: CACHE_VERSION, files: {}, dirty: true };
}

function saveCache(file, cache) {
  if (!file || !cache?.dirty) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { dirty, ...data } = cache;
  fs.writeFileSync(file, JSON.stringify(data));
}

/** cacheFile：使用紀錄的快取（只存 skill 名稱、時間、工作資料夾），不給就每次全部重讀 */
export function collectUsage(usageCfg, { cacheFile, DatabaseSync = defaultDatabaseSync } = {}) {
  const notes = [];
  let events = [];
  const cache = loadCache(cacheFile);
  if (usageCfg.claudeCode?.enabled) {
    if (fs.existsSync(usageCfg.claudeCode.dir)) events = events.concat(claudeCodeEvents(usageCfg.claudeCode.dir, cache));
    else notes.push(`Claude Code 紀錄資料夾不存在：${usageCfg.claudeCode.dir}`);
  }
  if (usageCfg.codex?.enabled) {
    if (fs.existsSync(usageCfg.codex.dir)) events = events.concat(codexEvents(usageCfg.codex.dir, cache));
    else notes.push(`Codex 紀錄資料夾不存在：${usageCfg.codex.dir}`);
  }
  if (usageCfg.antigravity?.enabled) {
    const dirs = (usageCfg.antigravity.dirs || []).filter((d) => d && fs.existsSync(d));
    if (!DatabaseSync) notes.push(ANTIGRAVITY_NODE_NOTE);
    else if (dirs.length) events = events.concat(antigravityEvents(dirs, cache, { DatabaseSync }));
    else notes.push(`Antigravity 紀錄資料夾不存在：${(usageCfg.antigravity.dirs || []).join('、')}`);
  }
  saveCache(cacheFile, cache);
  for (const imp of usageCfg.imports || []) {
    const r = importEvents(imp);
    if (r.missing) notes.push(`${imp.platform} 的匯入檔還沒有資料（${path.basename(imp.file)}）`);
    events = events.concat(r.events);
  }
  return { events, notes };
}

const DAY = 86400000;

/** 依 skill 彙整：總數、近 30／90 天、最後使用、各平台、每週次數（近 26 週）、常用專案 */
export function summarizeUsage(events, now = Date.now()) {
  const weeks = 26;
  const by = new Map();
  for (const e of events) {
    const t = Date.parse(e.ts);
    let s = by.get(e.skill);
    if (!s) by.set(e.skill, (s = { total: 0, last30: 0, last90: 0, lastUsed: null, platforms: {}, weekly: Array(weeks).fill(0), projects: {} }));
    s.total++;
    if (now - t <= 30 * DAY) s.last30++;
    if (now - t <= 90 * DAY) s.last90++;
    if (!s.lastUsed || t > Date.parse(s.lastUsed)) s.lastUsed = new Date(t).toISOString();
    const p = (s.platforms[e.platform] ||= { count: 0, last: null });
    p.count++;
    if (!p.last || t > Date.parse(p.last)) p.last = new Date(t).toISOString();
    const w = Math.floor((now - t) / (7 * DAY));
    if (w >= 0 && w < weeks) s.weekly[weeks - 1 - w]++;
    if (e.project) s.projects[e.project] = (s.projects[e.project] || 0) + 1;
  }
  for (const s of by.values()) {
    s.projects = Object.entries(s.projects).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
  }
  return by;
}
