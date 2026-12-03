import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { inspect } from 'node:util';
import { MikiRhinoBridgeClient, diagnoseBridgeStatus } from '../Magpie-Rhino/miki-bridge.mjs';
import { fixtureBridge, writeDescriptor } from './helpers.mjs';

const INIT_RESULT = { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'miki-rhino', version: '1.0.0' } };

async function mockBridge(t, handler = () => false) {
  const fixture = fixtureBridge();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const entry = { method: request.method, headers: request.headers, body };
    requests.push(entry);
    const send = (result, headers = {}) => {
      response.writeHead(200, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body?.id, result }));
    };
    try {
      if (await handler({ request, response, body, fixture, requests, send })) return;
      if (request.method === 'DELETE') { response.writeHead(204); response.end(); }
      else if (body.method === 'initialize') send(INIT_RESULT, { 'Mcp-Session-Id': 'session-a' });
      else if (body.method.startsWith('notifications/')) { response.writeHead(202); response.end(); }
      else if (body.method === 'tools/list') send({ tools: [{ name: 'get_scene_summary', inputSchema: { type: 'object' } }] });
      else if (body.method === 'tools/call') send({ content: [{ type: 'text', text: 'authoritative tool result' }], structuredContent: { committed: true }, isError: false });
    } catch (error) { response.destroy(error); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeDescriptor(fixture, { endpointUrl: `http://127.0.0.1:${server.address().port}/mcp` });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fixture.cleanup();
  });
  return { fixture, requests, server, client: new MikiRhinoBridgeClient({ ...fixture.options, timeoutMs: 500 }) };
}

test('full lifecycle sends required headers, singleflight initialization and exact tool payloads', async (t) => {
  const { fixture, requests, client } = await mockBridge(t);
  const [a, b] = await Promise.all([client.initialize(), client.initialize()]);
  assert.deepEqual(a, INIT_RESULT); assert.deepEqual(b, a);
  assert.equal((await client.listTools()).tools[0].name, 'get_scene_summary');
  const result = await client.callTool('set_document', { label: 'model/group/x', amount: 1 });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'authoritative tool result' }], structuredContent: { committed: true }, isError: false });
  assert.equal(client.status.activeDocumentSerial, 42);
  assert.ok(!JSON.stringify(client).includes(fixture.descriptor.token));
  assert.ok(!inspect(client, { showHidden: true }).includes(fixture.descriptor.token));
  assert.ok(!JSON.stringify(client.status).includes(fixture.descriptor.token));
  await client.close(); await client.close();
  assert.deepEqual(requests.map((r) => r.body?.method || r.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE']);
  assert.deepEqual(requests[0].body.params.clientInfo, { name: 'magpie-rhino', version: '1.0.3' });
  assert.equal(requests[0].headers['mcp-session-id'], undefined);
  assert.deepEqual(requests[3].body.params, { name: 'set_document', arguments: { label: 'model/group/x', amount: 1 } });
  for (const [index, entry] of requests.entries()) {
    assert.equal(entry.headers.authorization, `Bearer ${fixture.descriptor.token}`);
    assert.equal(entry.headers['content-type'], 'application/json');
    assert.equal(entry.headers.accept, 'application/json, text/event-stream');
    assert.equal(entry.headers['mcp-protocol-version'], '2025-03-26');
    assert.equal(entry.headers.cookie, undefined);
    if (index > 0) assert.equal(entry.headers['mcp-session-id'], 'session-a');
  }
});

