import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PRIVATE_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$p = $env:MIKI_TEST_DESCRIPTOR_PATH
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.FileSecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $p -AclObject $acl
`;

export function windowsPowerShell(script, target) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
    env: { ...process.env, MIKI_TEST_DESCRIPTOR_PATH: target },
  });
  if (result.status !== 0 || result.error) throw new Error('Windows test ACL setup failed.');
  return result.stdout.trim();
}

export function secureFile(target) {
  if (process.platform === 'win32') windowsPowerShell(PRIVATE_ACL_SCRIPT, target);
  else fs.chmodSync(target, 0o600);
}

export function makeDescriptor(overrides = {}) {
  return {
    schemaVersion: 1, product: 'MikiRhino', version: '1.0.0', pid: process.pid,
    rhinoVersion: '8.30.0.0', endpointUrl: 'http://127.0.0.1:54321/mcp',
    authScheme: 'Bearer', token: 'test-secret-credential-abcdefghijklmnopqrstuvwxyz',
    activeDocumentName: 'Tower.3dm', activeDocumentSerial: 42,
    capabilities: ['cad', 'analysis'], updatedAtUtc: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

export function fixtureBridge(overrides = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'miki-bridge-test-'));
  const descriptorPath = path.join(dir, 'mcp-bridge.json');
  const fixture = {
    dir, path: descriptorPath, descriptor: makeDescriptor(overrides),
    options: { discoveryPath: descriptorPath, ...options },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
  writeDescriptor(fixture);
  return fixture;
}

export function writeDescriptor(fixture, overrides = {}) {
  const existed = fs.existsSync(fixture.path);
  fixture.descriptor = { ...fixture.descriptor, ...overrides };
  fs.writeFileSync(fixture.path, JSON.stringify(fixture.descriptor), { mode: 0o600 });
  if (!existed) secureFile(fixture.path);
  return fixture.descriptor;
}
