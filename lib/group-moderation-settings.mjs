import path from 'node:path';
import { readJson, writeJson } from './store.mjs';

export async function createGroupModerationSettings(config) {
  const file = path.join(config.root, 'runtime/group-moderation.json');
  const initial = await readJson(file, { enabled: config.groupModerationEnabled !== false });
  if (typeof initial?.enabled !== 'boolean') throw new TypeError('Invalid group moderation setting');
  config.groupModerationEnabled = initial.enabled;
  let writes = Promise.resolve();
  return {
    get enabled() { return config.groupModerationEnabled; },
    configure(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('Invalid group moderation setting');
      const result = writes.then(async () => {
        await writeJson(file, { enabled });
        config.groupModerationEnabled = enabled;
        return { enabled };
      });
      writes = result.catch(() => {});
      return result;
    },
  };
}
