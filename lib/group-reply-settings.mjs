import path from 'node:path';
import { readJson, writeJson } from './store.mjs';

export const DEFAULT_GROUP_REPLY_SETTINGS = Object.freeze({
  defaultGuestProbability: 0.05,
  defaultOwnerProbability: 0.2,
  cooldownMs: 90000,
  directCooldownMs: 8000,
  groups: {},
});

const GROUP_ID_RE = /^\d{5,12}$/;
const DEFAULT_KEYS = ['defaultGuestProbability', 'defaultOwnerProbability', 'cooldownMs', 'directCooldownMs'];
const GROUP_KEYS = ['guestProbability', 'ownerProbability'];

function probabilityField(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`Invalid group reply ${name}`);
  }
  return value;
}

function intField(value, min, max, name) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`Invalid group reply ${name}`);
  }
  return value;
}

function normalizeGroupEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Invalid group reply group entry');
  }
  const unknown = Object.keys(raw).filter(key => !GROUP_KEYS.includes(key));
  if (unknown.length) throw new TypeError(`Invalid group reply field: ${unknown[0]}`);
  const entry = {};
  if (raw.guestProbability !== undefined && raw.guestProbability !== null) {
    entry.guestProbability = probabilityField(raw.guestProbability, 'guestProbability');
  }
  if (raw.ownerProbability !== undefined && raw.ownerProbability !== null) {
    entry.ownerProbability = probabilityField(raw.ownerProbability, 'ownerProbability');
  }
  return entry;
}

export function groupReplyConfig(raw = {}, fallback = DEFAULT_GROUP_REPLY_SETTINGS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Invalid group reply setting');
  }
  const allowedKeys = new Set([...DEFAULT_KEYS, 'groups']);
  const unknown = Object.keys(raw).filter(key => !allowedKeys.has(key));
  if (unknown.length) throw new TypeError(`Invalid group reply field: ${unknown[0]}`);

  const defaultGuestProbability = raw.defaultGuestProbability === undefined
    ? probabilityField(fallback.defaultGuestProbability ?? DEFAULT_GROUP_REPLY_SETTINGS.defaultGuestProbability, 'defaultGuestProbability')
    : probabilityField(raw.defaultGuestProbability, 'defaultGuestProbability');
  const defaultOwnerProbability = raw.defaultOwnerProbability === undefined
    ? probabilityField(fallback.defaultOwnerProbability ?? DEFAULT_GROUP_REPLY_SETTINGS.defaultOwnerProbability, 'defaultOwnerProbability')
    : probabilityField(raw.defaultOwnerProbability, 'defaultOwnerProbability');
  const cooldownMs = raw.cooldownMs === undefined
    ? intField(fallback.cooldownMs ?? DEFAULT_GROUP_REPLY_SETTINGS.cooldownMs, 0, 3600000, 'cooldownMs')
    : intField(raw.cooldownMs, 0, 3600000, 'cooldownMs');
  const directCooldownMs = raw.directCooldownMs === undefined
    ? intField(fallback.directCooldownMs ?? DEFAULT_GROUP_REPLY_SETTINGS.directCooldownMs, 0, 600000, 'directCooldownMs')
    : intField(raw.directCooldownMs, 0, 600000, 'directCooldownMs');

  const rawGroups = raw.groups === undefined ? (fallback.groups || {}) : raw.groups;
  if (!rawGroups || typeof rawGroups !== 'object' || Array.isArray(rawGroups)) {
    throw new TypeError('Invalid group reply groups');
  }
  const groups = {};
  for (const [groupId, value] of Object.entries(rawGroups)) {
    if (!GROUP_ID_RE.test(groupId)) throw new TypeError(`Invalid group reply groupId: ${groupId}`);
    const normalized = normalizeGroupEntry(value);
    if (Object.keys(normalized).length) groups[groupId] = normalized;
  }

  return {
    defaultGuestProbability,
    defaultOwnerProbability,
    cooldownMs,
    directCooldownMs,
    groups,
  };
}

function initialFromConfig(config) {
  const groups = {};
  for (const [groupId, prob] of Object.entries(config.guestProbabilities || {})) {
    if (GROUP_ID_RE.test(groupId)) (groups[groupId] ||= {}).guestProbability = prob;
  }
  for (const [groupId, prob] of Object.entries(config.ownerProbabilities || {})) {
    if (GROUP_ID_RE.test(groupId)) (groups[groupId] ||= {}).ownerProbability = prob;
  }
  return groupReplyConfig({
    defaultGuestProbability: config.probability ?? DEFAULT_GROUP_REPLY_SETTINGS.defaultGuestProbability,
    defaultOwnerProbability: config.ownerProbability ?? DEFAULT_GROUP_REPLY_SETTINGS.defaultOwnerProbability,
    cooldownMs: config.cooldown ?? DEFAULT_GROUP_REPLY_SETTINGS.cooldownMs,
    directCooldownMs: config.directCooldown ?? DEFAULT_GROUP_REPLY_SETTINGS.directCooldownMs,
    groups,
  });
}

