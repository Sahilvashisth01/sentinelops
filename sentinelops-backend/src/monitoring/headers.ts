/** Headers that would let a tenant smuggle requests or tamper with the connection. */
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'proxy-authorization', 'te', 'trailer', 'keep-alive']);
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/** Validates a user-supplied request header; throws an Error with a user-facing message. */
export function validateHeader(name: string | null | undefined, value: string | null | undefined): void {
  if (name == null || !TOKEN.test(name)) throw new Error('Invalid header name');
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) throw new Error(`Header ${name} may not be set`);
  if (value != null && (value.length > 4096 || value.includes('\r') || value.includes('\n'))) {
    throw new Error(`Invalid value for header ${name}`);
  }
}
