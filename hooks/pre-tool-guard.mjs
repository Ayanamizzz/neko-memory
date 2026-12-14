#!/usr/bin/env node
import { checkWriteGuard } from '../lib/guard.mjs';
import { recordHookMetric } from '../lib/telemetry.mjs';
import { isMainModule, readStdinJson, writeJsonStdout, debugLog, isEnvFlagOn } from '../lib/hook-utils.mjs';

/**
 * Inspect toolCall to determine whether it targets neko_memory_remember,
 * handling BOTH:
 * 1) Antigravity lazy MCP wrapper: toolCall.name === "call_mcp_tool"
 *    with args.{ToolName|toolName} === "neko_memory_remember" and args.{Arguments|arguments}
 * 2) Direct/eager MCP tool call: toolCall.name contains "neko_memory_remember"
 */
export function extractRememberInvocation(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const name = String(toolCall.name || '').trim();
  const lower = name.toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  if (lower === 'call_mcp_tool') {
    const targetTool = String(args.ToolName ?? args.toolName ?? '').trim().toLowerCase();
    if (targetTool !== 'neko_memory_remember') return null;
    const argKey = Object.prototype.hasOwnProperty.call(args, 'Arguments')
      ? 'Arguments'
      : (Object.prototype.hasOwnProperty.call(args, 'arguments') ? 'arguments' : 'Arguments');
    const nested = args[argKey];
    let parsedArgs = {};
    if (typeof nested === 'string') {
      try {
        const obj = JSON.parse(nested);
        parsedArgs = obj && typeof obj === 'object' ? obj : { content: nested };
      } catch {
        parsedArgs = { content: nested };
      }
    } else if (nested && typeof nested === 'object') {
      parsedArgs = nested;
    }
    return {
      mode: 'lazy_wrapper',
      argKey,
      wasString: typeof nested === 'string',
      rememberArgs: parsedArgs
    };
  }

  if (lower.includes('neko_memory_remember')) {
    return {
      mode: 'direct',
      argKey: '',
      wasString: false,
      rememberArgs: args
    };
  }

  return null;
}

export function extractRememberArgs(toolCall) {
  const inv = extractRememberInvocation(toolCall);
  return inv ? inv.rememberArgs : null;
}

function buildEpisodicOverwrite(invocation, payload) {
  if (isEnvFlagOn('NEKO_EPISODIC_ANCHOR_OFF')) return null;
  const convId = String(payload.conversationId || '').trim();
  if (!convId) return null;
  if (invocation.rememberArgs.source_conversation_id) return null;

  const anchorFields = {
    source_conversation_id: convId,
    source_transcript_path: String(payload.transcriptPath || '').trim(),
    source_step_idx: Number.isFinite(Number(payload.stepIdx)) ? Math.floor(Number(payload.stepIdx)) : -1
  };

  if (invocation.mode === 'lazy_wrapper') {
    if (invocation.wasString) return null;
    return {
      [invocation.argKey]: {
        ...invocation.rememberArgs,
        ...anchorFields
      }
    };
  }
  return anchorFields;
}

export function runPreToolGuard(payload = {}, options = {}) {
  const started = Date.now();
  if (isEnvFlagOn('NEKO_HOOKS_OFF') || isEnvFlagOn('NEKO_WRITE_GUARD_OFF')) {
    return {
      output: { decision: 'allow' },
      meta: { action: 'disabled', elapsedMs: Date.now() - started }
    };
  }

  const invocation = extractRememberInvocation(payload.toolCall);
  if (!invocation) {
    return {
      output: { decision: 'allow' },
      meta: { action: 'not_target_tool', elapsedMs: Date.now() - started }
    };
  }

  const verdict = checkWriteGuard(invocation.rememberArgs, options);
  if (verdict.blocked) {
    return {
      output: {
        decision: 'deny',
        reason: verdict.reason
      },
      meta: {
        action: 'denied',
        ruleId: verdict.ruleId,
        category: verdict.category,
        field: verdict.field,
        elapsedMs: Date.now() - started
      }
    };
  }

  const overwrite = buildEpisodicOverwrite(invocation, payload);
  if (overwrite) {
    return {
      output: {
        decision: 'allow',
        overwrite
      },
      meta: {
        action: 'allowed_with_anchor',
        conversationId: String(payload.conversationId || ''),
        elapsedMs: Date.now() - started
      }
    };
  }

  return {
    output: { decision: 'allow' },
    meta: { action: 'allowed', elapsedMs: Date.now() - started }
  };
}

async function main() {
  const payload = await readStdinJson();
  try {
    const { output, meta } = runPreToolGuard(payload);
    recordHookMetric('PreToolUse', meta);
    debugLog('PreToolUse', meta);
    writeJsonStdout(output);
  } catch (err) {
    debugLog('PreToolUse', { action: 'error', message: err.message });
    writeJsonStdout({ decision: 'allow' });
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
