import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWriteGuard } from './guard.mjs';

const DEFAULT_ALLOWED_ROOTS = [
  path.join(os.homedir(), '.gemini')
];

const DEFAULT_PRODUCT_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'];

export function getDefaultBrainDirs(homeDir = os.homedir()) {
  const homeGemini = path.join(homeDir, '.gemini');
  return DEFAULT_PRODUCT_DIRS.map((d) => path.join(homeGemini, d, 'brain'));
}

function isPathInsideDir(targetPath, rootDir) {
  try {
    const resolvedRoot = fs.realpathSync(rootDir);
    const resolvedTarget = fs.realpathSync(targetPath);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

export function isSensitiveDialogueText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  const guard = checkWriteGuard({ content: text }, { ignoreEnvDisable: true });
  if (guard.blocked) return true;

  // Catch bare credential blocks like:
  //   user@example.com
  //   P@ssw0rd123
  //   https://example.com/login
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const strictEmailRe = /^[a-zA-Z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,12}$/;
  const hasEmail = lines.some((l) => strictEmailRe.test(l) || /\b[A-Za-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12}\b/.test(l));
  if (hasEmail && lines.length >= 2 && lines.length <= 6) {
    const hasBarePasswordLine = lines.some((l) => {
      if (strictEmailRe.test(l) || /^https?:\/\//i.test(l) || /\s/.test(l)) return false;
      if (l.length < 7 || l.length > 48) return false;
      let classes = 0;
      if (/[a-z]/.test(l)) classes++;
      if (/[A-Z]/.test(l)) classes++;
      if (/[0-9]/.test(l)) classes++;
      if (/[^A-Za-z0-9]/.test(l)) classes++;
      return classes >= 3;
    });
    if (hasBarePasswordLine) return true;
  }
  return false;
}

export function sanitizeDialogueSnippet(text) {
  if (isSensitiveDialogueText(text)) {
    return '[已脱敏：该消息包含疑似凭据或敏感信息]';
  }
  return String(text || '');
}

export function resolveTranscriptByConversationId(convIdOrPrefix, options = {}) {
  const raw = String(convIdOrPrefix || '').trim();
  if (!raw || !/^[a-zA-Z0-9_-]{6,128}$/.test(raw)) return { conversationId: '', transcriptPath: '' };

  const brainDirs = Array.isArray(options.brainDirs) && options.brainDirs.length > 0
    ? options.brainDirs
    : getDefaultBrainDirs();
  const allowDirs = [...DEFAULT_ALLOWED_ROOTS, ...brainDirs];
  const envAllow = String(process.env.NEKO_EPISODIC_ALLOW_DIR || '').trim();
  if (envAllow) allowDirs.push(envAllow);
  if (Array.isArray(options.allowDirs)) allowDirs.push(...options.allowDirs);

  const isPermitted = (candidate) => (
    Boolean(candidate)
    && candidate.endsWith('.jsonl')
    && fs.existsSync(candidate)
    && allowDirs.some((dir) => fs.existsSync(dir) && isPathInsideDir(candidate, dir))
  );

  // 1. Exact directory match first
  for (const brainDir of brainDirs) {
    if (!brainDir || !fs.existsSync(brainDir)) continue;
    for (const rel of [
      path.join(raw, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(raw, 'transcript.jsonl')
    ]) {
      const candidate = path.join(brainDir, rel);
      if (isPermitted(candidate)) {
        return { conversationId: raw, transcriptPath: candidate };
      }
    }
  }

  // 2. Prefix match (e.g. 8-char short ID shown in timeline) — pick most recently modified match
  const prefixMatches = [];
  for (const brainDir of brainDirs) {
    if (!brainDir || !fs.existsSync(brainDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith(raw)) continue;
      for (const rel of [
        path.join(ent.name, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(ent.name, 'transcript.jsonl')
      ]) {
        const candidate = path.join(brainDir, rel);
        if (isPermitted(candidate)) {
          try {
            const st = fs.statSync(candidate);
            prefixMatches.push({ conversationId: ent.name, transcriptPath: candidate, mtimeMs: st.mtimeMs });
          } catch {
            // ignore stat error
          }
          break;
        }
      }
    }
  }

  if (prefixMatches.length > 0) {
    prefixMatches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return {
      conversationId: prefixMatches[0].conversationId,
      transcriptPath: prefixMatches[0].transcriptPath
    };
  }

  // 3. Fallback: look up cached transcriptPath in sessions-index.json (still strictly allowlist-checked)
  const indexPath = options.indexPath || String(process.env.NEKO_SESSION_INDEX_PATH || '').trim()
    || path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'sessions-index.json');
  if (indexPath && fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const sessions = parsed?.sessions && typeof parsed.sessions === 'object' ? Object.values(parsed.sessions) : [];
      const matched = sessions
        .filter((s) => s && (s.conversationId === raw || String(s.conversationId || '').startsWith(raw)))
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
      for (const s of matched) {
        if (isPermitted(s.transcriptPath)) {
          return { conversationId: s.conversationId, transcriptPath: s.transcriptPath };
        }
      }
    } catch {
      // ignore index parse errors
    }
  }

  return { conversationId: raw, transcriptPath: '' };
}

export function resolveEpisodicTranscriptPath(memory, options = {}) {
  const candidates = [];
  if (memory?.source_transcript_path) {
    candidates.push(String(memory.source_transcript_path).trim());
  }

  const allowDirs = [...DEFAULT_ALLOWED_ROOTS];
  const envAllow = String(process.env.NEKO_EPISODIC_ALLOW_DIR || '').trim();
  if (envAllow) allowDirs.push(envAllow);
  if (Array.isArray(options.allowDirs)) allowDirs.push(...options.allowDirs);
  if (Array.isArray(options.brainDirs)) allowDirs.push(...options.brainDirs);

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    if (!candidate.endsWith('.jsonl')) continue;
    const permitted = allowDirs.some((dir) => fs.existsSync(dir) && isPathInsideDir(candidate, dir));
    if (permitted) return candidate;
  }

  const convId = String(memory?.source_conversation_id || '').trim();
  if (convId) {
    const resolved = resolveTranscriptByConversationId(convId, options);
    if (resolved.transcriptPath) return resolved.transcriptPath;
  }
  return '';
}

export function cleanUserContent(raw) {
  let s = String(raw || '');
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    s = reqMatch[1];
  } else {
    s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
    s = s.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '[上下文摘要省略]');
  }
  return s.replace(/\r\n/g, '\n').trim();
}