test('incremental SSE ignores unrelated messages and finishes on the matching id without waiting for EOF', async (t) => {
  const { client } = await mockBridge(t, async ({ body, response }) => {
    if (body?.method !== 'initialize') return false;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Mcp-Session-Id': 'sse-session' });
    response.write(': ping\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
    response.write('data: {"jsonrpc":"2.0","id":9999,"result":{}}\n\n');
    const event = `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: INIT_RESULT })}\r\n\r\n`;
    for (let i = 0; i < event.length; i += 3) response.write(event.slice(i, i + 3));
    return true;
  });
  assert.deepEqual(await client.initialize(), INIT_RESULT);
  assert.equal((await client.listTools()).tools.length, 1); await client.close();
});

test('AbortSignal sends MCP cancellation using the internal request id', async (t) => {
  let receivedCall;
  const callStarted = new Promise((resolve) => { receivedCall = resolve; });
  let receivedCancellation;
  const cancelled = new Promise((resolve) => { receivedCancellation = resolve; });
  const { client, requests } = await mockBridge(t, ({ body }) => {
    if (body?.method === 'tools/call') { receivedCall(body.id); return true; }
    if (body?.method === 'notifications/cancelled') receivedCancellation(body.params);
    return false;
  });
  await client.initialize();
  const controller = new AbortController();
  const pending = client.callTool('write_geometry', {}, { signal: controller.signal });
  const assertion = assert.rejects(pending, (error) => error.name === 'AbortError' && error.reason === 'CANCELLED');
  const id = await callStarted; controller.abort(); await assertion;
  assert.equal((await cancelled).requestId, id);
  assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 1);
  await client.close();
});

test('an already cancelled signal never sends a modifying call', async (t) => {
  const { client, requests } = await mockBridge(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.callTool('write_geometry', {}, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 0);
  await client.close();
});

for (const status of [401, 403, 404]) {
  test(`tools/list rediscovery after HTTP ${status} replaces document/token and retries only once`, async (t) => {
    let first = true;
    const token = 'rotated-list-secret-abcdefghijklmnopqrstuvwxyz';
    const { client, requests, fixture } = await mockBridge(t, ({ body, response, fixture }) => {
      if (body?.method !== 'tools/list' || !first) return false;
      first = false; writeDescriptor(fixture, { token, activeDocumentName: 'New.3dm', activeDocumentSerial: 43 });
      response.writeHead(status); response.end(); return true;
    });
    const previousToken = fixture.descriptor.token;
    assert.equal((await client.listTools()).tools.length, 1);
    assert.equal(client.status.activeDocumentName, 'New.3dm');
    assert.equal(requests.filter((r) => r.body?.method === 'initialize').length, 2);
    assert.equal(requests.filter((r) => r.body?.method === 'tools/list').length, 2);
    assert.equal(requests.at(-1).headers.authorization, `Bearer ${token}`);
    assert.deepEqual(client.redact({ old: previousToken, current: token }), { old: '[REDACTED]', current: '[REDACTED]' });
    await client.close();
  });

  test(`a modifying tools/call receiving HTTP ${status} is never replayed and requires the user's decision`, async (t) => {
    const { client, requests } = await mockBridge(t, ({ body, response, fixture }) => {
      if (body?.method !== 'tools/call') return false;
      writeDescriptor(fixture, { token: 'rotated-call-secret-abcdefghijklmnopqrstuvwxyz', activeDocumentSerial: 44 });
      response.writeHead(status); response.end(); return true;
    });
    await assert.rejects(client.callTool('write_geometry'), (error) => {
      assert.equal(error.code, 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR');
      assert.equal(error.requiresUserDecision, true); assert.equal(error.reconnected, true);
      return true;
    });
    assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 1);
    assert.equal(requests.filter((r) => r.body?.method === 'initialize').length, 2);
    assert.equal(client.status.activeDocumentSerial, 44); await client.close();
  });
}

test('initialize retries HTTP authentication rejection once using freshly read credentials', async (t) => {
  let first = true;
  const { client, requests } = await mockBridge(t, ({ body, response, fixture }) => {
    if (body?.method !== 'initialize' || !first) return false;
    first = false; writeDescriptor(fixture, { token: 'rotated-init-secret-abcdefghijklmnopqrstuvwxyz' });
    response.writeHead(401); response.end(); return true;
  });
  assert.deepEqual(await client.initialize(), INIT_RESULT);
  assert.equal(requests.filter((r) => r.body?.method === 'initialize').length, 2); await client.close();
});

test('repeated read authentication failures are bounded', async (t) => {
  const { client, requests } = await mockBridge(t, ({ body, response }) => {
    if (body?.method !== 'tools/list') return false;
    response.writeHead(401); response.end(); return true;
  });
  await assert.rejects(client.listTools());
  assert.equal(requests.filter((r) => r.body?.method === 'tools/list').length, 2);
  assert.equal(requests.filter((r) => r.body?.method === 'initialize').length, 2); await client.close();
});

for (const failure of ['disconnect', 'timeout']) test(`modifying calls are never replayed after ${failure}`, async (t) => {
  const { client, requests } = await mockBridge(t, ({ body, request, fixture }) => {
    if (body?.method !== 'tools/call') return false;
    writeDescriptor(fixture, { token: 'rotated-disconnect-secret-abcdefghijklmnopqrstuvwxyz' });
    if (failure === 'disconnect') request.socket.destroy();
    return true;
  });
  await assert.rejects(client.callTool('write_geometry'), (error) => error.requiresUserDecision === true && error.reconnected === true);
  assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 1); await client.close();
});

