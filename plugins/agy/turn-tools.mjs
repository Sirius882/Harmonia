import http from 'node:http';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

function accepts({ properties = {}, required = [], additionalProperties = false }, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return required.every(name => Object.hasOwn(args, name)) && Object.entries(args).every(([name, value]) => {
    if (!Object.hasOwn(properties, name)) return additionalProperties !== false;
    const { type, enum: values } = properties[name];
    if (!type) return !values || values.includes(value);
    if (type === 'array') return Array.isArray(value) && (!values || values.includes(value));
    if (type === 'integer') return Number.isSafeInteger(value) && (!values || values.includes(value));
    return typeof value === type && value !== null && !Array.isArray(value)
      && (type !== 'number' || Number.isFinite(value)) && (!values || values.includes(value));
  });
}

async function handleRpcLine(request, turn, { inFlight, send, acceptNotification }) {
  if (!request || request.jsonrpc !== '2.0') return;
  if (request.method === 'notifications/cancelled') {
    const targetId = request.params?.requestId;
    const controller = targetId !== undefined ? inFlight.get(targetId) : undefined;
    if (controller) {
      inFlight.delete(targetId);
      controller.abort(new Error(request.params?.reason || 'MCP request cancelled'));
    }
    acceptNotification?.();
    return;
  }
  if (request.id === undefined) {
    acceptNotification?.();
    return;
  }
  if (request.method === 'server/discover') {
    send({ result: {} });
  } else if (request.method === 'initialize') {
    send({ result: { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'Harmonia', version: '1.0.0' } } });
  } else if (request.method === 'ping') {
    send({ result: {} });
  } else if (request.method === 'tools/list') {
    send({ result: { tools: Object.values(turn.tools).map(tool => tool.spec) } });
  } else if (request.method === 'tools/call') {
    const { name, arguments: args = {} } = request.params || {};
    const controller = new AbortController();
    inFlight.set(request.id, controller);
    const callSignal = turn.signal ? AbortSignal.any([turn.signal, controller.signal]) : controller.signal;
    try {
      callSignal.throwIfAborted();
      if (!Object.hasOwn(turn.tools, name)) throw Error('Invalid tool call');
      const schema = turn.tools[name].spec.inputSchema;
      if (!accepts(schema, args)) {
        const required = schema.required?.length ? `必填：${schema.required.join(', ')}` : '无必填字段';
        const props = Object.entries(schema.properties || {}).map(([key, spec]) =>
          spec?.enum?.length ? `${key}(${spec.enum.join('|')})` : `${key}:${spec?.type || 'any'}`).join(', ');
        send({ result: { isError: true, content: [{ type: 'text', text: `参数不符合 ${name} 的要求（${required}；可用字段：${props}）。` }] } });
        return;
      }
      const result = await turn.tools[name].run(args, { sessionId: turn.sessionId, signal: callSignal, requestId: randomUUID(), allowImage: turn.allowImage });
      callSignal.throwIfAborted();
      const content = Array.isArray(result) ? result : [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? null) }];
      send({ result: { content } });
    } catch {
      if (!controller.signal.aborted && !turn.signal?.aborted) {
        send({ result: { isError: true, content: [{ type: 'text', text: '工具操作失败，请核对当前轮次、参数和资料可用性。' }] } });
      } else {
        acceptNotification?.();
      }
    } finally {
      inFlight.delete(request.id);
    }
  } else {
    send({ error: { code: -32601, message: 'Unknown method' } });
  }
}

export async function serveTurnTools(directory, tools, sessionId, signal) {
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\harmonia-agy-${randomUUID()}` : path.join(directory, 'mcp.sock');
  const sockets = new Set();
  const turn = { tools, sessionId, signal };
  const server = createServer(socket => {
    const inFlight = new Map();
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      for (const controller of inFlight.values()) controller.abort(new Error('MCP connection closed'));
      inFlight.clear();
    });
    const lines = createInterface({ input: socket });
    lines.on('line', async line => {
      if (line.length > 100000) { socket.destroy(); return; }
      let request;
      try { request = JSON.parse(line); } catch { socket.destroy(); return; }
      const send = response => { if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response })}\n`); };
      await handleRpcLine(request, turn, { inFlight, send });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  return { address, close() { for (const socket of sockets) socket.destroy(); server.close(); } };
}

