import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NekoMemoryStore, tokenize } from '../lib/memory-store.mjs';
import { stripPathBoilerplate, loadDictionary, clearDictionaryCache } from '../lib/dictionary.mjs';
import { readEpisodicContext } from '../lib/episodic.mjs';
import { runPreToolGuard } from '../hooks/pre-tool-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'neko-phase2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('stripPathBoilerplate removes OS home and boilerplate dirs while preserving repo, basename, URLs, and slash commands', () => {
  const unixCleaned = stripPathBoilerplate('检查 /home/takina/project/gtnhwithai/AGENTS.md 和 /bb 命令');
  assert.ok(!unixCleaned.includes('takina'), `Should strip OS username from path: ${unixCleaned}`);
  assert.ok(!unixCleaned.includes('project'), `Should strip boilerplate dir: ${unixCleaned}`);
  assert.ok(unixCleaned.includes('gtnhwithai'));
  assert.ok(unixCleaned.includes('AGENTS.md'));
  assert.ok(unixCleaned.includes('/bb'));

  const winCleaned = stripPathBoilerplate('截图在 C:\\Users\\10102\\Desktop\\123.jpg 目录下');
  assert.ok(!winCleaned.includes('10102'));
  assert.ok(!winCleaned.includes('Desktop'));
  assert.ok(winCleaned.includes('123.jpg'));

  const urlText = '仓库 https://github.com/tonyfvc2/neko-memory 非常简洁';
  assert.ok(stripPathBoilerplate(urlText).includes('https://github.com/tonyfvc2/neko-memory'));

  // Two unrelated memories sharing /home/takina/project/ should NOT share path-noise tokens
  const toksA = tokenize('配置在 /home/takina/project/alpha/foo.json');
  const toksB = tokenize('记录在 /home/takina/project/beta/bar.yaml');
  assert.ok(!toksA.includes('home') && !toksA.includes('takina') && !toksA.includes('project'));
  assert.ok(!toksB.includes('home') && !toksB.includes('takina') && !toksB.includes('project'));
  assert.ok(toksA.includes('alpha') && toksA.includes('foo.json'));
  assert.ok(toksB.includes('beta') && toksB.includes('bar.yaml'));
});

