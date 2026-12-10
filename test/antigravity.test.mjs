import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { antigravityEvents, collectUsage } from '../src/usage.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Node 22.5 以下不支援 node:sqlite，相關測試會 skip
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'skill-hub-ag-'));

// 組裝最小 protobuf（varint 與 length-delimited）
function encodeVarint(n) {
  let v = BigInt(n);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function encodeLenDelim(fieldNum, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const tag = encodeVarint((BigInt(fieldNum) << 3n) | 2n);
  return Buffer.concat([tag, encodeVarint(buf.length), buf]);
}

function encodeVarintField(fieldNum, val) {
  const tag = encodeVarint((BigInt(fieldNum) << 3n) | 0n);
  return Buffer.concat([tag, encodeVarint(val)]);
}

// metadata 的 field 1（wire 2）是 Timestamp，裡面 field 1 是秒（varint）
function encodeTimestampMetadata(unixSec, extraPrefix = Buffer.alloc(0)) {
  const tsMsg = Buffer.concat([encodeVarintField(2, 123456), encodeVarintField(1, unixSec)]);
  return Buffer.concat([extraPrefix, encodeLenDelim(1, tsMsg)]);
}

function encodePayloadString(text) {
  return encodeLenDelim(1, Buffer.from(text, 'utf8'));
}

function encodePayloadFields(...texts) {
  return Buffer.concat(texts.map((t, i) => encodeLenDelim(i + 1, Buffer.from(t, 'utf8'))));
}

function createConversationDb(file, steps, executorRows = []) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER,
        step_type INTEGER,
        metadata BLOB,
        step_payload BLOB
      );
      CREATE TABLE executor_metadata (
        id INTEGER,
        payload BLOB
      );
    `);
    const insStep = db.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)');
    for (const s of steps) insStep.run(s.idx, s.stepType ?? 8, s.metadata ?? null, s.payload ?? null);
    const insExec = db.prepare('INSERT INTO executor_metadata (id, payload) VALUES (?, ?)');
    for (const [i, p] of executorRows.entries()) insExec.run(i, p);
  } finally {
    db.close();
  }
}

function createSummaryDb(file, rows) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT,
        workspace_uris TEXT
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)');
    for (const r of rows) ins.run(r.id, r.uris);
  } finally {
    db.close();
  }
}

test('Antigravity：抓技能與時間、前一步時間備援與略過無時間步驟', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    const t2 = 1761003600;
    createConversationDb(path.join(convDir, 'conv-1.db'), [
      // 沒有任何時間 → 略過
      { idx: 0, stepType: 8, metadata: null, payload: encodePayloadString('C:/Users/u/dev/skills/no-time-skill/SKILL.md') },
      // 正常時間（前面帶其他欄位測試跳過邏輯）與 step_type 8 一般正斜線路徑
      { idx: 1, stepType: 8, metadata: encodeTimestampMetadata(t1, encodeVarintField(3, 99)), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md') },
      // metadata 無法解碼 → 沿用前一步時間，並測試 file:/// 與 plugin: 前綴正規化
      { idx: 2, stepType: 8, metadata: Buffer.from([0xff, 0xff]), payload: encodePayloadString('file:///C:/Users/u/dev/skills/plugin:second-skill/SKILL.md') },
      // step_type 132 JSON 雙反斜線路徑與新時間
      { idx: 3, stepType: 132, metadata: encodeTimestampMetadata(t2), payload: encodePayloadString('{"Path":"C:\\\\Users\\\\u\\\\dev\\\\skills\\\\win-skill\\\\SKILL.md"}') },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(
      ev.map(({ platform, skill, ts, session }) => ({ platform, skill, ts, session })),
      [
        { platform: 'antigravity', skill: 'demo-skill', ts: new Date(t1 * 1000).toISOString(), session: 'conv-1' },
        { platform: 'antigravity', skill: 'second-skill', ts: new Date(t1 * 1000).toISOString(), session: 'conv-1' },
        { platform: 'antigravity', skill: 'win-skill', ts: new Date(t2 * 1000).toISOString(), session: 'conv-1' },
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：同對話同技能只算一次，不同對話分開算', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    const t2 = 1761000600;
    const t3 = 1761001200;
    createConversationDb(path.join(convDir, 'conv-a.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md') },
      { idx: 1, stepType: 132, metadata: encodeTimestampMetadata(t2), payload: encodePayloadString('{"Path":"C:\\\\Users\\\\u\\\\dev\\\\skills\\\\demo-skill\\\\SKILL.md"}') },
    ]);
    createConversationDb(path.join(convDir, 'conv-b.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t3), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md') },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.equal(ev.length, 2);
    assert.deepEqual(ev.map((e) => [e.session, e.skill, e.ts]), [
      ['conv-a', 'demo-skill', new Date(t1 * 1000).toISOString()],
      ['conv-b', 'demo-skill', new Date(t3 * 1000).toISOString()],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：executor_metadata 的可用技能清單不算使用', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(
      path.join(convDir, 'conv-meta.db'),
      [{ idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('C:/Users/u/dev/skills/used-skill/SKILL.md') }],
      [encodePayloadString('C:/Users/u/dev/skills/listed-only/SKILL.md')],
    );

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(ev.map((e) => e.skill), ['used-skill']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：step_type 14、15、5 內容提到 SKILL.md 不算使用', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(path.join(convDir, 'conv-ignore.db'), [
      // step_type 14：使用者訊息
      { idx: 0, stepType: 14, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('請看 C:/Users/u/dev/skills/user-example/SKILL.md 與 {"Path":"C:\\\\Users\\\\u\\\\dev\\\\skills\\\\user-json\\\\SKILL.md"}') },
      // step_type 15：AI 回覆
      { idx: 1, stepType: 15, metadata: encodeTimestampMetadata(t1 + 10), payload: encodePayloadString('範例路徑 file:///C:/Users/u/dev/skills/ai-reply/SKILL.md') },
      // step_type 5：改檔／寫檔
      { idx: 2, stepType: 5, metadata: encodeTimestampMetadata(t1 + 20), payload: encodePayloadString('C:/Users/u/dev/skills/edited-skill/SKILL.md') },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(ev, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：step_type 8 只看第一個路徑，後面的檔案內容不算', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(path.join(convDir, 'conv-view.db'), [
      // 第一個路徑是 src/usage.mjs，檔案內容提到 skills/x/SKILL.md → 不算
      {
        idx: 0,
        stepType: 8,
        metadata: encodeTimestampMetadata(t1),
        payload: encodePayloadFields('C:/Users/u/dev/proj/src/usage.mjs', 'const sample = "C:/Users/u/dev/skills/x/SKILL.md";'),
      },
      // 第一個路徑是 SKILL.md → 算，但後面內容提到的其他 SKILL.md 不算
      {
        idx: 1,
        stepType: 8,
        metadata: encodeTimestampMetadata(t1 + 10),
        payload: encodePayloadFields('file:///C:/Users/u/dev/skills/real-view/SKILL.md', '另見 C:/Users/u/dev/skills/mentioned-only/SKILL.md'),
      },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(ev.map((e) => e.skill), ['real-view']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：step_type 132 只看工具參數 Path 結尾，略過網址與頁面文字', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(path.join(convDir, 'conv-tool.db'), [
      // Path 是別的檔，網址與頁面文字提到 SKILL.md → 不算
      {
        idx: 0,
        stepType: 132,
        metadata: encodeTimestampMetadata(t1),
        payload: encodePayloadFields(
          '{"Path":"C:\\\\Users\\\\u\\\\dev\\\\proj\\\\README.md"}',
          '參考 https://example.com/skills/web-skill/SKILL.md 與 C:/Users/u/dev/skills/page-skill/SKILL.md',
        ),
      },
      // Path 結尾是 SKILL.md → 算
      {
        idx: 1,
        stepType: 132,
        metadata: encodeTimestampMetadata(t1 + 10),
        payload: encodePayloadString('{"Path":"C:\\\\Users\\\\u\\\\.gemini\\\\config\\\\plugins\\\\p\\\\skills\\\\gmail\\\\SKILL.md"}'),
      },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(ev.map((e) => e.skill), ['gmail']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：不合法的技能名稱（如 <name>）不算使用', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(path.join(convDir, 'conv-invalid.db'), [
      { idx: 0, stepType: 132, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('{"Path":"C:\\\\Users\\\\u\\\\dev\\\\skills\\\\<name>\\\\SKILL.md"}') },
      { idx: 1, stepType: 132, metadata: encodeTimestampMetadata(t1 + 10), payload: encodePayloadString('{"path":"C:/Users/u/dev/skills/\\\\u003cname\\\\u003e/SKILL.md"}') },
      { idx: 2, stepType: 8, metadata: encodeTimestampMetadata(t1 + 20), payload: encodePayloadString('file:///C:/Users/u/dev/skills/%3Cname%3E/SKILL.md') },
    ]);

    const ev = antigravityEvents([convDir]);
    assert.deepEqual(ev, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：同一對話 id 放在兩個資料夾時跨資料夾去重只算一次', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const dirA = path.join(root, 'antigravity', 'conversations');
    const dirB = path.join(root, 'antigravity-ide', 'conversations');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const t1 = 1761000000;
    const steps = [
      { idx: 0, stepType: 132, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('{"Path":"C:\\\\Users\\\\u\\\\dev\\\\skills\\\\demo-skill\\\\SKILL.md"}') },
    ];
    createConversationDb(path.join(dirA, 'shared-conv.db'), steps);
    createConversationDb(path.join(dirB, 'shared-conv.db'), steps);

    const ev = antigravityEvents([dirA, dirB]);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].session, 'shared-conv');
    assert.equal(ev[0].skill, 'demo-skill');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：workspace_uris 有值（多值取第一個）、空值退回 steps 本機路徑、都沒有時 cwd 為 null', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;

    createSummaryDb(path.join(root, 'conversation_summaries.db'), [
      { id: 'conv-uri', uris: 'file:///C:/Users/u/work/first-app,file:///C:/Users/u/work/second-app' },
      { id: 'conv-empty', uris: '' },
      { id: 'conv-none', uris: '' },
    ]);

    createConversationDb(path.join(convDir, 'conv-uri.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadFields('C:/Users/u/dev/skills/demo-skill/SKILL.md', 'C:/Users/u/work/ignored-app/a.js') },
    ]);
    createConversationDb(path.join(convDir, 'conv-empty.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md') },
      { idx: 1, stepType: 5, metadata: encodeTimestampMetadata(t1 + 10), payload: encodePayloadString('編輯 C:/Users/u/work/fallback-app/src/index.mjs') },
    ]);
    createConversationDb(path.join(convDir, 'conv-none.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md，沒有其他路徑') },
    ]);

    const ev = antigravityEvents([convDir]);
    const bySession = Object.fromEntries(ev.map((e) => [e.session, e.cwd]));
    assert.equal(bySession['conv-uri'], 'C:/Users/u/work/first-app');
    assert.equal(bySession['conv-empty'], 'C:/Users/u/work/fallback-app/src/index.mjs');
    assert.equal(bySession['conv-none'], null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：損毀的單檔會略過，且沿用快取', { skip: !DatabaseSync }, () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const t1 = 1761000000;
    createConversationDb(path.join(convDir, 'good.db'), [
      { idx: 0, stepType: 8, metadata: encodeTimestampMetadata(t1), payload: encodePayloadString('C:/Users/u/dev/skills/demo-skill/SKILL.md') },
    ]);
    fs.writeFileSync(path.join(convDir, 'broken.db'), 'not a sqlite file');

    const cache = { version: 1, files: {}, dirty: false };
    const first = antigravityEvents([convDir], cache);
    assert.equal(first.length, 1);
    assert.equal(cache.dirty, true);

    cache.dirty = false;
    const second = antigravityEvents([convDir], cache);
    assert.deepEqual(second, first);
    assert.equal(cache.dirty, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity：不支援 node:sqlite 時不丟錯並加上提醒', () => {
  const root = tmp();
  try {
    const convDir = path.join(root, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });

    const directNotes = [];
    const ev = antigravityEvents([convDir], null, { DatabaseSync: null, notes: directNotes });
    assert.deepEqual(ev, []);
    assert.ok(directNotes.includes('Antigravity 需要 Node 22.5 以上才能讀取'));

    const res = collectUsage(
      { antigravity: { enabled: true, dirs: [convDir] } },
      { DatabaseSync: null },
    );
    assert.deepEqual(res.events, []);
    assert.ok(res.notes.includes('Antigravity 需要 Node 22.5 以上才能讀取'));

    const missing = collectUsage({ antigravity: { enabled: true, dirs: [path.join(root, 'missing')] } });
    assert.deepEqual(missing.events, []);
    assert.ok(missing.notes.some((n) => n.includes('Antigravity 紀錄資料夾不存在')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