function findTurn(turns, token) {
  if (typeof token !== 'string' || !token) return null;
  for (const [candidate, entry] of turns.entries()) {
    if (candidate.length === token.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(token))) {
      return entry;
    }
  }
  return null;
}

export async function createMcpTurnRouter(directory, { enableHttp = false } = {}) {
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\harmonia-agy-mcp-${randomUUID()}` : path.join(directory, 'mcp-router.sock');
  const turns = new Map();
  const sockets = new Set();

  const pipeServer = createServer(socket => {
    const inFlight = new Map();
    let boundTurn = null;
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      for (const controller of inFlight.values()) controller.abort(new Error('MCP connection closed'));
      inFlight.clear();
    });
    const lines = createInterface({ input: socket });
    lines.on('line', async line => {
      if (line.length > 200000) { socket.destroy(); return; }
      let payload;
      try { payload = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!boundTurn) {
        boundTurn = findTurn(turns, payload?.harmoniaTurnToken);
        if (!boundTurn) { socket.destroy(); return; }
        return;
      }
      if (boundTurn.signal?.aborted) { socket.destroy(); return; }
      const send = response => { if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: payload.id, ...response })}\n`); };
      await handleRpcLine(payload, boundTurn, { inFlight, send });
    });
  });

  await new Promise((resolve, reject) => {
    pipeServer.once('error', reject);
    pipeServer.listen(address, resolve);
  });

  let httpServer;
  let httpPort = 0;
  if (enableHttp) {
    httpServer = http.createServer(async (req, res) => {
      const respond = (status, body) => {
        if (res.destroyed) return;
        if (body === undefined) {
          res.writeHead(status, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'POST' || req.headers.origin) return respond(403, {});
      let url;
      try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { return respond(400, {}); }
      if (url.pathname !== '/mcp') return respond(404, {});
      const turn = findTurn(turns, url.searchParams.get('token') || '');
      if (!turn || turn.signal?.aborted) return respond(403, {});
      try {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 200000) throw Error('MCP request too large');
          chunks.push(chunk);
        }
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const inFlight = turn.inFlight;
        let sent = false;
        await handleRpcLine(request, turn, {
          inFlight,
          acceptNotification: () => {
            if (!sent) { sent = true; respond(202); }
          },
          send: response => {
            if (!sent) { sent = true; respond(200, { jsonrpc: '2.0', id: request.id, ...response }); }
          },
        });
        if (!sent) respond(202);
      } catch {
        respond(400, {});
      }
    });
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        httpPort = httpServer.address().port;
        resolve();
      });
    });
  }

  return {
    address,
    httpUrl: token => httpPort ? `http://127.0.0.1:${httpPort}/mcp?token=${encodeURIComponent(token)}` : '',
    registerTurn(tools, sessionId, signal, { allowImage } = {}) {
      const token = randomUUID();
      const inFlight = new Map();
      const abort = new AbortController();
      const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const entry = { tools, sessionId, signal: combined, inFlight, allowImage };
      turns.set(token, entry);
      return {
        token,
        release() {
          turns.delete(token);
          abort.abort(new Error('Turn finished'));
          for (const controller of inFlight.values()) controller.abort(new Error('Turn finished'));
          inFlight.clear();
        },
      };
    },
    close() {
      for (const entry of turns.values()) {
        for (const controller of entry.inFlight.values()) controller.abort(new Error('MCP router closed'));
        entry.inFlight.clear();
      }
      turns.clear();
      for (const socket of sockets) socket.destroy();
      pipeServer.close();
      httpServer?.close();
    },
  };
}
