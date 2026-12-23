// Masaüstü (Electron) ve mobil (Capacitor) depolama katmanlarının paylaştığı,
// platformdan bağımsız saf mantık. Buraya Node veya tarayıcıya özgü API eklemeyin.
import { sanitizePlainText, validatePlainText } from './textGuard';
import { formatDuration, isValidVoiceMeta } from './voiceCore';
import type { VoiceAttachmentMeta } from './voiceCore';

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
  /** Senkronizasyon için artan sürüm sayacı (eski kayıtlarda yoktur). */
  revision?: number;
  /** Son düzenlemeyi yapan cihaz (eski kayıtlarda yoktur). */
  deviceId?: string;
  /** Notla birlikte saklanan şifreli sesli not üst verisi. */
  voiceNote?: VoiceAttachmentMeta;
}

export interface EntryTombstone {
  id: string;
  deletedAt: string;
  deviceId: string;
  revision: number;
}

export interface SyncConflictRecord {
  id: string;
  entryId: string;
  detectedAt: string;
  localEntry: JournalEntry;
  remoteEntry: JournalEntry;
  resolved: boolean;
}

export const VAULT_SCHEMA_VERSION = 2;

export interface VaultState {
  schemaVersion: number;
  entries: JournalEntry[];
  tombstones: EntryTombstone[];
  conflicts: SyncConflictRecord[];
}

export const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const VAULT_BUNDLE_FORMAT = 'gunluk-vault';
export const VAULT_BUNDLE_VERSION = 2;

/** Cihazlar arasında elle taşınan, tamamı şifreli kasa dosyası. */
export interface VaultBundle {
  format: typeof VAULT_BUNDLE_FORMAT;
  version: number;
  exportedAt: string;
  salt: string;
  wrappedKey: EncryptedPayload;
  vault: EncryptedPayload;
  /** v2: sesli notların kasa anahtarıyla şifreli ses verileri (kayıt kimliği → şifreli yük). */
  voiceBlobs?: Record<string, EncryptedPayload>;
}

export interface ImportResult {
  added: number;
  updated: number;
  unchanged: number;
  /** Kayıpsız birleştirmede aynı kimlik + farklı içerik nedeniyle iki kopyası da saklanan not sayısı. */
  conflictsKeptBoth?: number;
  /** Ses içeren içe aktarmalarda: ses verisi alınan / atlanan not sayısı. */
  voiceImported?: number;
  voiceSkipped?: number;
}

/** Düz metin veya parola sızdırmayan, yalnızca sayısal kasa birleştirme önizlemesi. */
export interface ImportPreviewResult {
  totalIncoming: number;
  toAdd: number;
  toDeduplicate: number;
  conflictsToKeepBoth: number;
  voiceBlobsIncoming: number;
}

export function getLocalDateKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeEntryInput(
  input: { title: string; body: string },
  options: { allowEmptyBody?: boolean } = {},
): {
  title: string;
  body: string;
} {
  const title = sanitizePlainText(input.title).trim();
  const body = sanitizePlainText(input.body).trim();

  if (!title) {
    throw new Error('Başlık boş bırakılamaz.');
  }
  if (!body && !options.allowEmptyBody) {
    throw new Error('Günlük gövdesi boş bırakılamaz.');
  }

  const titleCheck = validatePlainText(title);
  if (!titleCheck.valid) {
    throw new Error(titleCheck.reason);
  }
  const bodyCheck = body ? validatePlainText(body) : { valid: true as const, reason: undefined };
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
        ...(entry.voiceNote
          ? [`[Ses kaydı: ${formatDuration(entry.voiceNote.durationMs)} — şifreli ses dosyası kasada saklıdır]`]
          : []),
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
  voiceBlobs?: Record<string, EncryptedPayload>,
): VaultBundle {
  const hasVoice = voiceBlobs !== undefined && Object.keys(voiceBlobs).length > 0;
  return {
    format: VAULT_BUNDLE_FORMAT,
    // Ses içermeyen dışa aktarımlar eski uygulamalarla uyumlu kalsın diye v1 yazılır.
    version: hasVoice ? VAULT_BUNDLE_VERSION : 1,
    exportedAt: new Date().toISOString(),
    salt,
    wrappedKey,
    vault,
    ...(hasVoice ? { voiceBlobs } : {}),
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
  if (b.voiceBlobs !== undefined) {
    const blobs = b.voiceBlobs as unknown;
    if (
      !blobs ||
      typeof blobs !== 'object' ||
      !Object.values(blobs as Record<string, unknown>).every(isEncryptedPayload)
    ) {
      throw new Error('Seçilen dosya geçerli bir Günlük kasa dosyası değil.');
    }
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

function cleanEntry(e: JournalEntry): JournalEntry {
  return {
    id: e.id,
    date: e.date,
    title: e.title,
    body: e.body,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    ...(typeof e.revision === 'number' ? { revision: e.revision } : {}),
    ...(typeof e.deviceId === 'string' ? { deviceId: e.deviceId } : {}),
    ...(isValidVoiceMeta(e.voiceNote) ? { voiceNote: e.voiceNote } : {}),
  };
}

function isValidTombstone(value: unknown): value is EntryTombstone {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const t = value as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    typeof t.deletedAt === 'string' &&
    typeof t.deviceId === 'string' &&
    typeof t.revision === 'number'
  );
}

function isValidConflict(value: unknown): value is SyncConflictRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === 'string' &&
    typeof c.entryId === 'string' &&
    typeof c.detectedAt === 'string' &&
    typeof c.resolved === 'boolean' &&
    isValidEntry(c.localEntry) &&
    isValidEntry(c.remoteEntry)
  );
}

