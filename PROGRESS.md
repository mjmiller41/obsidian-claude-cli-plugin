# Claude-native Obsidian Workspace — Progress Log

_Last updated: 2026-06-29_

A personal "chief of staff" that lives **inside Obsidian**: one window with a chat
panel, a board of tasks, and the vault as the knowledge base — driven by a local
Claude agent that works in the vault under an auto-safe / ask-risky autonomy gate.

---

## The Goal / Vision

- **The vault = the workspace.** Each Obsidian vault is a self-contained workspace
  with its own tasks, knowledge base, chat, and wiki. (We dropped the earlier
  multi-board concept — each vault is one workspace.)
- **One window, three surfaces:**
  1. **Chat panel** — converse with the agent like a normal chat (no switching
     between CLI / Obsidian / a separate app).
  2. **Board** — tasks as cards.
  3. **Vault** — the notes themselves (knowledge base / wiki).
- **One engine, one toolset.** The agent reads/writes notes, researches the web,
  and uses connectors (Drive, Gmail, Calendar, Stripe).
- **Autonomy:** safe things run automatically; risky/outward things ask first.
- **Cards are notes.** A task card *is* a markdown note (frontmatter = state, body =
  task + log). The board is a view over those notes. This makes tasks searchable,
  linkable, and durable — the note is the system of record.

---

## Architecture (as built)

```
Obsidian plugin (main.js, hand-written CommonJS — no build step)
 ├─ Chat view      — streams the agent's reply into a panel
 ├─ Board view     — reads notes with `type: card` frontmatter into columns
 └─ per turn, spawns:
      engine/engine.ts   (Node 22.6+/24 type-stripping; re-read on every run)
       ├─ Claude Agent SDK  query()  (uses your Claude Code login — no API key)
       ├─ autonomy.ts  decide()      (the gate: allow / ask)
       └─ stdio JSON protocol  ⇄  the plugin
```

- **Engine ⇄ plugin protocol** (line-delimited JSON over stdio):
  - out: `session`, `assistant`, `permission_request`, `question_request`, `result`, `done`, `error`
  - in: `permission_response`, `question_response`
- **Approvals** surface as an Obsidian modal (Approve / Deny + reason).
- **Structured questions** (`AskUserQuestion`) surface as a question modal
  (option buttons + custom answer).
- **Card = note:** `Cards/<title>.md` with frontmatter `type: card`, `status`,
  `autonomy`, `session`; body = `# title` + task + `## Log`. Running a card resumes
  its session and appends the transcript to `## Log`.

### The autonomy gate (`engine/autonomy.ts`)
- **`auto_safe`** (default): reads + in-vault writes run; risky/outward actions ask.
- **`ask_all`**: ask for everything.
- **`autonomous`**: run everything except the always-ask floor.
- **Always-ask floor (overrides every mode):** Gmail _send_, Stripe writes/refunds,
  Calendar create/delete/update. These are the prompt-injection blast radius.
- Vault MCP reads + writes are auto-safe (the vault MCP is scoped to the current
  vault); vault _delete_ still asks. `Bash` asks; out-of-vault writes ask.

---

## What works today (validated in Obsidian)

- ✅ In-plugin engine runs the local Claude in the vault and streams replies.
- ✅ Chat panel — conversational, session-continuous.
- ✅ Tools: read/write notes, web, **connectors** (Drive read worked end-to-end).
- ✅ **Approval gate** fires for connectors (the always-ask floor) and for `Bash`
  when the command isn't trivially auto-allowed — surfaced as a clean modal.
- ✅ **Board** (clipboard ribbon icon): create card → Run → approvals → transcript
  into the note's `## Log` → status flows Inbox → Running → Review → Done.
- ✅ **Vault scoping**: the engine pins the `obsidian-vault` MCP to the *current*
  vault, so writes stay in the running vault (was escaping to another vault before).
