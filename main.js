'use strict';
/*
 * Claude Chat + Board (spike) — Obsidian plugin.
 *
 * - Chat panel: converse with the in-plugin engine (Agent SDK + autonomy gate).
 * - Board view: cards-as-notes. A card is a vault note with `type: card`
 *   frontmatter (status/autonomy/session); the board groups notes by status.
 *   Running a card reuses the same engine + approval modal as the chat.
 *
 * Hand-written CommonJS — no build step. Desktop only (node child_process).
 * Core functionality; visual polish is a later pass.
 */

const { Plugin, ItemView, PluginSettingTab, Setting, Modal, MarkdownRenderer, Notice } = require('obsidian');
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const CHAT_VIEW = 'claude-chat-view';
const BOARD_VIEW = 'claude-board-view';
const DEFAULTS = { claudePath: 'claude', nodePath: '', model: '', autonomy: 'auto_safe', cardsFolder: 'Cards' };
const COLUMNS = [
  ['inbox', '📥 Inbox'],
  ['running', '🏃 Running'],
  ['review', '🔍 Review'],
  ['done', '✅ Done'],
  ['failed', '⚠️ Failed'],
];

// ---- environment / node resolution ---------------------------------------

function findNvmBinDir() {
  try {
    const base = `${os.homedir()}/.nvm/versions/node`;
    const versions = fs.readdirSync(base).filter((v) => v.startsWith('v')).sort().reverse();
    for (const v of versions) { const p = `${base}/${v}/bin`; if (fs.existsSync(`${p}/node`)) return p; }
  } catch (e) {}
  return null;
}
function resolveNode(settings) {
  if (settings.nodePath) return settings.nodePath;
  const nvm = findNvmBinDir();
  return nvm ? `${nvm}/node` : 'node';
}
function buildEnv() {
  const home = os.homedir();
  const extra = [`${home}/.local/bin`, '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin', `${home}/.bun/bin`];
  const nvm = findNvmBinDir();
  if (nvm) extra.unshift(nvm);
  const env = Object.assign({}, process.env, { PATH: [process.env.PATH, ...extra].filter(Boolean).join(':') });
  for (const k of Object.keys(env)) { if (k === 'CLAUDECODE' || k === 'AI_AGENT' || k.startsWith('CLAUDE_CODE_')) delete env[k]; }
  return env;
}

// ---- approval modal -------------------------------------------------------

class ApprovalModal extends Modal {
  constructor(app, req, onDecide) { super(app); this.req = req; this.onDecide = onDecide; this.decided = false; }
  onOpen() {
    const c = this.contentEl;
    c.createEl('h3', { text: '🛑 Approval needed' });
    const p = c.createEl('p');
    p.appendText('The agent wants to use ');
    p.createEl('code', { text: this.req.tool });
    p.appendText('. Review the call, then choose:');
    c.createEl('pre', { cls: 'cc-modal-input', text: JSON.stringify(this.req.input, null, 2) });
    const reason = c.createEl('textarea', { cls: 'cc-modal-reason', attr: { placeholder: 'Reason if denying (sent to the agent so it can adapt)…' } });
    const row = c.createDiv('cc-modal-actions');
    row.createEl('button', { text: 'Approve', cls: 'mod-cta' }).onclick = () => this.decide('allow', '');
    row.createEl('button', { text: 'Deny' }).onclick = () => this.decide('deny', reason.value);
  }
  decide(decision, reason) { if (this.decided) return; this.decided = true; this.onDecide({ decision, reason }); this.close(); }
  onClose() { if (!this.decided) { this.decided = true; this.onDecide({ decision: 'deny', reason: 'Dismissed.' }); } this.contentEl.empty(); }
}
function askApproval(app, req) { return new Promise((resolve) => { new ApprovalModal(app, req, resolve).open(); }); }

// ---- structured question modal (AskUserQuestion) --------------------------

