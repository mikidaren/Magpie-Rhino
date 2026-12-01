import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { discoverMikiRhinoBridge, diagnoseBridgeStatus, MikiBridgeError, redactBridgeSecrets } from '../Magpie-Rhino/miki-bridge.mjs';
import { fixtureBridge, writeDescriptor, secureFile, windowsPowerShell } from './helpers.mjs';

function securityFailure(fn) {
  assert.throws(fn, (error) => error instanceof MikiBridgeError && error.code === 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR');
}

test('a valid descriptor yields safe metadata without credential serialization or inspection', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  const descriptor = discoverMikiRhinoBridge(fixture.options);
  assert.equal(descriptor.product, 'MikiRhino');
  assert.equal(descriptor.activeDocumentName, 'Tower.3dm');
  assert.ok(!JSON.stringify(descriptor).includes(fixture.descriptor.token));
  assert.ok(!inspect(descriptor, { showHidden: true }).includes(fixture.descriptor.token));
});

test('schema validation fails closed for every required field, unexpected keys and invalid types', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  const valid = { ...fixture.descriptor };
  for (const key of Object.keys(valid)) {
    const missing = { ...valid }; delete missing[key];
    fs.writeFileSync(fixture.path, JSON.stringify(missing));
    securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  }
  for (const patch of [
    { extra: true }, { schemaVersion: 2 }, { product: 'Other' }, { authScheme: 'Basic' },
    { version: '' }, { rhinoVersion: 9 }, { pid: 0 }, { pid: 1.5 }, { pid: Number.MAX_SAFE_INTEGER + 1 },
    { token: 'short' }, { token: `${valid.token} x` }, { token: `${valid.token}\u0085` },
    { activeDocumentName: null }, { activeDocumentSerial: -1 }, { activeDocumentSerial: Number.MAX_SAFE_INTEGER + 1 },
    { capabilities: [42] }, { capabilities: {} }, { updatedAtUtc: 'tomorrow' }, { updatedAtUtc: '2026-02-30T00:00:00Z' },
  ]) {
    fixture.descriptor = valid; writeDescriptor(fixture, patch);
    securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  }
});

test('rejects oversized JSON, duplicate and escaped duplicate top-level keys', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  const json = JSON.stringify(fixture.descriptor);
  for (const raw of [json + ' '.repeat(65_536), json.replace('{', '{"pid":1,'), json.replace('{', '{"p\\u0069d":1,')]) {
    fs.writeFileSync(fixture.path, raw); securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  }
});

test('validates the literal endpoint before URL normalization', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  for (const endpointUrl of [
    'http://192.168.1.10:8080/mcp', 'https://127.0.0.1:8080/mcp', 'https://evil.com/mcp',
    'http://127.0.0.1:8080/other', 'http://127.0.0.1/mcp', 'http://127.0.0.1:0/mcp', 'http://127.0.0.1:65536/mcp',
    'http://127.1:8080/mcp', 'http://2130706433:8080/mcp', 'http://0x7f000001:8080/mcp',
    'http://0177.0.0.1:8080/mcp', 'http://127.0.0.2:8080/mcp', 'http://[::ffff:127.0.0.1]:8080/mcp',
    'http://%6cocalhost:8080/mcp', 'http://localhost.:8080/mcp', 'http://user:pass@localhost:8080/mcp',
    'http://localhost:8080/a/../mcp', 'http://localhost:8080/%6dcp', 'http://localhost:8080/mcp?',
    'http://localhost:8080/mcp#', 'http://localhost:8080/mcp?token=x', 'http://localhost:8080\\mcp',
    ' http://localhost:8080/mcp', 'http://localhost:8080/mcp\n',
  ]) {
    writeDescriptor(fixture, { endpointUrl });
    securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  }
  for (const endpointUrl of ['http://127.0.0.1:80/mcp', 'http://localhost:8080/mcp', 'http://[::1]:8080/mcp']) {
    writeDescriptor(fixture, { endpointUrl }); assert.equal(discoverMikiRhinoBridge(fixture.options).endpointUrl, endpointUrl);
  }
});

test('rejects symlink files, ancestor links and dangling links', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  const nested = path.join(fixture.dir, 'nested'); fs.mkdirSync(nested);
  const linked = path.join(fixture.dir, 'linked');
  fs.symlinkSync(nested, linked, process.platform === 'win32' ? 'junction' : 'dir');
  securityFailure(() => discoverMikiRhinoBridge({ discoveryPath: path.join(linked, 'missing.json') }));
  if (process.platform !== 'win32') {
    const fileLink = path.join(fixture.dir, 'linked.json'); fs.symlinkSync(fixture.path, fileLink);
    securityFailure(() => discoverMikiRhinoBridge({ discoveryPath: fileLink }));
    fs.unlinkSync(fixture.path);
    securityFailure(() => discoverMikiRhinoBridge({ discoveryPath: fileLink }));
  }
});

test('rejects nonregular descriptors and broad Unix permissions', { skip: process.platform === 'win32' }, (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  fs.chmodSync(fixture.path, 0o644); securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  fs.unlinkSync(fixture.path); fs.mkdirSync(fixture.path);
  securityFailure(() => discoverMikiRhinoBridge(fixture.options));
});

