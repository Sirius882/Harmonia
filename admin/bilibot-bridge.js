const token = sessionStorage.getItem('harmonia-plugin-access');
async function call(path, method, payload) {
  const route = path.replace(/^\/(?:harmonia-bilibot\/)?/, '');
  const url = new URL(`/plugins/api/bilibot/${route}`, location.origin);
  if (method === 'GET') url.search = new URLSearchParams(payload || {});
  const response = await fetch(url, { method, headers: { Authorization: `Bearer ${token || ''}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(payload || {}) } : {}) });
  const result = await response.json();
  return response.ok ? result : { status: 'error', message: result.message || result.error || '请求失败。' };
}
window.HarmoniaBiliBot = {
  ready: async () => {},
  apiGet: (path, query) => call(path, 'GET', query),
  apiPost: (path, body) => call(path, 'POST', body),
};
