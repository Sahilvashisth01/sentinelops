// Minimal fast HTTP target for benchmarks: GET /health -> 200 {"status":"ok"}; POST anything -> 204 and counts.
// GET /down -> 503. GET /stats -> {"posts":n}. No dependencies.
import http from 'node:http';
let posts = 0;
http
  .createServer((req, res) => {
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        posts++;
        res.writeHead(204).end();
      });
      return;
    }
    if (req.url === '/down') return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"status":"down"}');
    if (req.url === '/stats') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ posts }));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
  })
  .listen(Number(process.env.PORT ?? 19090), '127.0.0.1');
