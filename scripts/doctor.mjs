import { access, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { livingMemoryActive } from '../lib/livingmemory.mjs';
import { agyInstalled, agyModel } from '../brain/agy.mjs';
import { resolveAuxBackend } from '../brain/aux-llm.mjs';
import { createAgyTools } from '../plugins/agy/tools.mjs';
import { readJson } from '../lib/store.mjs';

const config = loadConfig();
let failures = 0;
function check(label, pass) { console.log(`${pass ? 'OK' : 'NEEDS SETUP'}: ${label}`); if (!pass) failures++; }
for (const file of ['config/PERSONA.md', 'brain/response.schema.json', 'vendor/snowluma/index.mjs', 'vendor/wechat-bridge/lib/ilink.mjs']) {
  check(file, await access(path.join(config.root, file)).then(() => true, () => false));
}
for (const dir of ['runtime/wechat', 'memory']) await mkdir(path.join(config.root, dir), { recursive: true });
await mkdir(path.join(config.cache, 'tmp'), { recursive: true });
check('OWNER_QQ_ID / BOT_QQ_ID / QQ_GROUP_ALLOWLIST', Boolean(config.ownerQQ && config.botQQ && config.groups.length));
check('OneBot token (value not displayed)', config.token.length >= 32);
check(`Antigravity CLI executable (Windows, target ${agyModel(config)})`, await agyInstalled(config));
try {
  const tools = await createAgyTools(config);
  const available = Object.keys(tools.select({ owner: true, kind: 'private' }));
  check(`Antigravity chat tools (${available.join(', ')})`, Boolean(tools.web && tools.readBili && available.includes('web_search') && available.includes('bili_watch')));
  tools.close();
} catch { check('Antigravity chat tools', false); }
const aux = resolveAuxBackend(config);
check(`Auxiliary backend (${aux})`, aux === 'api' ? Boolean(config.geminiApiKey) : true);
if (config.wechatEnabled) {
  const auth = await readJson(path.join(config.root, 'runtime/wechat-auth.json'), null);
  check('WeChat pairing (start-wechat-login.bat)', Boolean(auth?.token));
  check('OWNER_WECHAT_ID', Boolean(config.ownerWechat));
}
const onebot = await readJson(path.join(config.root, 'vendor/snowluma/config', `onebot_${config.botQQ}.json`), null);
check('SnowLuma /ws + token configuration', onebot?.networks.wsClients.some(x => x.name === 'harmonia' && x.url === `ws://127.0.0.1:${config.port}/ws` && x.accessToken === config.token));
const persona = await readFile(path.join(config.root, 'config/PERSONA.md'), 'utf8');
check('Persona UTF-8', !persona.includes('\uFFFD'));
if (livingMemoryActive(config.root)) {
  try {
    const response = await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(5000) });
    const { memory } = await response.json();
    check('LivingMemory worker and indexes', response.ok && memory?.backend === 'LivingMemory 2.10.0'
      && Number.isInteger(memory.records) && memory.records === memory.vectors && memory.records === memory.graphVectors);
  } catch { check('LivingMemory worker and indexes', false); }
}
console.log('This checks installation/configuration only; account login and real message delivery need live verification.');
process.exitCode = failures ? 1 : 0;
