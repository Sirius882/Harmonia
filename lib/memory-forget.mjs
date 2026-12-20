import path from 'node:path';
import { readJson, writeJson } from './store.mjs';

export const DEFAULT_MEMORY_FORGET_SETTINGS = Object.freeze({
  enabled: true,
  decayRate: 0.03,
  generalMaxAgeDays: 90,
  importanceThreshold: 0.25,
  protectTodos: true,
  ephemeralEnabled: true,
  ephemeralMaxAgeDays: 1,
  ephemeralDecayMultiplier: 5,
  biliWatchEnabled: true,
  biliWatchMaxAgeDays: 2,
  biliWatchDecayMultiplier: 5,
  checkIntervalMinutes: 60,
});

const DEFAULT_STATE = () => ({
  version: 1,
  lastRunAt: 0,
  lastDecayAt: 0,
  totalForgotten: 0,
  totalBiliForgotten: 0,
  totalEphemeralForgotten: 0,
  totalGeneralForgotten: 0,
  lastResult: null,
  runs: [],
});

function booleanField(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`Invalid memory forget ${name}`);
  return value;
}

function numberField(value, fallback, min, max, name, integer = false) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`Invalid memory forget ${name}`);
  }
  if (integer && !Number.isInteger(value)) throw new TypeError(`Invalid memory forget ${name}`);
  return value;
}

export function memoryForgetConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Invalid memory forget setting');
  }
  const unknown = Object.keys(raw).filter(key => !Object.hasOwn(DEFAULT_MEMORY_FORGET_SETTINGS, key));
  if (unknown.length) throw new TypeError(`Invalid memory forget field: ${unknown[0]}`);
  return {
    enabled: booleanField(raw.enabled, DEFAULT_MEMORY_FORGET_SETTINGS.enabled, 'enabled'),
    decayRate: numberField(raw.decayRate, DEFAULT_MEMORY_FORGET_SETTINGS.decayRate, 0, 0.5, 'decayRate'),
    generalMaxAgeDays: numberField(raw.generalMaxAgeDays, DEFAULT_MEMORY_FORGET_SETTINGS.generalMaxAgeDays, 1, 3650, 'generalMaxAgeDays'),
    importanceThreshold: numberField(raw.importanceThreshold, DEFAULT_MEMORY_FORGET_SETTINGS.importanceThreshold, 0, 1, 'importanceThreshold'),
    protectTodos: booleanField(raw.protectTodos, DEFAULT_MEMORY_FORGET_SETTINGS.protectTodos, 'protectTodos'),
    ephemeralEnabled: booleanField(raw.ephemeralEnabled, DEFAULT_MEMORY_FORGET_SETTINGS.ephemeralEnabled, 'ephemeralEnabled'),
    ephemeralMaxAgeDays: numberField(raw.ephemeralMaxAgeDays, DEFAULT_MEMORY_FORGET_SETTINGS.ephemeralMaxAgeDays, 0.25, 30, 'ephemeralMaxAgeDays'),
    ephemeralDecayMultiplier: numberField(raw.ephemeralDecayMultiplier, DEFAULT_MEMORY_FORGET_SETTINGS.ephemeralDecayMultiplier, 1, 20, 'ephemeralDecayMultiplier'),
    biliWatchEnabled: booleanField(raw.biliWatchEnabled, DEFAULT_MEMORY_FORGET_SETTINGS.biliWatchEnabled, 'biliWatchEnabled'),
    biliWatchMaxAgeDays: numberField(raw.biliWatchMaxAgeDays, DEFAULT_MEMORY_FORGET_SETTINGS.biliWatchMaxAgeDays, 0.5, 365, 'biliWatchMaxAgeDays'),
    biliWatchDecayMultiplier: numberField(raw.biliWatchDecayMultiplier, DEFAULT_MEMORY_FORGET_SETTINGS.biliWatchDecayMultiplier, 1, 20, 'biliWatchDecayMultiplier'),
    checkIntervalMinutes: numberField(raw.checkIntervalMinutes, DEFAULT_MEMORY_FORGET_SETTINGS.checkIntervalMinutes, 10, 1440, 'checkIntervalMinutes', true),
  };
}

