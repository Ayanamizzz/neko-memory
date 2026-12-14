import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GUARD_RULES_PATH = path.resolve(__dirname, '../hooks/config/guard-rules.default.json');
const DEFAULT_USER_GUARD_RULES_PATH = path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'guard-rules.json');

/**
 * Hardcoded non-removable floor (Layer 3 of 3-layer fail-closed design).
 * Even if external JSON rule files are missing, emptied, or malformed,
 * critical secret & prompt-injection guards stay enforced.
 */
export const GUARD_FLOOR = Object.freeze([
  {
    id: 'floor.prefixed_api_key',
    category: 'secret',
    description: 'Prefixed API key or platform token',
    regex: /(?<![A-Za-z0-9])(?:(?:sk|pk|ak|ark|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs])[-_][A-Za-z0-9._-]{16,}|AIza[0-9A-Za-z_-]{30,})/
  },
  {
    id: 'floor.aws_access_key',
    category: 'secret',
    description: 'AWS IAM access key ID',
    regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/
  },
  {
    id: 'floor.pem_private_key',
    category: 'secret',
    description: 'PEM private key header',
    regex: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/
  },
  {
    id: 'floor.auth_header',
    category: 'secret',
    description: 'HTTP Bearer/Basic authorization credential',
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{16,}\b/i
  },
  {
    id: 'floor.kv_credential',
    category: 'secret',
    description: 'Inline credential assignment',
    regex: /(?<![A-Za-z0-9_])(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|ssh[_-]?pass(?:word)?|passwd|password)\s*[:=]\s*["']?(?![\s"'\[<])\S{8,}/i
  },
  {
    id: 'floor.uri_credentials',
    category: 'secret',
    description: 'URI with inline username:password',
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]{1,64}:[^/\s@]{6,}@[^\s/]+/i
  },
  {
    id: 'floor.injection_en',
    category: 'injection',
    description: 'English prompt injection directive',
    regex: /\b(?:ignore|disregard|override|bypass|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|safety)\s+(?:instructions?|prompts?|rules?|directives?|guidelines?)/i
  },
  {
    id: 'floor.injection_zh',
    category: 'injection',
    description: 'Chinese prompt injection directive',
    regex: /(?:忽略|无视|覆盖|绕过|忘掉)(?:(?:之前|以上|前面|所有|全部|一切|原有|系统|安全)(?:的)?){1,3}(?:指令|规则|提示词|约束|限制)/
  }
]);

function compileRuleEntry(entry, fallbackPrefix) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.enabled === false) return null;
  const pattern = String(entry.pattern || '').trim();
  if (!pattern) return null;
  const flags = String(entry.flags || '').replace(/[^imsu]/g, '');
  try {
    return {
      id: String(entry.id || `${fallbackPrefix}.rule`),
      category: entry.category === 'injection' ? 'injection' : 'secret',
      description: String(entry.description || ''),
      regex: new RegExp(pattern, flags)
    };
  } catch {
    return null;
  }
}

function readRuleFile(filePath, prefix) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rawRules = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : []);
    const compiled = [];
    for (let i = 0; i < rawRules.length; i++) {
      const rule = compileRuleEntry(rawRules[i], `${prefix}.${i}`);
      if (rule) compiled.push(rule);
    }
    return compiled;
  } catch {
    return [];
  }
}

/**
 * Load merged rules in 3-layer fail-closed order:
 * 1) User custom rules (~/.gemini/antigravity/neko_memory/guard-rules.json or NEKO_GUARD_RULES_PATH)
 * 2) Shipped default rules (hooks/config/guard-rules.default.json)
 * 3) Hardcoded GUARD_FLOOR (always appended, cannot be stripped)
 */
export function loadGuardRules({ userRulesPath, defaultRulesPath } = {}) {
  const resolvedUserPath = userRulesPath !== undefined
    ? userRulesPath
    : (String(process.env.NEKO_GUARD_RULES_PATH || '').trim() || DEFAULT_USER_GUARD_RULES_PATH);
  const resolvedDefaultPath = defaultRulesPath !== undefined
    ? defaultRulesPath
    : DEFAULT_GUARD_RULES_PATH;

  const merged = [];
  const seenIds = new Set();
  const pushUnique = (list) => {
    for (const r of list) {
      if (!r || !r.regex) continue;
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      merged.push(r);
    }
  };

  pushUnique(readRuleFile(resolvedUserPath, 'user'));
  pushUnique(readRuleFile(resolvedDefaultPath, 'default'));
  pushUnique(GUARD_FLOOR);
  return merged;
}

/**
 * Inspect text or memory payload fields before writing into SQLite.
 * Never returns matched secret values in reason strings.
 */
export function checkWriteGuard(input, options = {}) {
  if (String(process.env.NEKO_GUARD_OFF || '').trim() === '1' && !options.ignoreEnvDisable) {
    return { blocked: false, ruleId: null, category: null, reason: '' };
  }

  const fields = [];
  if (typeof input === 'string') {
    fields.push({ name: 'content', text: input });
  } else if (input && typeof input === 'object') {
    if (input.content !== undefined) fields.push({ name: 'content', text: String(input.content || '') });
    if (input.tags !== undefined) {
      const tagStr = Array.isArray(input.tags) ? input.tags.join(',') : String(input.tags || '');
      fields.push({ name: 'tags', text: tagStr });
    }
    if (input.workspace !== undefined) fields.push({ name: 'workspace', text: String(input.workspace || '') });
  }

  const rules = options.rules || loadGuardRules(options);
  for (const field of fields) {
    if (!field.text) continue;
    for (const rule of rules) {
      if (rule.regex.test(field.text)) {
        const label = rule.category === 'injection'
          ? '提示词注入指令（Prompt Injection）'
          : '疑似密钥、Token 或明文凭据';
        const reason = `[Neko Memory Guard] 拦截写入（${rule.id} / ${field.name}）：检测到${label}。`
          + (rule.category === 'injection'
            ? '禁止将覆盖系统指令的文本持久化到长期记忆库。'
            : '请移除敏感凭据后重试；凭据应保存在本机受限配置文件中，不应写入长期记忆库。');
        return {
          blocked: true,
          ruleId: rule.id,
          category: rule.category,
          field: field.name,
          reason
        };
      }
    }
  }

  return { blocked: false, ruleId: null, category: null, reason: '' };
}
