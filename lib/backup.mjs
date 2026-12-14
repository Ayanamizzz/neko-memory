import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { NekoMemoryStore, resolveDefaultDbPath } from './memory-store.mjs';

const BACKUP_FILE_RE = /^memory-\d{8}-\d{6}(?:-\d{3})?\.db$/;
const STALE_LOCK_MS = 5 * 60 * 1000;

function formatBackupStamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${pad(date.getMilliseconds(), 3)}`;
}

function acquireLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        fs.rmSync(lockPath, { force: true });
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), reclaimed: true }), 'utf8');
        fs.closeSync(fd);
        return true;
      }
    } catch {
      // fall through
    }
    return false;
  }
}

function releaseLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore cleanup errors
  }
}

export function listBackups(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return [];
  const entries = fs.readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .map((name) => {
      const fullPath = path.join(backupDir, name);
      const stat = fs.statSync(fullPath);
      return { name, path: fullPath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return entries;
}

/**
 * Online WAL-safe SQLite hot-backup (inspired by dsh-living-memory patrol.cjs):
 * 1) Serialized with atomic lockfile
 * 2) Copies live DB via native node:sqlite backup() API
 * 3) Switches backup to self-contained PRAGMA journal_mode=DELETE
 * 4) Verifies integrity with PRAGMA quick_check before publishing
 * 5) Prunes backups older than keepDays while always keeping >= keepMin snapshots
 */
export async function runOnlineBackup({
  dbPath = resolveDefaultDbPath(),
  backupDir = '',
  keepDays = 7,
  keepMin = 3
} = {}) {
  if (!fs.existsSync(dbPath)) {
    return { ok: false, error: `Database file does not exist: ${dbPath}` };
  }

  const targetDir = backupDir || path.join(path.dirname(dbPath), 'backups');
  const lockPath = path.join(targetDir, '.backup.lock');
  if (!acquireLock(lockPath)) {
    return { ok: false, error: 'Another backup process is currently running (lock held).' };
  }

  const stamp = formatBackupStamp();
  const finalPath = path.join(targetDir, `memory-${stamp}.db`);
  const tmpPath = `${finalPath}.tmp`;

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    let pages = 0;
    const srcDb = new DatabaseSync(dbPath);
    try {
      srcDb.exec('PRAGMA busy_timeout = 3000;');
      pages = await backup(srcDb, tmpPath);
    } finally {
      srcDb.close();
    }

    // Make backup self-contained (DELETE journal) and verify integrity
    let quickCheck = 'failed';
    const verifyDb = new DatabaseSync(tmpPath);
    try {
      verifyDb.exec('PRAGMA journal_mode = DELETE;');
      const row = verifyDb.prepare('PRAGMA quick_check;').get();
      quickCheck = String(row?.quick_check || '').toLowerCase();
    } finally {
      verifyDb.close();
    }

    // Clean any temporary journal sidecars on tmpPath
    fs.rmSync(`${tmpPath}-wal`, { force: true });
    fs.rmSync(`${tmpPath}-shm`, { force: true });

    if (quickCheck !== 'ok') {
      fs.rmSync(tmpPath, { force: true });
      return { ok: false, error: `Backup failed PRAGMA quick_check: ${quickCheck}` };
    }

    fs.renameSync(tmpPath, finalPath);
    const stat = fs.statSync(finalPath);

    // Rotate old backups (keep everything within keepDays, always retain >= keepMin)
    const maxAgeMs = Math.max(1, Number(keepDays) || 7) * 86400000;
    const minRetain = Math.max(1, Number(keepMin) || 3);
    const cutoff = Date.now() - maxAgeMs;
    const allBackups = listBackups(targetDir);
    let prunedCount = 0;
    for (let i = minRetain; i < allBackups.length; i++) {
      if (allBackups[i].mtimeMs < cutoff) {
        fs.rmSync(allBackups[i].path, { force: true });
        prunedCount++;
      }
    }

    return {
      ok: true,
      backupPath: finalPath,
      backupDir: targetDir,
      pages,
      sizeBytes: stat.size,
      quickCheck,
      prunedCount,
      totalBackups: listBackups(targetDir).length
    };
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    fs.rmSync(`${tmpPath}-wal`, { force: true });
    fs.rmSync(`${tmpPath}-shm`, { force: true });
    return { ok: false, error: err.message };
  } finally {
    releaseLock(lockPath);
  }
}

export function checkDbHealth(dbPath = resolveDefaultDbPath()) {
  if (!fs.existsSync(dbPath)) {
    return { ok: false, exists: false, dbPath, error: `Database file does not exist: ${dbPath}` };
  }
  const store = new NekoMemoryStore(dbPath);
  try {
    const qcRow = store.db.prepare('PRAGMA quick_check;').get();
    const quickCheck = String(qcRow?.quick_check || '').toLowerCase();
    const stats = store.getStats();
    const dbBytes = fs.statSync(dbPath).size;
    const walPath = `${dbPath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    const backupDir = path.join(path.dirname(dbPath), 'backups');
    const backups = listBackups(backupDir);

    return {
      ok: quickCheck === 'ok',
      exists: true,
      dbPath,
      quickCheck,
      dbBytes,
      walBytes,
      stats,
      backupsCount: backups.length,
      latestBackup: backups[0] ? { name: backups[0].name, sizeBytes: backups[0].sizeBytes, mtimeMs: backups[0].mtimeMs } : null
    };
  } finally {
    store.db.close();
  }
}
