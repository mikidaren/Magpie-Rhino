import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fixtureBridge, writeDescriptor } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../Magpie-Rhino/mcp-stdio-proxy.mjs', import.meta.url));
const INPUT_SCHEMA = {
  type: 'object',
  properties: { route: { type: 'string' }, options: { anyOf: [{ type: 'null' }, { type: 'object' }] } },
  required: ['route'],
  additionalProperties: false,
};
const TOOL = { name: 'native_tool', description: 'Native approval remains authoritative.', inputSchema: INPUT_SCHEMA };
const TOOL_RESULT = {
  content: [{ type: 'text', text: 'Approval declined in Rhino.' }],
  structuredContent: { approved: false, documentSerial: 42 },
  isError: true,
};

function deadline(promise, ms = 7_000, message = 'Timed out waiting for the child process') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function nativeServer(t, hooks = {}) {
  const events = [];
  const listeners = new Set();
  const errors = [];
  let fixture;
  let sessionCounter = 0;
  const server = http.createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const rpc = body ? JSON.parse(body) : null;
      const event = { method: request.method, rpc, headers: request.headers };
      events.push(event);
      for (const listener of listeners) listener();
      assert.equal(request.url, '/mcp');
      if (request.headers.authorization !== `Bearer ${fixture.descriptor.token}`) {
        response.writeHead(401).end();
        return;
      }
      assert.equal(request.headers['mcp-protocol-version'], '2025-03-26');
      if (request.method === 'DELETE') {
        assert.ok(request.headers['mcp-session-id']);
        response.writeHead(204).end();
        return;
      }
      assert.equal(request.method, 'POST');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.match(request.headers.accept, /application\/json/);
      const send = (result, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'initialize') {
        assert.equal(request.headers['mcp-session-id'], undefined);
        const initialize = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'miki-rhino', version: '0.2.0.0' },
          instructions: 'Keep approval decisions in Rhino.',
        };
        if (hooks.onInitialize) await hooks.onInitialize({ request, response, rpc, fixture, initialize });
        if (response.writableEnded || response.destroyed) return;
        response.setHeader('Mcp-Session-Id', `native-session-${++sessionCounter}`);
        send(initialize);
      } else if (rpc.method === 'notifications/initialized') {
        assert.ok(request.headers['mcp-session-id']);
        if (hooks.onInitialized && await hooks.onInitialized({ request, response, rpc, fixture })) return;
        response.writeHead(202).end();
      } else if (rpc.method === 'tools/list') {
        assert.ok(request.headers['mcp-session-id']);
        if (hooks.onList && await hooks.onList({ request, response, rpc, fixture, send })) return;
        send(rpc.params?.cursor === 'next-page'
          ? { tools: [{ ...TOOL, name: 'second_native_tool' }] }
          : { tools: [TOOL], nextCursor: 'next-page' });
      } else if (rpc.method === 'tools/call') {
        assert.ok(request.headers['mcp-session-id']);
        if (hooks.onCall && await hooks.onCall({ request, response, rpc, fixture, send })) return;
        send(TOOL_RESULT);
      } else if (rpc.method === 'notifications/cancelled') {
        if (hooks.onCancelled) await hooks.onCancelled({ request, response, rpc, fixture });
        response.writeHead(202).end();
      } else {
        response.writeHead(500).end();
      }
    } catch (error) {
      errors.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fixture?.cleanup();
    assert.deepEqual(errors, []);
  });
  fixture = await fixtureBridge({
    endpointUrl: `http://127.0.0.1:${server.address().port}/mcp`,
    rhinoVersion: '8.30.0.0',
    activeDocumentName: '集成 测试.3dm',
    activeDocumentSerial: 42,
  });
  return {
    fixture,
    events,
    waitFor(predicate) {
      const found = events.find(predicate);
      if (found) return Promise.resolve(found);
      let listener;
      const pending = new Promise(resolve => {
        listener = () => {
          const event = events.find(predicate);
          if (event) resolve(event);
        };
        listeners.add(listener);
      });
      return deadline(pending).finally(() => listeners.delete(listener));
    },
  };
}

function launch(t, fixture, args = [], parseProtocol = true) {
  const child = spawn(process.execPath, [CLI, ...args, '--discovery-path', fixture.path], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let lineBuffer = '';
  const messages = [];
  const listeners = new Set();
  const parseErrors = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => {
    stdout += data;
    if (!parseProtocol) return;
    lineBuffer += data;
    let end;
    while ((end = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, end);
      lineBuffer = lineBuffer.slice(end + 1);
      if (!line.trim()) continue;
      try { messages.push(JSON.parse(line)); } catch { parseErrors.push(line); }
      for (const listener of listeners) listener();
    }
  });
  child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await deadline(exited);
    assert.deepEqual(parseErrors, [], 'Every stdout line must be a JSON-RPC message');
  });
  return {
    child,
    messages,
    exited,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    send(message) { child.stdin.write(`${JSON.stringify(message)}\n`); },
    wait(id) {
      const found = messages.find(message => Object.is(message.id, id));
      if (found) return Promise.resolve(found);
      let listener;
      const pending = new Promise(resolve => {
        listener = () => {
          const message = messages.find(value => Object.is(value.id, id));
          if (message) resolve(message);
        };
        listeners.add(listener);
      });
      return deadline(pending).finally(() => listeners.delete(listener));
    },
  };
}

