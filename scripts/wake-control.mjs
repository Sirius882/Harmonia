import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { wakeConfig } from '../lib/wake-policy.mjs';
import { renderWakeNotebook } from '../lib/wake-notebook.mjs';

const config = loadConfig(), file = path.join(config.root, 'config/wake.json');
const [action = 'status', key, raw] = process.argv.slice(2);
const options = wakeConfig(await readJson(file, {}));
if (action === 'enable' || action === 'disable' || action === 'set') {
  const next = action === 'set' ? { ...options, [key]: JSON.parse(raw) } : { ...options, enabled: action === 'enable' };
  await writeJson(file, wakeConfig(next));
  console.log('Wake configuration saved; the running service reads changes without restart.');
} else if (action === 'render') {
  const state = await readJson(path.join(config.root, 'runtime/wake-state.json'), { notebooks: {} });
  console.log(await renderWakeNotebook(config, state));
} else if (action === 'status') {
  const state = await readJson(path.join(config.root, 'runtime/wake-state.json'), {});
  console.log(JSON.stringify({ options, boredom: state.boredom ?? 0, quota: state.quota, lastWakeAt: state.lastWakeAt,
    recentRuns: state.runs?.slice(-5).map(({ origin, state, at, finishedAt, reserved, reason }) => ({ target: origin.kind === 'private' && String(origin.userId) !== config.ownerQQ ? 'friend' : origin.kind, state, at, finishedAt, reserved, reason })) }, null, 2));
} else throw new Error('Usage: node scripts/wake-control.mjs status|enable|disable|render|set <key> <JSON value>');
