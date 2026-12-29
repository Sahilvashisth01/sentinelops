import { describe, expect, it } from 'vitest';
import { isPublicAddress, SsrfBlockedError, SsrfGuard } from '../../src/security/ssrf.js';

/** Port of the Java SsrfGuardTest: syntactic URL validation and validation of resolved addresses. */
const guard = new SsrfGuard([80, 443, 8080, 8443], [], ['metadata.google.internal', 'metadata', 'postgres', 'redis', 'backend']);

const BLOCKED = [
  // loopback / localhost
  'http://localhost/', 'http://LOCALHOST./', 'http://api.localhost/', 'http://127.0.0.1/', 'http://127.1.2.3/',
  // private IPv4 ranges
  'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.10/', 'http://100.64.0.1/', 'http://0.0.0.0/',
  // link local and cloud metadata
  'http://169.254.169.254/latest/meta-data/', 'http://169.254.0.1/', 'http://metadata.google.internal/computeMetadata/v1/',
  'http://metadata/', 'http://instance.internal/',
  // IPv6 loopback / ULA / link-local / mapped / 6to4 / NAT64 embedding a private v4
  'http://[::1]/', 'http://[::]/', 'http://[fd00::1]/', 'http://[fc00::abcd]/', 'http://[fe80::1]/',
  'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[2002:7f00:1::]/', 'http://[64:ff9b::a00:1]/',
  // obfuscated IPv4 forms
  'http://2130706433/', 'http://0x7f000001/', 'http://0x7f.1/', 'http://017700000001/', 'http://127.1/',
  // infrastructure names and internal suffixes
  'http://postgres:80/', 'http://redis/', 'http://backend/', 'http://intranet/', 'http://svc.cluster.local/', 'http://x.svc/', 'http://printer.local/',
  // schemes
  'file:///etc/passwd', 'ftp://example.com/', 'gopher://example.com/', 'jar:file:///x!/', 'javascript:alert(1)', 'dict://example.com:11211/', 'ldap://example.com/',
  // credentials in URL and disallowed ports
  'http://user:pass@example.com/', 'http://example.com:22/', 'http://example.com:6379/', 'http://example.com:5432/',
  // malformed
  'http:///nohost', 'not a url', '',
  // Node/WHATWG-specific normalisation tricks (beyond the Java list)
  'http://127.0.0.1%2f@example.com/', 'http://example.com\\@127.0.0.1/', 'http://①②⑦.0.0.1/', 'http://[::ffff:7f00:1]/', 'http://0177.0.0.1/',
];
const ALLOWED = ['https://example.com/health', 'http://api.example.com:8080/status?x=1', 'https://8.8.8.8/', 'https://[2606:4700:4700::1111]/', 'HTTPS://Example.COM/path', 'https://example.com:8443/'];

describe('SsrfGuard', () => {
  it.each(BLOCKED)('blocks %s', (url) => {
    expect(() => guard.validateUrl(url)).toThrow(SsrfBlockedError);
  });

  it.each(ALLOWED)('allows %s', (url) => {
    expect(() => guard.validateUrl(url)).not.toThrow();
  });

  it('rejects when any resolved address is private (round-robin rebinding)', () => {
    expect(() => guard.checkResolved('evil.example.com', ['93.184.216.34', '10.1.2.3'])).toThrow(SsrfBlockedError);
  });

  it('rejects rebinding to loopback, metadata and mapped private addresses, and empty answers', () => {
    expect(() => guard.checkResolved('rebind.example.com', ['127.0.0.1'])).toThrow(SsrfBlockedError);
    expect(() => guard.checkResolved('rebind.example.com', ['169.254.169.254'])).toThrow(SsrfBlockedError);
    expect(() => guard.checkResolved('rebind.example.com', ['::ffff:10.0.0.5'])).toThrow(SsrfBlockedError);
    expect(() => guard.checkResolved('empty.example.com', [])).toThrow(SsrfBlockedError);
  });

  it('accepts public resolved addresses', () => {
    expect(() => guard.checkResolved('example.com', ['93.184.216.34', '2606:2800:220:1::1'])).not.toThrow();
  });

  it('applies the operator allowlist exactly and still enforces scheme and port', () => {
    const withAllow = new SsrfGuard([80, 443, 9090], ['demo-api'], []);
    expect(() => withAllow.validateUrl('http://demo-api:9090/health')).not.toThrow();
    expect(() => withAllow.validateUrl('http://demo-api:22/')).toThrow(SsrfBlockedError);
    expect(() => withAllow.validateUrl('file://demo-api/x')).toThrow(SsrfBlockedError);
    expect(() => withAllow.validateUrl('http://other-api:9090/')).toThrow(SsrfBlockedError);
  });

  it('classifies public addresses', () => {
    expect(isPublicAddress('1.1.1.1')).toBe(true);
    expect(isPublicAddress('172.32.0.1')).toBe(true);
    expect(isPublicAddress('172.15.255.255')).toBe(true);
    expect(isPublicAddress('192.0.2.1')).toBe(false); // TEST-NET-1
    expect(isPublicAddress('224.0.0.1')).toBe(false); // multicast
    expect(isPublicAddress('255.255.255.255')).toBe(false);
    expect(isPublicAddress('2001:db8::1')).toBe(false); // documentation
  });
});
