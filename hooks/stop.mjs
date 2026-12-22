#!/usr/bin/env node
import { recordSessionSnapshot } from '../lib/timeline.mjs';
import { recordHookMetric } from '../lib/telemetry.mjs';
import {
  isMainModule,
  readStdinJson,
  writeJsonStdout,
  debugLog,
  isEnvFlagOn
} from '../lib/hook-utils.mjs';

export function runStopHook(payload = {}, options = {}) {
  const started = Date.now();
  if (isEnvFlagOn('NEKO_HOOKS_OFF') || isEnvFlagOn('NEKO_STOP_HOOK_OFF') || isEnvFlagOn('NEKO_TIMELINE_OFF')) {
    return { output: {}, meta: { action: 'disabled', elapsedMs: Date.now() - started } };
  }

  try {
    const res = recordSessionSnapshot(payload, options);
    return {
      output: {},
      meta: {
        action: res.updated ? 'indexed' : 'skipped',
        reason: res.reason || '',
        conversationId: res.summary?.conversationId || payload.conversationId || '',
        elapsedMs: Date.now() - started
      }
    };
  } catch (err) {
    return {
      output: {},
      meta: { action: 'error', message: err.message, elapsedMs: Date.now() - started }
    };
  }
}

async function main() {
  const payload = await readStdinJson();
  try {
    const { output, meta } = runStopHook(payload);
    recordHookMetric('Stop', meta);
    debugLog('Stop', meta);
    writeJsonStdout(output);
  } catch (err) {
    debugLog('Stop', { action: 'error', message: err.message });
    writeJsonStdout({});
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
