import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRespond } from '../adapters/qq.mjs';
import { normalizeWechat } from '../adapters/wechat.mjs';
import { createModelCommand, modelCommandArgument } from '../lib/model-command.mjs';

const config = { brain: 'agy', ownerQQ: '100', ownerWechat: 'owner@im', groups: ['300'], wechatUsers: [], env: { AGY_MODEL: 'gemini-helium-low', AGY_WORK_MODEL: 'gemini-helium-high' } };
const owner = { channel: 'qq', kind: 'private', userId: config.ownerQQ, commandText: '/model' };
const ownerGroup = { ...owner, kind: 'group', groupId: '300', mentioned: true };
const ownerWechat = { ...owner, channel: 'wechat', userId: config.ownerWechat };
const fail = () => assert.fail('Command must bypass regular chat processing');

test('/model recognizes direct literal text only and QQ owner commands bypass probability', () => {
  assert.equal(modelCommandArgument({ commandText: ' /MODEL ' }), '');
  assert.equal(modelCommandArgument({ commandText: '/models' }), undefined);
  assert.equal(modelCommandArgument({ text: '/model' }), undefined);
  const voice = normalizeWechat({ message_type: 1, message_id: 'voice', from_user_id: config.ownerWechat,
    item_list: [{ type: 3, voice_item: { text: '/model' } }] });
  assert.equal(modelCommandArgument(voice), undefined);
  assert.equal(shouldRespond(ownerGroup, config, Date.now(), fail), true);
  assert.equal(shouldRespond({ ...ownerGroup, userId: 'guest', mentioned: false }, config, 0, fail), false);
});

test('/model reports active Antigravity models only to verified OWNER', async () => {
  const model = createModelCommand(config);
  for (const denied of [{ ...owner, userId: 'guest' }, { ...ownerWechat, userId: 'guest' },
    { ...ownerGroup, userId: 'guest' }, { ...ownerGroup, mentioned: false }, { ...ownerGroup, groupId: 'outside' }]) {
    assert.match((await model(denied)).bubbles[0], /只有主人/);
  }
  const reply = (await model(owner)).bubbles[0];
  assert.match(reply, /gemini-helium-low/);
  assert.match(reply, /gemini-helium-high/);
  assert.match((await model(ownerWechat)).bubbles[0], /gemini-helium-low/);
  assert.match((await model(ownerGroup)).bubbles[0], /gemini-helium-low/);
});
