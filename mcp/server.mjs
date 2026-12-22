import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { NekoMemoryStore } from '../lib/memory-store.mjs';
import { checkWriteGuard } from '../lib/guard.mjs';
import { readEpisodicContext, readConversationContext } from '../lib/episodic.mjs';
import { listRecentSessions, readRecentProjectNotes, formatSessionLine, formatProjectNoteLine } from '../lib/timeline.mjs';
import { runOnlineBackup, checkDbHealth } from '../lib/backup.mjs';
import { readHookMetrics, formatMetricsSummary } from '../lib/telemetry.mjs';

const store = new NekoMemoryStore();

const TOOLS = [
  {
    name: 'neko_memory_recall',
    description: 'Search long-term memory by natural language query (Chinese & English). Uses evidence-weighted matching with 30-day half-life freshness decay. Returns only the top relevant memories with relative timestamps so context stays lean.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to recall (keywords, topic, user preference, project name, or error).' },
        workspace: { type: 'string', description: 'Optional workspace/project name to prioritize.' },
        category: { type: 'string', enum: ['preference', 'project', 'fact', 'decision', 'pitfall', 'handoff'], description: 'Optional category filter.' },
        limit: { type: 'number', description: 'Max number of memories to return (default 5, max 10).' }
      },
      required: ['query']
    }
  },
  {
    name: 'neko_memory_remember',
    description: 'Save a lasting memory (user preference, project architecture, important decision, solved pitfall, or session handoff) into local SQLite long-term memory. Automatically merges near-duplicates.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Concise, clear statement of what to remember.' },
        category: { type: 'string', enum: ['preference', 'project', 'fact', 'decision', 'pitfall', 'handoff'], description: 'Memory category (default: fact).' },
        tags: { type: 'string', description: 'Optional comma-separated tags.' },
        workspace: { type: 'string', description: 'Optional project/workspace name.' },
        importance: { type: 'number', description: 'Importance 1-5 (default 3; 5 = core preference/rule).' },
        half_life_days: { type: 'number', description: 'Freshness half-life in days (defaults by category: preference=365, decision/pitfall=90, project=60, fact=30, handoff=14).' },
        source_conversation_id: { type: 'string', description: 'Optional Antigravity conversationId anchor (auto-populated by PreToolUse hook).' },
        source_transcript_path: { type: 'string', description: 'Optional local transcript.jsonl path anchor (auto-populated by PreToolUse hook).' },
        source_step_idx: { type: 'number', description: 'Optional transcript step index anchor (auto-populated by PreToolUse hook).' },
        supersedes_id: { type: 'number', description: 'Optional ID of an older conflicting memory to non-destructively supersede (archives the old row and links history).' },
        supersede_reason: { type: 'string', description: 'Optional brief reason explaining why the old memory was superseded.' }
      },
      required: ['content']
    }
  },
  {
    name: 'neko_memory_history',
    description: 'View the non-destructive supersede evolution timeline (older -> newer) for a memory ID.',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'number', description: 'Memory ID to trace history for.' }
      },
      required: ['memory_id']
    }
  },
  {
    name: 'neko_memory_maintain',
    description: 'Check Neko Memory SQLite health, hook auto-recall/guard metrics, and optionally run an online WAL-safe SQLite hot-backup or token reindex.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'backup', 'reindex'], description: 'Maintenance action: status (default), backup (online hot-backup + quick_check + 7-day rotation), or reindex (rebuild tokens_index).' },
        keep_days: { type: 'number', description: 'Backup retention window in days when action=backup (default 7).' }
      }
    }
  },
  {
    name: 'neko_memory_read_episodic',
    description: 'Read original conversation excerpts either by a memory_id anchor OR directly by conversation_id (full UUID or 8-char prefix from the timeline). Sensitive credentials are automatically redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'number', description: 'Optional memory ID whose episodic transcript anchor should be read.' },
        conversation_id: { type: 'string', description: 'Optional Antigravity conversation ID (full UUID or 6+ char prefix) to inspect directly.' },
        mode: { type: 'string', enum: ['recent', 'start', 'tail'], description: 'When reading by conversation_id: recent (default, opening+closing balance), start, or tail.' },
        max_chars: { type: 'number', description: 'Max characters to return (default 3500, max 8000).' },
        window_before: { type: 'number', description: 'Transcript steps before memory anchor to include (default 18).' },
        window_after: { type: 'number', description: 'Transcript steps after memory anchor to include (default 6).' }
      }
    }
  },
  {
    name: 'neko_memory_recent_sessions',
    description: 'List recent local conversations timeline (including casual chats and project work) plus optional recent pj project handoffs, so you can see what was discussed recently and follow up with neko_memory_read_episodic(conversation_id=...).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max recent conversations to return (default 8, max 20).' },
        days: { type: 'number', description: 'Lookback window in days (default 30).' },
        search: { type: 'string', description: 'Optional keyword filter across recent conversation topics and project notes.' },
        include_projects: { type: 'boolean', description: 'Whether to include recent pj project handoff notes (default true).' }
      }
    }
  },
  {
    name: 'neko_memory_forget',
    description: 'Soft-archive a memory by ID so it is no longer recalled (remains recoverable in the Neko Memory sidecar UI).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Memory ID to archive.' }
      },
      required: ['id']
    }
  },
  {
    name: 'neko_memory_list',
    description: 'List recent long-term memories and database statistics.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional category filter.' },
        search: { type: 'string', description: 'Optional substring filter.' },
        include_archived: { type: 'boolean', description: 'Whether to include archived memories (default false).' },
        limit: { type: 'number', description: 'Max items to return (default 20).' }
      }
    }
  },
  {
    name: 'neko_memory_import_file',
    description: 'Import memories from a local JSON, CSV, Markdown, or text file into long-term memory with configurable duplicate handling.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to a local .json, .csv, .md, or .txt file.' },
        duplicate_strategy: { type: 'string', enum: ['skip', 'overwrite', 'allow_all'], description: 'How to handle duplicates: skip (default), overwrite, or allow_all.' },
        category: { type: 'string', description: 'Default category for imported Markdown/text notes (default: fact).' },
        workspace: { type: 'string', description: 'Optional default workspace tag.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'neko_memory_export_file',
    description: 'Export all local long-term memories to a JSON, CSV, or Markdown backup file on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        output_path: { type: 'string', description: 'Absolute path where the exported file should be written.' },
        format: { type: 'string', enum: ['json', 'csv', 'markdown'], description: 'Export format (default: json).' },
        include_archived: { type: 'boolean', description: 'Include archived memories (default: true).' }
      },
      required: ['output_path']
    }
  }
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleCallTool(name, args = {}) {
  if (name === 'neko_memory_recall') {
    const results = store.recall({
      query: args.query,
      workspace: args.workspace || '',
      category: args.category || '',
      limit: Math.min(10, Number(args.limit) || 5)
    });
    if (results.length === 0) {
      return { content: [{ type: 'text', text: '没有检索到相关的长期记忆。' }] };
    }
    const lines = results.map((m) => {
      const anchor = m.source_conversation_id ? ` | 锚点 ${String(m.source_conversation_id).slice(0, 8)}` : '';
      return `[#${m.id} | ${m.category} | ${m.time_label} | 鲜活度 ${m.freshness_pct}% | 重要度 ${m.importance}/5${anchor}] ${m.content}${m.tags ? ` (标签: ${m.tags})` : ''}`;
    });
    return { content: [{ type: 'text', text: `召回 ${results.length} 条相关记忆：\n` + lines.join('\n') }] };
  }

  if (name === 'neko_memory_remember') {
    const guard = checkWriteGuard(args);
    if (guard.blocked) {
      return { content: [{ type: 'text', text: guard.reason }], isError: true };
    }
    const res = store.remember({
      content: args.content,
      category: args.category || 'fact',
      tags: args.tags || '',
      workspace: args.workspace || '',
      importance: args.importance,
      half_life_days: args.half_life_days,
      source_conversation_id: args.source_conversation_id || '',
      source_transcript_path: args.source_transcript_path || '',
      source_step_idx: args.source_step_idx,
      supersedes_id: args.supersedes_id,
      supersede_reason: args.supersede_reason || ''
    });
    const m = res.memory;
    const anchorNote = m.source_conversation_id ? ` | 锚点 ${String(m.source_conversation_id).slice(0, 8)}` : '';
    const verb = res.action === 'superseded'
      ? `替代旧记忆 #${res.superseded_id} 并新建`
      : (res.action === 'created' ? '记住' : '更新合并');
    return {
      content: [{
        type: 'text',
        text: `已${verb}记忆 #${m.id} [${m.category} | 半衰期 ${m.half_life_days} 天${anchorNote}]：${m.content}`
      }]
    };
  }

  if (name === 'neko_memory_history') {
    const chain = store.getHistory(args.memory_id);
    if (chain.length === 0) {
      return { content: [{ type: 'text', text: `未找到记忆 #${args.memory_id}。` }], isError: true };
    }
    const lines = chain.map((m, idx) => {
      const status = m.superseded_by > 0
        ? `已被 #${m.superseded_by} 替代${m.supersede_reason ? `（原因: ${m.supersede_reason}）` : ''}`
        : (m.archived ? '已归档' : '当前生效');
      return `${idx + 1}. [#${m.id} | ${status} | ${m.category} | ${m.time_label}] ${m.content}`;
    });
    return {
      content: [{
        type: 'text',
        text: `记忆 #${args.memory_id} 演化历史（共 ${chain.length} 个版本）：\n` + lines.join('\n')
      }]
    };
  }

  if (name === 'neko_memory_maintain') {
    const action = String(args.action || 'status').trim().toLowerCase();
    const lines = [];
    if (action === 'reindex') {
      const rx = store.reindexTokens();
      lines.push(`索引重建完成：扫描 ${rx.total} 条，更新 ${rx.updated} 条 tokens_index。`);
    }
    if (action === 'backup') {
      const bk = await runOnlineBackup({ dbPath: store.dbPath, keepDays: args.keep_days || 7 });
      if (!bk.ok) {
        return { content: [{ type: 'text', text: `在线热备失败：${bk.error}` }], isError: true };
      }
      lines.push(`在线热备完成：${bk.backupPath}（${bk.sizeBytes} B，${bk.pages} pages，quick_check=${bk.quickCheck}，当前保留 ${bk.totalBackups} 份，清理 ${bk.prunedCount} 份）。`);
    }
    const health = checkDbHealth(store.dbPath);
    const s = health.stats || {};
    lines.push(`数据库健康：${health.ok ? 'OK' : '异常'}（quick_check=${health.quickCheck} | 活跃 ${s.active_count || 0} / 归档 ${s.archived_count || 0} / 已替代 ${s.superseded_count || 0} / 含锚点 ${s.anchored_count || 0} | 备份 ${health.backupsCount || 0} 份）`);
    lines.push(formatMetricsSummary(readHookMetrics()));
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'neko_memory_read_episodic') {
    const convIdArg = String(args.conversation_id || '').trim();
    if (convIdArg) {
      const ctx = readConversationContext(convIdArg, {
        maxChars: args.max_chars,
        mode: args.mode
      });
      if (!ctx.ok) {
        return { content: [{ type: 'text', text: ctx.error }], isError: true };
      }
      const header = `会话 ${ctx.conversationId} 的原始对话回溯（共 ${ctx.totalEntries} 条，摘录 ${ctx.entryCount} 条）：`;
      return {
        content: [{
          type: 'text',
          text: `${header}\n\n${ctx.excerpt}`
        }]
      };
    }

    if (args.memory_id === undefined || args.memory_id === null) {
      return { content: [{ type: 'text', text: '请提供 memory_id 或 conversation_id。' }], isError: true };
    }
    const m = store.getById(args.memory_id);
    if (!m) {
      return { content: [{ type: 'text', text: `未找到记忆 #${args.memory_id}。` }], isError: true };
    }
    const ctx = readEpisodicContext(m, {
      maxChars: args.max_chars,
      windowBefore: args.window_before,
      windowAfter: args.window_after
    });
    if (!ctx.ok) {
      return { content: [{ type: 'text', text: ctx.error }], isError: true };
    }
    const header = `记忆 #${m.id} 的原始对话回溯（会话 ${ctx.conversationId || 'unknown'} | 锚点 step ${ctx.anchorStep} | 摘录 ${ctx.entryCount} 条）：`;
    return {
      content: [{
        type: 'text',
        text: `${header}\n\n${ctx.excerpt}`
      }]
    };
  }

  if (name === 'neko_memory_recent_sessions') {
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));
    const days = Math.max(1, Number(args.days) || 30);
    const search = String(args.search || '').trim();
    const includeProjects = args.include_projects !== false;

    const sessions = listRecentSessions({ limit, days, search });
    const parts = [];
    if (sessions.length > 0) {
      parts.push(`近期对话时间线（近 ${days} 天，命中 ${sessions.length} 条）：\n${sessions.map(formatSessionLine).join('\n')}`);
    } else {
      parts.push(`近 ${days} 天内未找到匹配的对话记录。`);
    }

    if (includeProjects) {
      const notes = readRecentProjectNotes({ limit: Math.min(8, limit), days, search });
      if (notes.length > 0) {
        parts.push(`近期项目交接 (pj)（命中 ${notes.length} 条）：\n${notes.map(formatProjectNoteLine).join('\n')}`);
      }
    }

    parts.push('提示：如需查看某次对话的原文细节，调用 neko_memory_read_episodic(conversation_id="<前8位ID>")。');
    return { content: [{ type: 'text', text: parts.join('\n\n') }] };
  }

  if (name === 'neko_memory_forget') {
    const m = store.archive(args.id, true);
    return {
      content: [{
        type: 'text',
        text: m ? `已将记忆 #${m.id} 归档遗忘（可在侧边栏面板中随时找回）。` : `未找到记忆 #${args.id}。`
      }]
    };
  }

  if (name === 'neko_memory_list') {
    const stats = store.getStats();
    const items = store.list({
      category: args.category || '',
      search: args.search || '',
      include_archived: Boolean(args.include_archived),
      limit: Number(args.limit) || 20
    });
    const header = `猫猫的记忆库统计：活跃 ${stats.active_count} 条 | 归档 ${stats.archived_count} 条（其中已替代 ${stats.superseded_count} 条）| 含锚点 ${stats.anchored_count} 条 | 累计召回 ${stats.total_recalls} 次`;
    const body = items.length === 0
      ? '（暂无记忆）'
      : items.map((m) => {
        const badge = m.superseded_by > 0
          ? ` 已替代->#${m.superseded_by}`
          : (m.archived ? ' 已归档' : '');
        return `[#${m.id}${badge} | ${m.category} | ${m.time_label} | 鲜活度 ${m.freshness_pct}%] ${m.content}`;
      }).join('\n');
    return { content: [{ type: 'text', text: `${header}\n\n${body}` }] };
  }

  if (name === 'neko_memory_import_file') {
    const res = store.importMarkdown(args.file_path, {
      category: args.category || 'fact',
      workspace: args.workspace || '',
      duplicate_strategy: args.duplicate_strategy || 'skip'
    });
    return {
      content: [{
        type: 'text',
        text: `已从 ${res.file} (${res.format.toUpperCase()}) 导入完成：新增 ${res.created} 条，更新 ${res.updated} 条，跳过重复 ${res.skipped} 条。`
      }]
    };
  }

  if (name === 'neko_memory_export_file') {
    const outPath = String(args.output_path || '').trim();
    if (!outPath) throw new Error('output_path is required');
    const exp = store.exportMemories({
      format: args.format || 'json',
      include_archived: args.include_archived !== false
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, exp.content, 'utf8');
    return {
      content: [{
        type: 'text',
        text: `已导出全部 ${exp.count} 条记忆 (${exp.format.toUpperCase()}) 到：${outPath}`
      }]
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

async function processLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || id === undefined) return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'neko-memory', version: '1.2.0' }
        }
      });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const result = await handleCallTool(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: `错误: ${err.message}` }], isError: true }
    });
  }
}

let rpcQueue = Promise.resolve();
rl.on('line', (line) => {
  rpcQueue = rpcQueue.then(() => processLine(line));
});
