// The catalog and aliases are generated from the pinned BiliBot parser.
const commonPools = [
  ['popular', '热门'], ['rcmd', '推荐'], ['weekly', '每周必看'],
  ['precious', '入站必刷'], ['ranking:0', '全站排行榜'],
];
const normalize = (name) => name.toLowerCase().replace(/[\s_\-·・/\\]+/g, '');
const mainByName = new Map([['全站', 0], ['全站排行', 0]]);
const childByName = new Map();
const zoneGroups = poolZones.map(([rid, name, children]) => {
  mainByName.set(normalize(name), rid);
  const choices = children.map(([tid, child]) => {
    childByName.set(normalize(child), tid);
    return [`newlist:${tid}`, child];
  });
  return { name, choices: [[`ranking:${rid}`, '分区排行榜'], ...choices] };
});
const knownPools = new Set([...commonPools, ...zoneGroups.flatMap(group => group.choices)].map(([value]) => value));

function decodePool(raw) {
  const [name, list = ''] = String(raw).trim().split(/[:：](.*)/s, 2);
  const prefix = normalize(name);
  const kind = Object.hasOwn(poolAliases, prefix) ? poolAliases[prefix] : '';
  if (kind === 'ranking' || kind === 'newlist') {
    const maps = kind === 'ranking' ? [mainByName, childByName] : [childByName, mainByName];
    const ids = list.trim().split(/[,，、\s]+/).filter(Boolean).map(item => {
      if (/^\d+$/.test(item)) return Number(item);
      const key = normalize(item);
      return maps[0].get(key) ?? maps[1].get(key);
    }).filter(id => id !== undefined);
    if (ids.length) return ids.map(id => `${kind}:${id}`);
    return kind === 'ranking' ? ['ranking:0'] : [raw];
  }
  if (kind) return [kind];
  if (/^\d+$/.test(name.trim())) return [`ranking:${Number(name)}`];
  if (mainByName.has(prefix)) return [`ranking:${mainByName.get(prefix)}`];
  if (childByName.has(prefix)) return [`newlist:${childByName.get(prefix)}`];
  return [raw];
}

function selectedPools(value) {
  return new Set(Array.isArray(value) ? value.flatMap(decodePool) : []);
}

export function renderVideoPools(value, esc) {
  const selected = selectedPools(value);
  const choice = ([id, name]) => `<label class="list-choice"><input type="checkbox" data-video-pool value="${esc(id)}" ${selected.has(id) ? 'checked' : ''}><span>${esc(name)}</span></label>`;
  const membership = zoneGroups.map(({ name, choices }) => {
    if (choices.length === 1) return `<div class="video-pool-leaf">${choice([choices[0][0], name])}</div>`;
    return `<div class="video-pool-branch" data-video-pool-branch>
      <input type="checkbox" data-video-pool-parent aria-label="全选${esc(name)}">
      <details><summary>${esc(name)} <span data-video-pool-count></span></summary>
        <div class="list-choices" role="group" aria-label="${esc(name)}分区来源">${choices.map(choice).join('')}</div>
      </details>
    </div>`;
  }).join('');
  const legacy = [...selected].filter(id => !knownPools.has(id)).map(id => [id, id]);
  return `<div class="video-pool-picker" data-video-pool-picker role="group" aria-label="视频池">
    <div class="list-choices" role="group" aria-label="通用视频来源">${commonPools.map(choice).join('')}</div>
    <div class="video-pool-tree" role="group" aria-label="B 站分区">${membership}</div>
    ${legacy.length ? `<div class="list-choices" role="group" aria-label="其他已保存来源">${legacy.map(choice).join('')}</div>` : ''}
  </div>`;
}

export function bindVideoPools(root, { read, original, change }) {
  for (const picker of root.querySelectorAll('[data-video-pool-picker]')) {
    const branches = [...picker.querySelectorAll('[data-video-pool-branch]')].map(branch => ({
      parent: branch.querySelector('[data-video-pool-parent]'),
      children: [...branch.querySelectorAll('[data-video-pool]')],
      count: branch.querySelector('[data-video-pool-count]'),
    }));
    function refresh() {
      for (const { parent, children, count } of branches) {
        const checked = children.filter(child => child.checked).length;
        parent.checked = checked === children.length;
        parent.indeterminate = checked > 0 && !parent.checked;
        count.textContent = `${checked}/${children.length}`;
      }
    }
    function update(inputs) {
      const next = selectedPools(read());
      for (const input of inputs) {
        if (input.checked) next.add(input.value);
        else next.delete(input.value);
      }
      const base = selectedPools(original());
      const restored = next.size === base.size && [...next].every(id => base.has(id));
      change(restored ? original() : [...next]);
      refresh();
    }
    for (const { parent, children } of branches) {
      parent.addEventListener('change', () => {
        for (const child of children) child.checked = parent.checked;
        update(children);
      });
    }
    picker.querySelectorAll('[data-video-pool]').forEach(input => input.addEventListener('change', () => update([input])));
    refresh();
  }
}
