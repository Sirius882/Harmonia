import { localDay } from './proactive-policy.mjs';

export const WAKE_DEFAULTS = Object.freeze({ enabled: true, tickMinutes: 10, boredomPerTick: 0.5,
  boredomMax: 10, diceBase: 0.10, diceSlope: 0.05, minGapMinutes: 35, minSilenceMinutes: 15,
  quietStartHour: 23, quietEndHour: 7, allowBrowse: true, allowGroup: true,
  maxPrivatePerDay: 3, maxGroupPerDay: 3, maxOpenLoops: 15, maxDiaryEntries: 60 });
export function wakeConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !Object.hasOwn(WAKE_DEFAULTS, key))) throw new Error('Invalid wake configuration');
  const config = { ...WAKE_DEFAULTS, ...value };
  for (const key of ['enabled', 'allowBrowse', 'allowGroup']) if (typeof config[key] !== 'boolean') throw new Error(`Invalid wake ${key}`);
  const limits = { tickMinutes: [1, 1440], boredomPerTick: [0, 10], boredomMax: [0, 100], diceBase: [0, 1], diceSlope: [0, 1],
    minGapMinutes: [1, 1440], minSilenceMinutes: [1, 1440], quietStartHour: [0, 23], quietEndHour: [0, 23],
    maxPrivatePerDay: [0, 20], maxGroupPerDay: [0, 20], maxOpenLoops: [1, 100], maxDiaryEntries: [1, 365] };
  for (const [key, [min, max]] of Object.entries(limits)) if (!Number.isFinite(config[key]) || config[key] < min || config[key] > max
    || !['boredomPerTick', 'boredomMax', 'diceBase', 'diceSlope'].includes(key) && !Number.isInteger(config[key])) throw new Error(`Invalid wake ${key}`);
  return config;
}
export function beijingHour(now) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', hour: 'numeric', hourCycle: 'h23' }).format(now));
}
export function wakeQuiet(config, now) {
  const hour = beijingHour(now), start = config.quietStartHour, end = config.quietEndHour;
  return start !== end && (start > end ? hour >= start || hour < end : hour >= start && hour < end);
}
export function wakeChance(config, state, now, morning = true) {
  let chance = Math.min(0.75, config.diceBase + config.diceSlope * state.boredom);
  if (morning && beijingHour(now) >= config.quietEndHour && beijingHour(now) < config.quietEndHour + 2
    && state.morningDate !== localDay(now)) chance = Math.max(chance, 0.9);
  return chance;
}
