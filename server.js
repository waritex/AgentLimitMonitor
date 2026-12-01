const http = require('http');
const fs = require('fs');
const path = require('path');
const { collectAllUsage, getCachedReport } = require('./collectors');
const { discoverAgents, syncDiscoveredConfig } = require('./discovery');

const PORT = 48199;
let serverInstance = null;
const sseClients = new Set();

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

function startServer(onRefreshRequested, onConfigUpdated) {
  if (serverInstance) return serverInstance;

  serverInstance = http.createServer(async (req, res) => {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const url = new URL(req.url, `http://localhost:${PORT}`);

    // SSE Endpoint for real-time live push updates
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      sseClients.add(res);

      // Send latest cached report immediately on connect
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
      const configPath = path.join(__dirname, 'config.json');
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            let prevConfig = {};
            try {
              if (fs.existsSync(configPath)) {
                prevConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
              }
            } catch (_) {}

            fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2), 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, config: parsed }));

            if (typeof onConfigUpdated === 'function') {
              try {
                onConfigUpdated(parsed);
              } catch (_) {}
            }

            // Only trigger network re-collection if accounts or visibility changed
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
            return;
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      } else {
        try {
          if (fs.existsSync(configPath)) {
            const raw = fs.readFileSync(configPath, 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(raw);
          }
        } catch (_) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ displayMode: 'remaining', order: [] }));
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

    // Serve static files from UI folder
    let filePath = path.join(__dirname, 'ui', url.pathname === '/' ? 'index.html' : url.pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(__dirname, 'ui', 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html',
      '.css': 'text/css',
      '.js': 'application/javascript',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.json': 'application/json'
    };

    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(content);
    } catch (e) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  serverInstance.listen(PORT, '127.0.0.1', () => {
    console.log(`[Server] Live Agent Monitor Server listening on http://127.0.0.1:${PORT}`);
  });

  return serverInstance;
}

module.exports = { startServer, broadcastReport, PORT };
