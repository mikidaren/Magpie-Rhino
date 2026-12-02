import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agent } from '../Magpie-Rhino/rhino9-ai.agent.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const packageDirectory = path.join(repository, 'Magpie-Rhino');
const productionFiles = ['rhino9-ai.agent.js', 'miki-bridge.mjs', 'mcp-stdio-proxy.mjs'];
const declaredFiles = [...productionFiles, 'README.md'];
const allowedDirectories = new Set(['.github', '.github/workflows', 'Magpie-Rhino', 'tests']);
const manifest = () => JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'));

function repositoryFiles(directory = repository, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!prefix && entry.name === '.git') return [];
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    assert.equal(entry.isSymbolicLink(), false, `Unexpected repository symlink: ${relative}`);
    if (entry.isDirectory()) {
      assert.equal(allowedDirectories.has(relative), true, `Unexpected directory outside the thin bridge: ${relative}`);
      return repositoryFiles(path.join(directory, entry.name), relative);
    }
    assert.equal(entry.isFile(), true, `Unexpected repository entry: ${relative}`);
    return [relative];
  });
}

test('cleanup: removed implementation directories and legacy assets stay absent', () => {
  for (const name of ['src', 'vendor', 'packaging', 'runtime', 'rhino-package', 'scripts', 'docs']) {
    assert.equal(fs.existsSync(path.join(repository, name)), false, `Legacy directory remains: ${name}/`);
  }
  for (const name of ['tests/offline-ifc-package.test.mjs', 'tests/openbim-snapshot.test.mjs']) {
    assert.equal(fs.existsSync(path.join(repository, name)), false, `Legacy test remains: ${name}`);
  }
  const allowedRootFiles = new Set(['LICENSE', 'README.md', '.gitignore', '.gitattributes']);
  const allowedPackageFiles = new Set([...declaredFiles, 'package.json', 'LICENSE']);
  for (const relative of repositoryFiles()) {
    assert.doesNotMatch(relative, /\.(?:cs|csproj|yak|py|ps1)$/i, `Legacy source or package remains: ${relative}`);
    assert.doesNotMatch(relative, /(?:^|\/)cgal[^/]*(?:\/|$)/i, `CGAL asset remains: ${relative}`);
    const allowed = allowedRootFiles.has(relative)
      || relative === '.github/workflows/build.yml'
      || /^tests\/[^/]+\.test\.mjs$/.test(relative)
      || relative === 'tests/helpers.mjs'
      || (relative.startsWith('Magpie-Rhino/') && allowedPackageFiles.has(relative.slice('Magpie-Rhino/'.length)));
    assert.equal(allowed, true, `Unexpected file outside the thin bridge: ${relative}`);
  }
  assert.match(fs.readFileSync(path.join(repository, 'LICENSE'), 'utf8'), /MIT License/);
});

test('manifest: marketplace identity and exact publishing allowlist are stable', () => {
  const value = manifest();
  assert.equal(value.name, '@magpie-community/agent-rhino9-ai');
  assert.equal(value.version, '1.0.1');
  assert.equal(value.type, 'module');
  assert.equal(value.license, 'MIT');
  assert.deepEqual(value.keywords, ['magpie-plugin', 'magpie-agent', 'miki-rhino', 'rhino', 'rhino8', 'rhino9', 'mcp', 'architecture']);
  assert.deepEqual(value.repository, {
    type: 'git',
    url: 'git+https://github.com/mikidaren/Magpie-Rhino.git',
    directory: 'Magpie-Rhino',
  });
  assert.deepEqual(value.magpie, { agent: './rhino9-ai.agent.js' });
  assert.deepEqual(value.bin, { 'miki-rhino-mcp': './mcp-stdio-proxy.mjs' });
  assert.deepEqual(value.engines, { node: '>=20.0.0' });
  assert.deepEqual(value.files, declaredFiles);
  assert.equal(agent.id, 'rhino9-ai');
  assert.equal(agent.name, 'Magpie-Rhino');
});

test('manifest: the Agent is not exposed as an OpenCode host-plugin entry point', () => {
  const value = manifest();
  assert.equal(value.main, undefined);
  assert.equal(value.exports?.['.'], undefined);
  assert.deepEqual(value.exports, { './bridge': './miki-bridge.mjs' });
});