/**
 * Şifresi çözülmüş kasa içeriğini okur. Eski (v1) `{ entries }` biçimi sorunsuz
 * v2 durumuna yükseltilir; hiçbir kayıt kaybolmaz.
 */
export function parseVaultState(decryptedJson: string): VaultState {
  const parsed = JSON.parse(decryptedJson) as {
    schemaVersion?: unknown;
    entries?: unknown;
    tombstones?: unknown;
    conflicts?: unknown;
  };
  return {
    schemaVersion: VAULT_SCHEMA_VERSION,
    entries: Array.isArray(parsed.entries) ? parsed.entries.filter(isValidEntry).map(cleanEntry) : [],
    tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones.filter(isValidTombstone) : [],
    conflicts: Array.isArray(parsed.conflicts)
      ? parsed.conflicts.filter(isValidConflict).map((c) => ({
          ...c,
          localEntry: cleanEntry(c.localEntry),
          remoteEntry: cleanEntry(c.remoteEntry),
        }))
      : [],
  };
}

/** Şifresi çözülmüş kasa içeriğinden geçerli kayıtları çıkarır. */
export function parseVaultEntries(decryptedJson: string): JournalEntry[] {
  return parseVaultState(decryptedJson).entries;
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

function sameEntryContent(a: JournalEntry, b: JournalEntry): boolean {
  return (
    a.date === b.date &&
    a.title === b.title &&
    a.body === b.body &&
    (a.voiceNote?.sha256 ?? '') === (b.voiceNote?.sha256 ?? '')
  );
}

function alreadyHasMergedCopy(entries: JournalEntry[], inc: JournalEntry): boolean {
  const copyTitle = `${inc.title} (birleştirilen kopya)`;
  return entries.some(
    (c) =>
      c.date === inc.date &&
      c.body === inc.body &&
      (c.voiceNote?.sha256 ?? '') === (inc.voiceNote?.sha256 ?? '') &&
      (c.title === inc.title || c.title === copyTitle),
  );
}

/**
 * İki bağımsız kasanın kayıtlarını yalnızca sayısal olarak önizler (içerik/başlık sızdırmaz).
 */
export function previewLosslessMerge(
  current: JournalEntry[],
  incoming: JournalEntry[],
  incomingVoiceBlobs?: Record<string, EncryptedPayload>,
): ImportPreviewResult {
  const byId = new Map(current.map((e) => [e.id, e]));
  let toAdd = 0;
  let toDeduplicate = 0;
  let conflictsToKeepBoth = 0;

  for (const inc of incoming) {
    const existing = byId.get(inc.id);
    if (!existing) {
      if (alreadyHasMergedCopy(current, inc)) {
        toDeduplicate += 1;
      } else {
        toAdd += 1;
      }
    } else if (sameEntryContent(existing, inc) || alreadyHasMergedCopy(current, inc)) {
      toDeduplicate += 1;
    } else {
      conflictsToKeepBoth += 1;
    }
  }

  return {
    totalIncoming: incoming.length,
    toAdd,
    toDeduplicate,
    conflictsToKeepBoth,
    voiceBlobsIncoming: incomingVoiceBlobs ? Object.keys(incomingVoiceBlobs).length : 0,
  };
}

/**
 * İki bağımsız kasayı kayıpsız birleştirir:
 * - Benzersiz kayıtlar eklenir.
 * - Aynı kimlik ve aynı içerik (veya aynı tarih+başlık+gövde+ses özeti) tekilleştirilir.
 * - Aynı kimlik + farklı içerik çakışmasında HER İKİSİ de saklanır (hiçbir not ezilmez/silinmez).
 */
export function mergeEntriesLossless(
  current: JournalEntry[],
  incoming: JournalEntry[],
  deps: { newId: () => string; now: () => Date },
): {
  entries: JournalEntry[];
  acceptedIncoming: JournalEntry[];
  result: ImportResult;
} {
  const merged = [...current];
  const byId = new Map(merged.map((e) => [e.id, e]));
  const acceptedIncoming: JournalEntry[] = [];
  const result: ImportResult = {
    added: 0,
    updated: 0,
    unchanged: 0,
    conflictsKeptBoth: 0,
  };

  for (const inc of incoming) {
    const existing = byId.get(inc.id);
    if (!existing) {
      if (alreadyHasMergedCopy(merged, inc)) {
        result.unchanged += 1;
        continue;
      }
      merged.push(inc);
      byId.set(inc.id, inc);
      acceptedIncoming.push(inc);
      result.added += 1;
    } else if (sameEntryContent(existing, inc) || alreadyHasMergedCopy(merged, inc)) {
      result.unchanged += 1;
    } else {
      const copy: JournalEntry = {
        ...inc,
        id: deps.newId(),
        title: `${inc.title} (birleştirilen kopya)`,
        updatedAt: deps.now().toISOString(),
        revision: 1,
      };
      merged.push(copy);
      byId.set(copy.id, copy);
      acceptedIncoming.push(copy);
      result.conflictsKeptBoth = (result.conflictsKeptBoth ?? 0) + 1;
    }
  }

  return { entries: merged, acceptedIncoming, result };
}
