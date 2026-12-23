'use strict';
/** Twiggy Genie — one server: Commerce API + MCP + Genie web chat. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { route } = require('./src/api');

// Tiny .env loader (no dependency).
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* no .env file: fine */ }

const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') {
    return route(req, res, url);
  }
  // Static Genie frontend.
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Twiggy Genie listening on http://localhost:${PORT}`);
    console.log(`  Genie chat : http://localhost:${PORT}/`);
    console.log(`  MCP        : POST http://localhost:${PORT}/mcp (Bearer token required)`);
    console.log(`  Eval token : POST http://localhost:${PORT}/api/eval/token`);
  });
}
module.exports = server;