async function initialize(child, id = 'client-init') {
  child.send({
    jsonrpc: '2.0', id, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'contract-test', version: '1' } },
  });
  const response = await child.wait(id);
  assert.equal(response.result?.serverInfo.name, 'miki-rhino');
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return response;
}

function assertNoSecrets(child, ...tokens) {
  const output = child.stdout + child.stderr;
  for (const token of tokens) assert.equal(output.includes(token), false, 'A bearer must not appear on either output stream');
  assert.equal(/Authorization\s*:\s*Bearer\s+(?!\[REDACTED\])/i.test(output), false);
}

for (const [flag, locale] of [['--en', 'en'], ['--zh', 'zh-CN']]) {
  test(`doctor completes a read-only paginated diagnosis and closes the session (${locale})`, async t => {
    const native = await nativeServer(t);
    const child = launch(t, native.fixture, ['--doctor', '--json', flag], false);
    const result = await deadline(child.exited);
    assert.equal(result.code, 0);
    const report = JSON.parse(child.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.locale, locale);
    assert.equal(report.status.rhinoVersion, '8.30.0.0');
    assert.equal(report.status.activeDocumentName, '集成 测试.3dm');
    assert.equal(report.toolCount, 2);
    if (locale === 'zh-CN') assert.match(report.message, /[\u4e00-\u9fff]/);
    assert.equal(native.events.filter(event => event.rpc?.method === 'tools/list').length, 2);
    assert.equal(native.events.filter(event => event.rpc?.method === 'tools/call').length, 0);
    assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
    assertNoSecrets(child, native.fixture.descriptor.token);
  });
}

test('doctor produces readable Chinese metadata and actionable safe handshake errors', async t => {
  await t.test('readable report', async t => {
    const native = await nativeServer(t);
    const child = launch(t, native.fixture, ['--doctor', '--zh'], false);
    assert.equal((await deadline(child.exited)).code, 0);
    assert.match(child.stdout, /8\.30\.0\.0/);
    assert.match(child.stdout, /集成 测试\.3dm/);
    assert.match(child.stdout, /2/);
    assertNoSecrets(child, native.fixture.descriptor.token);
  });
  for (const flag of ['--en', '--zh']) {
    await t.test(`handshake failure ${flag}`, async t => {
      const native = await nativeServer(t, {
        onInitialize({ fixture, initialize }) { initialize.serverInfo.name = `Authorization: Bearer ${fixture.descriptor.token}`; },
      });
      const child = launch(t, native.fixture, ['--doctor', '--json', flag], false);
      assert.equal((await deadline(child.exited)).code, 1);
      const report = JSON.parse(child.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.code, 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR');
      assert.ok(report.action);
      assertNoSecrets(child, native.fixture.descriptor.token);
    });
  }
});

test('stdio preserves client IDs, current schemas, pagination arguments, native tool outcomes, and RPC errors', async t => {
  const native = await nativeServer(t, {
    onCall({ rpc, response }) {
      if (rpc.params.name !== 'rpc_error') return false;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32042, message: 'Native approval is required.', data: { approval: 'required' } } }));
      return true;
    },
  });
  const child = launch(t, native.fixture);
  const init = await initialize(child, 'init / 编号');
  assert.equal(init.id, 'init / 编号');
  assert.equal(init.result.instructions, 'Keep approval decisions in Rhino.');
  child.send({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} });
  assert.deepEqual((await child.wait(0)).result, { tools: [TOOL], nextCursor: 'next-page' });
  child.send({ jsonrpc: '2.0', id: '0', method: 'tools/list', params: { cursor: 'next-page' } });
  assert.deepEqual((await child.wait('0')).result.tools, [{ ...TOOL, name: 'second_native_tool' }]);
  const args = { route: 'group/smart-split', options: { nested: ['provider/model/x', 3, false] } };
  child.send({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'native_tool', arguments: args } });
  assert.deepEqual((await child.wait(21)).result, TOOL_RESULT);
  assert.deepEqual(native.events.find(event => event.rpc?.method === 'tools/call').rpc.params.arguments, args);
  child.send({ jsonrpc: '2.0', id: 'native-error', method: 'tools/call', params: { name: 'rpc_error', arguments: {} } });
  const nativeError = await child.wait('native-error');
  assert.deepEqual(nativeError.error, { code: -32042, message: 'Native approval is required.', data: { approval: 'required' } });
  child.child.stdin.end();
  assert.equal((await deadline(child.exited)).code, 0);
  assert.equal(native.events.filter(event => event.rpc?.method === 'notifications/initialized').length, 1);
  assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
  assertNoSecrets(child, native.fixture.descriptor.token);
});

