// Standalone test harness for engine.ts — proves the stdio protocol + the gate
// WITHOUT Obsidian. Spawns the engine, prints every event, and auto-responds to
// permission requests with DECISION (default 'deny').
//   node test-engine.mjs "<prompt>" [allow|deny]
import { spawn } from 'node:child_process';

const prompt = process.argv[2] || 'Reply with exactly: hello world';
const decision = process.argv[3] === 'allow' ? 'allow' : 'deny';

const child = spawn(process.execPath, ['engine.ts'], {
  cwd: import.meta.dirname,
  env: { ...process.env, ENGINE_PROMPT: prompt, ENGINE_CWD: process.env.TEST_CWD || '/tmp', ENGINE_AUTONOMY: 'auto_safe', ENGINE_MODEL: 'claude-sonnet-4-6' },
});

let buf = '';
let sawPermission = false;
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'assistant') console.log('  [assistant]', JSON.stringify(m.text.slice(0, 100)));
    else if (m.type === 'permission_request') {
      sawPermission = true;
      console.log(`  [PERMISSION REQUEST] tool=${m.tool} input=${JSON.stringify(m.input).slice(0, 80)} → responding "${decision}"`);
      child.stdin.write(JSON.stringify({ type: 'permission_response', id: m.id, decision, reason: 'test harness ' + decision }) + '\n');
    } else console.log('  [' + m.type + ']', m.id ?? m.subtype ?? m.message ?? '');
  }
});
child.stderr.on('data', (d) => process.stderr.write('  [stderr] ' + d));
child.on('close', (code) => {
  console.log(`\nengine exited ${code}. saw a gated permission request: ${sawPermission ? 'YES' : 'no'}`);
});
