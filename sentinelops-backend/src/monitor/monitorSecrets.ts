import type { CryptoService } from '../common/crypto.js';

interface SecretHolder {
  requestHeadersEnc: string | null;
  authConfigEnc: string | null;
  authType: string;
}

/**
 * Encrypts / decrypts monitor request headers and credentials (AES-GCM JSON maps, format-compatible with the
 * former Java implementation). Plain values never leave this class except to the HTTP client.
 */
export class MonitorSecrets {
  constructor(private readonly crypto: CryptoService) {}

  headers(m: SecretHolder): Record<string, string> {
    return this.decryptMap(m.requestHeadersEnc);
  }

  auth(m: SecretHolder): Record<string, string> {
    return this.decryptMap(m.authConfigEnc);
  }

  encryptMap(map: Record<string, string> | null | undefined): string | null {
    if (!map || Object.keys(map).length === 0) return null;
    return this.crypto.encrypt(JSON.stringify(map));
  }

  decryptMap(enc: string | null | undefined): Record<string, string> {
    if (enc == null) return {};
    try {
      const parsed: unknown = JSON.parse(this.crypto.decrypt(enc));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a map');
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
      return out;
    } catch (e) {
      throw new Error('Could not decrypt secret map', { cause: e });
    }
  }

  /** All headers to send for a check: custom headers plus the auth header derived from the auth config. */
  effectiveHeaders(m: SecretHolder): Record<string, string> {
    const out = { ...this.headers(m) };
    const auth = this.auth(m);
    switch (m.authType) {
      case 'BEARER':
        if (auth.token != null) out.Authorization = `Bearer ${auth.token}`;
        break;
      case 'BASIC':
        if (auth.username != null) {
          out.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password ?? ''}`, 'utf8').toString('base64')}`;
        }
        break;
      case 'API_KEY':
        if (auth.headerName != null && auth.apiKey != null) out[auth.headerName] = auth.apiKey;
        break;
      default:
        break;
    }
    return out;
  }

  /** Non-secret description of configured credentials, e.g. "Basic auth as deploy-bot". */
  authHint(m: SecretHolder): string | null {
    const auth = this.auth(m);
    switch (m.authType) {
      case 'NONE':
        return null;
      case 'BEARER':
        return auth.token != null ? 'Bearer token configured' : 'Bearer token missing';
      case 'BASIC':
        return auth.username != null ? `Basic auth as ${auth.username}` : 'Credentials missing';
      case 'API_KEY':
        return auth.headerName != null ? `API key in header ${auth.headerName}` : 'API key missing';
      case 'CUSTOM_HEADERS':
        return 'Custom headers';
      default:
        return null;
    }
  }
}
