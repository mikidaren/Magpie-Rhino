import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PRIVATE_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$p = $env:MIKI_TEST_DESCRIPTOR_PATH
$mikiAclStage = 'identity'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$mikiAclStage = 'new-file-security'
$acl = New-Object System.Security.AccessControl.FileSecurity
$mikiAclStage = 'set-owner'
$acl.SetOwner($sid)
$mikiAclStage = 'protect-dacl'
$acl.SetAccessRuleProtection($true, $false)
$mikiAclStage = 'new-access-rule'
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
$mikiAclStage = 'add-access-rule'
$acl.AddAccessRule($rule)
$mikiAclStage = 'set-acl'
Set-Acl -LiteralPath $p -AclObject $acl
`;

export function windowsPowerShell(script, target) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // A PowerShell 7 -> Node -> Windows PowerShell launch otherwise inherits incompatible modules.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'));
  // Emit only fixed stages and exception metadata, never raw PowerShell errors or paths.
  const diagnosticScript = String.raw`
$ErrorActionPreference = 'Stop'
$mikiAclStage = 'test-script'
try {
` + script + String.raw`
} catch {
  $type = $_.Exception.GetType().FullName
  $hresult = $_.Exception.HResult
  $line = $_.InvocationInfo.ScriptLineNumber
  $errorId = $_.FullyQualifiedErrorId
  $innerType = 'none'
  $innerHresult = 0
  if ($null -ne $_.Exception.InnerException) {
    $innerType = $_.Exception.InnerException.GetType().FullName
    $innerHresult = $_.Exception.InnerException.HResult
  }
  [Console]::Error.WriteLine(('MIKI_ACL_DIAGNOSTIC|{0}|{1}|{2}|{3}|{4}|{5}|{6}' -f $mikiAclStage, $type, $hresult, $line, $errorId, $innerType, $innerHresult))
  exit 1
}
`;
  const result = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', diagnosticScript], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
    env: { ...environment, MIKI_TEST_DESCRIPTOR_PATH: target },
  });
  if (result.status !== 0 || result.error) {
    const diagnostic = result.stderr?.match(/MIKI_ACL_DIAGNOSTIC\|[a-z-]+\|[A-Za-z0-9_.]+\|-?\d+\|\d+\|[A-Za-z0-9_.,:-]+\|[A-Za-z0-9_.]+\|-?\d+/u)?.[0];
    const spawnCode = /^[A-Z0-9_]+$/u.test(result.error?.code || '') ? result.error.code : 'none';
    const exit = Number.isInteger(result.status) ? result.status : 'none';
    throw new Error(`Windows test ACL setup failed. exit=${exit}; spawn=${spawnCode}; ${diagnostic || 'no-safe-exception-metadata'}`);
  }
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