class QuestionModal extends Modal {
  constructor(app, payload, onAnswer) { super(app); this.payload = payload || {}; this.onAnswer = onAnswer; this.done = false; this.fields = []; }
  onOpen() {
    const c = this.contentEl;
    c.createEl('h3', { text: '❓ Claude has a question' });
    const questions = Array.isArray(this.payload.questions) ? this.payload.questions : [];
    if (!questions.length) { c.createEl('pre', { cls: 'cc-modal-input', text: JSON.stringify(this.payload, null, 2) }); }
    for (const q of questions) {
      const wrap = c.createDiv('cc-q');
      if (q.header) wrap.createDiv({ cls: 'cc-qheader', text: q.header });
      wrap.createDiv({ cls: 'cc-qtext', text: q.question || '' });
      const qText = q.question || q.header || 'answer';
      const state = { questionText: qText, value: null, input: null, multi: !!q.multiSelect, selected: new Set() };
      const optWrap = wrap.createDiv('cc-qopts');
      for (const o of (Array.isArray(q.options) ? q.options : [])) {
        const label = typeof o === 'string' ? o : (o.label || '');
        const btn = optWrap.createEl('button', { cls: 'cc-qopt', text: label });
        if (o && o.description) btn.title = o.description;
        btn.onclick = () => {
          if (state.multi) {
            if (state.selected.has(label)) { state.selected.delete(label); btn.removeClass('cc-qopt-sel'); }
            else { state.selected.add(label); btn.addClass('cc-qopt-sel'); }
          } else {
            optWrap.querySelectorAll('.cc-qopt').forEach((b) => b.removeClass('cc-qopt-sel'));
            btn.addClass('cc-qopt-sel'); state.value = label;
          }
        };
      }
      state.input = wrap.createEl('input', { cls: 'cc-qinput', attr: { placeholder: '…or type a custom answer' } });
      this.fields.push(state);
    }
    const row = c.createDiv('cc-modal-actions');
    row.createEl('button', { text: 'Submit', cls: 'mod-cta' }).onclick = () => this.submit();
  }
  submit() {
    if (this.done) return;
    const answers = {};
    for (const f of this.fields) {
      const typed = f.input && f.input.value.trim();
      const v = typed ? typed : (f.multi ? Array.from(f.selected) : f.value);
      if (v != null && !(Array.isArray(v) && v.length === 0)) answers[f.questionText] = v;
    }
    this.done = true; this.onAnswer(answers); this.close();
  }
  onClose() { if (!this.done) { this.done = true; this.onAnswer({}); } this.contentEl.empty(); }
}
function askQuestion(app, payload) { return new Promise((resolve) => { new QuestionModal(app, payload, resolve).open(); }); }

// ---- card-note helpers ----------------------------------------------------

