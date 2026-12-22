#!/usr/bin/env node
import fs from 'node:fs';
import { NekoMemoryStore, resolveDefaultDbPath } from '../lib/memory-store.mjs';
import { loadCriteria, shouldAutoRecall, buildBoundedInjection, isWeakSingleTermHit } from '../lib/criteria.mjs';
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

export function runPreInvocation(payload = {}, options = {}) {
  const started = Date.now();
  if (isEnvFlagOn('NEKO_HOOKS_OFF') || isEnvFlagOn('NEKO_AUTO_RECALL_OFF')) {
    return { output: {}, meta: { action: 'disabled', elapsedMs: Date.now() - started } };
  }

  // Turn-level freezing (prompt-cache friendly):
  // Antigravity fires PreInvocation at invocationNum = 0 at turn start, and 1, 2, ...
  // after each tool loop. Only inject at turn start so KV prefix cache stays intact.
  const invocationNum = Number(payload.invocationNum ?? 0);
  if (invocationNum !== 0) {
    return {
      output: {},
      meta: { action: 'skip_mid_turn_freeze', invocationNum, elapsedMs: Date.now() - started }
    };
  }

  const criteria = options.criteria || loadCriteria(options);
  const gate = shouldAutoRecall(payload.lastUserInput, criteria);
  if (!gate.allowed) {
    return {
      output: {},
      meta: { action: `skip_${gate.reason}`, elapsedMs: Date.now() - started }
    };
  }

  const dbPath = options.dbPath || resolveDefaultDbPath();
  if (!fs.existsSync(dbPath)) {
    return { output: {}, meta: { action: 'no_db', elapsedMs: Date.now() - started } };
  }

  const initialNumSteps = Math.max(0, Number(payload.initialNumSteps ?? 0));
  const cooldownTurns = Math.max(1, Number(criteria.dedupCooldownTurns ?? 3));
  const { filePath, convId, state } = loadConversationHookState(payload);

  // COMPACT_BRIDGE: if step count dropped compared to previous turn, context compaction
  // occurred — clear dedup cooldown so critical memories can immediately re-enter context.
  const compacted = state.lastStepCount > 0 && initialNumSteps < state.lastStepCount;
  const nextTurnSeq = state.turnSeq + 1;
  const recentById = compacted ? {} : { ...state.recentById };

  // Prune expired cooldown entries
  for (const [idKey, lastTurn] of Object.entries(recentById)) {
    if (nextTurnSeq - Number(lastTurn) >= cooldownTurns) {
      delete recentById[idKey];
    }
  }

  const workspace = extractWorkspaceHint(payload);
  const maxItems = Math.max(1, Math.min(8, Number(criteria.maxInjectItems) || 2));
  const minScore = Number(criteria.minRecallScore ?? 0.25);
  const recordRecall = options.recordRecall !== undefined
    ? Boolean(options.recordRecall)
    : isEnvFlagOn('NEKO_HOOK_RECORD_RECALL');

  const store = new NekoMemoryStore(dbPath);
  try {
    const candidates = store.recall({
      query: gate.query,
      workspace,
      limit: Math.max(6, maxItems * 2),
      min_score: minScore,
      record_recall: recordRecall
    }).filter((m) => !isWeakSingleTermHit(m, criteria));

    const freshHits = candidates
      .filter((m) => recentById[String(m.id)] === undefined)
      .slice(0, maxItems);

    if (freshHits.length === 0) {
      if (filePath && (compacted || Object.keys(recentById).length > 0)) {
        saveConversationHookState(filePath, convId, {
          turnSeq: nextTurnSeq,
          lastStepCount: initialNumSteps,
          recentById
        });
      }
      return {
        output: {},
        meta: {
          action: candidates.length > 0 ? 'dedup_skipped' : 'no_match',
          compacted,
          elapsedMs: Date.now() - started
        }
      };
    }

    const built = buildBoundedInjection({
      tag: 'neko-memory-recall',
      header: compacted
        ? '检测到上下文压缩，以下为本轮自动桥接召回的相关长期记忆（背景参考）：'
        : '以下为本轮自动召回的相关本地长期记忆（背景参考，已按相关度筛选）：',
      memories: freshHits,
      capBytes: Number(criteria.turnCapBytes) || 1000
    });

    if (!built.text) {
      return { output: {}, meta: { action: 'budget_empty', elapsedMs: Date.now() - started } };
    }

    for (const id of built.includedIds) {
      recentById[String(id)] = nextTurnSeq;
    }
    if (filePath) {
      saveConversationHookState(filePath, convId, {
        turnSeq: nextTurnSeq,
        lastStepCount: initialNumSteps,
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
      ],
      terminationBehavior: ''
    };

    return {
      output,
      meta: {
        action: 'injected',
        compacted,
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
    const { output, meta } = runPreInvocation(payload);
    recordHookMetric('PreInvocation', meta);
    debugLog('PreInvocation', meta);
    writeJsonStdout(output);
  } catch (err) {
    debugLog('PreInvocation', { action: 'error', message: err.message });
    writeJsonStdout({});
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
