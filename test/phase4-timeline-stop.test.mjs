import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NekoMemoryStore } from '../lib/memory-store.mjs';
import { readConversationContext, isSensitiveDialogueText } from '../lib/episodic.mjs';
import {
  recordSessionSnapshot,
  listRecentSessions,
  readRecentProjectNotes
} from '../lib/timeline.mjs';
import { runSessionStart } from '../hooks/session-start.mjs';
import { runPreInvocation } from '../hooks/pre-invocation.mjs';
import { runStopHook } from '../hooks/stop.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'neko-phase4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(brainDir, convId, entries) {
  const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return filePath;
}

function createFakePjDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE note (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT,
      agent TEXT,
      task TEXT,
      done TEXT,
      checks TEXT,
      todo TEXT,
      state TEXT,
      stamp TEXT,
      job_id INTEGER,
      outcome TEXT
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO note (path, agent, task, done, checks, todo, state, stamp, job_id, outcome)
    VALUES (?, 'antigravity', ?, ?, '', ?, '', ?, 1, 'done')
  `);
  for (const r of rows) {
    stmt.run(r.path, r.task, r.done || '', r.todo || '', r.stamp);
  }
  db.close();
}

test('sensitive credential messages are redacted from timeline summaries and episodic conversation reads', () => {
  const dir = makeTempDir();
  try {
    const brainDir = path.join(dir, 'brain');
    const convId = 'aaaa1111-test-secret-conv';
    const transcriptPath = writeTranscript(brainDir, convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-21T05:24:06Z',
        content: '<USER_REQUEST>\n帮我从新服务提取订阅链接\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-21T05:24:10Z',
        content: '可以，请发我面板地址或手动导出。'
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        created_at: '2026-12-21T05:26:05Z',
        content: '<USER_REQUEST>\nuser123@example.com\nS3cur3@Pass99!\nhttps://panel.example.com/#/login\n</USER_REQUEST>'
      },
      {
        step_index: 3,
        type: 'USER_INPUT',
        created_at: '2026-12-21T05:30:00Z',
        content: '<USER_REQUEST>\n帮我把代理订阅顺序改成主备切换\n</USER_REQUEST>'
      }
    ]);

    assert.equal(isSensitiveDialogueText('user123@example.com\nS3cur3@Pass99!\nhttps://panel.example.com/#/login'), true);
    assert.equal(isSensitiveDialogueText('user123@example.com\nAb9@x2.Yz8k\nhttps://panel.example.com/#/login'), true);
    assert.equal(isSensitiveDialogueText('帮我从新服务提取订阅链接'), false);

    // Stop hook indexes safe topic & lastTopic without leaking credentials
    const indexPath = path.join(dir, 'sessions-index.json');
    const stopRes = runStopHook(
      { conversationId: convId, transcriptPath, cwd: '/workspace/proxy-kit' },
      { indexPath }
    );
    assert.equal(stopRes.meta.action, 'indexed');

    const sessions = listRecentSessions({
      indexPath,
      brainDirs: [brainDir],
      now: Date.parse('2026-12-22T06:00:00Z')
    });
    assert.equal(sessions.length, 1);
    assert.ok(sessions[0].topic.includes('订阅链接'));
    assert.ok(sessions[0].lastTopic.includes('主备切换'));
    assert.ok(!JSON.stringify(sessions).includes('S3cur3@Pass99!'));
    assert.ok(!JSON.stringify(sessions).includes('user123@example.com'));

    // Direct episodic lookup by 8-char prefix redacts the credential turn
    const replay = readConversationContext('aaaa1111', { brainDirs: [brainDir] });
    assert.equal(replay.ok, true);
    assert.equal(replay.conversationId, convId);
    assert.ok(replay.excerpt.includes('帮我从新服务提取订阅链接'));
    assert.ok(replay.excerpt.includes('[已脱敏'));
    assert.ok(!replay.excerpt.includes('S3cur3@Pass99!'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listRecentSessions self-heals unindexed transcripts and SessionStart balances timeline, pj notes, and core memories', () => {
  const dir = makeTempDir();
  try {
    const brainDir = path.join(dir, 'brain');
    const indexPath = path.join(dir, 'sessions-index.json');
    const pjDbPath = path.join(dir, 'workspace.db');
    const memDbPath = path.join(dir, 'memory.db');
    const artifactDir = path.join(dir, 'artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });

    // Create 2 historical conversations that never ran Stop hook
    writeTranscript(brainDir, 'bbbb2222-casual-chat', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-20T11:39:54Z', content: '<USER_REQUEST>\n周末聊一下新年的阅读计划\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T11:40:00Z', content: '好呀，先列三本最想读的。' }
    ]);
    writeTranscript(brainDir, 'cccc3333-proxy-work', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-21T05:24:06Z', content: '<USER_REQUEST>\n帮我排查代理配置与主备切换脚本\n</USER_REQUEST>' }
    ]);
    writeTranscript(brainDir, 'current-conv-skip-me', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-22T06:30:00Z', content: '<USER_REQUEST>\n当前会话不应出现在历史里\n</USER_REQUEST>' }
    ]);

    createFakePjDb(pjDbPath, [
      {
        path: '/workspace/proxy-kit',
        task: '调整代理订阅顺序并新增切换子命令',
        stamp: '2026-12-21 05:35:52'
      },
      {
        path: '/workspace/atlas-viewer',
        task: '新增产线闭环 3D 预览快照',
        stamp: '2026-12-20 12:31:23'
      }
    ]);

    // Seed memory.db with huge old handoff + core preferences
    const store = new NekoMemoryStore(memDbPath);
    store.remember({
      content: '旧项目交接：' + '大量超长细节信息'.repeat(45),
      category: 'handoff',
      workspace: 'legacy-proj',
      importance: 4
    });
    store.remember({
      content: '核心偏好：中文简洁回复，本地网页预览自动起 HTTP 服务',
      category: 'preference',
      importance: 5
    });
    store.db.close();

    const notes = readRecentProjectNotes({ pjDbPath, now: Date.parse('2026-12-22T07:00:00Z') });
    assert.equal(notes.length, 2);
    assert.equal(notes[0].project, 'proxy-kit');

    const res = runSessionStart(
      {
        conversationId: 'current-conv-skip-me',
        artifactDirectoryPath: artifactDir,
        cwd: '/workspace'
      },
      {
        dbPath: memDbPath,
        pjDbPath,
        sessionIndexPath: indexPath,
        brainDirs: [brainDir],
        now: Date.parse('2026-12-22T07:00:00Z')
      }
    );

    assert.equal(res.meta.action, 'injected');
    assert.ok(res.meta.bytes <= 2200, `Expected <= 2200 bytes, got ${res.meta.bytes}`);
    const msg = res.output.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('【近期对话时间线】'));
    assert.ok(msg.includes('阅读计划'));
    assert.ok(msg.includes('cccc3333'));
    assert.ok(!msg.includes('当前会话不应出现在历史里'));
    assert.ok(msg.includes('【近期项目动态 (pj)】'));
    assert.ok(msg.includes('proxy-kit'));
    assert.ok(msg.includes('【核心偏好与长期记忆】'));
    assert.ok(msg.includes('核心偏好：中文简洁回复'));

    // Missing pj DB fails open cleanly
    assert.deepEqual(readRecentProjectNotes({ pjDbPath: path.join(dir, 'missing.db') }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop hook subprocess CLI and MCP neko_memory_recent_sessions + conversation_id episodic work end-to-end', () => {
  const dir = makeTempDir();
  try {
    const brainDir = path.join(dir, 'brain');
    const convId = 'b77e1234-mcp-test-conv';
    const transcriptPath = writeTranscript(brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-22T02:00:00Z', content: '<USER_REQUEST>\n一起讨论记忆库和项目管理器如何协同\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-22T02:00:10Z', content: '建议拆成三层：长期记忆、pj 工单、近期时间线。' }
    ]);
    const indexPath = path.join(dir, 'sessions-index.json');
    const pjDbPath = path.join(dir, 'workspace.db');
    const memDbPath = path.join(dir, 'memory.db');
    createFakePjDb(pjDbPath, [
      { path: '/workspace/neko-memory', task: '打通近期对话时间线与 pj 动态', stamp: '2026-12-22 02:10:00' }
    ]);

    // 1. Run stop.mjs CLI subprocess
    const stopProc = spawnSync(process.execPath, ['./hooks/stop.mjs'], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify({ conversationId: convId, transcriptPath, cwd: '/workspace/neko-memory' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        NEKO_HOOK_METRICS_OFF: '1',
        NEKO_SESSION_INDEX_PATH: indexPath
      }
    });
    assert.equal(stopProc.status, 0, stopProc.stderr);
    assert.deepEqual(JSON.parse(stopProc.stdout.trim()), {});
    assert.equal(fs.existsSync(indexPath), true);

    // 2. Call MCP server: tools/list, neko_memory_recent_sessions, neko_memory_read_episodic(conversation_id)
    const rpcLines = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'neko_memory_recent_sessions', arguments: { limit: 5, days: 30 } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'neko_memory_read_episodic', arguments: { conversation_id: 'b77e1234' } } }
    ];
    const mcpProc = spawnSync(process.execPath, ['./mcp/server.mjs'], {
      cwd: PLUGIN_ROOT,
      input: rpcLines.map((x) => JSON.stringify(x)).join('\n') + '\n',
      encoding: 'utf8',
      env: {
        ...process.env,
        NEKO_MEMORY_DB_PATH: memDbPath,
        NEKO_SESSION_INDEX_PATH: indexPath,
        NEKO_PJ_DB_PATH: pjDbPath,
        NEKO_EPISODIC_ALLOW_DIR: dir
      }
    });
    assert.equal(mcpProc.status, 0, mcpProc.stderr);
    const responses = mcpProc.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const toolNames = responses[0].result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('neko_memory_recent_sessions'));
    assert.ok(responses[1].result.content[0].text.includes('一起讨论记忆库和项目管理器如何协同'));
    assert.ok(responses[1].result.content[0].text.includes('neko-memory'));
    assert.ok(responses[2].result.content[0].text.includes('建议拆成三层'), `MCP episodic by convId failed: ${responses[2].result.content[0].text}`);

    const directReplay = readConversationContext('b77e1234', { brainDirs: [brainDir] });
    assert.equal(directReplay.ok, true);
    assert.ok(directReplay.excerpt.includes('建议拆成三层'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PreInvocation suppresses noisy single generic-term matches while preserving specific recalls', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'memory.db');
    const artifactDir = path.join(dir, 'artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });

    const store = new NekoMemoryStore(dbPath);
    store.remember({
      content: '备份规范：自动排除所有明文密码与 Token 配置，避免敏感信息同步到云端',
      category: 'decision',
      tags: '备份,token,配置',
      importance: 5
    });
    store.remember({
      content: '本地代理服务 Mihomo 监听端口 17890，通过 systemd 用户服务自启',
      category: 'decision',
      tags: 'mihomo,代理,配置',
      importance: 5
    });
    store.db.close();

    // 1. Generic question hitting only "token" MUST be suppressed
    const noisyToken = runPreInvocation({
      conversationId: 'noise-1',
      artifactDirectoryPath: artifactDir,
      lastUserInput: '这样的会多消耗token吗',
      invocationNum: 0,
      initialNumSteps: 0
    }, { dbPath });
    assert.deepEqual(noisyToken.output, {});
    assert.equal(noisyToken.meta.action, 'no_match');

    // 2. Generic question hitting only "配置" MUST be suppressed
    const noisyConfig = runPreInvocation({
      conversationId: 'noise-2',
      artifactDirectoryPath: artifactDir,
      lastUserInput: '帮我看看这个配置怎么改',
      invocationNum: 0,
      initialNumSteps: 0
    }, { dbPath });
    assert.deepEqual(noisyConfig.output, {});
    assert.equal(noisyConfig.meta.action, 'no_match');

    // 3. Specific domain question MUST still recall cleanly
    const specific = runPreInvocation({
      conversationId: 'noise-3',
      artifactDirectoryPath: artifactDir,
      lastUserInput: 'Mihomo 代理端口怎么查',
      invocationNum: 0,
      initialNumSteps: 0
    }, { dbPath });
    assert.equal(specific.meta.action, 'injected');
    assert.ok(specific.output.injectSteps[0].systemMessage.systemMessage.includes('17890'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