export async function createGroupReplySettings(config) {
  const file = path.join(config.root, 'runtime/group-reply-settings.json');
  const fallback = initialFromConfig(config);
  const stored = await readJson(file, null);
  let current = stored === null ? fallback : groupReplyConfig(stored, fallback);
  let writes = Promise.resolve();

  const syncConfig = settings => {
    config.probability = settings.defaultGuestProbability;
    config.ownerProbability = settings.defaultOwnerProbability;
    config.cooldown = settings.cooldownMs;
    config.directCooldown = settings.directCooldownMs;
    const guestProbabilities = {};
    const ownerProbabilities = {};
    for (const [groupId, entry] of Object.entries(settings.groups)) {
      if (entry.guestProbability !== undefined) guestProbabilities[groupId] = entry.guestProbability;
      if (entry.ownerProbability !== undefined) ownerProbabilities[groupId] = entry.ownerProbability;
    }
    config.guestProbabilities = guestProbabilities;
    config.ownerProbabilities = ownerProbabilities;
  };
  syncConfig(current);

  const serial = fn => {
    const result = writes.then(fn);
    writes = result.catch(() => {});
    return result;
  };

  const ensureGroupAllowed = groupId => {
    if (!GROUP_ID_RE.test(String(groupId || ''))) throw new TypeError('Invalid group reply groupId');
    if (Array.isArray(config.groups) && !config.groups.includes(groupId)) {
      throw new TypeError('Invalid group reply allowlist');
    }
  };

  const inspect = roster => {
    const settings = structuredClone(current);
    const allowlist = Array.isArray(config.groups) ? config.groups : [];
    const groups = allowlist.map(groupId => {
      const override = settings.groups[groupId];
      const info = roster?.get?.(groupId);
      const guestProbability = override?.guestProbability ?? null;
      const ownerProbability = override?.ownerProbability ?? null;
      return {
        groupId,
        name: info?.name || '',
        remark: info?.remark || '',
        ...(info?.memberCount !== undefined ? { memberCount: info.memberCount } : {}),
        guestProbability,
        ownerProbability,
        effectiveGuestProbability: guestProbability ?? settings.defaultGuestProbability,
        effectiveOwnerProbability: ownerProbability ?? settings.defaultOwnerProbability,
        customized: guestProbability !== null || ownerProbability !== null,
      };
    });
    return { settings, groups };
  };

  return {
    get: () => structuredClone(current),
    inspect,
    summary() {
      const allowlist = Array.isArray(config.groups) ? config.groups : [];
      const customCount = allowlist.filter(groupId => Object.hasOwn(current.groups, groupId)).length;
      return {
        groupCount: allowlist.length,
        customCount,
        defaultGuestProbability: current.defaultGuestProbability,
        defaultOwnerProbability: current.defaultOwnerProbability,
        cooldownMs: current.cooldownMs,
        directCooldownMs: current.directCooldownMs,
      };
    },
    configureDefaults(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return Promise.reject(new TypeError('Invalid group reply setting'));
      }
      const keys = Object.keys(patch);
      if (!keys.length) return Promise.reject(new TypeError('Invalid group reply empty patch'));
      const unknown = keys.filter(key => !DEFAULT_KEYS.includes(key));
      if (unknown.length) return Promise.reject(new TypeError(`Invalid group reply field: ${unknown[0]}`));
      return serial(async () => {
        const next = groupReplyConfig({ ...current, ...patch });
        await writeJson(file, next);
        current = next;
        syncConfig(current);
        return structuredClone(current);
      });
    },
    configureGroups(patches) {
      if (!patches || typeof patches !== 'object' || Array.isArray(patches)) {
        return Promise.reject(new TypeError('Invalid group reply groups'));
      }
      const entries = Object.entries(patches);
      if (!entries.length) return Promise.reject(new TypeError('Invalid group reply empty batch'));
      try {
        for (const [groupId] of entries) ensureGroupAllowed(groupId);
      } catch (error) {
        return Promise.reject(error);
      }
      return serial(async () => {
        const nextGroups = { ...current.groups };
        for (const [groupId, patch] of entries) {
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new TypeError('Invalid group reply group entry');
          }
          const patchKeys = Object.keys(patch);
          if (!patchKeys.length) throw new TypeError('Invalid group reply empty patch');
          const unknown = patchKeys.filter(key => !GROUP_KEYS.includes(key));
          if (unknown.length) throw new TypeError(`Invalid group reply field: ${unknown[0]}`);
          const merged = normalizeGroupEntry({ ...(nextGroups[groupId] || {}), ...patch });
          if (Object.keys(merged).length) nextGroups[groupId] = merged;
          else delete nextGroups[groupId];
        }
        const next = groupReplyConfig({ ...current, groups: nextGroups });
        await writeJson(file, next);
        current = next;
        syncConfig(current);
        return structuredClone(current);
      });
    },
    configureGroup(groupId, patch) {
      return this.configureGroups({ [groupId]: patch });
    },
  };
}