test('query-side synonym expansion matches cross-phrasing without re-indexing and respects boundaries', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'memory.db');
    const extraDictPath = path.join(dir, 'dict-extra.json');
    fs.writeFileSync(extraDictPath, JSON.stringify({
      compounds: ['高十六烷值柴油', '私人维度'],
      synonyms: [
        ['高16', '高十六烷值柴油', 'cbd', 'nitrofuel'],
        ['热修改', '热回滚', '/bb', 'gsab']
      ]
    }), 'utf8');

    const store = new NekoMemoryStore(dbPath);
    try {
      // Seed memories WITHOUT loading extraDict during write (simulates pre-existing DB rows)
      const mRollback = store.remember({
        content: '修改在线玩家已认领区块必须优先用 gtnhsa /bb 快照做热回滚，禁止在线停服',
        category: 'pitfall',
        tags: 'gtnhsa,bb,热回滚'
      });
      const mCbd = store.remember({
        content: 'GTNH 2.9.2 纯 HV 高十六烷值柴油 (CBD / NitroFuel) 产线规划图已完成',
        category: 'project',
        tags: 'gtnh,cbd,柴油'
      });
      const mHobby = store.remember({
        content: 'My favorite weekend hobby is building model trains',
        category: 'fact',
        tags: 'hobby'
      });

      clearDictionaryCache();
      const dict = loadDictionary({ extraDictPath });

      // 1. Default + extra merged synonym: "热修改" recalls "热回滚 / /bb"
      const hitsHot = store.recall({ query: '怎么热修改在线区块', dict, min_score: 0.08 });
      assert.ok(hitsHot.some((h) => h.id === mRollback.memory.id), 'Expected synonym hit on 热回滚');
      const hotItem = hitsHot.find((h) => h.id === mRollback.memory.id);
      assert.ok(hotItem.matched_terms.some((t) => t.includes('≈')), `Expected synonym marker in ${hotItem.matched_terms}`);

      // 2. Mixed CJK+digit term "高16" recalls "高十六烷值柴油 (CBD)"
      const hitsCbd = store.recall({ query: '帮我看一下高16产线设计', dict, min_score: 0.08 });
      assert.ok(hitsCbd.length >= 1 && hitsCbd[0].id === mCbd.memory.id, 'Expected 高16 to recall CBD line');

      // 3. Digit boundary check: "高160" MUST NOT falsely trigger "高16" synonym group
      const hits160 = store.recall({ query: '大楼高160米', dict, min_score: 0.08 });
      assert.ok(!hits160.some((h) => h.id === mCbd.memory.id), '高160 must not match 高16');

      // 4. ASCII boundary check: "hobby" MUST NOT falsely trigger "/bb" or "bb"
      const hitsHobby = store.recall({ query: 'weekend hobby', dict, min_score: 0.08 });
      assert.equal(hitsHobby[0].id, mHobby.memory.id);
      assert.ok(!hitsHobby.some((h) => h.id === mRollback.memory.id));

      // 5. Hot-reload check: add a new synonym to dict-extra.json & bump mtime
      fs.writeFileSync(extraDictPath, JSON.stringify({
        synonyms: [['模型火车', 'model trains']]
      }), 'utf8');
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(extraDictPath, future, future);

      const reloadedDict = loadDictionary({ extraDictPath });
      const hitsTrain = store.recall({ query: '模型火车', dict: reloadedDict, min_score: 0.08 });
      assert.ok(hitsTrain.some((h) => h.id === mHobby.memory.id), 'Expected hot-reloaded synonym to match immediately');
    } finally {
      store.db.close();
    }
  } finally {
    clearDictionaryCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy v1.1.0 database migrates cleanly and preserves episodic anchors across JSON export/import', () => {
  const dir = makeTempDir();
  try {
    const legacyDbPath = path.join(dir, 'legacy.db');
    // Create a minimal v1.1.0 table WITHOUT source_* columns
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        tags TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT '',
        importance INTEGER NOT NULL DEFAULT 3,
        emotion TEXT NOT NULL DEFAULT 'neutral',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_recalled_at INTEGER NOT NULL,
        recall_count INTEGER NOT NULL DEFAULT 0,
        half_life_days REAL NOT NULL DEFAULT 30,
        archived INTEGER NOT NULL DEFAULT 0,
        tokens_index TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO memories (content, category, created_at, updated_at, last_recalled_at)
      VALUES ('旧版 v1.1.0 已有记忆', 'fact', 1700000000000, 1700000000000, 1700000000000);
    `);
    rawDb.close();

    // Opening with updated NekoMemoryStore auto-migrates without touching legacy row
    const store = new NekoMemoryStore(legacyDbPath);
    const dst = new NekoMemoryStore(path.join(dir, 'dst.db'));
    try {
      const legacyRow = store.getById(1);
      assert.equal(legacyRow.content, '旧版 v1.1.0 已有记忆');
      assert.equal(legacyRow.source_conversation_id, '');
      assert.equal(legacyRow.source_step_idx, -1);

      const anchored = store.remember({
        content: '带情景锚点的新记忆条目',
        category: 'decision',
        source_conversation_id: 'conv-abc-123456',
        source_transcript_path: '/tmp/fake/transcript.jsonl',
        source_step_idx: 42
      });
      assert.equal(anchored.memory.source_conversation_id, 'conv-abc-123456');
      assert.equal(anchored.memory.source_step_idx, 42);

      // Export & import JSON preserves episodic anchor columns
      const exp = store.exportMemories({ format: 'json', include_archived: true });
      const imp = dst.importMemories({ content: exp.content, filename: exp.filename, duplicate_strategy: 'skip' });
      assert.equal(imp.created, 2);
      const importedAnchored = dst.list({ search: '带情景锚点' })[0];
      assert.equal(importedAnchored.source_conversation_id, 'conv-abc-123456');
      assert.equal(importedAnchored.source_transcript_path, '/tmp/fake/transcript.jsonl');
      assert.equal(importedAnchored.source_step_idx, 42);
    } finally {
      store.db.close();
      dst.db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PreToolUse hook auto-attaches episodic anchor via overwrite and readEpisodicContext replays Antigravity transcript safely', () => {
  const dir = makeTempDir();
  try {
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const lines = [
      { step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>\n早期无关对话\n</USER_REQUEST>' },
      { step_index: 11, type: 'PLANNER_RESPONSE', content: '早期无关回复' },
      { step_index: 40, type: 'USER_INPUT', content: '<USER_REQUEST>\n请帮我把 Phase 2 词典和情景锚点做完\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>' },
      { step_index: 41, type: 'GENERIC', content: 'raw noisy tool output that should be skipped' },
      { step_index: 42, type: 'PLANNER_RESPONSE', content: '好的，已经实现 dict-custom 同义词扩展与 episodic 锚点。' }
    ];
    fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    // 1. PreToolUse lazy wrapper attaches anchor via overwrite
    const guardRes = runPreToolGuard({
      conversationId: '0bc39455-test-conv',
      transcriptPath,
      stepIdx: 42,
      toolCall: {
        id: 't-anchor',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'neko-memory_neko-memory',
          ToolName: 'neko_memory_remember',
          Arguments: { content: 'Phase 2 完成词典与情景锚点', category: 'decision' }
        }
      }
    });
    assert.equal(guardRes.output.decision, 'allow');
    assert.equal(guardRes.output.overwrite.Arguments.source_conversation_id, '0bc39455-test-conv');
    assert.equal(guardRes.output.overwrite.Arguments.source_transcript_path, transcriptPath);
    assert.equal(guardRes.output.overwrite.Arguments.source_step_idx, 42);

    // 2. readEpisodicContext reads window around step 42 and skips GENERIC / metadata noise
    const ctx = readEpisodicContext({
      id: 9,
      source_conversation_id: '0bc39455-test-conv',
      source_transcript_path: transcriptPath,
      source_step_idx: 42
    }, { allowDirs: [dir], windowBefore: 5, windowAfter: 2 });
    assert.equal(ctx.ok, true);
    assert.ok(ctx.excerpt.includes('请帮我把 Phase 2 词典和情景锚点做完'));
    assert.ok(ctx.excerpt.includes('已经实现 dict-custom 同义词扩展'));
    assert.ok(!ctx.excerpt.includes('ADDITIONAL_METADATA'));
    assert.ok(!ctx.excerpt.includes('raw noisy tool output'));
    assert.ok(!ctx.excerpt.includes('早期无关对话'));

    // 3. Security boundary: outside allowlisted dir MUST be rejected
    const denied = readEpisodicContext({
      id: 10,
      source_conversation_id: 'evil',
      source_transcript_path: '/etc/passwd',
      source_step_idx: 1
    });
    assert.equal(denied.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server end-to-end episodic remember, recall anchor badge, and neko_memory_read_episodic', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'mcp-ep.db');
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', content: '<USER_REQUEST>\n决定用纯本地方案\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', content: '确认采用 100% 本地零 API 架构。' })
    ].join('\n') + '\n', 'utf8');

    const rpcInput = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'neko_memory_remember',
          arguments: {
            content: '架构决定：采用纯本地零 API 方案实现 Living Memory',
            category: 'decision',
            source_conversation_id: 'conv-mcp-9999',
            source_transcript_path: transcriptPath,
            source_step_idx: 8
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'neko_memory_recall', arguments: { query: '纯本地架构决定' } }
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'neko_memory_read_episodic', arguments: { memory_id: 1 } }
      }
    ].map((r) => JSON.stringify(r)).join('\n') + '\n';

    const res = spawnSync(process.execPath, ['./mcp/server.mjs'], {
      cwd: PLUGIN_ROOT,
      input: rpcInput,
      encoding: 'utf8',
      env: { ...process.env, NEKO_MEMORY_DB_PATH: dbPath, NEKO_EPISODIC_ALLOW_DIR: dir }
    });
    assert.equal(res.status, 0, res.stderr);
    const replies = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(replies.length, 4);

    // tools/list includes neko_memory_read_episodic
    assert.ok(replies[0].result.tools.some((t) => t.name === 'neko_memory_read_episodic'));
    // remember reports anchor badge
    assert.ok(replies[1].result.content[0].text.includes('锚点 conv-mcp'));
    // recall displays anchor badge
    assert.ok(replies[2].result.content[0].text.includes('锚点 conv-mcp'));
    // read_episodic returns original dialogue snippet
    assert.ok(!replies[3].result.isError);
    assert.ok(replies[3].result.content[0].text.includes('决定用纯本地方案'));
    assert.ok(replies[3].result.content[0].text.includes('100% 本地零 API 架构'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