test('concurrent read failures share one recovery handshake', async (t) => {
  let rejected = 0;
  const { client, requests } = await mockBridge(t, ({ body, response }) => {
    if (body?.method !== 'tools/list' || rejected >= 2) return false;
    rejected++; response.writeHead(401); response.end(); return true;
  });
  await client.initialize();
  const results = await Promise.all([client.listTools(), client.listTools()]);
  assert.equal(results.length, 2);
  assert.equal(requests.filter((r) => r.body?.method === 'initialize').length, 2); await client.close();
});

test('ignores proxy environment variables, pins localhost and preserves the original Host authority', async (t) => {
  const { client, requests, fixture } = await mockBridge(t);
  writeDescriptor(fixture, { endpointUrl: fixture.descriptor.endpointUrl.replace('127.0.0.1', 'localhost') });
  const saved = [process.env.HTTP_PROXY, process.env.HTTPS_PROXY, process.env.ALL_PROXY];
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://192.0.2.1:1';
  try {
    await client.initialize();
    assert.equal(requests[0].headers.host, `localhost:${new URL(fixture.descriptor.endpointUrl).port}`);
    await client.close();
  } finally {
    ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
  }
});

test('rejects redirects without contacting the Location target or leaking echoed secrets', async (t) => {
  let redirectHits = 0;
  const target = http.createServer((_, response) => { redirectHits++; response.end(); });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const { client, fixture } = await mockBridge(t, ({ response, fixture }) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/leak` });
    response.end(fixture.descriptor.token); return true;
  });
  await assert.rejects(client.initialize(), (error) => {
    for (const representation of [String(error), JSON.stringify(error), inspect(error, { showHidden: true })]) assert.ok(!representation.includes(fixture.descriptor.token));
    return true;
  });
  assert.equal(redirectHits, 0); await client.close();
});

test('validates negotiated version, server identity and session header', async (t) => {
  for (const change of ['version', 'name', 'session']) {
    const { client } = await mockBridge(t, ({ body, send }) => {
      if (body?.method !== 'initialize') return false;
      const result = structuredClone(INIT_RESULT);
      if (change === 'version') result.protocolVersion = '2024-11-05';
      if (change === 'name') result.serverInfo.name = 'impostor';
      send(result, change === 'session' ? { 'Mcp-Session-Id': 'invalid session' } : { 'Mcp-Session-Id': 'session-a' });
      return true;
    });
    await assert.rejects(client.initialize(), (error) => error.code === 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR');
    await client.close();
  }
});

test('enforces bounded response body and whole-response deadline', async (t) => {
  for (const scenario of ['length', 'stream', 'deadline']) {
    const { client } = await mockBridge(t, ({ body, response }) => {
      if (body?.method !== 'initialize') return false;
      response.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'session-a', ...(scenario === 'length' ? { 'Content-Length': 2_000_000 } : {}) });
      if (scenario === 'stream') response.end('x'.repeat(1_100_000));
      else response.write('{');
      return true;
    });
    await assert.rejects(client.initialize(), (error) => ['RESPONSE_TOO_LARGE', 'TIMEOUT'].includes(error.reason));
    await client.close();
  }
});

test('preserves authoritative native JSON-RPC errors while redacting nested echoes', async (t) => {
  const { client, fixture } = await mockBridge(t, ({ body, response, fixture }) => {
    if (body?.method !== 'tools/call') return false;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: `Approval denied ${fixture.descriptor.token}`, data: { detail: fixture.descriptor.token, nested: { authorization: `Bearer ${fixture.descriptor.token}` } } } }));
    return true;
  });
  await assert.rejects(client.callTool('write_geometry'), (error) => {
    assert.equal(error.rpcCode, -32001); assert.match(error.rpcMessage, /Approval denied/);
    assert.ok(!JSON.stringify(error).includes(fixture.descriptor.token));
    assert.ok(!inspect(error, { showHidden: true }).includes(fixture.descriptor.token));
    return true;
  });
  await client.close();
});

test('redacts credentials in successful server content and descriptor labels', async (t) => {
  const { client, fixture } = await mockBridge(t, ({ body, fixture, send }) => {
    if (body?.method !== 'tools/call') return false;
    send({ content: [{ type: 'text', text: `echo ${fixture.descriptor.token}` }], structuredContent: { token: fixture.descriptor.token } }); return true;
  });
  writeDescriptor(fixture, { activeDocumentName: `Drawing-${fixture.descriptor.token}.3dm` });
  assert.ok(!JSON.stringify(await client.callTool('read_echo')).includes(fixture.descriptor.token));
  assert.ok(!JSON.stringify(client.status).includes(fixture.descriptor.token)); await client.close();
});

test('doctor performs a read-only handshake, enumerates all pages and deletes the session', async (t) => {
  const { fixture, requests } = await mockBridge(t, ({ body, send }) => {
    if (body?.method !== 'tools/list') return false;
    if (!body.params.cursor) send({ tools: [{ name: 'one' }], nextCursor: 'page-2' });
    else send({ tools: [{ name: 'two' }, { name: 'three' }] });
    return true;
  });
  for (const locale of ['en', 'zh-CN']) {
    const report = await diagnoseBridgeStatus({ ...fixture.options, locale });
    assert.equal(report.ok, true); assert.equal(report.toolCount, 3); assert.equal(report.status.activeDocumentName, 'Tower.3dm');
    assert.equal(report.status.rhinoVersion, '8.30.0.0'); assert.equal(report.locale, locale);
    assert.ok(!JSON.stringify(report).includes(fixture.descriptor.token));
    assert.equal(requests.at(-1).method, 'DELETE');
  }
  assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 0);
});

test('doctor detects cursor cycles and still closes the session', async (t) => {
  const { fixture, requests } = await mockBridge(t, ({ body, send }) => {
    if (body?.method !== 'tools/list') return false;
    send({ tools: [], nextCursor: 'same' }); return true;
  });
  const report = await diagnoseBridgeStatus(fixture.options);
  assert.equal(report.ok, false); assert.equal(report.code, 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR');
  assert.equal(requests.at(-1).method, 'DELETE');
});

test('tool schemas and ordinary result fields named token, apiKey and sessionId remain transparent', async (t) => {
  const tools = { tools: [{ name: 'example', inputSchema: { type: 'object', properties: { token: { type: 'string' }, apiKey: { type: 'string' }, sessionId: { type: 'integer' }, authorization: { type: 'string' } } } }] };
  const { client } = await mockBridge(t, ({ body, send }) => {
    if (body?.method === 'tools/list') { send(tools); return true; }
    if (body?.method === 'tools/call') { send({ structuredContent: { token: 'ordinary-result', apiKey: { required: false }, sessionId: 42 } }); return true; }
    return false;
  });
  assert.deepEqual(await client.listTools(), tools);
  assert.deepEqual(await client.callTool('example'), { structuredContent: { token: 'ordinary-result', apiKey: { required: false }, sessionId: 42 } });
  await client.close();
});

test('same-tick close prevents pending modifying and read operations from being sent', async (t) => {
  for (const method of ['callTool', 'listTools']) {
    const { client, requests } = await mockBridge(t);
    await client.initialize();
    const operation = method === 'callTool' ? client.callTool('write_geometry') : client.listTools();
    const assertion = assert.rejects(operation, (error) => error.reason === 'CLOSED');
    await client.close(); await assertion;
    assert.equal(requests.filter((r) => ['tools/call', 'tools/list'].includes(r.body?.method)).length, 0);
    assert.equal(requests.filter((r) => r.method === 'DELETE').length, 1);
  }
});

test('valid initialize session headers are retained for DELETE when the body is invalid or stalls', async (t) => {
  for (const scenario of ['invalid', 'stall']) {
    const { client, requests } = await mockBridge(t, ({ body, response }) => {
      if (body?.method !== 'initialize') return false;
      response.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'allocated-before-body' });
      if (scenario === 'invalid') response.end('{');
      else response.write('{');
      return true;
    });
    await assert.rejects(client.initialize());
    await client.close();
    const closes = requests.filter((r) => r.method === 'DELETE');
    assert.equal(closes.length, 1); assert.equal(closes[0].headers['mcp-session-id'], 'allocated-before-body');
  }
});

test('a schema-valid descriptor without an active document cannot open a connection', async (t) => {
  const { client, fixture, requests } = await mockBridge(t);
  writeDescriptor(fixture, { activeDocumentSerial: 0, activeDocumentName: '' });
  await assert.rejects(client.initialize(), (error) => error.code === 'RHINO_NOT_RUNNING_OR_NO_DOCUMENT');
  const report = await diagnoseBridgeStatus(fixture.options);
  assert.equal(report.code, 'RHINO_NOT_RUNNING_OR_NO_DOCUMENT');
  assert.equal(requests.length, 0); await client.close();
});

test('a modifying call admitted while recovery is pending cannot enter the new document', async (t) => {
  let initializeCount = 0;
  let resume;
  let notify;
  const recoveryStarted = new Promise((resolve) => { notify = resolve; });
  let firstList = true;
  const { client, requests } = await mockBridge(t, ({ body, response, fixture, send }) => {
    if (body?.method === 'initialize' && ++initializeCount === 2) {
      resume = () => send(INIT_RESULT, { 'Mcp-Session-Id': 'new-document-session' });
      notify(); return true;
    }
    if (body?.method === 'tools/list' && firstList) {
      firstList = false; writeDescriptor(fixture, { activeDocumentSerial: 99 });
      response.writeHead(401); response.end(); return true;
    }
    return false;
  });
  await client.initialize();
  const read = client.listTools(); await recoveryStarted;
  const pending = client.callTool('write_geometry');
  const assertion = assert.rejects(pending, (error) => error.requiresUserDecision === true && error.reason === 'SESSION_CHANGED');
  resume(); await read; await assertion;
  assert.equal(requests.filter((r) => r.body?.method === 'tools/call').length, 0); await client.close();
});

test('abort immediately followed by close still delivers the MCP cancellation notification', async (t) => {
  let notify;
  const started = new Promise((resolve) => { notify = resolve; });
  const { client, requests } = await mockBridge(t, ({ body }) => {
    if (body?.method === 'tools/call') { notify(); return true; }
    return false;
  });
  const controller = new AbortController();
  const pending = client.callTool('write_geometry', {}, { signal: controller.signal });
  const assertion = assert.rejects(pending, { name: 'AbortError' });
  await started; controller.abort(); await client.close(); await assertion;
  assert.equal(requests.filter((r) => r.body?.method === 'notifications/cancelled').length, 1);
});
