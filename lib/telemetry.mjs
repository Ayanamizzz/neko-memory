import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_METRICS_PATH = path.join(os.homedir(), '.gemini', 'antigravity', 'neko_memory', 'hook-metrics.json');
const MAX_RECENT_EVENTS = 10;

export function resolveMetricsPath() {
  const override = String(process.env.NEKO_HOOK_METRICS_PATH || '').trim();
  return override || DEFAULT_METRICS_PATH;
}

function createEmptyMetrics() {
  return {
    version: '1.2.0',
    updatedAt: 0,
    counters: {
      sessionStartInjected: 0,
      preInvocationInjected: 0,
      preInvocationSkippedExempt: 0,
      preInvocationSkippedDedup: 0,
      preInvocationNoMatch: 0,
      compactBridges: 0,
      guardDenied: 0,
      anchorsAttached: 0,
      stopIndexed: 0,
      totalInjectedBytes: 0,
      totalInjectedItems: 0,
      totalElapsedMs: 0,
      recordedEvents: 0
    },
    recent: []
  };
}

export function readHookMetrics(metricsPath = resolveMetricsPath()) {
  if (!metricsPath || !fs.existsSync(metricsPath)) {
    return createEmptyMetrics();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
    const base = createEmptyMetrics();
    return {
      ...base,
      ...parsed,
      counters: {
        ...base.counters,
        ...(parsed?.counters || {})
      },
      recent: Array.isArray(parsed?.recent) ? parsed.recent.slice(-MAX_RECENT_EVENTS) : []
    };
  } catch {
    return createEmptyMetrics();
  }
}

/**
 * Record bounded aggregate hook metrics (< 2 KB JSON file, never append-only).
 * Intentionally skips ultra-high-frequency no-ops (mid-turn freeze, unrelated tools)
 * to keep disk writes minimal and SSD-friendly.
 */
export function recordHookMetric(event, meta = {}, options = {}) {
  if (String(process.env.NEKO_HOOK_METRICS_OFF || '').trim() === '1') return;
  const action = String(meta.action || '');
  // Never hit disk for mid-turn freeze or non-target PreToolUse passes
  if (!action || action === 'skip_mid_turn_freeze' || action === 'not_target_tool' || action === 'disabled' || action === 'allowed') {
    return;
  }

  const metricsPath = options.metricsPath || resolveMetricsPath();
  try {
    const data = readHookMetrics(metricsPath);
    const c = data.counters;
    const elapsedMs = Math.max(0, Number(meta.elapsedMs) || 0);
    const bytes = Math.max(0, Number(meta.bytes) || 0);
    const itemCount = Array.isArray(meta.injectedIds) ? meta.injectedIds.length : 0;

    c.recordedEvents += 1;
    c.totalElapsedMs += elapsedMs;

    if (event === 'SessionStart' && action === 'injected') {
      c.sessionStartInjected += 1;
      c.totalInjectedBytes += bytes;
      c.totalInjectedItems += itemCount;
    } else if (event === 'PreInvocation') {
      if (action === 'injected') {
        c.preInvocationInjected += 1;
        c.totalInjectedBytes += bytes;
        c.totalInjectedItems += itemCount;
        if (meta.compacted) c.compactBridges += 1;
      } else if (action.startsWith('skip_')) {
        c.preInvocationSkippedExempt += 1;
      } else if (action === 'dedup_skipped') {
        c.preInvocationSkippedDedup += 1;
      } else if (action === 'no_match') {
        c.preInvocationNoMatch += 1;
      }
    } else if (event === 'PreToolUse') {
      if (action === 'denied') c.guardDenied += 1;
      else if (action === 'allowed_with_anchor') c.anchorsAttached += 1;
    } else if (event === 'Stop') {
      if (action === 'indexed') c.stopIndexed += 1;
    }

    // Keep ring buffer only for high-signal actions (injections, denials, anchor writes)
    if (action === 'injected' || action === 'denied' || action === 'allowed_with_anchor') {
      const entry = {
        ts: Date.now(),
        event,
        action,
        elapsedMs
      };
      if (bytes > 0) entry.bytes = bytes;
      if (itemCount > 0) entry.ids = meta.injectedIds;
      if (meta.compacted) entry.compacted = true;
      if (meta.ruleId) entry.ruleId = meta.ruleId;
      data.recent.push(entry);
      if (data.recent.length > MAX_RECENT_EVENTS) {
        data.recent = data.recent.slice(-MAX_RECENT_EVENTS);
      }
    }

    data.updatedAt = Date.now();
    fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
    const tmp = `${metricsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, metricsPath);
  } catch {
    // telemetry must never break hook execution
  }
}

export function formatMetricsSummary(metrics) {
  const c = metrics?.counters || {};
  const avgMs = c.recordedEvents > 0 ? (c.totalElapsedMs / c.recordedEvents).toFixed(1) : '0.0';
  return [
    `Hook 统计：启动注入 ${c.sessionStartInjected || 0} 次 | 回合自动召回 ${c.preInvocationInjected || 0} 次（压缩桥接 ${c.compactBridges || 0} 次）`,
    `省流过滤：短回复跳过 ${c.preInvocationSkippedExempt || 0} 次 | 冷却去重 ${c.preInvocationSkippedDedup || 0} 次 | 安全闸拦截 ${c.guardDenied || 0} 次 | 情景锚点写入 ${c.anchorsAttached || 0} 次 | 会话索引 ${c.stopIndexed || 0} 次`,
    `资源开销：累计注入 ${c.totalInjectedItems || 0} 条（${c.totalInjectedBytes || 0} B）| 平均耗时 ${avgMs} ms`
  ].join('\n');
}
