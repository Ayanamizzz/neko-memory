import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NekoMemoryStore } from '../lib/memory-store.mjs';
import { runOnlineBackup, checkDbHealth, listBackups } from '../lib/backup.mjs';
import { recordHookMetric, readHookMetrics, formatMetricsSummary } from '../lib/telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'neko-phase3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('non-destructive conflict supersede archives old row, preserves evolution timeline, and round-trips JSON', () => {
  const dir = makeTempDir();
  try {
    const store = new NekoMemoryStore(path.join(dir, 'sup.db'));
    const dst = new NekoMemoryStore(path.join(dir, 'dst.db'));
    try {
      const v1 = store.remember({
        content: 'CBD 产线初版：计划使用 GT++ 工业离心机和工业电解机',
        category: 'decision',
        tags: 'gtnh,cbd',
        workspace: 'gtnhwithai'
      });
      const v2 = store.remember({
        content: 'CBD 产线修订：改用纯 HV 单方块离心机与电解机，零 EV 依赖',
        category: 'decision',
        tags: 'gtnh,cbd,hv',
        workspace: 'gtnhwithai',
        supersedes_id: v1.memory.id,
        supersede_reason: 'GT++ 工业离心机属于 EV 阶段'
      });
      const v3 = store.remember({
        content: 'CBD 产线定版：纯 HV + 副产硝酸硫酸闭环，蓝图已上线网页预览',
        category: 'decision',
        supersedes_id: v2.memory.id,
        supersede_reason: '补齐硝酸硫酸副产'
      });

      assert.equal(v2.action, 'superseded');
      assert.equal(v3.action, 'superseded');

      // Active recall returns ONLY latest active version (v3), never archived superseded rows
      const hits = store.recall({ query: 'CBD 产线', min_score: 0.05 });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].id, v3.memory.id);

      // Evolution timeline walks full chain regardless of which node ID is queried
      const chainFromMiddle = store.getHistory(v2.memory.id);
      assert.deepEqual(chainFromMiddle.map((m) => m.id), [v1.memory.id, v2.memory.id, v3.memory.id]);
      assert.equal(chainFromMiddle[0].superseded_by, v2.memory.id);
      assert.equal(chainFromMiddle[0].supersede_reason, 'GT++ 工业离心机属于 EV 阶段');
      assert.equal(chainFromMiddle[1].superseded_by, v3.memory.id);
      assert.equal(chainFromMiddle[2].superseded_by, 0);

      // Stats reflect superseded_count cleanly
      const stats = store.getStats();
      assert.equal(stats.active_count, 1);
      assert.equal(stats.archived_count, 2);
      assert.equal(stats.superseded_count, 2);

      // JSON export/import preserves superseded_by & supersede_reason
      const exp = store.exportMemories({ format: 'json', include_archived: true });
      const imp = dst.importMemories({ content: exp.content, filename: exp.filename, duplicate_strategy: 'skip' });
      assert.equal(imp.created, 3);
      const importedV1 = dst.list({ include_archived: true, search: '初版' })[0];
      assert.equal(importedV1.superseded_by, v2.memory.id);
      assert.equal(importedV1.supersede_reason, 'GT++ 工业离心机属于 EV 阶段');
    } finally {
      store.db.close();
      dst.db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native node:sqlite online hot-backup creates self-contained verified DB and rotates old snapshots safely', async () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'memory.db');
    const backupDir = path.join(dir, 'backups');
    const store = new NekoMemoryStore(dbPath);
    store.remember({ content: '在线热备测试记忆条目 #1', category: 'fact' });
    store.remember({ content: '在线热备测试记忆条目 #2', category: 'preference' });

    // Create 4 synthetic old backups (> 10 days old) to test 7-day rotation + keepMin
    fs.mkdirSync(backupDir, { recursive: true });
    const oldTime = new Date(Date.now() - 12 * 86400000);
    for (let i = 1; i <= 4; i++) {
      const f = path.join(backupDir, `memory-2025010${i}-000000-000.db`);
      fs.writeFileSync(f, 'placeholder');
      fs.utimesSync(f, oldTime, oldTime);
    }

    // Run online backup WHILE store.db is still open in WAL mode!
    const bk = await runOnlineBackup({ dbPath, backupDir, keepDays: 7, keepMin: 3 });
    assert.equal(bk.ok, true, bk.error);
    assert.equal(bk.quickCheck, 'ok');
    assert.ok(fs.existsSync(bk.backupPath));
    // Must not leave WAL/SHM sidecars on the backup snapshot
    assert.equal(fs.existsSync(`${bk.backupPath}-wal`), false);
    assert.equal(fs.existsSync(`${bk.backupPath}-shm`), false);
    // 4 old + 1 new = 5; keepMin=3 so 2 oldest expired backups pruned, 3 remain
    assert.equal(bk.prunedCount, 2);
    assert.equal(bk.totalBackups, 3);
    assert.equal(listBackups(backupDir).length, 3);

    // Open backed-up DB independently and verify contents + journal mode
    const verify = new DatabaseSync(bk.backupPath);
    try {
      const jm = verify.prepare('PRAGMA journal_mode;').get();
      assert.equal(String(jm.journal_mode).toLowerCase(), 'delete');
      const count = verify.prepare('SELECT COUNT(*) as c FROM memories').get().c;
      assert.equal(count, 2);
    } finally {
      verify.close();
    }

    const health = checkDbHealth(dbPath);
    assert.equal(health.ok, true);
    assert.equal(health.stats.active_count, 2);
    assert.equal(health.backupsCount, 3);
    store.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook telemetry stays bounded, skips noisy mid-turn freezes, and records high-signal counters', () => {
  const dir = makeTempDir();
  try {
    const metricsPath = path.join(dir, 'hook-metrics.json');

    // Noisy events MUST NOT create or write the metrics file
    recordHookMetric('PreInvocation', { action: 'skip_mid_turn_freeze', elapsedMs: 1 }, { metricsPath });
    recordHookMetric('PreToolUse', { action: 'not_target_tool', elapsedMs: 1 }, { metricsPath });
    assert.equal(fs.existsSync(metricsPath), false);

    // High-signal events accumulate cleanly and cap recent ring buffer at 10
    recordHookMetric('SessionStart', { action: 'injected', bytes: 900, injectedIds: [1, 2], elapsedMs: 2 }, { metricsPath });
    for (let i = 0; i < 12; i++) {
      recordHookMetric('PreInvocation', { action: 'injected', compacted: i === 0, bytes: 500, injectedIds: [3], elapsedMs: 3 }, { metricsPath });
    }
    recordHookMetric('PreInvocation', { action: 'skip_exempt_short', elapsedMs: 1 }, { metricsPath });
    recordHookMetric('PreToolUse', { action: 'denied', ruleId: 'secret.prefixed_api_key', elapsedMs: 1 }, { metricsPath });
    recordHookMetric('PreToolUse', { action: 'allowed_with_anchor', elapsedMs: 1 }, { metricsPath });

    const data = readHookMetrics(metricsPath);
    assert.equal(data.counters.sessionStartInjected, 1);
    assert.equal(data.counters.preInvocationInjected, 12);
    assert.equal(data.counters.compactBridges, 1);
    assert.equal(data.counters.preInvocationSkippedExempt, 1);
    assert.equal(data.counters.guardDenied, 1);
    assert.equal(data.counters.anchorsAttached, 1);
    assert.equal(data.recent.length, 10);
    assert.ok(fs.statSync(metricsPath).size < 2500, 'Metrics JSON must stay compact (< 2.5 KB)');
    assert.ok(formatMetricsSummary(data).includes('压缩桥接 1 次'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('patrol CLI and MCP history/maintain tools work end-to-end', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'patrol.db');
    const metricsPath = path.join(dir, 'hook-metrics.json');

    // 1. MCP end-to-end: remember -> supersede -> history -> maintain(backup)
    const rpcLines = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'neko_memory_remember', arguments: { content: '旧方案：使用手动脚本备份', category: 'decision' } }
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'neko_memory_remember',
          arguments: {
            content: '新方案：使用 node:sqlite 原生在线热备 + quick_check',
            category: 'decision',
            supersedes_id: 1,
            supersede_reason: '升级到 Phase 3 自动热备'
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'neko_memory_history', arguments: { memory_id: 2 } }
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'neko_memory_maintain', arguments: { action: 'backup' } }
      }
    ].map((r) => JSON.stringify(r)).join('\n') + '\n';

    const mcpRes = spawnSync(process.execPath, ['./mcp/server.mjs'], {
      cwd: PLUGIN_ROOT,
      input: rpcLines,
      encoding: 'utf8',
      env: { ...process.env, NEKO_MEMORY_DB_PATH: dbPath, NEKO_HOOK_METRICS_PATH: metricsPath }
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    const replies = mcpRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(replies.length, 4);
    assert.ok(replies[1].result.content[0].text.includes('替代旧记忆 #1'));
    assert.ok(replies[2].result.content[0].text.includes('共 2 个版本'));
    assert.ok(replies[2].result.content[0].text.includes('升级到 Phase 3 自动热备'));
    assert.ok(replies[3].result.content[0].text.includes('在线热备完成'));
    assert.ok(replies[3].result.content[0].text.includes('quick_check=ok'));

    // 2. Standalone scripts/patrol.mjs CLI (--reindex --json)
    const patrolRes = spawnSync(process.execPath, ['./scripts/patrol.mjs', '--db', dbPath, '--reindex', '--json'], {
      cwd: PLUGIN_ROOT,
      encoding: 'utf8',
      env: { ...process.env, NEKO_HOOK_METRICS_PATH: metricsPath }
    });
    assert.equal(patrolRes.status, 0, patrolRes.stderr);
    const patrolJson = JSON.parse(patrolRes.stdout);
    assert.equal(patrolJson.ok, true);
    assert.equal(patrolJson.backup.quickCheck, 'ok');
    assert.equal(patrolJson.health.ok, true);
    assert.equal(patrolJson.reindex.total, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
