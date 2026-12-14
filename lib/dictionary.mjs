import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DICT_PATH = path.resolve(__dirname, '../hooks/config/dict-custom.default.json');
const DEFAULT_EXTRA_DICT_PATH = path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'dict-extra.json');

/**
 * Generic OS / dev directory segments stripped ONLY when found inside detected
 * multi-segment filesystem paths (inspired by dsh-living-memory c2PathToks).
 * Prevents /home/<user>/project/... from polluting token IDF across unrelated memories.
 */
const PATH_BOILERPLATE_SEGMENTS = new Set([
  'home', 'users', 'user', 'root', 'var', 'tmp', 'temp', 'opt', 'etc', 'usr',
  'local', 'bin', 'sbin', 'lib', 'lib64', 'share', 'mnt', 'media', 'srv',
  'proc', 'sys', 'dev', 'appdata', 'roaming', 'desktop', 'documents', 'downloads',
  'project', 'projects', 'workspace', 'workspaces', 'repo', 'repos',
  'src', 'dist', 'build', 'out', 'node_modules',
  '.gemini', '.config', '.local', 'antigravity', 'antigravity-cli', 'antigravity-ide',
  'config', 'plugins', 'brain', '.system_generated', 'logs', 'scratch'
]);

// Cache keyed by file paths + mtimes so editing dict-extra.json hot-reloads immediately
let dictCache = null;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getFileMtime(filePath) {
  if (!filePath) return -1;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Build a boundary-aware matcher for a single dictionary term:
 * - Pure ASCII terms use ASCII word boundaries so "bb" does not match "hobby"
 * - Slash-prefixed terms (e.g. "/bb", "/compact") require non-alnum left/right boundaries
 * - CJK+digit terms (e.g. "高16") guard trailing digits so "高16" does not match "高160"
 */
export function compileTermMatcher(rawTerm) {
  const term = String(rawTerm || '').trim().toLowerCase();
  if (!term) return null;
  const escaped = escapeRegExp(term);
  if (/^\/[a-z0-9_.-]+$/i.test(term)) {
    return new RegExp(`(?<![a-z0-9/])${escaped}(?![a-z0-9])`, 'i');
  }
  if (/^[a-z0-9][a-z0-9_.\s-]*$/i.test(term)) {
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
  }
  if (/[0-9]$/.test(term)) {
    return new RegExp(`${escaped}(?![0-9])`, 'i');
  }
  return new RegExp(escaped, 'i');
}

/**
 * Load merged dictionary (shipped defaults + optional user dict-extra.json).
 * Automatically hot-reloads whenever either file's mtime changes.
 */
export function loadDictionary({ defaultDictPath, extraDictPath } = {}) {
  if (String(process.env.NEKO_DICT_OFF || '').trim() === '1') {
    return { compounds: [], compoundMatchers: [], synonymGroups: [] };
  }

  const resolvedDefault = defaultDictPath !== undefined ? defaultDictPath : DEFAULT_DICT_PATH;
  const resolvedExtra = extraDictPath !== undefined
    ? extraDictPath
    : (String(process.env.NEKO_DICT_EXTRA_PATH || '').trim() || DEFAULT_EXTRA_DICT_PATH);

  const defMtime = getFileMtime(resolvedDefault);
  const extMtime = getFileMtime(resolvedExtra);
  const cacheKey = `${resolvedDefault}|${resolvedExtra}`;

  if (dictCache && dictCache.key === cacheKey && dictCache.defMtime === defMtime && dictCache.extMtime === extMtime) {
    return dictCache.dict;
  }

  const defData = readJsonSafe(resolvedDefault) || {};
  const extData = readJsonSafe(resolvedExtra) || {};

  const compoundSet = new Set();
  for (const list of [defData.compounds, extData.compounds]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const clean = String(item || '').trim().toLowerCase();
      if (clean.length >= 2) compoundSet.add(clean);
    }
  }

  const rawGroups = [];
  for (const list of [defData.synonyms, extData.synonyms]) {
    if (!Array.isArray(list)) continue;
    for (const grp of list) {
      if (!Array.isArray(grp)) continue;
      const terms = Array.from(new Set(
        grp.map((s) => String(s || '').trim().toLowerCase()).filter((s) => s.length >= 2)
      ));
      if (terms.length >= 2) {
        rawGroups.push(terms);
        for (const t of terms) compoundSet.add(t);
      }
    }
  }

  // Merge overlapping synonym groups (e.g., if user extends a default group in dict-extra.json)
  const mergedGroups = [];
  for (const grp of rawGroups) {
    const grpSet = new Set(grp);
    const overlapping = [];
    for (let i = 0; i < mergedGroups.length; i++) {
      if (mergedGroups[i].some((t) => grpSet.has(t))) overlapping.push(i);
    }
    if (overlapping.length === 0) {
      mergedGroups.push(grp);
    } else {
      const combined = new Set(grp);
      for (const idx of overlapping) {
        for (const t of mergedGroups[idx]) combined.add(t);
      }
      const keepIdx = overlapping[0];
      mergedGroups[keepIdx] = Array.from(combined);
      for (let k = overlapping.length - 1; k >= 1; k--) {
        mergedGroups.splice(overlapping[k], 1);
      }
    }
  }

  const synonymGroups = mergedGroups.map((terms) => ({
    canonical: terms[0],
    terms,
    matchers: terms.map((t) => ({ term: t, regex: compileTermMatcher(t) })).filter((x) => x.regex)
  }));

  const compounds = Array.from(compoundSet);
  const compoundMatchers = compounds
    .map((term) => ({ term, regex: compileTermMatcher(term) }))
    .filter((x) => x.regex);

  const dict = { compounds, compoundMatchers, synonymGroups };
  dictCache = { key: cacheKey, defMtime, extMtime, dict };
  return dict;
}