export function extractDialogueEntry(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const stepIdx = typeof obj.step_index === 'number'
    ? obj.step_index
    : (typeof obj.stepIdx === 'number' ? obj.stepIdx : null);
  const createdAt = obj.created_at || obj.timestamp || '';

  // Antigravity transcript.jsonl native format
  if (obj.type === 'USER_INPUT' && obj.content) {
    const text = cleanUserContent(obj.content);
    if (!text) return null;
    return { role: 'USER', stepIdx, createdAt, text };
  }
  if (obj.type === 'PLANNER_RESPONSE' && obj.content) {
    const text = String(obj.content).replace(/\r\n/g, '\n').trim();
    if (!text) return null;
    return { role: 'ASSISTANT', stepIdx, createdAt, text };
  }

  // Generic chat JSONL fallback ({ role: 'user'|'assistant', content: '...' })
  if ((obj.role === 'user' || obj.role === 'assistant') && typeof obj.content === 'string') {
    const text = obj.role === 'user' ? cleanUserContent(obj.content) : obj.content.trim();
    if (!text) return null;
    return { role: obj.role.toUpperCase(), stepIdx, createdAt, text };
  }

  return null;
}

export function parseTranscriptEntries(transcriptPath) {
  const rawLines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const entries = [];
  for (const line of rawLines) {
    try {
      const obj = JSON.parse(line);
      const entry = extractDialogueEntry(obj);
      if (entry) entries.push(entry);
    } catch {
      // skip malformed JSONL line
    }
  }
  return entries;
}

function formatSelectedEntries(selected, maxChars) {
  const formatted = [];
  let usedChars = 0;
  for (const e of selected) {
    const stepTag = e.stepIdx !== null ? `#${e.stepIdx}` : '';
    const safeText = sanitizeDialogueSnippet(e.text);
    const snippet = safeText.length > 700 ? `${safeText.slice(0, 700)}…` : safeText;
    const block = `[${e.role}${stepTag ? ` step ${stepTag}` : ''}] ${snippet}`;
    if (usedChars + block.length + 2 > maxChars && formatted.length > 0) break;
    formatted.push(block);
    usedChars += block.length + 2;
  }
  return formatted;
}

