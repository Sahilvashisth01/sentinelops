import { isIP } from 'node:net';

/** Raised when an outbound target is not allowed. The message is safe to show to the user. */
export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export interface ValidatedUrl {
  url: URL;
  /** Lower-cased host without brackets or trailing dot, as written in the URL (before WHATWG normalization). */
  host: string;
  port: number;
}

const IPV4_LITERAL = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const NUMERIC_HOST = /^(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+))*$/;
const SCHEME_AUTHORITY = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/;

/**
 * Server-side request forgery protection for every outbound request made on behalf of a tenant (monitor checks,
 * recovery webhooks, notification webhooks).
 *
 * Two layers:
 *  1. `validateUrl` - syntactic checks (scheme, credentials, port allowlist, blocked host names, IP literals and
 *     obfuscated numeric forms). Used when saving configuration and before each request / redirect hop.
 *  2. `checkResolved` - invoked from the HTTP client's DNS `lookup` hook at connect time. The addresses validated
 *     there are exactly the addresses the socket connects to, which defeats DNS rebinding (no second, unvalidated
 *     lookup ever happens).
 *
 * The host checks run on the host exactly as written: Node's WHATWG URL parser silently normalizes forms such as
 * `0x7f.1` to `127.0.0.1`, so relying on it alone would hide obfuscation attempts.
 */
export class SsrfGuard {
  private readonly allowedPorts: Set<number>;
  private readonly allowedHosts: Set<string>;
  private readonly blockedHosts: Set<string>;

  constructor(allowedPorts: number[] = [80, 443], allowedHosts: string[] = [], blockedHosts: string[] = []) {
    this.allowedPorts = new Set(allowedPorts);
    this.allowedHosts = normalize(allowedHosts);
    this.blockedHosts = normalize(blockedHosts);
  }

  validateUrl(raw: string | null | undefined): ValidatedUrl {
    if (raw == null || raw.trim() === '') throw new SsrfBlockedError('URL is required');
    if (raw.length > 2048) throw new SsrfBlockedError('URL is too long');
    const value = raw.trim();
    // Characters java.net.URI rejected (and which WHATWG parsers re-interpret, e.g. "\" as "/").
    // eslint-disable-next-line no-control-regex
    if (/[\s\\<>"{}|^`\u0000-\u001f\u007f]/.test(value)) throw new SsrfBlockedError('URL is malformed');
    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
    if (!schemeMatch) throw new SsrfBlockedError('URL is malformed');
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') throw new SsrfBlockedError('Only http and https URLs are allowed');
    const m = SCHEME_AUTHORITY.exec(value);
    if (!m) throw new SsrfBlockedError('URL must contain a valid host');
    const authority = m[2]!;
    if (authority.includes('@')) throw new SsrfBlockedError('Credentials in the URL are not allowed');

    let hostPart: string;
    let portPart: string | undefined;
    if (authority.startsWith('[')) {
      const end = authority.indexOf(']');
      if (end < 0) throw new SsrfBlockedError('URL is malformed');
      hostPart = authority.substring(1, end);
      const rest = authority.substring(end + 1);
      if (rest !== '' && !rest.startsWith(':')) throw new SsrfBlockedError('URL is malformed');
      portPart = rest === '' ? undefined : rest.substring(1);
    } else {
      const colon = authority.lastIndexOf(':');
      hostPart = colon >= 0 ? authority.substring(0, colon) : authority;
      portPart = colon >= 0 ? authority.substring(colon + 1) : undefined;
    }
    let host = hostPart.toLowerCase();
    if (host === '' || host.includes('%')) throw new SsrfBlockedError('URL must contain a valid host');
    if (host.endsWith('.')) host = host.substring(0, host.length - 1);
    if (host === '') throw new SsrfBlockedError('URL must contain a valid host');

    let port: number;
    if (portPart === undefined || portPart === '') port = scheme === 'https' ? 443 : 80;
    else if (/^\d{1,5}$/.test(portPart)) port = Number(portPart);
    else throw new SsrfBlockedError('URL is malformed');

    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new SsrfBlockedError('URL is malformed');
    }

    if (!this.allowedPorts.has(port)) throw new SsrfBlockedError(`Port ${port} is not allowed`);
    if (this.allowedHosts.has(host)) return { url, host, port }; // explicit operator-approved exception
    if (this.blockedHosts.has(host)) throw new SsrfBlockedError('Host is not allowed');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.svc') ||
      host.endsWith('.cluster.local')
    ) {
      throw new SsrfBlockedError('Internal host names are not allowed');
    }
    if (!host.includes('.') && !host.includes(':')) throw new SsrfBlockedError('Single-label host names are not allowed');
    const literal = host.includes(':') ? (isIP(host) === 6 ? host : null) : IPV4_LITERAL.test(host) ? host : null;
    if (host.includes(':') && literal === null) throw new SsrfBlockedError('URL is malformed');
    if (literal !== null && !isPublicAddress(literal)) {
      throw new SsrfBlockedError('Target address is private, loopback, link-local or reserved');
    }
    if (literal === null && NUMERIC_HOST.test(host)) {
      // Obfuscated IPv4 forms such as 2130706433, 0x7f.1 or 017700000001 are rejected outright.
      throw new SsrfBlockedError('Numeric host forms are not allowed');
    }
    // Defence in depth: whatever the WHATWG parser normalized the host to must also be acceptable.
    const normalized = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(normalized) && !isPublicAddress(normalized)) {
      throw new SsrfBlockedError('Target address is private, loopback, link-local or reserved');
    }
    return { url, host, port };
  }

  /** Validation of addresses produced by DNS at connect time. Rejects if ANY resolved address is not public. */
  checkResolved(host: string | null | undefined, addresses: readonly string[]): void {
    const h = stripBrackets(host ?? '').toLowerCase().replace(/\.$/, '');
    if (this.allowedHosts.has(h)) return;
    if (addresses.length === 0) throw new SsrfBlockedError('Host did not resolve');
    for (const a of addresses) {
      if (!isPublicAddress(a)) throw new SsrfBlockedError('Host resolves to a private, loopback, link-local or reserved address');
    }
  }

  isHostExplicitlyAllowed(host: string | null | undefined): boolean {
    return host != null && this.allowedHosts.has(stripBrackets(host).toLowerCase().replace(/\.$/, ''));
  }
}

