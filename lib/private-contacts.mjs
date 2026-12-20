import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { allowed, readJson, scopeFor, writeJson } from './store.mjs';

const fields = { name: 80, relationship: 120, note: 500 };
const profileFields = Object.keys(fields);
const emptyProfile = { name: '', relationship: '', note: '' };
const validAccount = (channel, id) => typeof id === 'string' && (channel === 'qq' ? /^[1-9]\d{4,14}$/.test(id)
  : channel === 'wechat' && id.length > 0 && id.length <= 256 && !/[\p{Cc}\s]/u.test(id));
const validProfile = value => profileFields.every(key => typeof value?.[key] === 'string' && value[key].length <= fields[key]);
const nicknameOf = message => typeof message.sender?.nickname === 'string' ? message.sender.nickname.trim().slice(0, 100) : '';
const privateMessage = (channel, userId, sender) => ({ channel, userId, kind: 'private', sender });

export async function createPrivateContacts(config) {
  const file = path.join(config.root, 'runtime/private-contacts.json');
  const stored = await readJson(file, { version: 1, contacts: {} });
  if (stored?.version !== 1 || !stored.contacts || typeof stored.contacts !== 'object' || Array.isArray(stored.contacts)
    || Object.values(stored.contacts).some(row => !validProfile(row) || !Number.isSafeInteger(row.revision) || row.revision < 0
      || !row.accounts || typeof row.accounts !== 'object' || Array.isArray(row.accounts)
      || Object.entries(row.accounts).some(([channel, account]) => !validAccount(channel, account?.id) || typeof account.nickname !== 'string'))) {
    throw new Error('Invalid private contacts store');
  }
  let contacts = stored.contacts, tail = Promise.resolve();
  const write = mutate => {
    const result = tail.then(async () => {
      const next = { ...contacts };
      const response = mutate(next);
      if (Object.entries(next).some(([key, row]) => row !== contacts[key])) {
        await writeJson(file, { version: 1, contacts: next });
        contacts = next;
      }
      return response;
    });
    tail = result.catch(() => {});
    return result;
  };
  function learn(next, message, replaceNickname = true) {
    if (message.kind !== 'private' || !validAccount(message.channel, message.userId) || !allowed(message, config)) return;
    const key = scopeFor(message, config);
    const row = next[key] || { accounts: {}, ...emptyProfile, revision: 0 };
    const previous = row.accounts[message.channel];
    const sameAccount = previous?.id === message.userId;
    const nickname = (replaceNickname || !sameAccount || !previous.nickname ? nicknameOf(message) : '') || (sameAccount ? previous.nickname : '') || '';
    if (!sameAccount || nickname !== previous.nickname) {
      next[key] = { ...row, accounts: { ...row.accounts, [message.channel]: { id: message.userId, nickname } } };
    }
    return next[key];
  }
  function profile(row, scope, channel) {
    const nickname = row.accounts[channel]?.nickname || row.accounts.qq?.nickname || row.accounts.wechat?.nickname;
    const name = row.name || nickname || (scope === 'owner-private' ? '主人' : '');
    return { name, nameSource: row.name ? 'console' : nickname ? 'platform-nickname' : name ? 'verified-owner' : 'unknown',
      ...(row.relationship ? { relationship: row.relationship } : {}), ...(row.note ? { note: row.note } : {}) };
  }

  const sessionDir = path.join(config.root, 'runtime/sessions');
  const sessions = await readdir(sessionDir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const accounts = await Promise.all(sessions.filter(entry => entry.isFile()).map(async ({ name }) => {
    const match = /^(qq|wechat)-private-((?:[0-9a-f]{2}){1,1024})\.json$/.exec(name);
    if (!match && name !== 'owner-private.json') return [];
    let messages = name === 'owner-private.json' ? [privateMessage('qq', config.ownerQQ), privateMessage('wechat', config.ownerWechat)]
      : [privateMessage(match[1], Buffer.from(match[2], 'hex').toString('utf8'))];
    messages = messages.filter(message => validAccount(message.channel, message.userId) && allowed(message, config)
      && !contacts[scopeFor(message, config)]?.accounts[message.channel]?.nickname);
    if (!messages.length) return [];
    const history = await readJson(path.join(sessionDir, name), []).catch(() => []);
    return messages.map(message => ({ ...message, sender: Array.isArray(history) ? history.findLast(row => row?.channel === message.channel
      && row.userId === message.userId && nicknameOf(row))?.sender : undefined }));
  }));
  await write(next => {
    learn(next, privateMessage('qq', config.ownerQQ), false);
    for (const id of new Set([config.ownerWechat, ...config.wechatUsers])) learn(next, privateMessage('wechat', id), false);
    for (const message of accounts.flat()) learn(next, message, false);
  });

  return {
    resolve(message) {
      if (message.kind !== 'private') return undefined;
      return write(next => {
        const row = learn(next, message);
        return row && profile(row, scopeFor(message, config), message.channel);
      });
    },
    async syncQQ(roster) {
      await write(next => {
        for (const [userId, sender] of roster) if (userId !== config.botQQ) learn(next, privateMessage('qq', userId, sender));
      });
    },
    async list() {
      await tail;
      return Object.entries(contacts).map(([id, row]) => ({ id, owner: id === 'owner-private', ...structuredClone(row),
        displayName: profile(row, id, 'qq').name }));
    },
    update(body) {
      if (Object.keys(body).length !== profileFields.length + 2 || !validProfile(body) || typeof body.id !== 'string'
        || !Number.isSafeInteger(body.revision) || body.revision < 0) return 'invalid';
      return write(next => {
        if (!Object.hasOwn(next, body.id)) return 'missing';
        const row = next[body.id];
        if (row.revision !== body.revision) return 'changed';
        const patch = Object.fromEntries(profileFields.map(key => [key, body[key].trim()]));
        if (profileFields.some(key => row[key] !== patch[key])) next[body.id] = { ...row, ...patch, revision: row.revision + 1 };
        return 'saved';
      });
    },
  };
}
