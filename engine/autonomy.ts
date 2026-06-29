/**
 * autonomy.ts — the approval gate, as pure logic.
 *
 * Maps a proposed tool call to "allow" (run it) or "ask" (park the card in
 * needs_approval until the user decides). This is the single chokepoint that
 * enforces "auto-safe, ask-risky" and the prompt-injection floor, so it is
 * built and tested before anything touches the Agent SDK.
 *
 * Erasable-syntax-only TypeScript (runs under Node 24 type-stripping):
 * type-only constructs, no enums/namespaces/parameter-properties.
 */

import { resolve, sep } from 'node:path';

export type Autonomy = 'auto_safe' | 'ask_all' | 'autonomous';
export type Decision = 'allow' | 'ask';

export interface Board {
  /** Absolute cwd the board's cards run in, e.g. /home/michael/knowledge */
  workingDir: string;
  /** Exact tool names the board pre-approves, regardless of autonomy level. */
  allowedTools: string[];
}

export interface Card {
  autonomy: Autonomy;
}

export type ToolInput = Record<string, unknown>;

/**
 * Outward-facing or irreversible actions. These ALWAYS ask — even at the
 * `autonomous` level and even if board-allowlisted — because they're the
 * blast radius that prompt injection from research content would aim for.
 *
 * Patterns match on the `<server>__<tool>` segment so they catch BOTH the bare
 * form (`mcp__gmail__send`) and the real claude.ai connector form, which has a
 * provider infix: `mcp__claude_ai_Gmail__send_message`,
 * `mcp__claude_ai_Stripe__create_refund`, etc. The leading `_` anchors to a
 * server-name boundary.
 */
export const ALWAYS_ASK: RegExp[] = [
  /_gmail__[a-z_]*send/i, // send / send_message / send_draft
  /_google_calendar__[a-z_]*(create|delete|update|respond)/i,
  /_stripe__[a-z_]*(create_refund|write)/i, // create_refund, *_write, stripe_api_write
];

/** Reversible / read-only actions — safe to auto-run under `auto_safe`. */
export const AUTO_SAFE: RegExp[] = [
  /^Read$/,
  /^Glob$/,
  /^Grep$/,
  /^WebSearch$/,
  /^WebFetch$/,
  /^TodoWrite$/,
  /_google_drive__[a-z_]*(read|search|list|get|download)/i,
  /_gmail__[a-z_]*(search|list|get|read)/i,
  // Vault MCP reads. Safe because the engine pins `obsidian-vault` to the
  // current vault (cwd), so these never reach outside it.
  /_obsidian-vault__[a-z_]*(read|list|search|get|find|recent|view|directory|metadata|tags?)/i,
];

/**
 * Vault MCP writes (write/create/append/patch/update/rename/move/insert).
 * In-vault by construction (the server is cwd-pinned), so auto under auto_safe.
 * Deletes/removes deliberately DON'T match → they fall through to "ask".
 */
const OBSIDIAN_WRITE = /_obsidian-vault__[a-z_]*(write|create|append|patch|update|rename|move|insert)/i;

/** Tools whose safety depends on staying inside the board's working dir. */
const PATH_SCOPED = /^(Write|Edit|NotebookEdit)$/;

/** Always gated in v1 — opaque command string, can do anything. */
const SHELL = /^Bash$/;

function matchesAny(patterns: RegExp[], toolName: string): boolean {
  return patterns.some((re) => re.test(toolName));
}

/**
 * Extract the filesystem path a path-scoped tool would write to, and decide
 * whether it stays within the board's working dir. Returns false when no path
 * can be determined (fail closed → ask) or when it escapes the working dir.
 */
export function withinWorkingDir(input: ToolInput, board: Board): boolean {
  const raw =
    (typeof input.file_path === 'string' && input.file_path) ||
    (typeof input.path === 'string' && input.path) ||
    (typeof input.notebook_path === 'string' && input.notebook_path) ||
    '';
  if (!raw) return false; // can't verify → not safe

  const base = resolve(board.workingDir);
  const target = resolve(base, raw); // resolves any ../ traversal
  return target === base || target.startsWith(base + sep);
}

/**
 * The gate. Order matters:
 *   1. ALWAYS_ASK overrides everything (incl. autonomous + allowlist).
 *   2. Board allowlist pre-approves specific tools at any level.
 *   3. autonomous → allow the rest.
 *   4. ask_all → ask for everything else.
 *   5. auto_safe → allow reads + in-dir writes; ask for the rest.
 */
export function decide(
  card: Card,
  board: Board,
  toolName: string,
  input: ToolInput,
): Decision {
  if (matchesAny(ALWAYS_ASK, toolName)) return 'ask';
  if (board.allowedTools.includes(toolName)) return 'allow';
  if (card.autonomy === 'autonomous') return 'allow';
  if (card.autonomy === 'ask_all') return 'ask';

  // auto_safe
  if (matchesAny(AUTO_SAFE, toolName)) return 'allow';
  if (OBSIDIAN_WRITE.test(toolName)) return 'allow';
  if (PATH_SCOPED.test(toolName)) return withinWorkingDir(input, board) ? 'allow' : 'ask';
  if (SHELL.test(toolName)) return 'ask';
  return 'ask'; // default closed
}
