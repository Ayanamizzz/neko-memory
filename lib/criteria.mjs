import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CRITERIA_PATH = path.resolve(__dirname, '../hooks/config/criteria-rules.default.json');
const DEFAULT_USER_CRITERIA_PATH = path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'criteria-rules.json');

const FALLBACK_CRITERIA = {
  exemptShortExact: [
    '好', '好的', '好呀', '嗯', '嗯嗯', '行', '可以', '收到', '谢谢', '继续',
    'ok', 'okay', 'yes', 'no', 'yep', 'sure', 'thanks', 'thx', 'continue', 'go', 'done'
  ],
  exemptShortPatterns: [
    '^/[a-zA-Z0-9_-]+(?:\\s.*)?$',
    '^[a-dA-D1-9][.、)）]?$',
    '^[\\s\\p{P}\\p{S}]+$'
  ],
  minQueryChars: 2,
  maxQueryChars: 260,
  minRecallScore: 0.25,
  maxInjectItems: 2,
  turnCapBytes: 1000,
  dedupCooldownTurns: 3,
  weakSingleTerms: [
    'token', 'api', 'key', 'config', 'file', 'path', 'data', 'code', 'test', 'log',
    '配置', '文件', '路径', '方案', '修改', '更新', '命令', '问题', '方法', '脚本',
    '项目', '仓库', '服务', '数据', '规则', '本地', '目录', '内容', '使用', '支持',
    '系统', '工作', '工具', '密码', '密钥', '凭据', '方块', '记录', '信息', '设置'
  ],
  sessionStart: {
    capBytes: 2200,
    recentSessionsCapBytes: 550,
    projectNotesCapBytes: 550,
    maxRecentSessions: 5,
    recentSessionDays: 14,
    maxProjectNotes: 4,
    projectNoteDays: 14,
    maxHandoffs: 1,
    minHandoffFreshness: 0.2,
    maxCoreItems: 4,
    maxBulletBytes: 240,
    minCoreImportance: 4,
    coreCategories: ['preference', 'pitfall', 'decision']
  }
};

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function loadCriteria({ userCriteriaPath, defaultCriteriaPath } = {}) {
  const resolvedDefault = defaultCriteriaPath !== undefined ? defaultCriteriaPath : DEFAULT_CRITERIA_PATH;
  const resolvedUser = userCriteriaPath !== undefined
    ? userCriteriaPath
    : (String(process.env.NEKO_CRITERIA_RULES_PATH || '').trim() || DEFAULT_USER_CRITERIA_PATH);

  const def = readJsonSafe(resolvedDefault) || {};
  const usr = readJsonSafe(resolvedUser) || {};

  const merged = {
    ...FALLBACK_CRITERIA,
    ...def,
    ...usr,
    sessionStart: {
      ...FALLBACK_CRITERIA.sessionStart,
      ...(def.sessionStart || {}),
      ...(usr.sessionStart || {})
    }
  };

  merged._exemptExactSet = new Set(
    (Array.isArray(merged.exemptShortExact) ? merged.exemptShortExact : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  merged._exemptRegexes = (Array.isArray(merged.exemptShortPatterns) ? merged.exemptShortPatterns : [])
    .map((p) => {
      try {
        return new RegExp(String(p), 'u');
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  merged._weakSingleTermSet = new Set(
    (Array.isArray(merged.weakSingleTerms) ? merged.weakSingleTerms : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );

  return merged;
}

/**
 * Guard against noisy passive auto-recall triggered by a single generic term
 * (e.g. asking "会多消耗 token 吗" matching unrelated memories that mention "不上传 Token").
 * Explicit MCP recall is unaffected; only passive PreInvocation uses this filter.
 */
export function isWeakSingleTermHit(memory, criteria = loadCriteria()) {
  const terms = Array.isArray(memory?.matched_terms) ? memory.matched_terms : [];
  if (terms.length !== 1) return false;
  const raw = String(terms[0] || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw.includes('≈')) {
    const parts = raw.split('≈').map((p) => p.trim()).filter(Boolean);
    return parts.some((p) => criteria._weakSingleTermSet?.has(p));
  }
  return Boolean(criteria._weakSingleTermSet?.has(raw));
}

/**
 * Strip fenced code blocks and collapse whitespace so pasted logs/code do not
 * drown out the user's actual recall intent.
 */
export function sanitizeRecallQuery(rawInput, maxChars = 260) {
  let text = String(rawInput || '').trim();
  if (!text) return '';
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`[^`]{40,}`/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars).trim();
  }
  return text;
}

/**
 * Gate whether a user turn warrants passive auto-recall.
 * Mirrors dsh-living-memory's exemptShort + intentGate philosophy:
 * zero tokens spent on trivial acknowledgements or slash commands.
 */
export function shouldAutoRecall(rawInput, criteria = loadCriteria()) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return { allowed: false, reason: 'empty', query: '' };

  // Check slash commands & single-option replies against raw trimmed input first
  for (const re of criteria._exemptRegexes || []) {
    if (re.test(trimmed)) return { allowed: false, reason: 'exempt_pattern', query: '' };
  }

  // Strip trailing punctuation/emoji for short acknowledgement check
  const normalized = trimmed.replace(/[！!。.,，?？~～\s]+$/gu, '').toLowerCase();
  if (!normalized) return { allowed: false, reason: 'punctuation_only', query: '' };
  if (criteria._exemptExactSet?.has(normalized)) {
    return { allowed: false, reason: 'exempt_short', query: '' };
  }

  const query = sanitizeRecallQuery(trimmed, Number(criteria.maxQueryChars) || 260);
  const meaningfulChars = query.replace(/[\s\p{P}\p{S}]/gu, '');
  const minChars = Math.max(1, Number(criteria.minQueryChars) || 2);
  if (meaningfulChars.length < minChars) {
    return { allowed: false, reason: 'too_short', query: '' };
  }

  return { allowed: true, reason: 'intent_gate_pass', query };
}

export function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const limit = Math.max(0, maxBytes - suffixBytes);
  let out = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  return out + suffix;
}

export function formatMemoryBullet(m, maxLineBytes = 420) {
  const content = String(m.content || '').replace(/\s+/g, ' ').trim();
  const metaParts = [`#${m.id}`, m.category || 'fact'];
  if (m.time_label) metaParts.push(m.time_label);
  if (m.workspace) metaParts.push(`ws:${m.workspace}`);
  if (m.source_conversation_id) metaParts.push(`anchor:${String(m.source_conversation_id).slice(0, 8)}`);
  const prefix = `- [${metaParts.join(' | ')}] `;
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  const bodyBudget = Math.max(40, maxLineBytes - prefixBytes);
  return prefix + truncateUtf8(content, bodyBudget);
}

/**
 * Format memories into a bounded XML-tagged system message strictly capped by UTF-8 bytes
 * (inspired by dsh-living-memory INJECT_TURN_CAP_BYTES).
 */
export function buildBoundedInjection({ tag, header, footer = '', memories, capBytes = 1400 }) {
  if (!Array.isArray(memories) || memories.length === 0) return { text: '', includedIds: [], bytes: 0 };

  const open = `<${tag}>\n${header}\n`;
  const close = footer ? `\n${footer}\n</${tag}>` : `\n</${tag}>`;
  const frameBytes = Buffer.byteLength(open + close, 'utf8');
  const budget = Math.max(120, Number(capBytes) || 1400);

  const lines = [];
  const includedIds = [];
  let usedBytes = frameBytes;

  for (const m of memories) {
    const remaining = budget - usedBytes - (lines.length > 0 ? 1 : 0);
    if (remaining < 64) break;
    const line = formatMemoryBullet(m, Math.min(460, remaining));
    const lineBytes = Buffer.byteLength(line, 'utf8') + (lines.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > budget) break;
    lines.push(line);
    includedIds.push(m.id);
    usedBytes += lineBytes;
  }

  if (lines.length === 0) return { text: '', includedIds: [], bytes: 0 };
  const text = `${open}${lines.join('\n')}${close}`;
  return {
    text,
    includedIds,
    bytes: Buffer.byteLength(text, 'utf8')
  };
}

/**
 * Format multi-section startup context with per-section byte budgets and a strict total cap.
 * Each section: { title: string, items: Array<{ text: string, id?: number }>, capBytes: number, maxLineBytes?: number }
 */
export function buildSectionedInjection({ tag, header, footer = '', sections = [], capBytes = 2200 }) {
  const open = `<${tag}>\n${header}\n`;
  const close = footer ? `\n${footer}\n</${tag}>` : `\n</${tag}>`;
  const frameBytes = Buffer.byteLength(open + close, 'utf8');
  const totalBudget = Math.max(200, Number(capBytes) || 2200);

  const renderedSections = [];
  const includedIds = [];
  const sectionCounts = [];
  let usedTotal = frameBytes;

  for (const sec of sections) {
    const items = Array.isArray(sec?.items) ? sec.items : [];
    if (items.length === 0) {
      sectionCounts.push(0);
      continue;
    }
    const titleLine = sec.title ? `${sec.title}\n` : '';
    const sepBytes = renderedSections.length > 0 ? 1 : 0;
    const availableTotal = totalBudget - usedTotal - sepBytes;
    const secCap = Math.min(availableTotal, Math.max(80, Number(sec.capBytes) || availableTotal));
    const titleBytes = Buffer.byteLength(titleLine, 'utf8');
    if (secCap <= titleBytes + 32) {
      sectionCounts.push(0);
      continue;
    }

    const lines = [];
    let secUsed = titleBytes;
    const maxLineBytes = Math.max(64, Number(sec.maxLineBytes) || 240);

    for (const item of items) {
      const lineSep = lines.length > 0 ? 1 : 0;
      const remaining = secCap - secUsed - lineSep;
      if (remaining < 48) break;
      const line = truncateUtf8(String(item.text || ''), Math.min(maxLineBytes, remaining));
      const lineBytes = Buffer.byteLength(line, 'utf8') + lineSep;
      if (secUsed + lineBytes > secCap) break;
      lines.push(line);
      if (item.id !== undefined && item.id !== null) includedIds.push(item.id);
      secUsed += lineBytes;
    }

    if (lines.length > 0) {
      renderedSections.push(`${titleLine}${lines.join('\n')}`);
      usedTotal += sepBytes + secUsed;
    }
    sectionCounts.push(lines.length);
  }

  if (renderedSections.length === 0) {
    return { text: '', includedIds: [], sectionCounts, bytes: 0 };
  }

  const text = `${open}${renderedSections.join('\n')}${close}`;
  return {
    text,
    includedIds,
    sectionCounts,
    bytes: Buffer.byteLength(text, 'utf8')
  };
}