function slugify(s) { return (s || '').replace(/[\\/:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ').trim() || 'card'; }

async function cardPrompt(app, file) {
  // The task = note body up to "## Log" (minus the leading "# title" heading).
  let data = await app.vault.read(file);
  data = data.replace(/^---[\s\S]*?---\s*/, '');     // strip frontmatter
  data = data.split(/^##\s+Log\s*$/m)[0];             // up to ## Log
  data = data.replace(/^#\s+.*$/m, '');               // drop the title heading
  return data.trim();
}

// ---- shared engine runner (used by chat AND board) ------------------------

function runEngine(plugin, params) {
  // params: { prompt, sessionId, autonomy, onText?, onSession?, onPermission? }
  return new Promise((resolve, reject) => {
    const app = plugin.app;
    const base = app.vault.adapter && app.vault.adapter.basePath;
    const cfg = app.vault.configDir || '.obsidian';
    const pluginDir = (plugin.manifest && plugin.manifest.dir) || (cfg + '/plugins/' + plugin.manifest.id);
    const enginePath = path.join(base, pluginDir, 'engine', 'engine.ts');
    if (!fs.existsSync(enginePath)) return reject(new Error('engine not found at ' + enginePath));

    const env = Object.assign(buildEnv(), {
      ENGINE_PROMPT: params.prompt,
      ENGINE_CWD: base,
      ENGINE_SESSION: params.sessionId || '',
      ENGINE_AUTONOMY: params.autonomy || plugin.settings.autonomy || 'auto_safe',
      ENGINE_CLAUDE_PATH: plugin.settings.claudePath || 'claude',
      ENGINE_MODEL: plugin.settings.model || '',
    });

    let child;
    try { child = spawn(resolveNode(plugin.settings), [enginePath], { cwd: path.dirname(enginePath), env }); }
    catch (e) { return reject(e); }
    if (params.onChild) params.onChild(child);

    let buf = '', stderr = '';
    const onLine = (line) => {
      const t = line.trim(); if (!t) return;
      let m; try { m = JSON.parse(t); } catch (e) { return; }
      if (m.type === 'session') { if (params.onSession) params.onSession(m.id); }
      else if (m.type === 'assistant') { if (params.onText) params.onText(m.text); }
      else if (m.type === 'permission_request') {
        Promise.resolve(params.onPermission ? params.onPermission(m) : { decision: 'deny', reason: 'no handler' })
          .then((d) => { try { child.stdin.write(JSON.stringify({ type: 'permission_response', id: m.id, decision: d.decision, reason: d.reason }) + '\n'); } catch (e) {} });
      } else if (m.type === 'question_request') {
        Promise.resolve(params.onQuestion ? params.onQuestion(m.payload) : {})
          .then((answers) => { try { child.stdin.write(JSON.stringify({ type: 'question_response', id: m.id, answers }) + '\n'); } catch (e) {} });
      } else if (m.type === 'error') { stderr += m.message; }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => reject(new Error(e && e.code === 'ENOENT' ? "couldn't launch node — set the Node path in plugin settings (run `which node`)" : (e && e.message) || String(e))));
    child.on('close', (code) => { if (buf.trim()) onLine(buf); if (code === 0) resolve(); else reject(new Error('engine exited ' + code + (stderr ? ': ' + stderr.slice(0, 400) : ''))); });
  });
}

// ---- chat view ------------------------------------------------------------

class ChatView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.sessionId = null; this.busy = false; }
  getViewType() { return CHAT_VIEW; }
  getDisplayText() { return 'Claude Chat'; }
  getIcon() { return 'message-square'; }

  async onOpen() {
    const root = this.contentEl; root.empty(); root.addClass('cc-root');
    const header = root.createDiv('cc-header');
    header.createSpan({ cls: 'cc-title', text: 'CLAUDE' });
    header.createEl('button', { cls: 'cc-newbtn', text: 'New chat' }).onclick = () => this.resetChat();
    this.messages = root.createDiv('cc-messages');
    this.welcome();
    const bar = root.createDiv('cc-inputbar');
    const chips = bar.createDiv('cc-affordances');
    chips.createSpan({ cls: 'cc-chip', text: '@ Add context' });
    chips.createSpan({ cls: 'cc-chip', text: 'autonomy: ' + this.plugin.settings.autonomy.replace('_', '-') });
    chips.createSpan({ cls: 'cc-chip cc-model', text: this.plugin.settings.model || 'default model' });
    const irow = bar.createDiv('cc-inputrow');
    this.input = irow.createEl('textarea', { cls: 'cc-input', attr: { placeholder: 'Ask Claude to work in this vault…  (Enter to send · Shift+Enter newline)', rows: '1' } });
    this.sendBtn = irow.createEl('button', { cls: 'cc-send', text: '➤' });
    this.sendBtn.onclick = () => this.send();
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.send(); } });
    this.input.addEventListener('input', () => { this.input.style.height = 'auto'; this.input.style.height = Math.min(this.input.scrollHeight, 160) + 'px'; });
  }
  welcome() {
    const el = this.messages.createDiv('cc-msg cc-assistant');
    el.createDiv({ cls: 'cc-role', text: 'Claude' });
    el.createDiv({ cls: 'cc-body', text: 'I run in this vault and can use tools — risky/outward actions ask you first via a popup. Use the board (clipboard ribbon icon) for tracked tasks.' });
  }
  resetChat() { this.sessionId = null; this.busy = false; this.messages.empty(); this.welcome(); }
  addMessage(role, text) {
    const el = this.messages.createDiv('cc-msg cc-' + role);
    el.createDiv({ cls: 'cc-role', text: role === 'user' ? 'You' : 'Claude' });
    const body = el.createDiv('cc-body'); if (text) body.setText(text);
    this.scrollDown(); return body;
  }
  scrollDown() { this.messages.scrollTop = this.messages.scrollHeight; }
  async send() {
    if (this.busy) return;
    const text = this.input.value.trim(); if (!text) return;
    this.input.value = ''; this.input.style.height = 'auto';
    this.addMessage('user', text);
    this.busy = true; this.sendBtn.disabled = true;
    const body = this.addMessage('assistant', ''); body.addClass('cc-streaming');
    const live = body.createDiv('cc-live'); let acc = '';
    try {
      await runEngine(this.plugin, {
        prompt: text, sessionId: this.sessionId, autonomy: this.plugin.settings.autonomy,
        onSession: (id) => { this.sessionId = id; },
        onText: (chunk) => { acc += chunk; live.setText(acc); this.scrollDown(); },
        onPermission: (req) => askApproval(this.app, req),
        onQuestion: (payload) => askQuestion(this.app, payload),
      });
      body.empty(); body.removeClass('cc-streaming');
      await MarkdownRenderer.render(this.app, acc || '_(no text returned)_', body, '', this);
    } catch (err) {
      body.empty(); body.removeClass('cc-streaming');
      body.createDiv({ cls: 'cc-error', text: 'Engine error: ' + (err && err.message ? err.message : String(err)) });
    } finally { this.busy = false; this.sendBtn.disabled = false; this.scrollDown(); }
  }
}

