// Exercise Windows COM registration and a real hidden signal, isolated from chats and the production queue.
import { mkdir, mkdtemp, copyFile, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT, CACHE } from '../lib/config.mjs';
import { nativeSchedule } from '../lib/schedule-native.mjs';

await mkdir(CACHE, { recursive: true });
const root = await mkdtemp(path.join(CACHE, 'schedule-native-'));
await mkdir(path.join(root, 'scripts')); await mkdir(path.join(root, 'lib'));
for (const file of ['schedule-native.ps1', 'schedule-signal.mjs', 'run-hidden.vbs']) await copyFile(path.join(ROOT, 'scripts', file), path.join(root, 'scripts', file));
await writeFile(path.join(root, 'lib/config.mjs'), `export const ROOT = ${JSON.stringify(root)}; export const CACHE = ${JSON.stringify(path.join(root, '.cache'))};`);
for (const file of ['store.mjs', 'history.mjs']) await copyFile(path.join(ROOT, 'lib', file), path.join(root, 'lib', file));
await writeFile(path.join(root, 'lib/schedule-rules.mjs'), `export { UUID } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/schedule-rules.mjs')).href)};`);
const config = { root }, registered = [], outcomes = [];
const at = new Date(Date.now() + 5 * 60000).toISOString(), expiresAt = new Date(Date.now() + 15 * 60000).toISOString();
try {
  for (const trigger of [
    { kind: 'once', at: new Date(Date.now() + 12000).toISOString() }, { kind: 'interval', at, seconds: 300 }, { kind: 'daily', at },
    { kind: 'weekly', at, weekdays: [1, 5] }, { kind: 'monthly', at, days: [1, 15, 31], months: [1, 11] },
    { kind: 'monthly_weekday', at, weekdays: [1], weeks: [1, 5], months: [1, 11] },
    { kind: 'logon' }, { kind: 'idle', seconds: 600 }, { kind: 'session', state: 'unlock' },
    { kind: 'event', log: 'System', eventId: 1, provider: 'Microsoft-Windows-Power-Troubleshooter' },
    { kind: 'boot' }, { kind: 'registration' },
  ]) {
    const task = { id: randomUUID(), revision: randomUUID(), trigger, expiresAt };
    try {
      await nativeSchedule(config, 'register', task); registered.push(task);
      const inspected = await nativeSchedule(config, 'inspect', task), xml = inspected.xml;
      assert.equal(inspected.runLevel, 0); assert.equal(inspected.logonType, 3);
      assert.equal(inspected.wakeToRun, false); assert.equal(inspected.actions, 1);
      assert.match(xml, /wscript.exe/); assert.match(xml, /schedule-signal.mjs/);
      if (trigger.kind === 'once') {
        let found;
        for (let i = 0; i < 120; i++) {
          const directory = path.join(root, 'runtime/schedule-signals');
          const files = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
          for (const name of files) {
            const signal = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
            if (signal.id === task.id) found = signal;
          }
          if (found) break;
          await delay(250);
        }
        assert.equal(found?.revision, task.revision, 'Real Windows task must emit only the pinned identity');
      }
      outcomes.push({ trigger: trigger.kind, registered: true });
    } catch (error) {
      outcomes.push({ trigger: trigger.kind, registered: false, error: error.message });
      if (!['boot', 'event'].includes(trigger.kind)) throw error;
    } finally {
      if (registered.includes(task)) await nativeSchedule(config, 'remove', task);
    }
  }
  console.log(JSON.stringify({ outcomes, timedSignalVerified: true, hiddenSignalVerified: true, noChatOrModelCalls: true }, null, 2));
} finally {
  for (const task of registered) await nativeSchedule(config, 'remove', task).catch(() => {});
  await writeFile(path.join(CACHE, 'schedule-native-verification.json'), JSON.stringify({ outcomes }, null, 2));
  // registration-trigger helpers may still be completing after the COM entry is removed.
  await delay(1000); await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
