#!/usr/bin/env node
import { NekoMemoryStore, resolveDefaultDbPath } from '../lib/memory-store.mjs';
import { runOnlineBackup, checkDbHealth } from '../lib/backup.mjs';
import { readHookMetrics, formatMetricsSummary } from '../lib/telemetry.mjs';

function parseArgs(argv) {
  const flags = new Set(argv);
  const getVal = (prefix, fallback = '') => {
    const idx = argv.indexOf(prefix);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback;
  };
  return {
    json: flags.has('--json'),
    noBackup: flags.has('--no-backup'),
    backupOnly: flags.has('--backup-only'),
    reindex: flags.has('--reindex'),
    dbPath: getVal('--db', resolveDefaultDbPath()),
    backupDir: getVal('--backup-dir', ''),
    keepDays: Number(getVal('--keep-days', '7')) || 7
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    ok: true,
    timestamp: new Date().toISOString(),
    dbPath: opts.dbPath
  };

  if (opts.reindex) {
    const store = new NekoMemoryStore(opts.dbPath);
    try {
      report.reindex = store.reindexTokens();
    } finally {
      store.db.close();
    }
  }

  if (!opts.noBackup) {
    report.backup = await runOnlineBackup({
      dbPath: opts.dbPath,
      backupDir: opts.backupDir,
      keepDays: opts.keepDays
    });
    if (!report.backup.ok) report.ok = false;
  }

  if (!opts.backupOnly) {
    report.health = checkDbHealth(opts.dbPath);
    if (!report.health.ok) report.ok = false;
    report.metrics = readHookMetrics();
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const lines = [`=== Neko Memory Patrol (${report.timestamp}) ===`];
    if (report.reindex) {
      lines.push(`索引重建：扫描 ${report.reindex.total} 条，更新 ${report.reindex.updated} 条 tokens_index`);
    }
    if (report.backup) {
      lines.push(report.backup.ok
        ? `在线热备：OK -> ${report.backup.backupPath} (${report.backup.sizeBytes} B, ${report.backup.pages} pages, quick_check=${report.backup.quickCheck}, 保留 ${report.backup.totalBackups} 份, 清理 ${report.backup.prunedCount} 份)`
        : `在线热备：失败 (${report.backup.error})`);
    }
    if (report.health) {
      const s = report.health.stats || {};
      lines.push(report.health.ok
        ? `数据库健康：OK (quick_check=ok | 活跃 ${s.active_count} / 归档 ${s.archived_count} / 已替代 ${s.superseded_count} / 含锚点 ${s.anchored_count} | DB ${report.health.dbBytes} B + WAL ${report.health.walBytes} B)`
        : `数据库健康：异常 (${report.health.error || report.health.quickCheck})`);
    }
    if (report.metrics) {
      lines.push(formatMetricsSummary(report.metrics));
    }
    process.stdout.write(lines.join('\n') + '\n');
  }

  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`Patrol error: ${err.message}\n`);
  process.exit(1);
});
