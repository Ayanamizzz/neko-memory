import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const argvPath = path.resolve(process.argv[1]);
    if (pathToFileURL(argvPath).href === metaUrl) return true;
    const metaPath = fileURLToPath(metaUrl);
    return fs.realpathSync(argvPath) === fs.realpathSync(metaPath);
  } catch {
    return false;
  }
}

export function readStdinJson() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => {
      const trimmed = raw.trim();
      if (!trimmed) return resolve({});
      try {
        resolve(JSON.parse(trimmed));
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => resolve({}));
  });
}

export function writeJsonStdout(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

export function debugLog(event, fields = {}) {
  if (String(process.env.NEKO_HOOK_DEBUG || '').trim() !== '1') return;
  try {
    process.stderr.write(JSON.stringify({ ts: Date.now(), source: 'neko-memory-hook', event, ...fields }) + '\n');
  } catch {
    // ignore logging failure
  }
}

export function isEnvFlagOn(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/**
 * Derive a lightweight workspace name hint from Antigravity hook payload
 * (prefers cwd basename, falls back to last workspacePaths entry).
 */
export function extractWorkspaceHint(payload = {}) {
  const candidates = [];
  if (payload.cwd) candidates.push(String(payload.cwd));
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (p) candidates.push(String(p));
    }
  }
  for (const dir of candidates) {
    const clean = dir.replace(/[\\/]+$/, '');
    const base = path.basename(clean);
    if (base && base !== '/' && base !== '.' && base !== '..') {
      return base;
    }
  }
  return '';
}

function resolveStateFilePath(payload = {}) {
  const override = String(process.env.NEKO_HOOK_STATE_PATH || '').trim();
  if (override) return override;
  const artifactDir = String(payload.artifactDirectoryPath || '').trim();
  if (!artifactDir) return '';
  return path.join(artifactDir, 'scratch', '.neko_hook_state.json');
}

export function loadConversationHookState(payload = {}) {
  const filePath = resolveStateFilePath(payload);
  const convId = String(payload.conversationId || 'default');
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      filePath,
      convId,
      state: { turnSeq: 0, lastStepCount: 0, recentById: {} }
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entry = parsed?.[convId];
    if (entry && typeof entry === 'object') {
      return {
        filePath,
        convId,
        state: {
          turnSeq: Number(entry.turnSeq) || 0,
          lastStepCount: Number(entry.lastStepCount) || 0,
          recentById: entry.recentById && typeof entry.recentById === 'object' ? entry.recentById : {}
        }
      };
    }
  } catch {
    // ignore corrupt state file
  }
  return {
    filePath,
    convId,
    state: { turnSeq: 0, lastStepCount: 0, recentById: {} }
  };
}

export function saveConversationHookState(filePath, convId, nextState) {
  if (!filePath || !convId) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let root = {};
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') root = parsed;
      } catch {
        root = {};
      }
    }
    root[convId] = nextState;
    // Keep file tiny: retain at most 16 recent conversation entries
    const keys = Object.keys(root);
    if (keys.length > 16) {
      for (const oldKey of keys.slice(0, keys.length - 16)) {
        delete root[oldKey];
      }
    }
    fs.writeFileSync(filePath, JSON.stringify(root), 'utf8');
  } catch {
    // fail open on state persistence error
  }
}
