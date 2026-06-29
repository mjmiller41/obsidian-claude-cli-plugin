/*
 * engine.ts — in-plugin agent engine (one process per turn).
 *
 * Runs the Claude Agent SDK with our autonomy gate and speaks line-JSON over
 * stdio. THIS BUILD is heavily instrumented: it writes engine.log next to this
 * file so we can see, in YOUR real environment, exactly which permission
 * channel each tool uses (canUseTool vs MCP elicitation vs CLI dialog). The
 * gate can't be reproduced from a nested Claude Code session, so this log is
 * how we debug it.
 *
 * Run: node engine.ts   (Node 22.6+/24 type-stripping; no build step)
 */

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKUserMessage, CanUseTool, OnElicitation, OnUserDialog } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { decide } from './autonomy.ts';
import type { Autonomy, Board, Card } from './autonomy.ts';

const cwd = process.env.ENGINE_CWD || process.cwd();
const prompt = process.env.ENGINE_PROMPT || '';
const resume = process.env.ENGINE_SESSION || '';
const autonomy = (process.env.ENGINE_AUTONOMY as Autonomy) || 'auto_safe';
const claudePath = process.env.ENGINE_CLAUDE_PATH || '';
const model = process.env.ENGINE_MODEL || '';

const card: Card = { autonomy };
const board: Board = { workingDir: cwd, allowedTools: [] };

const LOG = join(import.meta.dirname, 'engine.log');
function log(s: string): void {
  try { appendFileSync(LOG, new Date().toISOString() + ' ' + s + '\n'); } catch (e) {}
}
function out(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

log('=== turn start === cwd=' + cwd + ' autonomy=' + autonomy + ' resume=' + (resume ? 'yes' : 'no') + ' prompt=' + JSON.stringify(prompt.slice(0, 80)));

// Permission requests (canUseTool) awaiting a stdin decision.
let nextId = 1;
const pending = new Map<number, (d: { decision: 'allow' | 'deny'; reason?: string }) => void>();

// Structured questions (AskUserQuestion dialog) awaiting a stdin answer.
const qPending = new Map<number, (answers: Record<string, unknown>) => void>();

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  stdinBuf += chunk;
  let i: number;
  while ((i = stdinBuf.indexOf('\n')) >= 0) {
    const line = stdinBuf.slice(0, i).trim();
    stdinBuf = stdinBuf.slice(i + 1);
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'permission_response' && pending.has(msg.id)) {
      const resolve = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolve({ decision: msg.decision === 'allow' ? 'allow' : 'deny', reason: msg.reason });
    } else if (msg.type === 'question_response' && qPending.has(msg.id)) {
      const resolve = qPending.get(msg.id)!;
      qPending.delete(msg.id);
      resolve(msg.answers || {});
    }
  }
});

const canUseTool: CanUseTool = async (toolName, input) => {
  // AskUserQuestion has no interactive dialog channel in SDK mode (it would
  // just degrade to the agent asking in prose). So intercept it here: render
  // our question modal, then hand the answer back via the deny `message` —
  // the only way canUseTool can return text to the agent.
  if (toolName === 'AskUserQuestion') {
    const id = nextId++;
    out({ type: 'question_request', id, payload: input });
    const answers = await new Promise<Record<string, unknown>>((resolve) => qPending.set(id, resolve));
    log('[AskUserQuestion answers] ' + JSON.stringify(answers).slice(0, 400));
    if (!answers || Object.keys(answers).length === 0) {
      return { behavior: 'deny', message: 'The user dismissed the question without answering. Proceed with your best judgment; do not ask again.' };
    }
    const lines = Object.entries(answers).map(([q, a]) => '• ' + q + '\n  → ' + (Array.isArray(a) ? a.join(', ') : String(a)));
    return { behavior: 'deny', message: 'The user answered your question(s):\n' + lines.join('\n') + '\n\nUse these answers and continue the task now. Do NOT call AskUserQuestion again for the same thing.' };
  }
  const d = decide(card, board, toolName, input);
  log('[canUseTool] ' + toolName + ' -> ' + d);
  if (d === 'allow') return { behavior: 'allow', updatedInput: input };
  const id = nextId++;
  out({ type: 'permission_request', id, tool: toolName, input });
  const decision = await new Promise<{ decision: 'allow' | 'deny'; reason?: string }>((resolve) => pending.set(id, resolve));
  log('[canUseTool] ' + toolName + ' decided=' + decision.decision);
  if (decision.decision === 'allow') return { behavior: 'allow', updatedInput: input };
  return { behavior: 'deny', message: decision.reason || 'Denied by user.' };
};

const onElicitation: OnElicitation = async (req) => {
  log('[onElicitation FIRED] ' + JSON.stringify(req).slice(0, 300));
  return { action: 'decline' } as any;
};

const onUserDialog: OnUserDialog = async (req) => {
  log('[onUserDialog FIRED] dialogKind=' + (req as any).dialogKind + ' payload=' + JSON.stringify((req as any).payload).slice(0, 300));
  return { behavior: 'cancelled' };
};

async function* promptGen(): AsyncIterable<SDKUserMessage> {
  yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: prompt } } as unknown as SDKUserMessage;
}

// Scope the vault MCP to the CURRENT vault (cwd). The user's global config
// pins `obsidian-vault` to one fixed vault, so without this override the
// agent's note writes escape into the wrong vault. Defining it here (same
// name) should take precedence over the settings-loaded one.
const vaultMcp = { type: 'stdio', command: 'npx', args: ['-y', '@bitbonsai/mcpvault@latest', cwd] };
log('[mcp override] obsidian-vault -> ' + cwd);

const options: Options = {
  cwd,
  canUseTool,
  onElicitation,
  onUserDialog,
  permissionMode: 'default',
  allowedTools: [],
  mcpServers: { 'obsidian-vault': vaultMcp },
  ...(model ? { model } : {}),
  ...(resume ? { resume } : {}),
  ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}),
} as Options;

try {
  for await (const msg of query({ prompt: promptGen(), options })) {
    const m = msg as any;
    if (m.type === 'system' && m.subtype === 'init') {
      log('[init] permissionMode=' + m.permissionMode + ' tools=' + (m.tools || []).length + ' mcp=' + JSON.stringify((m.mcp_servers || []).map((s: any) => s.name + ':' + s.status)));
      if (m.session_id) out({ type: 'session', id: m.session_id });
    } else if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b && b.type === 'tool_use') log('[tool_use SEEN] ' + b.name + ' (if no [canUseTool] line above, the SDK ran it without our gate)');
        if (b && b.type === 'text' && b.text) out({ type: 'assistant', text: b.text });
      }
    } else if (m.type === 'result') {
      log('[result] ' + m.subtype + ' is_error=' + m.is_error + ' permission_denials=' + JSON.stringify(m.permission_denials || []).slice(0, 200));
      out({ type: 'result', subtype: m.subtype, is_error: m.is_error });
    }
  }
  log('=== turn done ===');
  out({ type: 'done' });
  process.exit(0);
} catch (err: any) {
  log('[ERROR] ' + (err?.message || String(err)));
  out({ type: 'error', message: err?.message || String(err) });
  process.exit(1);
}