export async function createMemoryForgetManager(config, { livingMemory, now = () => Date.now(), lifetime } = {}) {
  const settingsFile = path.join(config.root, 'runtime/memory-forget-settings.json');
  const stateFile = path.join(config.root, 'runtime/memory-forget-state.json');
  let current = memoryForgetConfig(await readJson(settingsFile, DEFAULT_MEMORY_FORGET_SETTINGS));
  const loadedState = await readJson(stateFile, DEFAULT_STATE());
  const state = {
    ...DEFAULT_STATE(),
    ...(loadedState && typeof loadedState === 'object' ? loadedState : {}),
    runs: Array.isArray(loadedState?.runs) ? loadedState.runs.slice(-20) : [],
  };

  let queue = Promise.resolve();
  let timer = null;
  let closed = false;

  const enqueue = task => {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  };

  async function syncEngine() {
    if (!livingMemory?.configure) return;
    await livingMemory.configure(current).catch(() => {});
  }

  function scheduleTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (closed || !current.enabled || !livingMemory?.autoForget) return;
    const intervalMs = current.checkIntervalMinutes * 60000;
    timer = setInterval(() => {
      void run({ trigger: 'auto' }).catch(() => {});
    }, intervalMs);
    timer.unref();
  }

  async function run({ force = false, trigger = 'auto', now: overrideNow } = {}) {
    return enqueue(async () => {
      if (closed || lifetime?.aborted) return { skipped: true, reason: 'closed' };
      if (!current.enabled && !force) return { skipped: true, reason: 'disabled' };
      if (!livingMemory?.autoForget) return { skipped: true, reason: 'unavailable' };

      const currentMs = Number.isFinite(overrideNow) ? Number(overrideNow) : now();
      const currentSec = currentMs / 1000;
      const decayDays = state.lastDecayAt > 0
        ? Math.max(0, Math.min(30, (currentMs - state.lastDecayAt) / 86400000))
        : 1;

      const result = await livingMemory.autoForget({
        ...current,
        force,
        now: currentSec,
        decayDays,
      });

      if (!result?.skipped) {
        state.lastRunAt = currentMs;
        if (current.decayRate > 0 && (current.enabled || force)) {
          state.lastDecayAt = currentMs;
        }
        const deleted = Number(result?.deleted || 0);
        const biliDeleted = Number(result?.biliDeleted || 0);
        const ephemeralDeleted = Number(result?.ephemeralDeleted || 0);
        const generalDeleted = Number(result?.generalDeleted || 0);
        state.totalForgotten += deleted;
        state.totalBiliForgotten += biliDeleted;
        state.totalEphemeralForgotten = (state.totalEphemeralForgotten || 0) + ephemeralDeleted;
        state.totalGeneralForgotten += generalDeleted;
        state.lastResult = {
          at: currentMs,
          trigger,
          deleted,
          biliDeleted,
          ephemeralDeleted,
          generalDeleted,
          decayed: Number(result?.decayed || 0),
          remaining: Number(result?.remaining ?? 0),
          biliRemaining: Number(result?.biliRemaining ?? 0),
          ephemeralRemaining: Number(result?.ephemeralRemaining ?? 0),
        };
        state.runs = [...state.runs, state.lastResult].slice(-20);
        await writeJson(stateFile, state);
      }
      return result;
    });
  }

  function summary() {
    return {
      enabled: current.enabled,
      decayRate: current.decayRate,
      ephemeralEnabled: current.ephemeralEnabled,
      ephemeralMaxAgeDays: current.ephemeralMaxAgeDays,
      biliWatchEnabled: current.biliWatchEnabled,
      biliWatchMaxAgeDays: current.biliWatchMaxAgeDays,
      generalMaxAgeDays: current.generalMaxAgeDays,
      lastRunAt: state.lastRunAt || 0,
      totalForgotten: state.totalForgotten || 0,
      totalBiliForgotten: state.totalBiliForgotten || 0,
      totalEphemeralForgotten: state.totalEphemeralForgotten || 0,
      lastResult: state.lastResult,
    };
  }

  async function inspect(overrideNow) {
    const meta = livingMemory?.forgetInspect
      ? await livingMemory.forgetInspect(overrideNow === undefined ? undefined : overrideNow / 1000).catch(() => null)
      : null;
    return {
      settings: { ...current },
      state: { ...state, runs: [...state.runs] },
      meta,
      writable: true,
    };
  }

  function configure(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return Promise.reject(new TypeError('Invalid memory forget setting'));
    }
    const next = memoryForgetConfig({ ...current, ...patch });
    return enqueue(async () => {
      await writeJson(settingsFile, next);
      current = next;
      await syncEngine();
      scheduleTimer();
      return { ...current };
    });
  }

  function start() {
    if (closed) return;
    void enqueue(syncEngine);
    scheduleTimer();
    if (current.enabled && livingMemory?.autoForget) {
      void run({ trigger: 'startup' }).catch(() => {
        console.error('[memory-forget] initial auto-forget failed; continuing');
      });
    }
  }

  function close() {
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  lifetime?.addEventListener('abort', close, { once: true });

  return {
    get enabled() { return current.enabled; },
    get settings() { return { ...current }; },
    summary,
    inspect,
    configure,
    run,
    start,
    close,
  };
}
