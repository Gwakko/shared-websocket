// Test server: static files (repo root) + WebSocket echo on the same port.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer } from 'ws';

const root = new URL('..', import.meta.url).pathname;
const port = Number(process.env.E2E_PORT ?? 4173);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.map': 'application/json' };
let opened = 0;
let live = 0;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/stats') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ opened, live }));
  }
  if (url.pathname === '/reset') {
    opened = 0;
    return res.end('ok');
  }
  const file = normalize(join(root, url.pathname === '/' ? 'e2e/page.html' : url.pathname));
  if (!file.startsWith(root)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.setHeader('content-type', types[extname(file)] ?? 'application/octet-stream');
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  opened++;
  live++;
  ws.on('close', () => live--);
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    ws.send(JSON.stringify({ event: 'echo', data: msg.data }));
  });
});

server.listen(port, () => console.log(`e2e server on ${port}`));