test('manifest: runtime stays dependency-free and has no installation hooks', () => {
  const value = manifest();
  for (const field of ['dependencies', 'optionalDependencies']) {
    assert.equal(Object.hasOwn(value, field), false, `${field} is forbidden, including an empty object`);
  }
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(Object.hasOwn(value.scripts ?? {}, hook), false, `Installation lifecycle hook is forbidden: ${hook}`);
  }
  const allowedImports = new Set([
    'node:fs', 'node:os', 'node:path', 'node:http', 'node:net',
    'node:child_process', 'node:readline', 'node:url', './miki-bridge.mjs',
  ]);
  for (const filename of productionFiles) {
    const source = fs.readFileSync(path.join(packageDirectory, filename), 'utf8');
    const staticImports = [...source.matchAll(/\b(?:import|export)\s+(?:[^;"'`]*?\s+from\s+)?["']([^"']+)["']/g)];
    const dynamicImports = [...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)];
    for (const match of [...staticImports, ...dynamicImports]) {
      assert.equal(allowedImports.has(match[1]), true, `Forbidden production import in ${filename}: ${match[1]}`);
    }
    assert.equal((source.match(/\bimport\s*\(/g) ?? []).length, dynamicImports.length,
      `Nonliteral dynamic import in ${filename} cannot be audited`);
    assert.doesNotMatch(source, /\brequire\s*\(/, `CommonJS dependency loading is forbidden in ${filename}`);
  }
});

test('manifest: the CLI remains directly executable with an LF shebang', () => {
  const filename = path.join(packageDirectory, 'mcp-stdio-proxy.mjs');
  const source = fs.readFileSync(filename, 'utf8');
  assert.ok(source.startsWith('#!/usr/bin/env node\n'), 'CLI must start with an LF-terminated node shebang');
  assert.equal(source.includes('\r'), false, 'CLI must keep LF line endings on Windows checkouts too');
  if (process.platform !== 'win32') {
    assert.notEqual(fs.statSync(filename).mode & 0o111, 0, 'CLI executable mode must be preserved');
  }
});

function npmCliPath() {
  // Running npm's JS entry point avoids shell quoting and Windows .cmd execution.
  const nodeDirectory = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(nodeDirectory, 'node_modules/npm/bin/npm-cli.js'),
    path.join(nodeDirectory, '../lib/node_modules/npm/bin/npm-cli.js'),
    path.join(nodeDirectory, 'npm'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const resolved = fs.realpathSync(candidate);
    if (resolved.endsWith('npm-cli.js')) return resolved;
  }
  assert.fail('Could not locate the npm CLI shipped with Node; no shell fallback is permitted');
}

test('package: npm pack ./Magpie-Rhino --dry-run contains only the thin bridge', (t) => {
  const result = spawnSync(process.execPath, [npmCliPath(), 'pack', './Magpie-Rhino', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: repository,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, 'npm pack could not execute');
  assert.equal(result.status, 0, `npm pack failed: ${result.stderr}`);
  const reports = JSON.parse(result.stdout);
  assert.equal(reports.length, 1);
  const report = reports[0];
  assert.equal(report.name, '@magpie-community/agent-rhino9-ai');
  assert.equal(report.version, '1.0.1');
  const expectedFiles = [...declaredFiles, 'package.json', 'LICENSE'];
  const packageLicense = path.join(packageDirectory, 'LICENSE');
  assert.equal(fs.readFileSync(packageLicense, 'utf8'), fs.readFileSync(path.join(repository, 'LICENSE'), 'utf8'),
    'Published license must match the preserved root MIT license');
  assert.deepEqual(report.files.map((entry) => entry.path).sort(), expectedFiles.sort());
  assert.equal(report.entryCount, expectedFiles.length);
  assert.deepEqual(report.bundled, []);
  for (const entry of report.files) {
    assert.equal(entry.size, fs.statSync(path.join(packageDirectory, entry.path)).size,
      `Packed size does not match source: ${entry.path}`);
  }
  assert.equal(report.unpackedSize, report.files.reduce((total, entry) => total + entry.size, 0));
  assert.ok(report.size > 0 && report.size < 256 * 1024, 'Thin bridge tarball must remain below 256 KiB');
  assert.ok(report.unpackedSize < 1024 * 1024, 'Thin bridge contents must remain below 1 MiB');
  t.diagnostic(`npm pack: ${report.files.map((entry) => `${entry.path} (${entry.size} B)`).join(', ')}`);
  t.diagnostic(`npm pack size: ${report.size} B compressed; ${report.unpackedSize} B unpacked`);
});
