// electron/crypto.ts ile bayt düzeyinde uyumlu şifreleme (scrypt + AES-256-GCM),
// Node yerine WebCrypto ve saf JS scrypt kullanır. Parametreleri değiştirmek
// masaüstü ile kasa dosyası uyumluluğunu bozar.
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { EncryptedPayload } from '../../electron/vaultCore';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, dkLen: 32 };
const TAG_BYTES = 16;

export { bytesToHex, hexToBytes };

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function generateSalt(): Uint8Array {
  return randomBytes(16);
}

export function generateDataKey(): Uint8Array {
  return randomBytes(32);
}

export async function deriveKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  if (!password) {
    throw new Error('Parola boş olamaz.');
  }
  return scryptAsync(new TextEncoder().encode(password), salt, SCRYPT_PARAMS);
}

async function importAesKey(key: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key as BufferSource, 'AES-GCM', false, [usage]);
}

export async function encryptWithKey(
  plaintext: string,
  key: Uint8Array,
): Promise<EncryptedPayload> {
  const iv = randomBytes(12);
  const aesKey = await importAesKey(key, 'encrypt');
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, tagLength: TAG_BYTES * 8 },
      aesKey,
      new TextEncoder().encode(plaintext) as BufferSource,
    ),
  );
  // WebCrypto çıktısı: şifreli metin || doğrulama etiketi
  const split = sealed.length - TAG_BYTES;
  return {
    iv: bytesToHex(iv),
    tag: bytesToHex(sealed.subarray(split)),
    ciphertext: bytesToHex(sealed.subarray(0, split)),
  };
}

export async function encryptBytesWithKey(
  bytes: Uint8Array,
  key: Uint8Array,
): Promise<EncryptedPayload> {
  const iv = randomBytes(12);
  const aesKey = await importAesKey(key, 'encrypt');
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, tagLength: TAG_BYTES * 8 },
      aesKey,
      bytes as BufferSource,
    ),
  );
  const split = sealed.length - TAG_BYTES;
  return {
    iv: bytesToHex(iv),
    tag: bytesToHex(sealed.subarray(split)),
    ciphertext: bytesToHex(sealed.subarray(0, split)),
  };
}

export async function decryptBytesWithKey(
  payload: EncryptedPayload,
  key: Uint8Array,
): Promise<Uint8Array> {
  const iv = hexToBytes(payload.iv);
  const tag = hexToBytes(payload.tag);
  const ciphertext = hexToBytes(payload.ciphertext);
  const sealed = new Uint8Array(ciphertext.length + tag.length);
  sealed.set(ciphertext, 0);
  sealed.set(tag, ciphertext.length);
  const aesKey = await importAesKey(key, 'decrypt');
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, tagLength: TAG_BYTES * 8 },
      aesKey,
      sealed as BufferSource,
    ),
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)));
}

export async function decryptWithKey(
  payload: EncryptedPayload,
  key: Uint8Array,
): Promise<string> {
  const iv = hexToBytes(payload.iv);
  const tag = hexToBytes(payload.tag);
  const ciphertext = hexToBytes(payload.ciphertext);
  const sealed = new Uint8Array(ciphertext.length + tag.length);
  sealed.set(ciphertext, 0);
  sealed.set(tag, ciphertext.length);

  const aesKey = await importAesKey(key, 'decrypt');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, tagLength: TAG_BYTES * 8 },
    aesKey,
    sealed as BufferSource,
  );
  return new TextDecoder().decode(plain);
}