export function clearDictionaryCache() {
  dictCache = null;
}

/**
 * Clean detected multi-segment Unix/Windows file paths so OS home directories
 * (/home/<user>/, /Users/<user>/, C:\Users\<user>\) and boilerplate path folders
 * do not leak into lexical tokens, while preserving repo names and basenames.
 */
export function stripPathBoilerplate(text) {
  if (!text) return '';
  const cleanSegments = (rawPath) => {
    const segments = rawPath.split(/[\\/]+/).filter(Boolean);
    if (segments.length < 2) return rawPath;
    const kept = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const lower = seg.toLowerCase();
      // Drop drive letters like C:
      if (i === 0 && /^[a-z]:$/i.test(seg)) continue;
      // Drop OS user home prefix: /home/<username>, /Users/<username>, C:\Users\<username>
      if ((lower === 'home' || lower === 'users') && i + 1 < segments.length) {
        i++; // also skip username segment immediately following home/users
        continue;
      }
      if (PATH_BOILERPLATE_SEGMENTS.has(lower)) continue;
      kept.push(seg);
    }
    return kept.length > 0 ? ` ${kept.join(' ')} ` : ' ';
  };

  // 1. Windows multi-segment paths (at least 2 backslashes): C:\Users\foo\bar.txt
  let out = String(text).replace(
    /\b[A-Za-z]:\\(?:[^\s\\/:*?"<>|,，。；;'"()（）\[\]]+\\)+[^\s\\/:*?"<>|,，。；;'"()（）\[\]]*/g,
    (match) => cleanSegments(match)
  );

  // 2. Unix multi-segment paths (at least 2 slashes, avoiding URLs after ':' and single slash commands like /bb)
  out = out.replace(
    /(?<![A-Za-z0-9_.:/])(?:~|\/)(?:[A-Za-z0-9._\-\u4e00-\u9fff]+\/)+[A-Za-z0-9._\-\u4e00-\u9fff]*/g,
    (match) => cleanSegments(match)
  );

  return out;
}

/**
 * Find compound dictionary terms present in raw text so long Chinese/mixed terms
 * (e.g. "高十六烷值柴油", "高16", "hooks.json", "上下文压缩") stay intact as tokens.
 */
export function extractCompoundTerms(text, dict = loadDictionary()) {
  if (!text || !dict?.compoundMatchers?.length) return [];
  const raw = String(text);
  const hits = [];
  for (const { term, regex } of dict.compoundMatchers) {
    if (regex.test(raw)) hits.push(term);
  }
  return hits;
}

/**
 * Identify synonym groups triggered by the query so recall() can match equivalent
 * terms in memories without inflating the query denominator (totalWeight).
 */
export function matchQuerySynonymGroups(rawQuery, dict = loadDictionary()) {
  if (!rawQuery || !dict?.synonymGroups?.length) return [];
  const raw = String(rawQuery);
  const matched = [];
  for (const group of dict.synonymGroups) {
    const queryHits = [];
    for (const { term, regex } of group.matchers) {
      if (regex.test(raw)) queryHits.push(term);
    }
    if (queryHits.length > 0) {
      matched.push({
        canonical: group.canonical,
        queryTerms: queryHits,
        allTerms: group.terms,
        matchers: group.matchers
      });
    }
  }
  return matched;
}
