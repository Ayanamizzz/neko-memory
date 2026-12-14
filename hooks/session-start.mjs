#!/usr/bin/env node
import fs from 'node:fs';
import { NekoMemoryStore, resolveDefaultDbPath } from '../lib/memory-store.mjs';
import { loadCriteria, buildBoundedInjection } from '../lib/criteria.mjs';
import { recordHookMetric } from '../lib/telemetry.mjs';
import {
  isMainModule,
  readStdinJson,
  writeJsonStdout,
  debugLog,
  isEnvFlagOn,
  extractWorkspaceHint,
  loadConversationHookState,
  saveConversationHookState
} from '../lib/hook-utils.mjs';

export function runSessionStart(payload = {}, options = {}) {
  const started = Date.now();
  if (isEnvFlagOn('NEKO_HOOKS_OFF') || isEnvFlagOn('NEKO_SESSION_START_OFF')) {
    return { output: {}, meta: { action: 'disabled', elapsedMs: Date.now() - started } };
  }

  const dbPath = options.dbPath || resolveDefaultDbPath();
  if (!fs.existsSync(dbPath)) {
    return { output: {}, meta: { action: 'no_db', elapsedMs: Date.now() - started } };
  }

  const criteria = options.criteria || loadCriteria(options);
  const cfg = criteria.sessionStart || {};
  const workspaceHint = extractWorkspaceHint(payload).toLowerCase();
  const coreCatSet = new Set(Array.isArray(cfg.coreCategories) ? cfg.coreCategories : ['preference', 'pitfall', 'decision']);
  const maxHandoffs = Math.max(0, Number(cfg.maxHandoffs ?? 2));
  const minHandoffFreshness = Number(cfg.minHandoffFreshness ?? 0.2);
  const maxCoreItems = Math.max(0, Number(cfg.maxCoreItems ?? 4));
  const minCoreImportance = Number(cfg.minCoreImportance ?? 4);

  const store = new NekoMemoryStore(dbPath);
  try {
    const selected = [];
    const seenIds = new Set();

    if (maxHandoffs > 0) {
      const handoffs = store.list({ category: 'handoff', sort: 'newest', limit: 10 })
        .filter((m) => m.freshness >= minHandoffFreshness);
      for (const h of handoffs) {
        if (selected.length >= maxHandoffs) break;
        selected.push(h);
        seenIds.add(h.id);
      }
    }

    if (maxCoreItems > 0) {
      const allActive = store.list({ sort: 'importance', limit: 80 })
        .filter((m) => !seenIds.has(m.id) && coreCatSet.has(m.category) && Number(m.importance) >= minCoreImportance);

      allActive.sort((a, b) => {
        const aWs = workspaceHint && String(a.workspace || '').toLowerCase() === workspaceHint ? 1 : 0;
        const bWs = workspaceHint && String(b.workspace || '').toLowerCase() === workspaceHint ? 1 : 0;
        if (aWs !== bWs) return bWs - aWs;
        if (b.importance !== a.importance) return b.importance - a.importance;
        return b.freshness - a.freshness;
      });

      let coreAdded = 0;
      for (const item of allActive) {
        if (coreAdded >= maxCoreItems) break;
        selected.push(item);
        seenIds.add(item.id);
        coreAdded++;
      }
    }

    if (selected.length === 0) {
      return { output: {}, meta: { action: 'empty_selection', elapsedMs: Date.now() - started } };
    }

    const built = buildBoundedInjection({
      tag: 'neko-memory-session',
      header: '以下为会话启动自动载入的本地长期记忆（交接摘要与高优先级约定，只读背景参考）：',
      footer: '如需更多历史细节，请按需调用 neko_memory_recall。',
      memories: selected,
      capBytes: Number(cfg.capBytes) || 1400
    });

    if (!built.text) {
      return { output: {}, meta: { action: 'budget_empty', elapsedMs: Date.now() - started } };
    }

    // Seed turn dedup state so Turn 1 does not immediately duplicate these exact IDs
    const { filePath, convId } = loadConversationHookState(payload);
    if (filePath) {
      const recentById = {};
      for (const id of built.includedIds) recentById[String(id)] = 0;
      saveConversationHookState(filePath, convId, {
        turnSeq: 0,
        lastStepCount: 0,
        recentById
      });
    }

    const output = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: built.text
          }
        }
      ]
    };

    return {
      output,
      meta: {
        action: 'injected',
        injectedIds: built.includedIds,
        bytes: built.bytes,
        elapsedMs: Date.now() - started
      }
    };
  } finally {
    store.db.close();
  }
}

async function main() {
  const payload = await readStdinJson();
  try {
    const { output, meta } = runSessionStart(payload);
    recordHookMetric('SessionStart', meta);
    debugLog('SessionStart', meta);
    writeJsonStdout(output);
  } catch (err) {
    debugLog('SessionStart', { action: 'error', message: err.message });
    writeJsonStdout({});
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
