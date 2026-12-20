import { readdir, readFile, rm, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJson, writeJson, allowed, identity, scopeFor } from './store.mjs';
import { recentMessage } from './history.mjs';
import { UUID, exact, normalizePlan, planOrigin, targetKey, creatorKey, mayManage, LOCAL_TRIGGERS, SYSTEM_TRIGGERS, dailySkillDue } from './schedule-rules.mjs';
import { nativeSchedule } from './schedule-native.mjs';

const liveStates = ['active', 'running', 'installing'];
const publicTask = task => Object.fromEntries(['id', 'title', 'prompt', 'trigger', 'expiresAt', 'maxRuns', 'runCount', 'state', 'lastOutcome', 'lastAt', 'createdAt', 'skill'].map(key => [key, task[key]]));

export async function createSchedules(config, { native = (action, task) => nativeSchedule(config, action, task), now = Date.now, ready = () => true } = {}) {
  const file = path.join(config.root, 'runtime/schedules.json');
  let state = await readJson(file, { version: 1, tasks: [], calls: [], dispatches: [], observations: {} });
  if (state.version !== 1 || !Array.isArray(state.tasks) || !Array.isArray(state.calls) || !Array.isArray(state.dispatches)
    || !state.observations || typeof state.observations !== 'object' || Array.isArray(state.observations)) throw new Error('Invalid schedule store; preserved without repair');
  for (const task of state.tasks) {
    if (!UUID.test(task.id) || !UUID.test(task.revision) || !task.origin || !['qq', 'wechat'].includes(task.origin.channel)
      || !['private', 'group'].includes(task.origin.kind) || typeof task.origin.userId !== 'string'
      || !['active', 'running', 'installing', 'cancelled', 'completed', 'expired', 'failed', 'rate-limited'].includes(task.state)
      || !Number.isInteger(task.runCount) || task.runCount < 0 || !Number.isFinite(task.validatedAt)) throw new Error('Invalid persisted schedule; preserved without repair');
    // Validate the original structured plan again, independent of persisted status or extra authority fields.
    normalizePlan(Object.fromEntries(['title', 'prompt', 'trigger', 'maxRuns', 'expiresAt', 'skill'].map(key => [key, task[key]])),
      task.origin, { ...config, ownerQQ: task.skill ? config.ownerQQ : task.origin.userId, ownerWechat: task.origin.userId, groups: [...new Set([...config.groups, task.origin.groupId])],
        wechatUsers: [...config.wechatUsers, task.origin.userId] }, task.validatedAt);
  }
  let tail = Promise.resolve(), timer, ticking = false, stopped = false;
  const grants = new Map();
  const queue = fn => { const result = tail.then(fn); tail = result.catch(() => {}); return result; };
  const save = async () => {
    // Reload after a failed atomic write; uncommitted in-memory state must never become authority.
    try { await writeJson(file, state); } catch (error) { state = await readJson(file); throw error; }
  };
  const removeNative = async task => {
    if (task.skill || LOCAL_TRIGGERS.includes(task.trigger.kind)) return;
    try { await native('remove', task); }
    catch { task.cleanupAttempts = (task.cleanupAttempts || 0) + 1; task.cleanupPending = task.cleanupAttempts < 3; }
  };
  for (const task of state.tasks) if (['running', 'installing'].includes(task.state)) {
    task.state = task.skill && task.state === 'running' ? task.maxRuns !== null && task.runCount >= task.maxRuns ? 'completed' : 'active' : 'failed';
    task.lastOutcome = 'interrupted-or-uncertain';
    await removeNative(task);
  }
  await save();
  const request = (request, signal) => queue(async () => {
    exact(request, ['sessionId', 'requestId', 'args']);
    const origin = grants.get(request.sessionId);
    if (!origin || !allowed(origin.message, config) || origin.signal?.aborted) throw new Error('计划工具仅接受当前真实聊天轮次');
    signal?.throwIfAborted();
    const args = request.args;
    exact(args, ['action', 'id', 'title', 'prompt', 'trigger', 'maxRuns', 'expiresAt', 'skill']);
    if (!['create', 'list', 'update', 'cancel'].includes(args.action)) throw new Error('Invalid schedule action');
    if (typeof request.requestId !== 'string' || !request.requestId.length || request.requestId.length > 200) throw new Error('Invalid schedule call identity');
    const key = `${request.sessionId}:${request.requestId}`;
    const previous = state.calls.find(row => row.key === key);
    if (previous) return previous.result;
    const visible = task => mayManage(task, origin.message, config);
    if (args.action === 'list') {
      exact(args, ['action']);
      return { tasks: state.tasks.filter(task => visible(task) && liveStates.includes(task.state)).map(publicTask) };
    }
    if (++origin.mutations > 10) throw new Error('单轮最多10次计划变更');
    const finish = async result => {
      state.calls = [...state.calls.filter(row => row.key !== key), { key, result }].slice(-500);
      await save(); return result;
    };
    if (args.action === 'cancel') {
      exact(args, ['action', 'id']);
      const task = state.tasks.find(task => task.id === args.id && visible(task));
      if (!task) throw new Error('没有可管理的此计划');
      task.state = 'cancelled'; await save();
      await removeNative(task);
      return finish({ task: publicTask(task) });
    }
    if (origin.automated) throw new Error('自动触发轮次不能创建或修改计划');
    const old = args.action === 'update' ? state.tasks.find(task => task.id === args.id && visible(task) && task.state === 'active') : null;
    if (args.action === 'update' && !old) throw new Error('没有可修改的活动计划');
    if (args.action === 'create' && args.id !== undefined) throw new Error('计划ID由程序生成');
    const input = Object.fromEntries(Object.entries(args).filter(([key]) => !['action', 'id'].includes(key)));
    const values = normalizePlan({ ...(old?.skill ? { skill: old.skill } : {}), ...input }, old?.origin || origin.message, config, now());
    if (old && values.maxRuns !== null && values.maxRuns <= old.runCount) throw new Error('maxRuns须大于已执行次数；不再需要时请取消计划');
    const live = state.tasks.filter(task => liveStates.includes(task.state));
    if (!old && (live.length >= 100 || live.filter(t => creatorKey(t.origin) === creatorKey(origin.message)).length >= 10
      || live.filter(t => targetKey(t.origin) === targetKey(origin.message)).length >= 30)) throw new Error('活动计划达到上限：每人10、每聊天30、全局100');
    const target = old?.origin || planOrigin(origin.message);
    if (values.skill && live.some(t => t.id !== old?.id && t.skill === values.skill && t.trigger.at.slice(11, 19) === values.trigger.at.slice(11, 19))) throw new Error('同一时段已有timely-search计划');
    if (live.some(t => t.id !== old?.id && targetKey(t.origin) === targetKey(target) && t.prompt === values.prompt && JSON.stringify(t.trigger) === JSON.stringify(values.trigger))) throw new Error('同聊天已有相同计划');
    const task = { ...values, id: old?.id || randomUUID(), revision: randomUUID(), origin: target,
      createdAt: old?.createdAt || now(), validatedAt: now(), state: 'installing', runCount: old?.runCount || 0, lastAt: old?.lastAt || 0,
      observedAt: state.observations[scopeFor(target, config)] || now() };
    if (old) state.tasks.splice(state.tasks.indexOf(old), 1, task);
    else state.tasks.push(task);
    const pending = { ok: false, note: '注册结果未确认，不自动重复创建。', id: task.id };
    state.calls = [...state.calls, { key, result: pending }].slice(-500);
    await save();
    try {
      if (task.skill || LOCAL_TRIGGERS.includes(task.trigger.kind)) { if (old) await removeNative(old); }
      else await native('register', task);
      origin.signal?.throwIfAborted(); signal?.throwIfAborted();
      task.state = 'active';
    } catch (error) {
      task.state = 'failed'; task.lastOutcome = 'registration-failed';
      await removeNative(task); await save();
      return finish({ ok: false, error: error.message, task: publicTask(task) });
    }
    // Retain recent terminal records; receipts keep the last 500 tool calls independently.
    const ended = state.tasks.filter(t => !liveStates.includes(t.state)).slice(-200);
    state.tasks = state.tasks.filter(t => liveStates.includes(t.state) || ended.includes(t));
    return finish({ ok: true, task: publicTask(task) });
  });
  const reserve = async (task, at) => {
    if (task.state !== 'active' || !allowed(task.origin, config) || now() >= Date.parse(task.expiresAt)) return null;
    if (!await ready(task)) return null;
    // No plan is ever interpreted as user input or allowed to choose mode, tools or recipient.
    if (task.lastAt && now() - task.lastAt < 300000) return null;
    const dispatches = state.dispatches.filter(row => row.at > now() - 86400000);
    const same = dispatches.filter(row => row.target === targetKey(task.origin));
    if (same.length >= 8 || same.filter(row => row.at > now() - 3600000).length >= 3 || dispatches.length >= 60) {
      task.state = 'rate-limited'; task.lastOutcome = 'quota-exceeded'; await removeNative(task); await save(); return null;
    }
    const runId = randomUUID();
    task.state = 'running'; task.lastAt = now(); task.runCount++;
    task.lastOutcome = 'running-or-uncertain'; task.runId = runId;
    state.dispatches = [...dispatches, { id: runId, at: now(), eventAt: at, target: targetKey(task.origin) }];
    await save(); return { task: structuredClone(task), runId };
  };
  const tick = async dispatch => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const jobs = await queue(async () => {
        let changed = false;
        const signals = [], directory = path.join(config.root, 'runtime/schedule-signals');
        const files = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        for (const name of files.slice(0, 256)) {
          if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
          const target = path.join(directory, name);
          const stat = await lstat(target);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024) {
            let item; try { item = JSON.parse(await readFile(target, 'utf8')); } catch { /* A partial signal cannot run a task. */ }
            if (item && UUID.test(item.id) && UUID.test(item.revision) && Number.isFinite(item.at) && item.at <= now() + 60000 && item.at > now() - 15 * 60000) signals.push(item);
          }
          await rm(target, { force: true });
        }
        const jobs = [];
        for (const task of state.tasks) {
          if (task.state === 'active' && (!allowed(task.origin, config) || now() >= Date.parse(task.expiresAt)
            || SYSTEM_TRIGGERS.includes(task.trigger.kind) && identity(task.origin, config) !== 'OWNER')) {
            task.state = 'expired'; changed = true; await removeNative(task); continue;
          }
          if (task.cleanupPending) { changed = true; delete task.cleanupPending; await removeNative(task); }
          if (task.state !== 'active') continue;
          for (const item of signals) if (item.id === task.id && item.revision === task.revision && item.at > (task.pendingAt || 0)) {
            task.pendingAt = item.at; changed = true;
          }
          const observed = state.observations[scopeFor(task.origin, config)] || task.observedAt;
          const hit = task.skill ? dailySkillDue(task, now()) : task.trigger.kind === 'message' ? observed > task.observedAt
            : task.trigger.kind === 'inactivity' ? now() - Math.max(observed, task.createdAt, task.lastAt) >= task.trigger.seconds * 1000
              : task.pendingAt > task.lastAt && (!task.trigger.at || now() >= Date.parse(task.trigger.at));
          if (hit) {
            const job = await reserve(task, now());
            if (job) { task.observedAt = observed; jobs.push(job); }
          }
        }
        if (changed || jobs.length) await save();
        return jobs;
      });
      for (const job of jobs) {
        // Cancellation/allowlist changes while waiting in the dispatch queue are checked again.
        const active = await queue(() => state.tasks.find(task => task.id === job.task.id)?.state === 'running' && allowed(job.task.origin, config));
        if (!active) continue;
        let outcome = 'failed-or-uncertain';
        try { outcome = await dispatch(job.task, job.runId); } catch { /* Never replay uncertain model or transport work. */ }
        await queue(async () => {
          const task = state.tasks.find(task => task.id === job.task.id);
          if (!task || task.state !== 'running') return;
          task.lastOutcome = outcome;
          task.state = task.skill || ['sent', 'silent', 'blocked'].includes(outcome)
            ? task.maxRuns !== null && task.runCount >= task.maxRuns || ['once', 'registration'].includes(task.trigger.kind) ? 'completed' : 'active'
            : 'failed';
          if (task.state !== 'active') await removeNative(task);
          await save();
        });
      }
    } finally { ticking = false; }
  };
  return {
    request,
    isRunning(id, runId) { return queue(() => state.tasks.some(task => task.id === id && task.runId === runId && task.state === 'running' && (!task.expiresAt || now() < Date.parse(task.expiresAt)) && allowed(task.origin, config))); },
    bind(sessionId, message, { automated = false, signal } = {}) {
      if (grants.has(sessionId)) throw new Error('Schedule turn binding already active');
      const grant = { message: planOrigin(message), automated, signal, mutations: 0 };
      grants.set(sessionId, grant);
      return () => { if (grants.get(sessionId) === grant) grants.delete(sessionId); };
    },
    observe(message) {
      if (!allowed(message, config) || !recentMessage(message)) return Promise.resolve();
      return queue(async () => {
        const scope = scopeFor(message, config);
        if (!state.tasks.some(task => liveStates.includes(task.state) && LOCAL_TRIGGERS.includes(task.trigger.kind) && scopeFor(task.origin, config) === scope)) return;
        // Observation timestamps only; no raw messages or unmoderated text become trigger conditions.
        state.observations[scope] = Math.max(state.observations[scope] || 0, Number(message.at) || now());
        await save();
      });
    },
    tick,
    start(dispatch) {
      if (timer) throw new Error('Schedule loop already running');
      const run = () => tick(dispatch).catch(() => console.error('[schedule] dispatch failed; no automatic replay of a claimed task'));
      timer = setInterval(run, 5000); timer.unref(); void run();
    },
    async close() { stopped = true; clearInterval(timer); await tail; },
  };
}