function normalize(hosts: readonly string[]): Set<string> {
  return new Set(hosts.filter((h) => h != null && h.trim() !== '').map((h) => h.trim().toLowerCase()));
}

function stripBrackets(host: string) {
  return host.startsWith('[') && host.endsWith(']') ? host.substring(1, host.length - 1) : host;
}

/** IPv4 dotted quad -> 4 bytes. */
function v4Bytes(ip: string): number[] {
  return ip.split('.').map(Number);
}

/** IPv6 text (incl. embedded IPv4 tail) -> 16 bytes. Input must satisfy `isIP(ip) === 6`. */
export function v6Bytes(ip: string): number[] {
  let text = ip.toLowerCase();
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const lastPart = text.substring(lastColon + 1);
  if (lastPart.includes('.')) {
    tail.push(...v4Bytes(lastPart));
    text = `${text.substring(0, lastColon + 1)}0:0`;
  }
  const [head, rest] = text.includes('::') ? (text.split('::') as [string, string]) : [text, undefined];
  const headGroups = head === '' ? [] : head.split(':');
  const restGroups = rest === undefined || rest === '' ? [] : rest.split(':');
  const missing = 8 - headGroups.length - restGroups.length;
  const groups = rest === undefined ? headGroups : [...headGroups, ...Array<string>(missing).fill('0'), ...restGroups];
  const bytes: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** True only for globally routable unicast addresses (same rules as the former Java implementation). */
export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isPublicV4(v4Bytes(address));
  if (kind !== 6) return false;
  const b = v6Bytes(address);
  const first = b[0]!;
  const second = b[1]!;
  if ((first & 0xfe) === 0xfc) return false; // fc00::/7 unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return false; // fe80::/10 link local
  if (first === 0xfe && (second & 0xc0) === 0xc0) return false; // fec0::/10 site local (deprecated)
  if (first === 0xff) return false; // multicast
  if (first === 0x20 && second === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // 2001:db8::/32 documentation
  if (first === 0x20 && second === 0x02) return isPublicV4([b[2]!, b[3]!, b[4]!, b[5]!]); // 2002::/16 6to4
  const zeroPrefix = b.slice(0, 10).every((x) => x === 0);
  if (zeroPrefix && b[10] === 0xff && b[11] === 0xff) return isPublicV4(b.slice(12, 16)); // ::ffff:a.b.c.d mapped
  if (zeroPrefix && b[10] === 0 && b[11] === 0) return false; // ::/96 (incl. ::, ::1, IPv4-compatible)
  if (first === 0x00 && second === 0x64 && b[2] === 0xff && b[3] === 0x9b) return isPublicV4(b.slice(12, 16)); // NAT64
  if (first === 0x01 && second === 0x00 && b[2] === 0 && b[3] === 0) return false; // 100::/64 discard
  return true;
}

function isPublicV4(b: number[]): boolean {
  const [a0, a1, a2] = b as [number, number, number, number];
  if (a0 === 0) return false; // 0.0.0.0/8
  if (a0 === 10) return false; // 10/8
  if (a0 === 100 && a1 >= 64 && a1 <= 127) return false; // 100.64/10 carrier-grade NAT
  if (a0 === 127) return false; // loopback
  if (a0 === 169 && a1 === 254) return false; // link local + cloud metadata (169.254.169.254)
  if (a0 === 172 && a1 >= 16 && a1 <= 31) return false; // 172.16/12
  if (a0 === 192 && a1 === 0 && a2 === 0) return false; // 192.0.0/24 IETF
  if (a0 === 192 && a1 === 0 && a2 === 2) return false; // TEST-NET-1
  if (a0 === 192 && a1 === 88 && a2 === 99) return false; // 6to4 relay anycast
  if (a0 === 192 && a1 === 168) return false; // 192.168/16
  if (a0 === 198 && (a1 === 18 || a1 === 19)) return false; // benchmarking
  if (a0 === 198 && a1 === 51 && a2 === 100) return false; // TEST-NET-2
  if (a0 === 203 && a1 === 0 && a2 === 113) return false; // TEST-NET-3
  if (a0 >= 224) return false; // multicast + reserved + broadcast
  return true;
}
