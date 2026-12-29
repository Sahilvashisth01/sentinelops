import { describe, expect, it } from 'vitest';
import { CryptoService } from '../../src/common/crypto.js';
import { randomToken, safeEqual, sha256Hex } from '../../src/common/hashing.js';

const DEV_KEY = 'ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=';
const zeroKey = (first = 0) => {
  const b = Buffer.alloc(32);
  b[0] = first;
  return b.toString('base64');
};

describe('CryptoService (AES-256-GCM)', () => {
  it('round-trips with a random IV and detects tampering', () => {
    const c = new CryptoService(zeroKey());
    const a = c.encrypt('super-secret-token');
    const b = c.encrypt('super-secret-token');
    expect(a).not.toBe(b);
    expect(a).not.toContain('super-secret-token');
    expect(c.decrypt(a)).toBe('super-secret-token');

    const raw = Buffer.from(a, 'base64');
    raw[raw.length - 1]! ^= 1;
    expect(() => c.decrypt(raw.toString('base64'))).toThrow('Decryption failed');
  });

  it('rejects the wrong key, short keys and unknown versions', () => {
    const ct = new CryptoService(zeroKey()).encrypt('x');
    expect(() => new CryptoService(zeroKey(1)).decrypt(ct)).toThrow();
    expect(() => new CryptoService(Buffer.alloc(16).toString('base64'))).toThrow(/32 byte/);
    const raw = Buffer.from(ct, 'base64');
    raw[0] = 2;
    expect(() => new CryptoService(zeroKey()).decrypt(raw.toString('base64'))).toThrow('Unsupported ciphertext');
  });

  it('passes nulls through', () => {
    const c = new CryptoService(DEV_KEY);
    expect(c.encrypt(null)).toBeNull();
    expect(c.decrypt(undefined)).toBeNull();
  });

  it('decrypts ciphertext produced by the former Java edition (format compatibility)', () => {
    // Produced by javax.crypto AES/GCM/NoPadding with the dev key: base64(0x01 | iv | ct+tag)
    const fromJava = 'AW5PrBWSxCSQ3b9YHxo+6FfVefl6ZS9p7Nack7wrtGyK3cewLMXo/n0b8M3Tee2+b4ihcml02vE4axY=';
    expect(new CryptoService(DEV_KEY).decrypt(fromJava)).toBe('java-secret: Bearer abc123 ✓');
  });
});

describe('hashing helpers', () => {
  it('computes lowercase hex SHA-256', () => {
    expect(sha256Hex('sentinelops')).toBe('e48c3b23ff0f95bac972c2dd45efd9673657cc4d60902c35b9519084aecce3bf');
  });

  it('creates URL-safe random tokens of the requested entropy', () => {
    const t = randomToken(32);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(t);
  });

  it('compares secrets in constant time', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