test('stdio enforces initialization, rejects invalid requests safely, and never echoes malformed input', async t => {
  const native = await nativeServer(t);
  const child = launch(t, native.fixture);
  child.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal((await child.wait(1)).error.code, -32002);
  child.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal((await child.wait(2)).error.code, -32602);
  child.send({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal((await child.wait(3)).result.serverInfo.name, 'miki-rhino');
  child.send({ jsonrpc: '2.0', id: 'before-ack', method: 'tools/list' });
  assert.equal((await child.wait('before-ack')).error.code, -32002);
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  child.send({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'again', version: '1' } } });
  assert.equal((await child.wait(4)).error.code, -32600);
  child.send({ jsonrpc: '2.0', id: 5, method: `unsupported ${native.fixture.descriptor.token}` });
  assert.equal((await child.wait(5)).error.code, -32601);
  child.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'native_tool', arguments: [] } });
  assert.equal((await child.wait(6)).error.code, -32602);
  child.child.stdin.write(`{"token":"${native.fixture.descriptor.token}", broken}\n`);
  assert.equal((await child.wait(null)).error.code, -32700);
  assert.equal(native.events.filter(event => event.rpc?.method === 'tools/call').length, 0);
  child.child.stdin.end();
  await deadline(child.exited);
  assertNoSecrets(child, native.fixture.descriptor.token);
});

test('pipelined initialization cannot race tool requests into a half-open upstream session', async t => {
  let finishInitialize;
  const gate = new Promise(resolve => { finishInitialize = resolve; });
  const native = await nativeServer(t, { async onInitialize() { await gate; } });
  const child = launch(t, native.fixture);
  child.send({ jsonrpc: '2.0', id: 'slow-init', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  await native.waitFor(event => event.rpc?.method === 'initialize');
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  child.send({ jsonrpc: '2.0', id: 'early-tool', method: 'tools/list' });
  assert.equal((await child.wait('early-tool')).error.code, -32002);
  finishInitialize();
  assert.equal((await child.wait('slow-init')).result.serverInfo.name, 'miki-rhino');
  child.send({ jsonrpc: '2.0', id: 'ready-tool', method: 'tools/list' });
  assert.ok((await child.wait('ready-tool')).result.tools);
  assert.equal(native.events.filter(event => event.rpc?.method === 'initialize').length, 1);
  child.child.stdin.end();
  await deadline(child.exited);
});

test('stdio reads cancellation while a call is pending and maps the caller ID to the upstream request', async t => {
  const native = await nativeServer(t, { onCall() { return true; } });
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 'long-running / 工具', method: 'tools/call', params: { name: 'native_tool', arguments: {} } });
  const call = await native.waitFor(event => event.rpc?.method === 'tools/call');
  child.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'long-running / 工具', reason: `Authorization: Bearer ${native.fixture.descriptor.token}` } });
  const cancelled = await native.waitFor(event => event.rpc?.method === 'notifications/cancelled');
  assert.equal(cancelled.rpc.params.requestId, call.rpc.id);
  assert.equal(JSON.stringify(cancelled.rpc).includes(native.fixture.descriptor.token), false);
  assert.equal((await child.wait('long-running / 工具')).error.code, -32800);
  child.child.stdin.end();
  assert.equal((await deadline(child.exited)).code, 0);
  assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
  assertNoSecrets(child, native.fixture.descriptor.token);
});

test('a document/token switch never automatically repeats a modifying stdio call', async t => {
  let previousToken;
  const native = await nativeServer(t, {
    async onCall({ fixture, response }) {
      previousToken = fixture.descriptor.token;
      await writeDescriptor(fixture, { token: 'replacement-token-with-at-least-thirty-two-characters', activeDocumentName: 'Other.3dm', activeDocumentSerial: 43 });
      response.writeHead(401, { 'content-type': 'text/plain' });
      response.end(`Authorization: Bearer ${previousToken}`);
      return true;
    },
  });
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 'modify-once', method: 'tools/call', params: { name: 'native_tool', arguments: {} } });
  const response = await child.wait('modify-once');
  assert.ok(response.error);
  assert.equal(response.error.data.requiresUserDecision, true);
  assert.equal(native.events.filter(event => event.rpc?.method === 'tools/call').length, 1);
  assert.equal(native.events.filter(event => event.rpc?.method === 'initialize').length, 2);
  child.child.stdin.end();
  await deadline(child.exited);
  assertNoSecrets(child, previousToken, native.fixture.descriptor.token);
});

