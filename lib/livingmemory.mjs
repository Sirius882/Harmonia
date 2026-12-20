import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { memoryDate } from './memory-prompt.mjs';

export const livingMemoryDirectory = root => path.join(root, 'runtime/livingmemory');
export const livingMemoryActive = root => existsSync(path.join(livingMemoryDirectory(root), 'active.json'));
const executable = root => path.join(root, 'vendor/livingmemory-python/Scripts/python.exe');
const command = (root, action, directory = livingMemoryDirectory(root)) => ['-B', path.join(root, 'scripts/livingmemory.py'), action, directory];

export function exportLivingMemory(root) {
  return execFileSync(executable(root), command(root, 'export'), { windowsHide: true, timeout: 15000,
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function livingMemoryPrompt(memory) {
  return Object.fromEntries(['facts', 'todos'].map(collection => [collection, memory[collection].map(row => {
    const date = memoryDate(row.at ?? row.source?.at);
    return { id: row.id, ...(date ? { date } : {}),
      ...(collection === 'facts' && (row.tier === 'ephemeral' || row.tier === 'core') ? { tier: row.tier } : {}),
      text: row.text,
      ...(collection === 'todos' ? { done: Boolean(row.done) } : {}) };
  })]));
}

export function createLivingMemory(root, directory = livingMemoryDirectory(root)) {
  let child, nextId = 1, stopping = false;
  const pending = new Map();
  const fail = (proc, error, terminate = false) => {
    if (child !== proc) return;
    // Do not open a replacement writer until this process has exited.
    if (terminate) proc.kill();
    else child = undefined;
    for (const request of pending.values()) request.finish(error);
  };
  function start() {
    const proc = spawn(executable(root), command(root, 'serve', directory), { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child = proc;
    const lines = createInterface({ input: proc.stdout });
    lines.on('line', line => {
      try {
        const reply = JSON.parse(line);
        pending.get(reply.id)?.finish(reply.error ? new Error(`LivingMemory operation failed (${reply.error})`) : null, reply.result);
      } catch { fail(proc, new Error('Invalid LivingMemory response'), true); }
    });
    proc.stdin.on('error', () => fail(proc, new Error('LivingMemory worker disconnected'), true));
    proc.on('error', () => fail(proc, new Error('Could not start LivingMemory worker')));
    proc.on('exit', () => fail(proc, new Error('LivingMemory worker exited')));
    return proc;
  }
  function call(op, fields = {}) {
    if (stopping) return Promise.reject(new Error('LivingMemory is stopping'));
    const proc = child ?? start(), id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(proc, new Error('LivingMemory request timed out'), true), 45000);
      pending.set(id, { finish(error, result) {
        clearTimeout(timer); pending.delete(id);
        if (error) reject(error); else resolve(result);
      } });
      proc.stdin.write(JSON.stringify({ ...fields, id, op }) + '\n');
    });
  }
  return {
    status: () => call('status'),
    recall: (query, options) => call('recall', { query, ...(options && typeof options === 'object' ? options : {}) }),
    topicFeatures: texts => call('topic_features', { texts }),
    list: () => call('list'),
    apply: changes => call('apply', changes),
    configure: settings => call('configure', { settings }),
    forgetInspect: now => call('forget_inspect', now === undefined ? {} : { now }),
    autoForget: options => call('auto_forget', options),
    async close() {
      stopping = true;
      const proc = child;
      if (!proc) return;
      const exited = new Promise(resolve => proc.once('close', resolve));
      proc.stdin.end();
      await exited;
    },
  };
}