test('Windows ACL test seam must affirm safety explicitly and fail closed', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  assert.equal(discoverMikiRhinoBridge({ ...fixture.options, platform: 'win32', aclChecker: () => true }).product, 'MikiRhino');
  for (const aclChecker of [() => false, () => undefined, () => ({ safe: true }), () => { throw new Error(fixture.descriptor.token); }]) {
    securityFailure(() => discoverMikiRhinoBridge({ ...fixture.options, platform: 'win32', aclChecker }));
  }
});

test('real Windows protected current-user ACL succeeds and Everyone/inherited ACLs fail', { skip: process.platform !== 'win32' }, (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  assert.equal(discoverMikiRhinoBridge(fixture.options).product, 'MikiRhino');
  windowsPowerShell(String.raw`
    $ErrorActionPreference = 'Stop'
    $p = $env:MIKI_TEST_DESCRIPTOR_PATH
    $a = Get-Acl -LiteralPath $p
    $s = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')
    $r = New-Object System.Security.AccessControl.FileSystemAccessRule($s, 'Read', 'Allow')
    $a.AddAccessRule($r)
    Set-Acl -LiteralPath $p -AclObject $a
  `, fixture.path);
  securityFailure(() => discoverMikiRhinoBridge(fixture.options));
  secureFile(fixture.path);
  windowsPowerShell(String.raw`
    $ErrorActionPreference = 'Stop'
    $p = $env:MIKI_TEST_DESCRIPTOR_PATH
    $a = Get-Acl -LiteralPath $p
    $a.SetAccessRuleProtection($false, $true)
    Set-Acl -LiteralPath $p -AclObject $a
  `, fixture.path);
  securityFailure(() => discoverMikiRhinoBridge(fixture.options));
});

test('real Windows ACL creation and discovery ignore inherited PowerShell module paths', { skip: process.platform !== 'win32' }, () => {
  const originalModulePath = process.env.PSModulePath;
  const emptyModuleDirectory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'miki-empty-modules-'));
  try {
    for (const inheritedModulePath of [emptyModuleDirectory, '']) {
      process.env.PSModulePath = inheritedModulePath;
      const fixture = fixtureBridge();
      try { assert.equal(discoverMikiRhinoBridge(fixture.options).product, 'MikiRhino'); }
      finally { fixture.cleanup(); }
      assert.equal(process.env.PSModulePath, inheritedModulePath, 'only the child environment is changed');
    }
  } finally {
    if (originalModulePath === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = originalModulePath;
    fs.rmSync(emptyModuleDirectory, { recursive: true, force: true });
  }
});

test('stale PID has a distinct safe status; EPERM remains live', (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  assert.throws(() => discoverMikiRhinoBridge({ ...fixture.options, pidChecker() { throw Object.assign(new Error('dead'), { code: 'ESRCH' }); } }),
    (error) => error.code === 'RHINO_NOT_RUNNING_OR_NO_DOCUMENT');
  assert.equal(discoverMikiRhinoBridge({ ...fixture.options, pidChecker() { throw Object.assign(new Error('private'), { code: 'EPERM' }); } }).pid, process.pid);
  assert.ok(fs.existsSync(fixture.path), 'discovery does not unsafely delete a concurrently published descriptor');
});

test('all four diagnostic categories carry English and Chinese repair actions without secrets', async (t) => {
  const fixture = fixtureBridge(); t.after(fixture.cleanup);
  const cases = [
    [{ discoveryPath: path.join(fixture.dir, 'not-installed', 'mcp-bridge.json') }, 'MIKIRHINO_NOT_INSTALLED'],
    [{ discoveryPath: path.join(fixture.dir, 'missing.json') }, 'BRIDGE_NOT_STARTED'],
    [{ ...fixture.options, pidChecker: () => false }, 'RHINO_NOT_RUNNING_OR_NO_DOCUMENT'],
    [{ ...fixture.options, platform: 'win32', aclChecker: () => false }, 'BRIDGE_SECURITY_OR_HANDSHAKE_ERROR'],
  ];
  for (const locale of ['en', 'zh-CN']) for (const [options, code] of cases) {
    const result = await diagnoseBridgeStatus({ ...options, locale, timeoutMs: 100 });
    assert.equal(result.ok, false); assert.equal(result.code, code); assert.equal(result.locale, locale);
    assert.ok(result.message); assert.ok(result.action); assert.ok(result.messages.en); assert.ok(result.messages['zh-CN']);
    assert.ok(!JSON.stringify(result).includes(fixture.descriptor.token));
  }
});

test('redacts exact current/previous tokens, escaped text and complete Authorization headers', () => {
  const tokens = ['abc-previous-abcdefghijklmnopqrstuvwxyz', 'abc-current-abcdefghijklmnopqrstuvwxyz'];
  const result = redactBridgeSecrets(`Authorization: Bearer ${tokens[0]}\n${tokens[1]}\nBearer unknown-secret`, tokens);
  assert.ok(!result.includes(tokens[0])); assert.ok(!result.includes(tokens[1])); assert.ok(!result.includes('unknown-secret'));
});