- ✅ **Vault ops auto-safe**: vault reads/writes no longer prompt (delete still does).
- ✅ **Structured question modal**: agent asks → modal with option buttons → answer
  is delivered to the agent, which uses it and continues (verified: created a
  properly-structured note in `notes/` following the vault's own conventions).

---

## Key technical findings & gotchas (hard-won — read before changing the engine)

1. **Permission gate vs. built-in tools.** `canUseTool` reliably gates MCP /
   connector tools, but Claude Code resolves its *own* built-in tools (Bash, Read,
   Write) through its internal permission system (settings + directory trust)
   *before* `canUseTool`. So a trusted dir can auto-allow trivial `Bash` (e.g.
   `echo`). The **always-ask floor is all connector tools**, so the dangerous
   outward actions are reliably gated; local built-in Bash/Write are the gap.
2. **Nested sessions bypass the gate.** Running the engine *inside* a Claude Code
   session (env `CLAUDE_CODE_CHILD_SESSION=1`, etc.) makes the child skip
   permission prompts. The plugin **strips `CLAUDE_CODE_*` / `CLAUDECODE` env** when
   spawning so the engine is always a clean top-level session.
3. **Vault MCP override.** The user's global `obsidian-vault` MCP is hard-pinned to
   one vault. The engine passes `mcpServers: { 'obsidian-vault': { … cwd } }` to
   override it per-run — and connectors/skills still load (settings not isolated).
4. **`AskUserQuestion` has no SDK dialog channel.** `onUserDialog` /
   `supportedDialogKinds` do **not** fire for it (verified via logs + binary: no
   `request_user_dialog` link; `ask_user_question` is only a telemetry string). We
   intercept it in `canUseTool` and return the answer via the deny `message` — the
   only text channel `canUseTool` has. The model acts on it correctly.
5. **Node path.** GUI Obsidian lacks the shell PATH; the plugin auto-detects nvm's
   node (`~/.nvm/versions/node/*/bin`) and augments PATH. Configurable in settings.
6. **Reload rules.** `main.js` changes need a plugin **toggle off/on** (Ctrl+R does
   NOT reliably reload plugin code). `engine.ts` / `autonomy.ts` are **re-read on
   every run** → no reload needed for engine-only changes.
7. **Debugging.** `engine/engine.log` (fixed path) records every run: init, each
   `canUseTool` decision, tool calls, question answers, errors. This is how we
   debug behavior that only manifests in the real (non-nested) environment.

---

## Next steps (for tomorrow)

**Highest value first:**
1. **Card reply box** — answer/continue a card by resuming its session (a reply
   input on cards in Review/Done). Makes cards conversational like the chat, and is
   a natural fallback for questions/follow-ups. _(Recommended next.)_
2. **Live log streaming** into the card note (currently the transcript is written at
   the *end* of a run; a running card shows no log until it finishes).
3. **Visual polish** — the board, cards, and modals are functional but plain.
4. **Drag-and-drop** between board columns (currently buttons), and **Re-run** for
   Done cards (currently only Inbox/Review/Failed are runnable).

**Deeper / optional:**
5. **Built-in Bash/Write gate** — close the gap where directory trust auto-allows
   local built-in tools (isolation has tradeoffs with connectors/skills; or a
   deny-list / hooks approach).
6. **Connector consent** — `onElicitation` for first-use OAuth consent (currently
   logged + auto-declined).
7. **Token-level streaming** in chat (`--include-partial-messages`).

---

## How to run & iterate

- **Install:** symlink the repo into a vault's plugins dir, then enable it:
  `ln -s ~/Code/obsidian-claude-chat <VAULT>/.obsidian/plugins/claude-chat`
- **Engine deps:** `cd engine && npm install` (installs the Agent SDK; not committed).
- **Open:** message-square ribbon = Chat; clipboard ribbon = Board. Or command
  palette → "Open Claude Chat" / "Open Claude Board".
- **After editing `main.js`:** Settings → Community plugins → toggle the plugin
  off then on. **After editing `engine.ts`/`autonomy.ts`:** just run again.
- **Requirements:** Obsidian desktop, Claude Code logged in, Node 22.6+ (auto-detected).
