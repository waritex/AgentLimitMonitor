const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

async function run() {
  console.log('1. Testing lib/paths.js (Installed vs Portable mode)...');
  const paths = require('../lib/paths');

  delete process.env.AGENT_MONITOR_DATA_DIR;
  delete process.env.PORTABLE_EXECUTABLE_DIR;
  const installedPath = paths.getConfigPath();
  assert(installedPath.includes('AgentLimitsMonitor'), `Expected AgentLimitsMonitor in ${installedPath}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-smoke-'));
  process.env.AGENT_MONITOR_DATA_DIR = tmpDir;
  assert.strictEqual(paths.isPortableMode(), true);
  assert.strictEqual(paths.getConfigPath(), path.join(tmpDir, 'config.json'));

  paths.writeConfig({ refreshInterval: 7, testKey: 'ok' });
  const loaded = paths.readConfig({});
  assert.strictEqual(loaded.refreshInterval, 7);
  assert.strictEqual(loaded.testKey, 'ok');
  delete process.env.AGENT_MONITOR_DATA_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('   OK');

  console.log('2. Testing lib/agy-sqlite.js (sql.js WASM init)...');
  const { readAgyStateQuota } = require('../lib/agy-sqlite');
  const agyRes = await readAgyStateQuota(path.join(os.tmpdir(), 'nonexistent-state.vscdb'));
  assert.strictEqual(agyRes, null);
  const localRes = await readAgyStateQuota();
  console.log('   OK (local state.vscdb:', localRes ? `${localRes.models?.length || 0} models` : 'none', ')');

  console.log('3. Testing collector error recovery & validation...');
  const { collectMuseUsage } = require('../collectors/muse');
  const { collectOpenCodeUsage } = require('../collectors/opencode');
  const { collectAgyUsage } = require('../collectors/agy');

  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-fail-'));
  const failBin = path.join(failDir, process.platform === 'win32' ? 'fail.cmd' : 'fail.sh');
  fs.writeFileSync(
    failBin,
    process.platform === 'win32' ? '@echo off\r\nexit /b 1\r\n' : '#!/bin/sh\nexit 1\n',
    { mode: 0o755 }
  );
  try {
    const m1 = await collectMuseUsage({ id: 'muse-test', authPath: failBin, force: true });
    const m2 = await collectMuseUsage({ id: 'muse-test', authPath: failBin, force: true });
    assert.strictEqual(m1.status, 'warning');
    assert.strictEqual(m2.status, 'warning');
    assert.notStrictEqual(m1, m2, 'muse inFlightPromise must clear after error so retries execute');

    const o1 = await collectOpenCodeUsage({ id: 'opencode-test', authPath: failBin, force: true });
    const o2 = await collectOpenCodeUsage({ id: 'opencode-test', authPath: failBin, force: true });
    assert.strictEqual(o1.status, 'warning');
    assert.strictEqual(o2.status, 'warning');
    assert.notStrictEqual(o1, o2, 'opencode inFlightPromise must clear after error so retries execute');
  } finally {
    fs.rmSync(failDir, { recursive: true, force: true });
  }

    const badDocker = await collectAgyUsage({ id: 'agy-bad', dockerProfile: 'bad; calc', force: true });
    assert.strictEqual(badDocker.status, 'warning');
    assert(badDocker.error.includes('Invalid Docker profile'), `Unexpected error: ${badDocker.error}`);

    // Verify missing Docker shim + invalid container returns warning (never healthy)
    const missingDocker = await collectAgyUsage({ id: 'agy-missing-docker', dockerProfile: 'nonexistent-prof-xyz', force: true });
    assert.strictEqual(missingDocker.status, 'warning');

    if (process.platform === 'win32') {
      const { execFileAsync } = require('../lib/platform');
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-shim-'));
      try {
        const bareShim = path.join(shimDir, 'fake-cli');
        fs.writeFileSync(bareShim, '#!/bin/sh\necho posix\n', 'utf8');
        fs.writeFileSync(bareShim + '.cmd', '@echo off\r\necho win-cmd-ok\r\n', 'utf8');
        const { stdout } = await execFileAsync(bareShim, []);
        assert(stdout.includes('win-cmd-ok'), `Expected win-cmd-ok, got: ${stdout}`);
      } finally {
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    }
    console.log('   OK');

  console.log('4. Testing server.js security (Host, Origin, CORS, Path Traversal)...');
  const { startServer, stopServer } = require('../server');
  const port = await startServer(null, null, { port: 0 });

  function req(method, reqPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
  }

  try {
    const okGet = await req('GET', '/api/config');
    assert.strictEqual(okGet.status, 200);
    assert.strictEqual(okGet.headers['access-control-allow-origin'], undefined);

    const evilOriginPost = await req('POST', '/api/config', {
      Origin: 'https://evil.example',
      'Content-Type': 'application/json'
    }, '{}');
    assert.strictEqual(evilOriginPost.status, 403);

    const evilHostGet = await req('GET', '/api/config', { Host: 'evil.example' });
    assert.strictEqual(evilHostGet.status, 403);

    const traversalGet = await req('GET', '/..%2fpackage.json');
    assert.strictEqual(traversalGet.status, 403);

    const crossSiteGet = await req('GET', '/api/usage', { 'Sec-Fetch-Site': 'cross-site' });
    assert.strictEqual(crossSiteGet.status, 403);
  } finally {
    await stopServer();
  }
  console.log('   OK');

  console.log('ALL SMOKE TESTS PASSED');
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
