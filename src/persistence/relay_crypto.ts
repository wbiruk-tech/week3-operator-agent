import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual
} from 'node:crypto';

export const RELAY_STORAGE_KEY_ENV = 'SIMHOURS_STORAGE_KEY';
export const RELAY_CRYPTO_KEY_VERSION = 1 as const;

const HKDF_SALT = Buffer.from(
  'northstar-operator-agent/factory-relay/hkdf/v1',
  'utf8'
);
const ENCRYPTION_INFO = Buffer.from(
  'northstar-operator-agent/factory-relay/aes-256-gcm/v1',
  'utf8'
);
const IDENTIFIER_HMAC_INFO = Buffer.from(
  'northstar-operator-agent/factory-relay/idempotency-hmac-sha256/v1',
  'utf8'
);
const MASTER_KEY_BASE64_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

export interface EncryptedJson {
  keyVersion: typeof RELAY_CRYPTO_KEY_VERSION;
  nonce: string;
  ciphertext: string;
  authTag: string;
}

export type RelayIntegrityDomain = 'relay-message' | 'factory-idempotency';

function decodeCanonicalBase64(value: string, expectedLength?: number): Buffer {
  const decoded = Buffer.from(value, 'base64');
  if (
    decoded.toString('base64') !== value ||
    (expectedLength !== undefined && decoded.length !== expectedLength)
  ) {
    throw new Error('Encrypted Relay record is invalid.');
  }
  return decoded;
}

export class RelayCrypto {
  private readonly encryptionKey: Buffer;
  private readonly identifierHmacKey: Buffer;

  constructor(encodedMasterKey: string | undefined) {
    const encoded = encodedMasterKey?.trim();
    if (!encoded || !MASTER_KEY_BASE64_PATTERN.test(encoded)) {
      throw new Error(`${RELAY_STORAGE_KEY_ENV} must be a base64-encoded 32-byte key.`);
    }

    const masterKey = Buffer.from(encoded, 'base64');
    if (masterKey.length !== 32 || masterKey.toString('base64') !== encoded) {
      masterKey.fill(0);
      throw new Error(`${RELAY_STORAGE_KEY_ENV} must be a base64-encoded 32-byte key.`);
    }

    try {
      this.encryptionKey = Buffer.from(
        hkdfSync('sha256', masterKey, HKDF_SALT, ENCRYPTION_INFO, 32)
      );
      this.identifierHmacKey = Buffer.from(
        hkdfSync('sha256', masterKey, HKDF_SALT, IDENTIFIER_HMAC_INFO, 32)
      );
    } finally {
      masterKey.fill(0);
    }
  }

  encryptJson(value: unknown, authenticatedContext: string): EncryptedJson {
    if (!authenticatedContext) throw new Error('Relay encryption context is required.');

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      throw new Error('Relay data could not be encoded.');
    }
    if (typeof serialized !== 'string') {
      throw new Error('Relay data could not be encoded.');
    }

    const plaintext = Buffer.from(serialized, 'utf8');
    try {
      return this.encryptBuffer(plaintext, authenticatedContext);
    } finally {
      plaintext.fill(0);
    }
  }

  encryptBytes(value: Uint8Array, authenticatedContext: string): EncryptedJson {
    if (!authenticatedContext) throw new Error('Relay encryption context is required.');
    const plaintext = Buffer.from(value);
    try {
      return this.encryptBuffer(plaintext, authenticatedContext);
    } finally {
      plaintext.fill(0);
    }
  }

  private encryptBuffer(plaintext: Buffer, authenticatedContext: string): EncryptedJson {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(authenticatedContext, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      keyVersion: RELAY_CRYPTO_KEY_VERSION,
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64')
    };
  }

  decryptJson(value: EncryptedJson, authenticatedContext: string): unknown {
    const plaintext = this.decryptBuffer(value, authenticatedContext);
    try {
      return JSON.parse(plaintext.toString('utf8')) as unknown;
    } catch {
      throw new Error('Relay data failed authentication or decoding.');
    } finally {
      plaintext.fill(0);
    }
  }

  decryptBytes(value: EncryptedJson, authenticatedContext: string): Buffer {
    return this.decryptBuffer(value, authenticatedContext);
  }

  private decryptBuffer(value: EncryptedJson, authenticatedContext: string): Buffer {
    if (value.keyVersion !== RELAY_CRYPTO_KEY_VERSION || !authenticatedContext) {
      throw new Error('Relay data failed authentication or decoding.');
    }

    try {
      const nonce = decodeCanonicalBase64(value.nonce, 12);
      const ciphertext = decodeCanonicalBase64(value.ciphertext);
      const authTag = decodeCanonicalBase64(value.authTag, 16);
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, nonce);
      decipher.setAAD(Buffer.from(authenticatedContext, 'utf8'));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('Relay data failed authentication or decoding.');
    }
  }

  identifierHmac(namespace: string, identifier: string): string {
    if (!namespace || !identifier) {
      throw new Error('Relay idempotency namespace and identifier are required.');
    }
    return createHmac('sha256', this.identifierHmacKey)
      .update(`v1\0${namespace}\0${identifier}`, 'utf8')
      .digest('hex');
  }

  verifyIdentifierHmac(namespace: string, identifier: string, expected: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(expected)) return false;
    const expectedBytes = Buffer.from(expected, 'hex');
    const actualBytes = Buffer.from(this.identifierHmac(namespace, identifier), 'hex');
    return timingSafeEqual(actualBytes, expectedBytes);
  }

  metadataHmac(domain: RelayIntegrityDomain, fields: readonly unknown[]): string {
    const serialized = JSON.stringify(fields);
    if (typeof serialized !== 'string') {
      throw new Error('Relay metadata could not be authenticated.');
    }
    return createHmac('sha256', this.identifierHmacKey)
      .update(`metadata:v1\0${domain}\0`, 'utf8')
      .update(serialized, 'utf8')
      .digest('hex');
  }

  verifyMetadataHmac(
    domain: RelayIntegrityDomain,
    fields: readonly unknown[],
    expected: string
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(expected)) return false;
    const expectedBytes = Buffer.from(expected, 'hex');
    const actualBytes = Buffer.from(this.metadataHmac(domain, fields), 'hex');
    return timingSafeEqual(actualBytes, expectedBytes);
  }

  destroy(): void {
    this.encryptionKey.fill(0);
    this.identifierHmacKey.fill(0);
  }
}
