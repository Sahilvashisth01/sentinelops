// Minimal SMTP sink for local end-to-end tests: accepts every message (no auth, no TLS) and exposes what it
// received over HTTP. Not for production. Usage: SMTP_PORT=18025 HTTP_PORT=18026 node smtp-sink.mjs
import net from 'node:net';
import http from 'node:http';

const SMTP_PORT = Number(process.env.SMTP_PORT ?? 1025);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 1080);
const messages = [];

net
  .createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let mail = { from: '', to: [], data: '' };
    const reply = (line) => socket.write(`${line}\r\n`);
    reply('220 smtp-sink ready');
    socket.on('data', (chunk) => {
      buf += chunk;
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mail.data = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
          buf = buf.slice(end + 5);
          inData = false;
          const subject = /^Subject: (.*)$/im.exec(mail.data)?.[1] ?? '';
          messages.push({ ...mail, subject, receivedAt: new Date().toISOString() });
          mail = { from: '', to: [], data: '' };
          reply('250 OK: queued');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') { socket.write('250-smtp-sink\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n'); }
        else if (cmd === 'HELO') reply('250 smtp-sink');
        else if (cmd === 'MAIL') { mail.from = line.slice(10).trim(); reply('250 OK'); }
        else if (cmd === 'RCPT') { mail.to.push(line.slice(8).trim()); reply('250 OK'); }
        else if (cmd === 'DATA') { inData = true; reply('354 End data with <CR><LF>.<CR><LF>'); }
        else if (cmd === 'RSET') { mail = { from: '', to: [], data: '' }; reply('250 OK'); }
        else if (cmd === 'NOOP') reply('250 OK');
        else if (cmd === 'QUIT') { reply('221 Bye'); socket.end(); return; }
        else reply('502 Command not implemented');
      }
    });
    socket.on('error', () => {});
  })
  .listen(SMTP_PORT, () => console.log(`smtp-sink SMTP on ${SMTP_PORT}`));

http
  .createServer((req, res) => {
    if (req.url === '/messages' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(messages.map(({ data, ...m }) => ({ ...m, body: data }))));
    }
    if (req.url === '/messages' && req.method === 'DELETE') {
      messages.length = 0;
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  })
  .listen(HTTP_PORT, () => console.log(`smtp-sink HTTP on ${HTTP_PORT}`));
