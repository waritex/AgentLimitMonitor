const http = require('http');
const fs = require('fs');
const path = require('path');
const { readConfig, writeConfig } = require('./lib/paths');
const { hydrateGuiPath } = require('./lib/platform');
const { collectAllUsage, collectSingleUsage, getActiveAccounts, getCachedReport } = require('./collectors');
const { discoverAgents, syncDiscoveredConfig } = require('./discovery');

const DEFAULT_PORT = 48199;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
let boundPort = DEFAULT_PORT;
let serverInstance = null;
const sseClients = new Set();

function getServerPort() {
  return boundPort;
}

function broadcastReport(report) {
  const data = `data: ${JSON.stringify(report)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

function isAllowedRequest(req, currentPort) {
  const host = (req.headers.host || '').toLowerCase();
  const allowedHosts = new Set([
    `127.0.0.1:${currentPort}`,
    `localhost:${currentPort}`
  ]);
  if (!allowedHosts.has(host)) {
    return false;
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    const lowerOrigin = String(origin).toLowerCase();
    const allowedOrigins = new Set([
      `http://127.0.0.1:${currentPort}`,
      `http://localhost:${currentPort}`
    ]);
    if (!allowedOrigins.has(lowerOrigin)) {
      return false;
    }
  }

  const fetchSite = (req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return false;
  }

  return true;
}

function startServer(onRefreshRequested, onConfigUpdated, options = {}) {
  if (serverInstance) {
    return Promise.resolve(boundPort);
  }

  const requestedPort = Number.isInteger(options.port) ? options.port : DEFAULT_PORT;
  const uiRoot = path.resolve(__dirname, 'ui');

  serverInstance = http.createServer(async (req, res) => {
    if (!isAllowedRequest(req, boundPort)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Forbidden' }));
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    let url;
    try {
      url = new URL(req.url, `http://127.0.0.1:${boundPort}`);
    } catch (_) {
      res.writeHead(400);
      return res.end('Bad Request');
    }

    // SSE Endpoint for real-time live push updates
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      sseClients.add(res);

      const report = getCachedReport();
      if (report) {
        res.write(`data: ${JSON.stringify(report)}\n\n`);
      }

      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // JSON API: Get or update configuration
    if (url.pathname === '/api/config') {
      if (req.method === 'POST') {
        let body = '';
        let aborted = false;
        req.on('data', chunk => {
          if (aborted) return;
          body += chunk;
          if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
            aborted = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload Too Large' }));
            req.destroy();
          }
        });
        req.on('end', () => {
          if (aborted) return;
          try {
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('Invalid config payload');
            }
            const prevConfig = readConfig({});
            writeConfig(parsed);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, config: parsed }));

            if (typeof onConfigUpdated === 'function') {
              try {
                onConfigUpdated(parsed);
              } catch (_) {}
            }

            const accountsChanged = JSON.stringify(prevConfig.accounts) !== JSON.stringify(parsed.accounts);
            const visibilityChanged = JSON.stringify(prevConfig.visibility) !== JSON.stringify(parsed.visibility);

            if (accountsChanged || visibilityChanged) {
              collectAllUsage().then(report => {
                broadcastReport(report);
                if (typeof onRefreshRequested === 'function') {
                  onRefreshRequested(report);
                }
              }).catch(() => {});
            }
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      } else {
        const cfg = readConfig({ displayMode: 'remaining', order: [] });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(cfg));
      }
    }

    // JSON API: Discover installed agents
    if (url.pathname === '/api/discover') {
      if (req.method === 'POST') {
        const { discovered, config } = syncDiscoveredConfig();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, discovered, config }));
      } else {
        const discovered = discoverAgents();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, discovered }));
      }
    }

    if (url.pathname === '/api/usage') {
      let report = getCachedReport();
      if (!report || url.searchParams.has('force')) {
        report = await collectAllUsage(null, { force: url.searchParams.has('force') });
        broadcastReport(report);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(report));
    }

    // JSON API: Trigger instant refresh (manual user request)
    if (url.pathname === '/api/refresh' && req.method === 'POST') {
      const report = await collectAllUsage(null, { force: true });
      broadcastReport(report);
      if (typeof onRefreshRequested === 'function') {
        onRefreshRequested(report);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, report }));
    }

    // Serve static files from UI folder safely
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch (_) {
      res.writeHead(400);
      return res.end('Bad Request');
    }
    if (decodedPath.includes('\0')) {
      res.writeHead(400);
      return res.end('Bad Request');
    }

    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let filePath = path.resolve(uiRoot, relPath);
    if (filePath !== uiRoot && !filePath.startsWith(uiRoot + path.sep)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (decodedPath === '/' || !path.extname(decodedPath)) {
        filePath = path.join(uiRoot, 'index.html');
      } else {
        res.writeHead(404);
        return res.end('Not Found');
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.json': 'application/json'
    };

    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(content);
    } catch (_) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  return new Promise((resolve, reject) => {
    let fellBackToEphemeral = false;

    serverInstance.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !fellBackToEphemeral && requestedPort !== 0) {
        fellBackToEphemeral = true;
        console.warn(`[Server] Port ${requestedPort} in use, falling back to an ephemeral localhost port...`);
        serverInstance.listen(0, '127.0.0.1');
        return;
      }
      console.error('[Server] Listen error:', err.message);
      reject(err);
    });

    serverInstance.on('listening', () => {
      const addr = serverInstance.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      console.log(`[Server] Live Agent Monitor Server listening on http://127.0.0.1:${boundPort}`);
      resolve(boundPort);
    });

    serverInstance.listen(requestedPort, '127.0.0.1');
  });
}

function stopServer() {
  for (const client of sseClients) {
    try { client.end(); } catch (_) {}
  }
  sseClients.clear();
  if (serverInstance) {
    const s = serverInstance;
    serverInstance = null;
    return new Promise((resolve) => s.close(() => resolve()));
  }
  return Promise.resolve();
}

// Standalone headless daemon mode: `node server.js`
if (require.main === module) {
  (async () => {
    hydrateGuiPath();
    let syncRes = null;
    try {
      syncRes = syncDiscoveredConfig();
    } catch (err) {
      console.warn('[Discovery] Startup sync warning:', err.message);
    }

    const { AgentFileWatcher } = require('./watcher');
    let timer = null;
    let watcher = null;

    const setupTimer = (mins) => {
      if (timer) clearInterval(timer);
      const intervalMins = Math.max(1, parseInt(mins, 10) || 3);
      timer = setInterval(async () => {
        try {
          const report = await collectAllUsage();
          broadcastReport(report);
        } catch (_) {}
      }, intervalMins * 60 * 1000);
    };

    await startServer(null, (newCfg) => {
      if (newCfg && newCfg.refreshInterval) {
        setupTimer(newCfg.refreshInterval);
      }
      if (watcher) {
        watcher.start(getActiveAccounts(newCfg));
      }
    });

    const initialReport = await collectAllUsage();
    broadcastReport(initialReport);

    const cfg = (syncRes && syncRes.config) || readConfig({});
    setupTimer(cfg.refreshInterval || 3);

    watcher = new AgentFileWatcher(async (accountId) => {
      const report = await collectSingleUsage(accountId);
      if (report) broadcastReport(report);
    });
    watcher.start();
  })();
}

module.exports = {
  startServer,
  stopServer,
  broadcastReport,
  getServerPort,
  PORT: DEFAULT_PORT
};
