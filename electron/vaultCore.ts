// Masaüstü (Electron) ve mobil (Capacitor) depolama katmanlarının paylaştığı,
// platformdan bağımsız saf mantık. Buraya Node veya tarayıcıya özgü API eklemeyin.
import { sanitizePlainText, validatePlainText } from './textGuard';

export interface EncryptedPayload {
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface JournalEntry {
  id: string;
  date: string; // YYYY-MM-DD (local date)
  title: string;
  body: string;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

export const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const VAULT_BUNDLE_FORMAT = 'gunluk-vault';
export const VAULT_BUNDLE_VERSION = 1;

/** Cihazlar arasında elle taşınan, tamamı şifreli kasa dosyası. */
export interface VaultBundle {
  format: typeof VAULT_BUNDLE_FORMAT;
  version: number;
  exportedAt: string;
  salt: string;
  wrappedKey: EncryptedPayload;
  vault: EncryptedPayload;
}

export interface ImportResult {
  added: number;
  updated: number;
  unchanged: number;
}

export function getLocalDateKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeEntryInput(input: { title: string; body: string }): {
  title: string;
  body: string;
} {
  const title = sanitizePlainText(input.title).trim();
  const body = sanitizePlainText(input.body).trim();

  if (!title) {
    throw new Error('Başlık boş bırakılamaz.');
  }
  if (!body) {
    throw new Error('Günlük gövdesi boş bırakılamaz.');
  }

  const titleCheck = validatePlainText(title);
  if (!titleCheck.valid) {
    throw new Error(titleCheck.reason);
  }
  const bodyCheck = validatePlainText(body);
  if (!bodyCheck.valid) {
    throw new Error(bodyCheck.reason);
  }

  return { title, body };
}

export function sortEntries(entries: JournalEntry[]): JournalEntry[] {
  return entries.sort((a, b) => {
    if (a.date !== b.date) {
      return b.date.localeCompare(a.date);
    }
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export function formatEntriesAsPlainText(entries: JournalEntry[]): string {
  if (entries.length === 0) {
    return 'Günlük henüz boş.';
  }
  return entries
    .map((entry) => {
      const created = new Date(entry.createdAt).toLocaleString('tr-TR');
      return [
        `========================================`,
        `Tarih: ${entry.date} (Yazılma: ${created})`,
        `Başlık: ${entry.title}`,
        `----------------------------------------`,
        entry.body,
        ``,
      ].join('\n');
    })
    .join('\n');
}

function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.iv === 'string' && typeof v.tag === 'string' && typeof v.ciphertext === 'string'
  );
}

export function buildVaultBundle(
  salt: string,
  wrappedKey: EncryptedPayload,
  vault: EncryptedPayload,
): VaultBundle {
  return {
    format: VAULT_BUNDLE_FORMAT,
    version: VAULT_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    salt,
    wrappedKey,
    vault,
  };
}

export function parseVaultBundle(raw: string): VaultBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Seçilen dosya geçerli bir Günlük kasa dosyası değil.');
  }
  const b = parsed as Partial<VaultBundle> | null;
  if (
    !b ||
    typeof b !== 'object' ||
    b.format !== VAULT_BUNDLE_FORMAT ||
    typeof b.salt !== 'string' ||
    !isEncryptedPayload(b.wrappedKey) ||
    !isEncryptedPayload(b.vault)
  ) {
    throw new Error('Seçilen dosya geçerli bir Günlük kasa dosyası değil.');
  }
  if (typeof b.version !== 'number' || b.version > VAULT_BUNDLE_VERSION) {
    throw new Error('Bu kasa dosyası uygulamanın daha yeni bir sürümüyle oluşturulmuş.');
  }
  return b as VaultBundle;
}

function isValidEntry(value: unknown): value is JournalEntry {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    typeof e.date === 'string' &&
    DATE_KEY_REGEX.test(e.date) &&
    typeof e.title === 'string' &&
    typeof e.body === 'string' &&
    typeof e.createdAt === 'string' &&
    typeof e.updatedAt === 'string'
  );
}

/** Şifresi çözülmüş kasa içeriğinden geçerli kayıtları çıkarır. */
export function parseVaultEntries(decryptedJson: string): JournalEntry[] {
  const parsed = JSON.parse(decryptedJson) as { entries?: unknown };
  if (!Array.isArray(parsed.entries)) {
    return [];
  }
  return parsed.entries.filter(isValidEntry).map((e) => ({
    id: e.id,
    date: e.date,
    title: e.title,
    body: e.body,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  }));
}

/**
 * İçe aktarılan kayıtları mevcut kayıtlarla birleştirir. Hiçbir kayıt silinmez;
 * aynı kimlikli kayıtlarda son düzenlenen sürüm korunur.
 */
export function mergeEntries(
  current: JournalEntry[],
  incoming: JournalEntry[],
): { entries: JournalEntry[]; result: ImportResult } {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  const result: ImportResult = { added: 0, updated: 0, unchanged: 0 };

  for (const entry of incoming) {
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, entry);
      result.added += 1;
    } else if (entry.updatedAt > existing.updatedAt) {
      byId.set(entry.id, entry);
      result.updated += 1;
    } else {
      result.unchanged += 1;
    }
  }

  return { entries: [...byId.values()], result };
}
