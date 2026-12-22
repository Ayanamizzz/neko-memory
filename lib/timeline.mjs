import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  getDefaultBrainDirs,
  isSensitiveDialogueText,
  parseTranscriptEntries,
  resolveTranscriptByConversationId
} from './episodic.mjs';
import { extractWorkspaceHint } from './hook-utils.mjs';

const DEFAULT_INDEX_PATH = path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'sessions-index.json');
const MAX_INDEX_SESSIONS = 40;
const MAX_SCAN_DIRS = 15;

export function resolveSessionIndexPath(options = {}) {
  if (options.indexPath !== undefined) return String(options.indexPath || '').trim();
  const envPath = String(process.env.NEKO_SESSION_INDEX_PATH || '').trim();
  return envPath || DEFAULT_INDEX_PATH;
}

export function resolvePjDbPath(options = {}) {
  if (options.pjDbPath !== undefined) return String(options.pjDbPath || '').trim();
  const envPath = String(process.env.NEKO_PJ_DB_PATH || '').trim();
  if (envPath) return envPath;
  const xdgData = String(process.env.XDG_DATA_HOME || '').trim();
  if (xdgData) return path.join(xdgData, 'takina-workspace', 'workspace.db');
  return path.join(os.homedir(), '.local', 'share', 'takina-workspace', 'workspace.db');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatShortDateTime(ms) {
  if (!ms || Number.isNaN(Number(ms))) return '';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatShortDate(rawStamp) {
  const s = String(rawStamp || '').trim();
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[2]}-${m[3]}`;
  return s.slice(0, 10);
}

function cleanSingleLine(text, maxChars = 68) {
  let s = String(text || '');
  s = s.replace(/```[\s\S]*?```/g, ' [代码] ');
  s = s.replace(/`[^`]{30,}`/g, ' [片段] ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxChars) {
    s = `${s.slice(0, Math.max(8, maxChars - 1)).trim()}…`;
  }
  return s;
}

function isTrivialTurnText(text) {
  const normalized = String(text || '').trim().replace(/[！!。.,，?？~～\s]+$/gu, '').toLowerCase();
  if (!normalized || normalized.length < 2) return true;
  if (/^\/[a-zA-Z0-9_-]+(?:\s.*)?$/.test(normalized)) return true;
  return ['好', '好的', '好呀', '嗯', '嗯嗯', '行', '可以', '收到', '谢谢', '继续', 'ok', 'okay', 'yes', 'no', 'sure', 'thanks', 'go', 'done'].includes(normalized);
}

function parseEntryTimestampMs(createdAt) {
  if (!createdAt) return 0;
  const parsed = Date.parse(String(createdAt));
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function summarizeTranscriptFile(transcriptPath, fallbackConvId = '', meta = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }

  let entries = [];
  try {
    entries = parseTranscriptEntries(transcriptPath);
  } catch {
    return null;
  }

  const userEntries = entries.filter((e) => e.role === 'USER');
  if (userEntries.length === 0) return null;

  const safeUsers = userEntries.filter((e) => !isSensitiveDialogueText(e.text));
  const substantive = safeUsers.filter((e) => !isTrivialTurnText(e.text));
  const chosenPool = substantive.length > 0 ? substantive : safeUsers;
  if (chosenPool.length === 0) return null;

  const firstTopic = cleanSingleLine(chosenPool[0].text, 64);
  const lastCandidate = chosenPool.length > 1 ? cleanSingleLine(chosenPool[chosenPool.length - 1].text, 44) : '';
  const lastTopic = (lastCandidate && lastCandidate !== firstTopic && !firstTopic.startsWith(lastCandidate.slice(0, 12)))
    ? lastCandidate
    : '';

  const lastEntryTs = parseEntryTimestampMs(entries[entries.length - 1]?.createdAt);
  const updatedAt = Math.max(stat.mtimeMs || 0, lastEntryTs || 0) || Date.now();
  const convId = String(fallbackConvId || path.basename(path.dirname(path.dirname(path.dirname(transcriptPath)))) || '').trim();

  return {
    conversationId: convId,
    updatedAt: Math.round(updatedAt),
    mtimeMs: Math.round(stat.mtimeMs || 0),
    dateLabel: formatShortDateTime(updatedAt),
    workspace: String(meta.workspace || '').trim(),
    turns: userEntries.length,
    topic: firstTopic,
    lastTopic,
    transcriptPath
  };
}

function readIndexFile(indexPath) {
  if (!indexPath || !fs.existsSync(indexPath)) {
    return { version: 1, sessions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      return { version: 1, sessions: parsed.sessions };
    }
  } catch {
    // ignore corrupt index
  }
  return { version: 1, sessions: {} };
}

function writeIndexFile(indexPath, indexData) {
  if (!indexPath) return;
  try {
    const sorted = Object.values(indexData.sessions || {})
      .filter((s) => s && s.conversationId && s.topic)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, MAX_INDEX_SESSIONS);

    const compact = {};
    for (const item of sorted) {
      compact[item.conversationId] = item;
    }

    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    const tmp = `${indexPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), sessions: compact }), 'utf8');
    fs.renameSync(tmp, indexPath);
  } catch {
    // fail open on disk errors
  }
}

/**
 * Update sessions-index.json for the current conversation (called by Stop hook).
 */
export function recordSessionSnapshot(payload = {}, options = {}) {
  const convId = String(payload.conversationId || '').trim();
  let transcriptPath = String(payload.transcriptPath || '').trim();
  if (!transcriptPath && convId) {
    transcriptPath = resolveTranscriptByConversationId(convId, options).transcriptPath;
  }

  const workspace = extractWorkspaceHint(payload);
  let summary = null;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    summary = summarizeTranscriptFile(transcriptPath, convId, { workspace });
  }

  if (!summary && convId && payload.lastUserInput && !isSensitiveDialogueText(payload.lastUserInput)) {
    const topic = cleanSingleLine(payload.lastUserInput, 64);
    if (topic && !isTrivialTurnText(topic)) {
      const now = Date.now();
      summary = {
        conversationId: convId,
        updatedAt: now,
        mtimeMs: now,
        dateLabel: formatShortDateTime(now),
        workspace,
        turns: 1,
        topic,
        lastTopic: '',
        transcriptPath
      };
    }
  }

  if (!summary || !summary.conversationId) {
    return { updated: false, reason: 'no_summary' };
  }

  const indexPath = resolveSessionIndexPath(options);
  const index = readIndexFile(indexPath);
  const prev = index.sessions[summary.conversationId];
  index.sessions[summary.conversationId] = {
    ...(prev || {}),
    ...summary,
    workspace: summary.workspace || prev?.workspace || ''
  };
  writeIndexFile(indexPath, index);
  return { updated: true, summary: index.sessions[summary.conversationId] };
}

function scanRecentBrainTranscripts(brainDirs, maxScan = MAX_SCAN_DIRS) {
  const found = [];
  for (const brainDir of brainDirs) {
    if (!brainDir || !fs.existsSync(brainDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const convDir = path.join(brainDir, ent.name);
      let dirMtime = 0;
      try {
        dirMtime = fs.statSync(convDir).mtimeMs || 0;
      } catch {
        continue;
      }
      found.push({ convId: ent.name, convDir, dirMtime });
    }
  }

  found.sort((a, b) => b.dirMtime - a.dirMtime);
  const resolved = [];
  for (const item of found.slice(0, maxScan)) {
    for (const rel of [
      path.join('.system_generated', 'logs', 'transcript.jsonl'),
      'transcript.jsonl'
    ]) {
      const candidate = path.join(item.convDir, rel);
      if (fs.existsSync(candidate)) {
        try {
          const st = fs.statSync(candidate);
          resolved.push({
            conversationId: item.convId,
            transcriptPath: candidate,
            mtimeMs: Math.round(st.mtimeMs || 0)
          });
        } catch {
          // ignore
        }
        break;
      }
    }
  }
  return resolved;
}

/**
 * List recent conversation summaries, self-healing from local brain transcript dirs
 * when a conversation predates or bypassed the Stop hook.
 */
export function listRecentSessions(options = {}) {
  const indexPath = resolveSessionIndexPath(options);
  const brainDirs = options.brainDirs !== undefined
    ? (Array.isArray(options.brainDirs) ? options.brainDirs : [])
    : getDefaultBrainDirs();
  const limit = Math.max(1, Math.min(30, Number(options.limit) || 5));
  const days = Math.max(1, Number(options.days) || 14);
  const excludeConvId = String(options.excludeConversationId || '').trim();
  const search = String(options.search || '').trim().toLowerCase();
  const now = Number(options.now) || Date.now();
  const cutoffMs = now - days * 86400 * 1000;

  const index = readIndexFile(indexPath);
  let dirty = false;

  if (brainDirs.length > 0) {
    const discovered = scanRecentBrainTranscripts(brainDirs, options.maxScan || MAX_SCAN_DIRS);
    for (const item of discovered) {
      if (excludeConvId && item.conversationId === excludeConvId) continue;
      const existing = index.sessions[item.conversationId];
      if (!existing || (item.mtimeMs > (Number(existing.mtimeMs) || 0))) {
        const fresh = summarizeTranscriptFile(item.transcriptPath, item.conversationId, {
          workspace: existing?.workspace || ''
        });
        if (fresh) {
          index.sessions[item.conversationId] = {
            ...(existing || {}),
            ...fresh
          };
          dirty = true;
        }
      }
    }
  }

  if (dirty && indexPath && options.persistScan !== false) {
    writeIndexFile(indexPath, index);
  }

  let list = Object.values(index.sessions || {})
    .filter((s) => s && s.conversationId && s.topic)
    .filter((s) => !excludeConvId || s.conversationId !== excludeConvId)
    .filter((s) => (Number(s.updatedAt) || 0) >= cutoffMs);

  if (search) {
    list = list.filter((s) => {
      const hay = `${s.topic} ${s.lastTopic || ''} ${s.workspace || ''} ${s.conversationId}`.toLowerCase();
      return hay.includes(search);
    });
  }

  list.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  return list.slice(0, limit);
}

/**
 * Read recent project handoff notes from local pj (takina-workspace) SQLite database in read-only mode.
 * Fail-open: returns [] if pj is not installed or schema differs.
 */
export function readRecentProjectNotes(options = {}) {
  const pjDbPath = resolvePjDbPath(options);
  if (!pjDbPath || !fs.existsSync(pjDbPath)) return [];

  const limit = Math.max(1, Math.min(20, Number(options.limit) || 4));
  const days = Math.max(1, Number(options.days) || 14);
  const search = String(options.search || '').trim().toLowerCase();
  const now = Number(options.now) || Date.now();
  const cutoffMs = now - days * 86400 * 1000;

  let db = null;
  try {
    db = new DatabaseSync(pjDbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT id, path, task, done, todo, stamp, outcome
      FROM note
      ORDER BY stamp DESC, id DESC
      LIMIT ?
    `).all(Math.max(limit * 4, 20));

    const results = [];
    for (const row of rows) {
      const stampStr = String(row.stamp || '').trim();
      const parsedMs = stampStr ? Date.parse(stampStr.replace(' ', 'T') + 'Z') : 0;
      if (parsedMs && !Number.isNaN(parsedMs) && parsedMs < cutoffMs) continue;

      const project = path.basename(String(row.path || '').replace(/[\\/]+$/, '')) || 'workspace';
      const rawText = String(row.task || row.done || '').trim();
      if (!rawText || isSensitiveDialogueText(rawText)) continue;

      const summary = cleanSingleLine(rawText, 64);
      const todoRaw = String(row.todo || '').trim();
      const todo = todoRaw && !isSensitiveDialogueText(todoRaw) ? cleanSingleLine(todoRaw, 48) : '';

      if (search) {
        const hay = `${project} ${summary} ${todo}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }

      results.push({
        id: row.id,
        project,
        dateLabel: formatShortDate(stampStr),
        stamp: stampStr,
        outcome: String(row.outcome || '').trim(),
        summary,
        todo
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export function formatSessionLine(s) {
  const shortId = String(s.conversationId || '').slice(0, 8);
  const turns = s.turns ? `${s.turns}轮` : '';
  const meta = [s.dateLabel || '', shortId, turns].filter(Boolean).join(' | ');
  const topic = s.lastTopic ? `${s.topic} -> ${s.lastTopic}` : s.topic;
  return `- [${meta}] ${topic}`;
}

export function formatProjectNoteLine(n) {
  const meta = [n.dateLabel || '', n.project || 'project'].filter(Boolean).join(' | ');
  return `- [${meta}] ${n.summary}`;
}
