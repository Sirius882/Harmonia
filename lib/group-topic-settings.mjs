import path from 'node:path';
import { readJson, writeJson } from './store.mjs';

export const DEFAULT_GROUP_TOPIC_SETTINGS = Object.freeze({
  enabled: true,
  recencyMinutes: 3,
  recencyMessages: 6,
  focusMessages: 16,
  maxThreads: 6,
  attachFocusImages: true,
  privateGapMinutes: 60,
});

function booleanField(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`Invalid group topic ${name}`);
  return value;
}

function intField(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`Invalid group topic ${name}`);
  }
  return value;
}

export function groupTopicConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Invalid group topic setting');
  }
  const unknown = Object.keys(raw).filter(key => !Object.hasOwn(DEFAULT_GROUP_TOPIC_SETTINGS, key));
  if (unknown.length) throw new TypeError(`Invalid group topic field: ${unknown[0]}`);
  return {
    enabled: booleanField(raw.enabled, DEFAULT_GROUP_TOPIC_SETTINGS.enabled, 'enabled'),
    recencyMinutes: intField(raw.recencyMinutes, DEFAULT_GROUP_TOPIC_SETTINGS.recencyMinutes, 0, 120, 'recencyMinutes'),
    recencyMessages: intField(raw.recencyMessages, DEFAULT_GROUP_TOPIC_SETTINGS.recencyMessages, 0, 30, 'recencyMessages'),
    focusMessages: intField(raw.focusMessages, DEFAULT_GROUP_TOPIC_SETTINGS.focusMessages, 4, 40, 'focusMessages'),
    maxThreads: intField(raw.maxThreads, DEFAULT_GROUP_TOPIC_SETTINGS.maxThreads, 2, 15, 'maxThreads'),
    attachFocusImages: booleanField(raw.attachFocusImages, DEFAULT_GROUP_TOPIC_SETTINGS.attachFocusImages, 'attachFocusImages'),
    privateGapMinutes: intField(raw.privateGapMinutes, DEFAULT_GROUP_TOPIC_SETTINGS.privateGapMinutes, 5, 1440, 'privateGapMinutes'),
  };
}

export async function createGroupTopicSettings(config) {
  const file = path.join(config.root, 'runtime/group-topic-settings.json');
  const initial = groupTopicConfig(await readJson(file, DEFAULT_GROUP_TOPIC_SETTINGS));
  let current = initial;
  let writes = Promise.resolve();
  return {
    get enabled() { return current.enabled; },
    get current() { return { ...current }; },
    get: () => ({ ...current }),
    configure(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return Promise.reject(new TypeError('Invalid group topic setting'));
      }
      const next = groupTopicConfig({ ...current, ...patch });
      const result = writes.then(async () => {
        await writeJson(file, next);
        current = next;
        return { ...current };
      });
      writes = result.catch(() => {});
      return result;
    },
  };
}
