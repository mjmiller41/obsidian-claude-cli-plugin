# Claude Chat (spike)

A proof-of-concept Obsidian plugin that answers the one make-or-break question for the
"Claude-native Obsidian workspace" idea:

> Can an Obsidian plugin run the local Claude engine **inside the vault** and stream the
> reply into a panel — no API key, no separate CLI/app window?

If this feels good, the in-plugin engine direction is solid. If not, we fall back to a
localhost sidecar.

## What it does

- ✅ A **VS Code-style sidebar chat**: chips row, rounded input, send arrow, streamed assistant turns rendered as Markdown.
- ✅ Runs an **in-plugin engine** (`engine/engine.ts`, the Claude Agent SDK) with `cwd` = the current vault, using your Claude Code login (no API key). Conversation continuity via session resume.
- ✅ **Tools + the autonomy gate.** The agent can read/write notes, search the web, etc. Risky actions (shell, out-of-vault writes, sending email / Stripe / calendar writes) **pop an approval modal**; reads + in-vault writes run automatically (under `auto_safe`). The gate logic is shared with `~/Code/assistant-board/src/autonomy.ts`.
- ⬜ Not yet: cards-as-notes + a board view; structured questions (`onElicitation`/`onUserDialog`).

## How the gate works

The plugin spawns `engine/engine.ts` per turn. The engine runs the Agent SDK with our
`canUseTool` callback: it `decide()`s each tool → auto-allow, or emit a `permission_request`
and block until the modal returns a decision (Approve / Deny-with-reason). Autonomy level is
in **Settings → Claude Chat**. The plugin strips `CLAUDE_CODE_*` env vars when spawning so the
engine is always a clean top-level session (a *child* session bypasses permission prompts).

## Requirements

- **Obsidian desktop** (uses Node `child_process`; no mobile).
- **Claude Code installed and logged in** (`claude` on your machine).
- **Node 22.6+ (ideally 24)** for the engine — auto-detected, including nvm installs. If it's
  elsewhere, set the path in Settings.

## Install

It's an unlisted local plugin — just drop the folder into your vault's plugins dir and enable it.

```bash
# Symlink so edits to the source show up live (pick your vault):
ln -s ~/Code/obsidian-claude-chat "<YOUR_VAULT>/.obsidian/plugins/claude-chat"
# e.g.  ln -s ~/Code/obsidian-claude-chat ~/knowledge/.obsidian/plugins/claude-chat
```

Then in Obsidian:
1. **Settings → Community plugins** → turn **off** Restricted Mode (if on).
2. Find **“Claude Chat (spike)”** in *Installed plugins* → toggle it **on**.
   (If it doesn't appear, click the refresh-installed-plugins icon, or restart Obsidian.)
3. Open it: the **message-square ribbon icon** on the left, or command palette → **“Open Claude Chat”**.

## Use it

Type a message and press **Enter** (Shift+Enter for a newline). Try:

- `What's in this vault? List the top-level folders.`
- `Summarize the note titled <X>.`
- A follow-up — it continues the same session.

**What success looks like:** your message appears, then Claude's reply streams in below it,
rendered as Markdown, with the agent running in your vault's directory. That's the seam proven.

## Troubleshooting

- **“couldn't find `claude` (ENOENT)”** — GUI-launched Obsidian may not have your shell PATH.
  The plugin already adds `~/.local/bin` etc., but if it still fails, open **Settings → Claude
  Chat** and set the **full path** (`which claude` → e.g. `/home/you/.local/bin/claude`).
- **Long pause then the whole answer at once** — expected; this spike streams at the
  message level. Smoother token-streaming is a one-flag upgrade (`--include-partial-messages`).
- **Nothing happens / error about exit code** — run `claude -p "hi" --output-format stream-json --verbose`
  in a terminal first to confirm the CLI works and you're logged in.

## How it works (for the next phase)

`main.js` spawns `claude` and parses the `stream-json` lines: `system/init` (→ capture
`session_id`), `assistant` (→ stream `message.content[].text`), `result` (→ done). Noise
(`hook_*`, `rate_limit_event`) is ignored.

To add **tools + the approval gate**, the next step swaps the bare CLI for either the
**Agent SDK** (`canUseTool`/`onElicitation`/`onUserDialog` — the callbacks we already wired
in `assistant-board/src/runner.ts`) or the CLI's `--permission-prompt-tool`, surfacing
approvals as Obsidian modals. After that: **cards-as-notes** + a board view.
# obsidian-claude-cli-plugin