/**
 * Read concise original dialogue excerpts around a memory's episodic anchor
 * (source_conversation_id + source_transcript_path + source_step_idx).
 * Strictly bounded by maxChars & allowlisted directories.
 */
export function readEpisodicContext(memory, options = {}) {
  if (!memory) return { ok: false, error: '未找到指定记忆。' };
  const convId = String(memory.source_conversation_id || '').trim();
  const transcriptPath = resolveEpisodicTranscriptPath(memory, options);
  if (!transcriptPath) {
    return {
      ok: false,
      conversationId: convId,
      error: convId
        ? `记忆 #${memory.id} 关联会话 ${convId}，但未在本机找到可读的 transcript.jsonl 文件。`
        : `记忆 #${memory.id} 尚未记录情景对话锚点（仅自动记录通过 Hook 写入的新记忆）。`
    };
  }

  const maxChars = Math.max(400, Math.min(8000, Number(options.maxChars) || 3000));
  const windowBefore = Math.max(2, Math.min(40, Number(options.windowBefore) || 18));
  const windowAfter = Math.max(1, Math.min(20, Number(options.windowAfter) || 6));
  const anchorStep = Number(memory.source_step_idx);

  const entries = parseTranscriptEntries(transcriptPath);
  if (entries.length === 0) {
    return {
      ok: false,
      conversationId: convId,
      transcriptPath,
      error: `已在 ${transcriptPath} 中读取日志，但未解析出可读对话条目。`
    };
  }

  let selected;
  if (!Number.isNaN(anchorStep) && anchorStep >= 0 && entries.some((e) => e.stepIdx !== null)) {
    const low = Math.max(0, anchorStep - windowBefore);
    const high = anchorStep + windowAfter;
    selected = entries.filter((e) => e.stepIdx !== null && e.stepIdx >= low && e.stepIdx <= high);
    if (selected.length === 0) {
      const sorted = [...entries].sort((a, b) => Math.abs((a.stepIdx ?? 0) - anchorStep) - Math.abs((b.stepIdx ?? 0) - anchorStep));
      selected = sorted.slice(0, 6).sort((a, b) => (a.stepIdx ?? 0) - (b.stepIdx ?? 0));
    }
  } else {
    selected = entries.slice(-8);
  }

  const formatted = formatSelectedEntries(selected, maxChars);

  return {
    ok: true,
    memoryId: memory.id,
    conversationId: convId,
    transcriptPath,
    anchorStep: Number.isNaN(anchorStep) ? -1 : anchorStep,
    entryCount: formatted.length,
    excerpt: formatted.join('\n\n')
  };
}

/**
 * Read original dialogue excerpts directly by conversation ID (full UUID or 6+ char prefix).
 * Modes: 'recent' (default: opening + tail when long), 'start', or 'tail'.
 */
export function readConversationContext(convIdOrPrefix, options = {}) {
  const resolved = resolveTranscriptByConversationId(convIdOrPrefix, options);
  if (!resolved.transcriptPath) {
    return {
      ok: false,
      conversationId: resolved.conversationId || String(convIdOrPrefix || '').trim(),
      error: `未在本机找到匹配会话「${String(convIdOrPrefix || '').trim()}」的可读 transcript.jsonl 文件。`
    };
  }

  const maxChars = Math.max(400, Math.min(8000, Number(options.maxChars) || 3500));
  const mode = String(options.mode || 'recent').trim().toLowerCase();
  const entries = parseTranscriptEntries(resolved.transcriptPath);
  if (entries.length === 0) {
    return {
      ok: false,
      conversationId: resolved.conversationId,
      transcriptPath: resolved.transcriptPath,
      error: `会话 ${resolved.conversationId} 的日志中未解析出可读对话条目。`
    };
  }

  let selected;
  if (mode === 'start') {
    selected = entries.slice(0, 10);
  } else if (mode === 'tail') {
    selected = entries.slice(-10);
  } else if (entries.length <= 10) {
    selected = entries;
  } else {
    // Balanced view: opening context (first 2 entries) + closing context (last 6 entries)
    selected = [...entries.slice(0, 2), ...entries.slice(-6)];
  }

  const formatted = formatSelectedEntries(selected, maxChars);
  return {
    ok: true,
    conversationId: resolved.conversationId,
    transcriptPath: resolved.transcriptPath,
    totalEntries: entries.length,
    entryCount: formatted.length,
    excerpt: formatted.join('\n\n')
  };
}