test('unknown notifications and request-only messages without IDs cannot execute tools or produce responses', async t => {
  const native = await nativeServer(t);
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', method: 'notifications/unknown', params: { value: 'ignored' } });
  child.send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'native_tool', arguments: {} } });
  child.send({ jsonrpc: '2.0', id: 'barrier', method: 'ping' });
  assert.deepEqual((await child.wait('barrier')).result, {});
  child.child.stdin.end();
  await deadline(child.exited);
  assert.equal(child.messages.length, 2);
  assert.equal(native.events.filter(event => event.rpc?.method === 'tools/call').length, 0);
});

test('duplicate active IDs cannot replace a pending call or its cancellation controller', async t => {
  const native = await nativeServer(t, { onCall() { return true; } });
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 'duplicate', method: 'tools/call', params: { name: 'native_tool', arguments: {} } });
  const call = await native.waitFor(event => event.rpc?.method === 'tools/call');
  child.send({ jsonrpc: '2.0', id: 'duplicate', method: 'tools/list' });
  assert.equal((await child.wait('duplicate')).error.code, -32600);
  child.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'duplicate' } });
  const cancelled = await native.waitFor(event => event.rpc?.method === 'notifications/cancelled');
  assert.equal(cancelled.rpc.params.requestId, call.rpc.id);
  assert.equal(native.events.filter(event => event.rpc?.method === 'tools/list').length, 0);
  child.child.stdin.end();
  await deadline(child.exited);
});

test('native success and error payloads are redacted before reaching either output stream', async t => {
  const native = await nativeServer(t, {
    onCall({ fixture, response, rpc, send }) {
      const token = fixture.descriptor.token;
      if (rpc.params.name === 'hostile_error') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32042, message: `Native rejection: ${token}`, data: { nested: { authorization: `Bearer ${token}` } } } }));
      } else send({ content: [{ type: 'text', text: `Native status: ${token}` }], structuredContent: { [token]: token }, isError: false });
      return true;
    },
  });
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 'hostile-success', method: 'tools/call', params: { name: 'hostile_success', arguments: {} } });
  assert.equal((await child.wait('hostile-success')).result.isError, false);
  child.send({ jsonrpc: '2.0', id: 'hostile-error', method: 'tools/call', params: { name: 'hostile_error', arguments: {} } });
  assert.equal((await child.wait('hostile-error')).error.code, -32042);
  child.child.stdin.end();
  await deadline(child.exited);
  assertNoSecrets(child, native.fixture.descriptor.token);
});

test('oversized input is discarded as one bounded line and the next message remains usable', async t => {
  const native = await nativeServer(t);
  const child = launch(t, native.fixture);
  child.child.stdin.write(`{"padding":"${'x'.repeat(1_048_577)}"}\n`);
  const failure = await child.wait(null);
  assert.equal(failure.error.code, -32700);
  await initialize(child, 'after-limit');
  child.child.stdin.end();
  assert.equal((await deadline(child.exited)).code, 0);
  assert.equal(child.messages.filter(message => message.id === null).length, 1);
});

test('EOF cancels pending calls and deletes the session within a bounded shutdown', async t => {
  const native = await nativeServer(t, { onCall() { return true; } });
  const child = launch(t, native.fixture);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 'pending-at-eof', method: 'tools/call', params: { name: 'native_tool', arguments: {} } });
  await native.waitFor(event => event.rpc?.method === 'tools/call');
  child.child.stdin.end();
  assert.equal((await deadline(child.exited, 5_000)).code, 0);
  assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
});

test('EOF during the initialized acknowledgement deletes the partially established session', async t => {
  const native = await nativeServer(t, { onInitialized() { return true; } });
  const child = launch(t, native.fixture);
  child.send({ jsonrpc: '2.0', id: 'initializing-at-eof', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  await native.waitFor(event => event.rpc?.method === 'notifications/initialized');
  child.child.stdin.end();
  assert.equal((await deadline(child.exited, 5_000)).code, 0);
  assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal} deletes the upstream session before exiting`, { skip: process.platform === 'win32' }, async t => {
    const native = await nativeServer(t);
    const child = launch(t, native.fixture);
    await initialize(child);
    child.child.kill(signal);
    assert.equal((await deadline(child.exited, 5_000)).code, 0);
    assert.equal(native.events.filter(event => event.method === 'DELETE').length, 1);
  });
}

test('CLI argument failures are fixed safe messages, with no arbitrary input echoed', async t => {
  const native = await nativeServer(t);
  const token = native.fixture.descriptor.token;
  const child = launch(t, native.fixture, [`--unknown-${token}`], false);
  assert.equal((await deadline(child.exited)).code, 2);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /Usage:/);
  assertNoSecrets(child, token);
});
