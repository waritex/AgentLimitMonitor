const http = require('http');
const { startServer, PORT } = require('../server');

const server = startServer();

setTimeout(() => {
  // 1. Test GET /api/discover
  http.get('http://127.0.0.1:' + PORT + '/api/discover', (res) => {
    let raw = '';
    res.on('data', c => raw += c);
    res.on('end', () => {
      console.log('GET /api/discover Response:');
      const data = JSON.parse(raw);
      console.log('Found agents count:', Object.keys(data.discovered).length);
      for (const [k, v] of Object.entries(data.discovered)) {
        console.log(' - ' + k + ': installed=' + v.installed + ', auth=' + v.authenticated + ', details=' + v.details);
      }

      // 2. Test POST /api/discover
      const req = http.request('http://127.0.0.1:' + PORT + '/api/discover', { method: 'POST' }, (res2) => {
        let raw2 = '';
        res2.on('data', c => raw2 += c);
        res2.on('end', () => {
          const postData = JSON.parse(raw2);
          console.log('POST /api/discover ok:', postData.ok);
          console.log('Config visibility:', postData.config.visibility);
          server.close(() => process.exit(0));
        });
      });
      req.end();
    });
  });
}, 500);
