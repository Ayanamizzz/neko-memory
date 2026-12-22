#!/usr/bin/env node
import fs from 'node:fs';
import { NekoMemoryStore, resolveDefaultDbPath } from '../lib/memory-store.mjs';
import { loadCriteria, formatMemoryBullet, buildSectionedInjection } from '../lib/criteria.mjs';
import {
  listRecentSessions,
  readRecentProjectNotes,
  formatSessionLine,
  formatProjectNoteLine
} from '../lib/timeline.mjs';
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

  const criteria = options.criteria || loadCriteria(options);
  const cfg = criteria.sessionStart || {};
  const workspaceHint = extractWorkspaceHint(payload).toLowerCase();
  const coreCatSet = new Set(Array.isArray(cfg.coreCategories) ? cfg.coreCategories : ['preference', 'pitfall', 'decision']);
  const maxHandoffs = Math.max(0, Number(cfg.maxHandoffs ?? 1));
  const minHandoffFreshness = Number(cfg.minHandoffFreshness ?? 0.2);
  const maxCoreItems = Math.max(0, Number(cfg.maxCoreItems ?? 4));
  const minCoreImportance = Number(cfg.minCoreImportance ?? 4);
  const maxBulletBytes = Math.max(120, Number(cfg.maxBulletBytes ?? 240));
  const totalCapBytes = Math.max(400, Number(cfg.capBytes) || 2200);

  // 1. Recent conversation timeline (self-healing from sessions-index.json + local brain transcripts)
  let recentSessions = [];
  const maxRecentSessions = Math.max(0, Number(cfg.maxRecentSessions ?? 5));
  if (!isEnvFlagOn('NEKO_TIMELINE_OFF') && maxRecentSessions > 0) {
    try {
      recentSessions = listRecentSessions({
        limit: maxRecentSessions,
        days: Number(cfg.recentSessionDays ?? 14),
        excludeConversationId: payload.conversationId || '',
        indexPath: options.sessionIndexPath,
        brainDirs: options.brainDirs,
        persistScan: options.persistScan,
        now: options.now
      });
    } catch {
      recentSessions = [];
    }
  }

  // 2. Recent pj (takina-workspace) project handoff notes (read-only, fail-open)
  let projectNotes = [];
  const maxProjectNotes = Math.max(0, Number(cfg.maxProjectNotes ?? 4));
  if (!isEnvFlagOn('NEKO_PJ_BRIDGE_OFF') && maxProjectNotes > 0) {
    try {
      projectNotes = readRecentProjectNotes({
        limit: maxProjectNotes,
        days: Number(cfg.projectNoteDays ?? 14),
        pjDbPath: options.pjDbPath,
        now: options.now
      });
    } catch {
      projectNotes = [];
    }
  }

  // 3. Long-term memories from SQLite (latest handoff + high-importance preferences/decisions)
  const dbPath = options.dbPath || resolveDefaultDbPath();
  const selectedMemories = [];
  const seenIds = new Set();

  if (dbPath && fs.existsSync(dbPath)) {
    const store = new NekoMemoryStore(dbPath, { readOnly: true });
    try {
      if (maxCoreItems > 0) {
        const allActive = store.list({ sort: 'importance', limit: 80 })
          .filter((m) => coreCatSet.has(m.category) && Number(m.importance) >= minCoreImportance);

        allActive.sort((a, b) => {
          const aWs = workspaceHint && String(a.workspace || '').toLowerCase() === workspaceHint ? 1 : 0;
          const bWs = workspaceHint && String(b.workspace || '').toLowerCase() === workspaceHint ? 1 : 0;
          if (aWs !== bWs) return bWs - aWs;
          const aPref = a.category === 'preference' ? 1 : 0;
          const bPref = b.category === 'preference' ? 1 : 0;
          if (aPref !== bPref) return bPref - aPref;
          if (b.importance !== a.importance) return b.importance - a.importance;
          return b.freshness - a.freshness;
        });

        let coreAdded = 0;
        for (const item of allActive) {
          if (coreAdded >= maxCoreItems) break;
          selectedMemories.push(item);
          seenIds.add(item.id);
          coreAdded++;
        }
      }

      if (maxHandoffs > 0) {
        const handoffs = store.list({ category: 'handoff', sort: 'newest', limit: 10 })
          .filter((m) => !seenIds.has(m.id) && m.freshness >= minHandoffFreshness);
        let handoffAdded = 0;
        for (const h of handoffs) {
          if (handoffAdded >= maxHandoffs) break;
          selectedMemories.push(h);
          seenIds.add(h.id);
          handoffAdded++;
        }
      }
    } finally {
      store.db.close();
    }
  }

  if (recentSessions.length === 0 && projectNotes.length === 0 && selectedMemories.length === 0) {
    return {
      output: {},
      meta: { action: fs.existsSync(dbPath) ? 'empty_selection' : 'no_db', elapsedMs: Date.now() - started }
    };
  }

  const sessionsCap = Number(cfg.recentSessionsCapBytes) || 550;
  const projectsCap = Number(cfg.projectNotesCapBytes) || 550;

  const sections = [
    {
      title: '【近期对话时间线】',
      capBytes: sessionsCap,
      maxLineBytes: 150,
      items: recentSessions.map((s) => ({ text: formatSessionLine(s) }))
    },
    {
      title: '【近期项目动态 (pj)】',
      capBytes: projectsCap,
      maxLineBytes: 160,
      items: projectNotes.map((n) => ({ text: formatProjectNoteLine(n) }))
    },
    {
      title: '【核心偏好与长期记忆】',
      capBytes: totalCapBytes,
      maxLineBytes: maxBulletBytes,
      items: selectedMemories.map((m) => ({
        id: m.id,
        text: formatMemoryBullet(m, maxBulletBytes)
      }))
    }
  ];

  const built = buildSectionedInjection({
    tag: 'neko-memory-session',
    header: '以下为会话启动自动载入的本地上下文简报（只读背景参考）：',
    footer: '回看某次历史对话调 neko_memory_read_episodic(conversation_id=前8位ID)；查更多近期对话调 neko_memory_recent_sessions；查长期记忆调 neko_memory_recall。',
    sections,
    capBytes: totalCapBytes
  });

  if (!built.text) {
    return { output: {}, meta: { action: 'budget_empty', elapsedMs: Date.now() - started } };
  }

  // Seed turn dedup state so Turn 1 does not immediately duplicate these exact memory IDs
  const { filePath, convId } = loadConversationHookState(payload);
  if (filePath && built.includedIds.length > 0) {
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
      recentSessionsCount: built.sectionCounts[0] || 0,
      projectNotesCount: built.sectionCounts[1] || 0,
      bytes: built.bytes,
      elapsedMs: Date.now() - started
    }
  };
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