// ---- board view (cards-as-notes) ------------------------------------------

class BoardView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.running = new Set(); }
  getViewType() { return BOARD_VIEW; }
  getDisplayText() { return 'Claude Board'; }
  getIcon() { return 'clipboard-list'; }

  async onOpen() {
    const root = this.contentEl; root.empty(); root.addClass('cb-root');
    // header + new-card form
    const header = root.createDiv('cb-header');
    header.createSpan({ cls: 'cb-title', text: 'BOARD' });
    const form = header.createDiv('cb-newform');
    this.titleInput = form.createEl('input', { attr: { placeholder: 'Card title' } });
    this.promptInput = form.createEl('input', { cls: 'cb-prompt', attr: { placeholder: 'What should the agent do?' } });
    this.autSel = form.createEl('select');
    for (const a of ['auto_safe', 'ask_all', 'autonomous']) this.autSel.createEl('option', { value: a, text: a.replace('_', '-') });
    this.autSel.value = this.plugin.settings.autonomy;
    form.createEl('button', { cls: 'mod-cta', text: '+ Add' }).onclick = () => this.addCard();
    this.board = root.createDiv('cb-board');
    this.render();
    // live refresh when card-notes change
    this.registerEvent(this.app.metadataCache.on('changed', () => this.render()));
    this.registerEvent(this.app.vault.on('create', () => this.render()));
    this.registerEvent(this.app.vault.on('delete', () => this.render()));
  }

  listCards() {
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(f) && this.app.metadataCache.getFileCache(f).frontmatter;
      if (fm && fm.type === 'card') out.push({ file: f, title: f.basename, status: fm.status || 'inbox', autonomy: fm.autonomy || 'auto_safe' });
    }
    return out;
  }

  render() {
    if (!this.board) return;
    const cards = this.listCards();
    this.board.empty();
    for (const [status, label] of COLUMNS) {
      const col = this.board.createDiv('cb-col');
      const here = cards.filter((c) => c.status === status || (this.running.has(c.file.path) && status === 'running'));
      col.createDiv({ cls: 'cb-colhead', text: `${label}  ${here.length || ''}` });
      for (const c of here) this.cardEl(col, c);
    }
  }

  cardEl(col, c) {
    const el = col.createDiv('cb-card');
    el.createDiv({ cls: 'cb-cardtitle', text: c.title });
    el.createDiv({ cls: 'cb-cardmeta', text: c.autonomy.replace('_', '-') });
    const row = el.createDiv('cb-cardrow');
    row.createEl('button', { text: 'Open' }).onclick = (e) => { e.stopPropagation(); this.app.workspace.getLeaf('tab').openFile(c.file); };
    const runnable = ['inbox', 'review', 'failed'].includes(c.status) && !this.running.has(c.file.path);
    if (runnable) row.createEl('button', { cls: 'mod-cta', text: c.status === 'inbox' ? '▶ Run' : '↻ Re-run' }).onclick = (e) => { e.stopPropagation(); this.runCard(c.file); };
    if (this.running.has(c.file.path)) row.createSpan({ cls: 'cb-runch', text: '…running' });
    if (c.status === 'review') row.createEl('button', { text: '✓ Done' }).onclick = (e) => { e.stopPropagation(); this.setStatus(c.file, 'done'); };
    el.onclick = () => this.app.workspace.getLeaf('tab').openFile(c.file);
    return el;
  }

  async addCard() {
    const title = (this.titleInput.value || '').trim();
    const prompt = (this.promptInput.value || '').trim();
    if (!title || !prompt) { new Notice('Title and prompt required.'); return; }
    await this.plugin.createCard(title, prompt, this.autSel.value);
    this.titleInput.value = ''; this.promptInput.value = '';
    this.render();
  }

  async setStatus(file, status) {
    await this.app.fileManager.processFrontMatter(file, (fm) => { fm.status = status; fm.updated = new Date().toISOString(); });
    this.render();
  }

  async runCard(file) {
    if (this.running.has(file.path)) return;
    this.running.add(file.path);
    this.render();
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
    const prompt = await cardPrompt(this.app, file);
    let session = fm.session && String(fm.session).length ? String(fm.session) : null;
    let transcript = '';
    await this.setStatus(file, 'running');
    try {
      await runEngine(this.plugin, {
        prompt, sessionId: session, autonomy: fm.autonomy || this.plugin.settings.autonomy,
        onSession: (id) => { session = id; },
        onText: (t) => { transcript += t + '\n\n'; },
        onPermission: (req) => askApproval(this.app, req),
        onQuestion: (payload) => askQuestion(this.app, payload),
      });
      // write results once at the end (avoids per-message file-write races)
      if (session) await this.app.fileManager.processFrontMatter(file, (m) => { m.session = session; });
      await this.appendLog(file, transcript || '_(no text returned)_');
      await this.setStatus(file, 'review');
    } catch (e) {
      await this.appendLog(file, (transcript ? transcript + '\n' : '') + '**Engine error:** ' + (e && e.message ? e.message : String(e)));
      await this.setStatus(file, 'failed');
    } finally {
      this.running.delete(file.path);
      this.render();
    }
  }

  async appendLog(file, text) {
    const stamp = '\n\n— ' + new Date().toLocaleString() + ' —\n\n';
    await this.app.vault.process(file, (data) => data + stamp + text + '\n');
  }
}

