/**
 * STOMP 1.0 / 1.1 / 1.2 frame codec (https://stomp.github.io/stomp-specification-1.2.html).
 *
 * A WebSocket message may carry several frames and/or heart-beat EOLs. Bodies are framed by `content-length` when
 * present, otherwise by the terminating NUL. Header values are escaped (\\ \n \c \r) except in CONNECT / CONNECTED
 * frames, as the specification requires.
 */
export interface StompFrame {
  command: string;
  headers: Record<string, string>;
  body: string;
}

export class StompProtocolError extends Error {}

const NUL = '\0';

function unescape(v: string): string {
  return v.replace(/\\(.)/g, (_m, c: string) => {
    switch (c) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 'c':
        return ':';
      case '\\':
        return '\\';
      default:
        throw new StompProtocolError(`Invalid header escape \\${c}`);
    }
  });
}

function escape(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/:/g, '\\c');
}

const RAW_HEADER_COMMANDS = new Set(['CONNECT', 'CONNECTED', 'STOMP']);

/**
 * Parses every complete frame in `data`. Leading EOLs are heart-beats. A trailing partial frame is a protocol error:
 * a STOMP-over-WebSocket client always sends whole frames per message.
 */
export function parseFrames(data: string): { frames: StompFrame[]; heartbeats: number } {
  const frames: StompFrame[] = [];
  let heartbeats = 0;
  let i = 0;
  while (i < data.length) {
    // heart-beats / EOLs between frames
    if (data[i] === '\n') {
      heartbeats++;
      i++;
      continue;
    }
    if (data[i] === '\r' && data[i + 1] === '\n') {
      heartbeats++;
      i += 2;
      continue;
    }
    const headerEnd = findHeaderEnd(data, i);
    if (headerEnd < 0) throw new StompProtocolError('Incomplete frame');
    const lines = data.substring(i, headerEnd.valueOf()).split(/\r?\n/);
    const command = lines.shift()!;
    if (!/^[A-Z]+$/.test(command)) throw new StompProtocolError('Invalid command');
    const headers: Record<string, string> = {};
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) throw new StompProtocolError('Invalid header line');
      const rawName = line.substring(0, idx);
      const rawValue = line.substring(idx + 1);
      const name = RAW_HEADER_COMMANDS.has(command) ? rawName : unescape(rawName);
      // Repeated headers: only the first occurrence counts (spec 1.2 "Repeated Header Entries").
      if (!(name in headers)) headers[name] = RAW_HEADER_COMMANDS.has(command) ? rawValue : unescape(rawValue);
    }
    let bodyStart = data[headerEnd] === '\r' ? headerEnd + 4 : headerEnd + 2;
    if (data.startsWith('\n\n', headerEnd)) bodyStart = headerEnd + 2;
    let body: string;
    let next: number;
    const lengthHeader = headers['content-length'];
    if (lengthHeader !== undefined) {
      const len = Number(lengthHeader);
      if (!Number.isInteger(len) || len < 0) throw new StompProtocolError('Invalid content-length');
      // content-length counts octets; slice by UTF-8 bytes.
      const rest = Buffer.from(data.substring(bodyStart), 'utf8');
      if (rest.length < len + 1 || rest[len] !== 0) throw new StompProtocolError('Frame body does not match content-length');
      body = rest.subarray(0, len).toString('utf8');
      next = bodyStart + body.length + 1;
    } else {
      const end = data.indexOf(NUL, bodyStart);
      if (end < 0) throw new StompProtocolError('Missing frame terminator');
      body = data.substring(bodyStart, end);
      next = end + 1;
    }
    frames.push({ command, headers, body });
    i = next;
  }
  return { frames, heartbeats };
}

function findHeaderEnd(data: string, from: number): number {
  const lf = data.indexOf('\n\n', from);
  const crlf = data.indexOf('\r\n\r\n', from);
  if (lf < 0) return crlf;
  if (crlf < 0) return lf;
  return Math.min(lf, crlf);
}

/** Serializes one frame (always with content-length for frames carrying a body). */
export function serializeFrame(command: string, headers: Record<string, string | number>, body = ''): string {
  const raw = RAW_HEADER_COMMANDS.has(command);
  let out = `${command}\n`;
  const all: Record<string, string | number> = { ...headers };
  if (body !== '' || command === 'MESSAGE' || command === 'ERROR') all['content-length'] = Buffer.byteLength(body, 'utf8');
  for (const [k, v] of Object.entries(all)) out += `${raw ? k : escape(k)}:${raw ? String(v) : escape(String(v))}\n`;
  return `${out}\n${body}${NUL}`;
}

/** Heart-beat negotiation: returns [serverSendsEveryMs, serverExpectsEveryMs] (0 = disabled). */
export function negotiateHeartbeat(clientHeader: string | undefined, serverSendMs: number, serverReceiveMs: number): [number, number] {
  const [cx, cy] = (clientHeader ?? '0,0').split(',').map((v) => Number.parseInt(v.trim(), 10) || 0);
  const send = serverSendMs === 0 || !cy ? 0 : Math.max(serverSendMs, cy);
  const receive = serverReceiveMs === 0 || !cx ? 0 : Math.max(serverReceiveMs, cx);
  return [send, receive];
}
