import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * AES-256-GCM envelope for secrets stored in the database (monitor credentials, webhook URLs/secrets,
 * notification channel configuration). Format: base64(0x01 | iv(12) | ciphertext | tag(16)) - byte-for-byte
 * the same as the former Java CryptoService, so values written by either edition decrypt in the other.
 */
export class CryptoService {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    const raw = Buffer.from(base64Key, 'base64');
    if (raw.length !== 32) throw new Error('ENCRYPTION_KEY must be a base64 encoded 32 byte key');
    this.key = raw;
  }

  encrypt(plaintext: string): string;
  encrypt(plaintext: string | null | undefined): string | null;
  encrypt(plaintext: string | null | undefined): string | null {
    if (plaintext == null) return null;
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_LEN });
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, ct, cipher.getAuthTag()]).toString('base64');
  }

  decrypt(encoded: string): string;
  decrypt(encoded: string | null | undefined): string | null;
  decrypt(encoded: string | null | undefined): string | null {
    if (encoded == null) return null;
    const all = Buffer.from(encoded, 'base64');
    if (all.length < 1 + IV_LEN + TAG_LEN || all[0] !== VERSION) throw new Error('Unsupported ciphertext');
    const iv = all.subarray(1, 1 + IV_LEN);
    const tag = all.subarray(all.length - TAG_LEN);
    const ct = all.subarray(1 + IV_LEN, all.length - TAG_LEN);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_LEN });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Decryption failed');
    }
  }
}