// ---- settings -------------------------------------------------------------

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl; c.empty();
    const save = () => this.plugin.saveData(this.plugin.settings);
    new Setting(c).setName('Autonomy').setDesc('auto_safe: reads + in-vault writes run, risky asks · ask_all · autonomous (still asks the always-ask floor: Gmail send, Stripe, Calendar writes).')
      .addDropdown((d) => d.addOptions({ auto_safe: 'auto-safe', ask_all: 'ask-all', autonomous: 'autonomous' }).setValue(this.plugin.settings.autonomy).onChange(async (v) => { this.plugin.settings.autonomy = v; await save(); }));
    new Setting(c).setName('Cards folder').setDesc('Folder for new card-notes.')
      .addText((t) => t.setValue(this.plugin.settings.cardsFolder).onChange(async (v) => { this.plugin.settings.cardsFolder = v.trim() || 'Cards'; await save(); }));
    new Setting(c).setName('Node path').setDesc('Node 22.6+ executable. Blank = auto-detect (incl. nvm).')
      .addText((t) => t.setPlaceholder('auto').setValue(this.plugin.settings.nodePath).onChange(async (v) => { this.plugin.settings.nodePath = v.trim(); await save(); }));
    new Setting(c).setName('Claude path').setDesc('Usually "claude". Full path if ENOENT.')
      .addText((t) => t.setValue(this.plugin.settings.claudePath).onChange(async (v) => { this.plugin.settings.claudePath = v.trim() || 'claude'; await save(); }));
    new Setting(c).setName('Model (optional)').setDesc('Blank = default. e.g. claude-sonnet-4-6.')
      .addText((t) => t.setPlaceholder('default').setValue(this.plugin.settings.model).onChange(async (v) => { this.plugin.settings.model = v.trim(); await save(); }));
  }
}

// ---- plugin ---------------------------------------------------------------

module.exports = class ClaudeChatPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.registerView(CHAT_VIEW, (leaf) => new ChatView(leaf, this));
    this.registerView(BOARD_VIEW, (leaf) => new BoardView(leaf, this));
    this.addRibbonIcon('message-square', 'Claude Chat', () => this.activate(CHAT_VIEW, 'right'));
    this.addRibbonIcon('clipboard-list', 'Claude Board', () => this.activate(BOARD_VIEW, 'tab'));
    this.addCommand({ id: 'open-chat', name: 'Open Claude Chat', callback: () => this.activate(CHAT_VIEW, 'right') });
    this.addCommand({ id: 'open-board', name: 'Open Claude Board', callback: () => this.activate(BOARD_VIEW, 'tab') });
    this.addSettingTab(new SettingsTab(this.app, this));
  }

  async createCard(title, prompt, autonomy) {
    const folder = this.settings.cardsFolder || 'Cards';
    if (!this.app.vault.getAbstractFileByPath(folder)) { try { await this.app.vault.createFolder(folder); } catch (e) {} }
    const slug = slugify(title);
    let p = `${folder}/${slug}.md`, n = 1;
    while (this.app.vault.getAbstractFileByPath(p)) p = `${folder}/${slug} ${++n}.md`;
    const content = `---\ntype: card\nstatus: inbox\nautonomy: ${autonomy}\nsession: ""\ncreated: ${new Date().toISOString()}\n---\n\n# ${title}\n\n${prompt}\n\n## Log\n`;
    return await this.app.vault.create(p, content);
  }

  async activate(type, where) {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(type)[0];
    if (!leaf) {
      leaf = where === 'right' ? workspace.getRightLeaf(false) : workspace.getLeaf('tab');
      await leaf.setViewState({ type, active: true });
    }
    workspace.revealLeaf(leaf);
  }
};
