import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ALLOWED_ROOTS = [
  path.join(os.homedir(), '.gemini')
];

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

export function resolveEpisodicTranscriptPath(memory, options = {}) {
  const candidates = [];
  if (memory?.source_transcript_path) {
    candidates.push(String(memory.source_transcript_path).trim());
  }
  const convId = String(memory?.source_conversation_id || '').trim();
  if (convId && /^[a-zA-Z0-9_-]{6,128}$/.test(convId)) {
    const homeGemini = path.join(os.homedir(), '.gemini');
    for (const productDir of ['antigravity-cli', 'antigravity', 'antigravity-ide']) {
      candidates.push(path.join(homeGemini, productDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'));
      candidates.push(path.join(homeGemini, productDir, 'brain', convId, 'transcript.jsonl'));
    }
  }

  const allowDirs = [...DEFAULT_ALLOWED_ROOTS];
  const envAllow = String(process.env.NEKO_EPISODIC_ALLOW_DIR || '').trim();
  if (envAllow) allowDirs.push(envAllow);
  if (Array.isArray(options.allowDirs)) allowDirs.push(...options.allowDirs);

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    if (!candidate.endsWith('.jsonl')) continue;
    const permitted = allowDirs.some((dir) => fs.existsSync(dir) && isPathInsideDir(candidate, dir));
    if (permitted) return candidate;
  }
  return '';
}

function cleanUserContent(raw) {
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

function extractDialogueEntry(obj) {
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
      // Nearest entries around anchorStep
      const sorted = [...entries].sort((a, b) => Math.abs((a.stepIdx ?? 0) - anchorStep) - Math.abs((b.stepIdx ?? 0) - anchorStep));
      selected = sorted.slice(0, 6).sort((a, b) => (a.stepIdx ?? 0) - (b.stepIdx ?? 0));
    }
  } else {
    selected = entries.slice(-8);
  }

  const formatted = [];
  let usedChars = 0;
  for (const e of selected) {
    const stepTag = e.stepIdx !== null ? `#${e.stepIdx}` : '';
    const snippet = e.text.length > 700 ? `${e.text.slice(0, 700)}…` : e.text;
    const block = `[${e.role}${stepTag ? ` step ${stepTag}` : ''}] ${snippet}`;
    if (usedChars + block.length + 2 > maxChars && formatted.length > 0) break;
    formatted.push(block);
    usedChars += block.length + 2;
  }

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
