import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EncryptedPayload,
  decryptBytesWithKey,
  decryptWithKey,
  deriveKey,
  encryptBytesWithKey,
  encryptWithKey,
  generateDataKey,
  generateSalt,
  sha256Hex,
} from './crypto';
import {
  ImportPreviewResult,
  ImportResult,
  JournalEntry,
  VaultState,
  buildVaultBundle,
  formatEntriesAsPlainText,
  getLocalDateKey,
  mergeEntries,
  mergeEntriesLossless,
  parseVaultBundle,
  parseVaultState,
  previewLosslessMerge,
  sortEntries,
} from './vaultCore';
import type { SyncConflictRecord } from './vaultCore';
import {
  OpContext,
  SAFE_ID_REGEX,
  assertSafeId,
  createEntryInState,
  deleteEntryInState,
  emptyVaultState,
  isVoiceReferenced,
  totalVoiceBytes,
  updateEntryInState,
} from './vaultOps';
import {
  ConflictResolution,
  SyncCrypto,
  SyncState,
  SyncVaultAdapter,
  VaultSyncHeader,
  createInitialSyncState,
  pairWithHeader,
  resolveConflict as resolveConflictInState,
} from './syncCore';
import {
  VoiceAttachmentMeta,
  VoiceError,
  VoiceLimits,
  assertAudioWithinLimits,
  isSupportedAudioMime,
} from './voiceCore';
import type { TranscriptStatus } from './voiceCore';

export { getLocalDateKey };
export type { ImportPreviewResult, ImportResult, JournalEntry };

export interface RollbackSnapshotInfo {
  sha256: string;
  entryCount: number;
  voiceCount: number;
}

export interface VaultMeta {
  version: number;
  salt: string;
  wrappedKey: EncryptedPayload;
  biometricEnabled: boolean;
  biometricKeyProtected?: string; // base64 of safeStorage.encryptString
  autoLockMinutes: number;
}

export interface BiometricBridge {
  isAvailable: () => boolean;
  protectSecret: (secretHex: string) => string;
  unprotectSecret: (protectedBase64: string) => string;
}

export interface VoiceSaveInfo {
  mimeType: string;
  durationMs: number;
  transcriptStatus?: TranscriptStatus;
  sttEngine?: string;
  sttLocale?: string;
  sttError?: string;
}

export interface StorageOptions {
  now?: () => Date;
  newId?: () => string;
}

export interface VoiceStorageStats {
  totalBytes: number;
  count: number;
  limitBytes: number;
}

const LOCKED_MESSAGE = 'Kasa kilitli. Devam etmek için kilidi açın.';

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

export class JournalStorage {
  private readonly dataDir: string;
  private readonly metaPath: string;
  private readonly vaultPath: string;
  private readonly voiceDir: string;
  private readonly syncPath: string;
  private readonly syncConfigPath: string;
  private readonly biometricBridge?: BiometricBridge;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private activeKey: Buffer | null = null;
  private legacyOnDisk: boolean | null = null;
  private syncStateCache: SyncState | null = null;
  /** Yalnızca mevcut açık oturumda kaydedilip henüz nota eklenmemiş taslak ses üst verileri. */
  private readonly draftVoices = new Map<string, VoiceAttachmentMeta>();

  constructor(dataDir: string, biometricBridge?: BiometricBridge, options: StorageOptions = {}) {
    this.dataDir = dataDir;
    this.metaPath = path.join(dataDir, 'meta.json');
    this.vaultPath = path.join(dataDir, 'vault.enc');
    this.voiceDir = path.join(dataDir, 'voice');
    this.syncPath = path.join(dataDir, 'sync.enc');
    this.syncConfigPath = path.join(dataDir, 'sync-config.enc');
    this.biometricBridge = biometricBridge;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
  }

  isInitialized(): boolean {
    return fs.existsSync(this.metaPath) && fs.existsSync(this.vaultPath);
  }

  isUnlocked(): boolean {
    return this.activeKey !== null;
  }

  lock(): void {
    if (this.activeKey) {
      this.activeKey.fill(0);
      this.activeKey = null;
    }
    this.syncStateCache = null;
    this.draftVoices.clear();
  }

  getMeta(): VaultMeta | null {
    if (!fs.existsSync(this.metaPath)) {
      return null;
    }
    const raw = fs.readFileSync(this.metaPath, 'utf8');
    return JSON.parse(raw) as VaultMeta;
  }

  private saveMeta(meta: VaultMeta): void {
    writeFileAtomic(this.metaPath, JSON.stringify(meta, null, 2));
  }

  // --- Kasa durumu (v2) ve v1 → v2 geçişi ----------------------------------

  private writeState(state: VaultState, key: Buffer): void {
    if (this.legacyOnDisk === true) {
      // İlk v2 yazımından önce eski (v1) şifreli kasayı ve üst verisini yedekle.
      const vaultBak = path.join(this.dataDir, 'vault.v1.bak');
      if (!fs.existsSync(vaultBak) && fs.existsSync(this.vaultPath)) {
        fs.copyFileSync(this.vaultPath, vaultBak);
        fs.chmodSync(vaultBak, 0o600);
        if (fs.existsSync(this.metaPath)) {
          const metaBak = path.join(this.dataDir, 'meta.v1.bak');
          fs.copyFileSync(this.metaPath, metaBak);
          fs.chmodSync(metaBak, 0o600);
        }
      }
      this.legacyOnDisk = false;
    }
    const body = {
      schemaVersion: state.schemaVersion,
      entries: state.entries,
      tombstones: state.tombstones,
      conflicts: state.conflicts,
    };
    writeFileAtomic(this.vaultPath, JSON.stringify(encryptWithKey(JSON.stringify(body), key)));
  }

  private readState(key: Buffer): VaultState {
    if (!fs.existsSync(this.vaultPath)) {
      return emptyVaultState();
    }
    const payload = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as EncryptedPayload;
    const decrypted = decryptWithKey(payload, key);
    const raw = JSON.parse(decrypted) as { schemaVersion?: unknown };
    this.legacyOnDisk = raw.schemaVersion === undefined;
    return parseVaultState(decrypted);
  }

  /**
   * v1 yedeği varsa kasayı o sürüme döndürür. v2'de yapılan değişiklikler
   * `vault.v2.bak` olarak saklanır; parola/anahtar değişmediği için meta'ya dokunulmaz.
   */
  rollbackMigration(): boolean {
    const key = this.requireUnlocked();
    const bak = path.join(this.dataDir, 'vault.v1.bak');
    if (!fs.existsSync(bak)) {
      return false;
    }
    // Yedek bu anahtarla okunabilmeli; aksi halde geri dönüş yapılmaz.
    decryptWithKey(JSON.parse(fs.readFileSync(bak, 'utf8')) as EncryptedPayload, key);
    fs.copyFileSync(this.vaultPath, path.join(this.dataDir, 'vault.v2.bak'));
    fs.copyFileSync(bak, this.vaultPath);
    this.legacyOnDisk = true;
    return true;
  }

  setup(password: string, enableBiometric = false): void {
    if (this.isInitialized()) {
      throw new Error('Günlük kasası zaten oluşturulmuş.');
    }
    if (password.length < 4) {
      throw new Error('Parola en az 4 karakter olmalıdır.');
    }

    const salt = generateSalt();
    const kek = deriveKey(password, salt);
    const dataKey = generateDataKey();
    const wrappedKey = encryptWithKey(dataKey.toString('hex'), kek);

    let biometricEnabled = false;
    let biometricKeyProtected: string | undefined;

    if (enableBiometric && this.biometricBridge?.isAvailable()) {
      biometricKeyProtected = this.biometricBridge.protectSecret(dataKey.toString('hex'));
      biometricEnabled = true;
    }

    const meta: VaultMeta = {
      version: 1,
      salt: salt.toString('hex'),
      wrappedKey,
      biometricEnabled,
      biometricKeyProtected,
      autoLockMinutes: 5,
    };

    fs.mkdirSync(this.dataDir, { recursive: true });
    this.legacyOnDisk = false;
    this.writeState(emptyVaultState(), dataKey);
    this.saveMeta(meta);
    this.activeKey = dataKey;
  }

  /**
   * Yeni (boş) cihaz: aynı kasayı eşitleme başlığındaki sarılı anahtarla, kasa parolasıyla
   * eşleştirir. Veri anahtarı ve parola kasa genelinde aynı kalır.
   */
  async joinFromSyncHeader(password: string, header: VaultSyncHeader): Promise<void> {
    if (this.isInitialized()) {
      throw new Error('Günlük kasası zaten oluşturulmuş.');
    }
    const { dataKeyHex } = await pairWithHeader(header, password, {
      deriveKey: async (p, s) => deriveKey(p, Buffer.from(s, 'hex')),
      decryptWithKey: async (p, k) => decryptWithKey(p, Buffer.from(k)),
      fingerprintOfKeyHex: async (hex, id) =>
        sha256Hex(Buffer.from(`gunluk-sync-v1:${id}:${hex}`, 'utf8')),
    });
    const dataKey = Buffer.from(dataKeyHex, 'hex');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.legacyOnDisk = false;
    this.writeState(emptyVaultState(), dataKey);
    this.saveMeta({
      version: 1,
      salt: header.salt,
      wrappedKey: header.wrappedKey,
      biometricEnabled: false,
      autoLockMinutes: 5,
    });
    this.activeKey = dataKey;
    this.writeSyncState(createInitialSyncState(this.newId(), header.vaultId));
  }

  unlockWithPassword(password: string): boolean {
    const meta = this.getMeta();
    if (!meta) {
      throw new Error('Günlük kasası henüz oluşturulmamış.');
    }

    try {
      const salt = Buffer.from(meta.salt, 'hex');
      const kek = deriveKey(password, salt);
      const dataKeyHex = decryptWithKey(meta.wrappedKey, kek);
      const dataKey = Buffer.from(dataKeyHex, 'hex');
      // Verify vault readability
      this.readState(dataKey);
      this.activeKey = dataKey;
      return true;
    } catch {
      return false;
    }
  }

  unlockWithBiometric(): boolean {
    const meta = this.getMeta();
    if (!meta || !meta.biometricEnabled || !meta.biometricKeyProtected) {
      return false;
    }
    if (!this.biometricBridge?.isAvailable()) {
      return false;
    }

    try {
      const dataKeyHex = this.biometricBridge.unprotectSecret(meta.biometricKeyProtected);
      const dataKey = Buffer.from(dataKeyHex, 'hex');
      this.readState(dataKey);
      this.activeKey = dataKey;
      return true;
    } catch {
      return false;
    }
  }

  changePassword(currentPassword: string, newPassword: string): void {
    if (newPassword.length < 4) {
      throw new Error('Yeni parola en az 4 karakter olmalıdır.');
    }
    const meta = this.getMeta();
    if (!meta) {
      throw new Error('Günlük kasası bulunamadı.');
    }

    const salt = Buffer.from(meta.salt, 'hex');
    let dataKeyHex: string;
    try {
      const currentKek = deriveKey(currentPassword, salt);
      dataKeyHex = decryptWithKey(meta.wrappedKey, currentKek);
    } catch {
      throw new Error('Mevcut parola hatalı.');
    }

    const newSalt = generateSalt();
    const newKek = deriveKey(newPassword, newSalt);
    const newWrappedKey = encryptWithKey(dataKeyHex, newKek);

    this.saveMeta({
      ...meta,
      salt: newSalt.toString('hex'),
      wrappedKey: newWrappedKey,
    });
  }

  setBiometricEnabled(enabled: boolean): boolean {
    const meta = this.getMeta();
    const key = this.requireUnlocked();
    if (!meta) {
      throw new Error('Günlük kasası bulunamadı.');
    }

    if (enabled) {
      if (!this.biometricBridge?.isAvailable()) {
        throw new Error('Bu cihazda biyometrik kilit desteklenmiyor.');
      }
      const protectedKey = this.biometricBridge.protectSecret(key.toString('hex'));
      this.saveMeta({
        ...meta,
        biometricEnabled: true,
        biometricKeyProtected: protectedKey,
      });
      return true;
    }

    const { biometricKeyProtected: _, ...rest } = meta;
    this.saveMeta({
      ...rest,
      biometricEnabled: false,
    });
    return false;
  }

  setAutoLockMinutes(minutes: number): number {
    const meta = this.getMeta();
    this.requireUnlocked();
    if (!meta) {
      throw new Error('Günlük kasası bulunamadı.');
    }
    const clamped = Math.max(0, Math.min(120, Math.round(minutes)));
    this.saveMeta({
      ...meta,
      autoLockMinutes: clamped,
    });
    return clamped;
  }

  private requireUnlocked(): Buffer {
    if (!this.activeKey) {
      throw new Error(LOCKED_MESSAGE);
    }
    return this.activeKey;
  }

  // --- Eşitleme durumu ---------------------------------------------------------

  private readSyncState(): SyncState | null {
    if (this.syncStateCache) {
      return this.syncStateCache;
    }
    if (!fs.existsSync(this.syncPath)) {
      return null;
    }
    const key = this.requireUnlocked();
    const payload = JSON.parse(fs.readFileSync(this.syncPath, 'utf8')) as EncryptedPayload;
    this.syncStateCache = JSON.parse(decryptWithKey(payload, key)) as SyncState;
    return this.syncStateCache;
  }

  private writeSyncState(state: SyncState): void {
    const key = this.requireUnlocked();
    writeFileAtomic(this.syncPath, JSON.stringify(encryptWithKey(JSON.stringify(state), key)));
    this.syncStateCache = state;
  }

  private ensureSyncState(): SyncState {
    const existing = this.readSyncState();
    if (existing) {
      return existing;
    }
    const created = createInitialSyncState(this.newId(), this.newId());
    this.writeSyncState(created);
    return created;
  }

  getDeviceId(): string {
    this.requireUnlocked();
    return this.ensureSyncState().deviceId;
  }

  getSyncState(): SyncState {
    this.requireUnlocked();
    return this.ensureSyncState();
  }

  /** Eşitleme yapılandırması (ör. WebDAV kimlik bilgileri) kasa anahtarıyla şifreli saklanır. */
  loadSyncConfig<T = unknown>(): T | null {
    const key = this.requireUnlocked();
    if (!fs.existsSync(this.syncConfigPath)) {
      return null;
    }
    const payload = JSON.parse(fs.readFileSync(this.syncConfigPath, 'utf8')) as EncryptedPayload;
    return JSON.parse(decryptWithKey(payload, key)) as T;
  }

  saveSyncConfig(config: unknown): void {
    const key = this.requireUnlocked();
    writeFileAtomic(
      this.syncConfigPath,
      JSON.stringify(encryptWithKey(JSON.stringify(config), key)),
    );
  }

  clearSyncConfig(): void {
    this.requireUnlocked();
    fs.rmSync(this.syncConfigPath, { force: true });
  }

  private ctx(): OpContext {
    return { deviceId: this.ensureSyncState().deviceId, now: this.now(), newId: this.newId };
  }

  // --- Notlar ------------------------------------------------------------------

  listEntries(): JournalEntry[] {
    const key = this.requireUnlocked();
    return sortEntries(this.readState(key).entries);
  }

  createEntry(input: {
    date?: string;
    title: string;
    body: string;
    voiceNote?: VoiceAttachmentMeta | null;
  }): JournalEntry {
    const key = this.requireUnlocked();
    const state = this.readState(key);
    if (input.voiceNote) {
      this.assertVoiceBlobExists(input.voiceNote.id);
    }
    const result = createEntryInState(state, input, this.ctx());
    this.writeState(result.state, key);
    if (input.voiceNote) {
      this.draftVoices.delete(input.voiceNote.id);
    }
    return result.entry;
  }

  updateEntry(input: {
    id: string;
    title: string;
    body: string;
    voiceNote?: VoiceAttachmentMeta | null;
  }): JournalEntry {
    const key = this.requireUnlocked();
    const state = this.readState(key);
    if (input.voiceNote) {
      this.assertVoiceBlobExists(input.voiceNote.id);
    }
    const result = updateEntryInState(state, input, this.ctx());
    this.writeState(result.state, key);
    if (input.voiceNote) {
      this.draftVoices.delete(input.voiceNote.id);
    }
    if (result.removedVoiceId) {
      this.removeVoiceFile(result.removedVoiceId);
    }
    return result.entry;
  }

  deleteEntry(id: string): void {
    const key = this.requireUnlocked();
    const state = this.readState(key);
    const result = deleteEntryInState(state, id, this.ctx());
    this.writeState(result.state, key);
    if (result.removedVoiceId) {
      this.removeVoiceFile(result.removedVoiceId);
    }
  }

  // --- Çakışmalar --------------------------------------------------------------

  listConflicts(): SyncConflictRecord[] {
    const key = this.requireUnlocked();
    return this.readState(key).conflicts.filter((c) => !c.resolved);
  }

  resolveConflict(conflictId: string, resolution: ConflictResolution): void {
    const key = this.requireUnlocked();
    const next = resolveConflictInState(this.readState(key), conflictId, resolution, {
      newId: this.newId,
      now: this.now,
    });
    this.writeState(next, key);
  }

  // --- Şifreli ses ---------------------------------------------------------------

  private voicePath(id: string): string {
    assertSafeId(id);
    return path.join(this.voiceDir, `${id}.enc`);
  }

  private assertVoiceBlobExists(id: string): void {
    if (!fs.existsSync(this.voicePath(id))) {
      throw new Error('Ses verisi bulunamadı; önce ses kaydedilmelidir.');
    }
  }

  private removeVoiceFile(id: string): void {
    fs.rmSync(this.voicePath(id), { force: true });
  }

  getVoiceStorageStats(): VoiceStorageStats {
    const key = this.requireUnlocked();
    const state = this.readState(key);
    return {
      totalBytes: totalVoiceBytes(state),
      count: state.entries.filter((e) => e.voiceNote).length,
      limitBytes: VoiceLimits.MAX_TOTAL_VOICE_BYTES,
    };
  }

  /** Sesi kasa anahtarıyla şifreleyip cihazda saklar; nota `voiceNote` olarak eklenmelidir. */
  saveVoiceAudio(bytes: Uint8Array, info: VoiceSaveInfo): VoiceAttachmentMeta {
    const key = this.requireUnlocked();
    if (!isSupportedAudioMime(info.mimeType)) {
      throw new VoiceError('UNSUPPORTED_FORMAT');
    }
    const state = this.readState(key);
    assertAudioWithinLimits(bytes.length, info.durationMs, totalVoiceBytes(state));
    const meta: VoiceAttachmentMeta = {
      id: this.newId(),
      mimeType: info.mimeType,
      durationMs: Math.round(info.durationMs),
      sizeBytes: bytes.length,
      sha256: sha256Hex(bytes),
      createdAt: this.now().toISOString(),
      transcriptStatus: info.transcriptStatus ?? 'none',
      ...(info.sttEngine ? { sttEngine: info.sttEngine } : {}),
      ...(info.sttLocale ? { sttLocale: info.sttLocale } : {}),
      ...(info.sttError ? { sttError: info.sttError } : {}),
    };
    writeFileAtomic(this.voicePath(meta.id), JSON.stringify(encryptBytesWithKey(bytes, key)));
    this.draftVoices.set(meta.id, meta);
    return meta;
  }

  loadVoiceAudio(id: string): { bytes: Uint8Array; mimeType: string } {
    const key = this.requireUnlocked();
    const state = this.readState(key);
    const meta =
      state.entries.find((e) => e.voiceNote?.id === id)?.voiceNote ?? this.draftVoices.get(id);
    if (!meta) {
      throw new Error('Sesli not bulunamadı.');
    }
    const file = this.voicePath(id);
    if (!fs.existsSync(file)) {
      throw new Error('Ses verisi bu cihazda yok (henüz eşitlenmemiş olabilir).');
    }
    const bytes = decryptBytesWithKey(
      JSON.parse(fs.readFileSync(file, 'utf8')) as EncryptedPayload,
      key,
    );
    if (sha256Hex(bytes) !== meta.sha256) {
      throw new Error('Ses verisi bozulmuş (özet uyuşmuyor).');
    }
    return { bytes: new Uint8Array(bytes), mimeType: meta.mimeType };
  }

  /** Henüz bir nota eklenmemiş (iptal edilen) sesi siler; bağlı sesi silmez. */
  deleteVoiceAudio(id: string): void {
    const key = this.requireUnlocked();
    if (isVoiceReferenced(this.readState(key), id)) {
      throw new Error('Ses bir nota bağlı; notu düzenleyerek kaldırın.');
    }
    this.draftVoices.delete(id);
    this.removeVoiceFile(id);
  }

  // --- Dışa / içe aktarma ----------------------------------------------------------

  exportPlainText(): string {
    return formatEntriesAsPlainText(this.listEntries());
  }

  /** Kasanın tamamını, başka bir cihaza taşınabilecek tek bir şifreli dosya olarak verir. */
  exportBundle(): string {
    const key = this.requireUnlocked();
    const meta = this.getMeta();
    if (!meta) {
      throw new Error('Günlük kasası bulunamadı.');
    }
    const vault = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as EncryptedPayload;
    const voiceBlobs: Record<string, EncryptedPayload> = {};
    for (const e of this.readState(key).entries) {
      if (e.voiceNote && fs.existsSync(this.voicePath(e.voiceNote.id))) {
        voiceBlobs[e.voiceNote.id] = JSON.parse(
          fs.readFileSync(this.voicePath(e.voiceNote.id), 'utf8'),
        ) as EncryptedPayload;
      }
    }
    return JSON.stringify(buildVaultBundle(meta.salt, meta.wrappedKey, vault, voiceBlobs));
  }

  /**
   * Başka bir cihazdan dışa aktarılmış kasa dosyasını, o kasanın parolasıyla çözer ve
   * kayıtlarını bu kasayla birleştirir. Bu kasanın parolası ve anahtarı değişmez.
   */
  importBundle(raw: string, bundlePassword: string): ImportResult {
    const key = this.requireUnlocked();
    const bundle = parseVaultBundle(raw);

    let incomingState: VaultState;
    let bundleKey: Buffer;
    try {
      const kek = deriveKey(bundlePassword, Buffer.from(bundle.salt, 'hex'));
      bundleKey = Buffer.from(decryptWithKey(bundle.wrappedKey, kek), 'hex');
      incomingState = parseVaultState(decryptWithKey(bundle.vault, bundleKey));
    } catch {
      throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
    }

    const state = this.readState(key);
    const tombs = new Map(state.tombstones.map((t) => [t.id, t]));
    // Yerelde daha yeni bir silme varsa içe aktarma notu diriltmez.
    const incoming = incomingState.entries.filter((e) => {
      const t = tombs.get(e.id);
      return !t || t.deletedAt < e.updatedAt;
    });
    const merged = mergeEntries(state.entries, incoming);
    const accepted = new Set(incoming);

    let voiceImported = 0;
    let voiceSkipped = 0;
    let usedBytes = totalVoiceBytes(state);
    const finalEntries: JournalEntry[] = [];
    for (const entry of merged.entries) {
      if (!accepted.has(entry) || !entry.voiceNote) {
        finalEntries.push(entry);
        continue;
      }
      const voice = entry.voiceNote;
      const blob = bundle.voiceBlobs?.[voice.id];
      let stored = fs.existsSync(this.voicePath(voice.id));
      if (!stored && blob) {
        try {
          const bytes = decryptBytesWithKey(blob, bundleKey);
          if (sha256Hex(bytes) !== voice.sha256) {
            throw new Error('özet');
          }
          assertAudioWithinLimits(bytes.length, voice.durationMs, usedBytes);
          writeFileAtomic(
            this.voicePath(voice.id),
            JSON.stringify(encryptBytesWithKey(bytes, key)),
          );
          usedBytes += bytes.length;
          stored = true;
        } catch {
          stored = false;
        }
      }
      if (stored) {
        voiceImported += 1;
        finalEntries.push(entry);
      } else {
        // Ses alınamadı: not ve transkript korunur, ses eki atlanır.
        voiceSkipped += 1;
        const { voiceNote: _v, ...rest } = entry;
        finalEntries.push(rest);
      }
    }

    if (merged.result.added > 0 || merged.result.updated > 0) {
      this.writeState({ ...state, entries: finalEntries }, key);
    }
    return {
      ...merged.result,
      ...(voiceImported + voiceSkipped > 0 ? { voiceImported, voiceSkipped } : {}),
    };
  }

  /** Kasa dosyasını diske dokunmadan yalnızca sayısal olarak önizler (metin/parola sızdırmaz). */
  previewBundleImport(raw: string, bundlePassword: string): ImportPreviewResult {
    const key = this.requireUnlocked();
    const bundle = parseVaultBundle(raw);

    let incomingState: VaultState;
    try {
      const kek = deriveKey(bundlePassword, Buffer.from(bundle.salt, 'hex'));
      const bundleKey = Buffer.from(decryptWithKey(bundle.wrappedKey, kek), 'hex');
      incomingState = parseVaultState(decryptWithKey(bundle.vault, bundleKey));
    } catch {
      throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
    }

    const state = this.readState(key);
    return previewLosslessMerge(state.entries, incomingState.entries, bundle.voiceBlobs);
  }

  /**
   * İki bağımsız kasayı kayıpsız birleştirir: eş ID + farklı içerik çakışmalarında
   * her iki kopyayı da saklar, aynı içerikleri tekilleştirir, kaynak notları silmez.
   */
  importBundleLossless(raw: string, bundlePassword: string): ImportResult {
    const key = this.requireUnlocked();
    const bundle = parseVaultBundle(raw);

    let incomingState: VaultState;
    let bundleKey: Buffer;
    try {
      const kek = deriveKey(bundlePassword, Buffer.from(bundle.salt, 'hex'));
      bundleKey = Buffer.from(decryptWithKey(bundle.wrappedKey, kek), 'hex');
      incomingState = parseVaultState(decryptWithKey(bundle.vault, bundleKey));
    } catch {
      throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
    }

    const state = this.readState(key);
    const merged = mergeEntriesLossless(state.entries, incomingState.entries, {
      newId: this.newId,
      now: this.now,
    });
    const accepted = new Set(merged.acceptedIncoming);

    let voiceImported = 0;
    let voiceSkipped = 0;
    let usedBytes = totalVoiceBytes(state);
    const finalEntries: JournalEntry[] = [];
    for (const entry of merged.entries) {
      if (!accepted.has(entry) || !entry.voiceNote) {
        finalEntries.push(entry);
        continue;
      }
      const voice = entry.voiceNote;
      const blob = bundle.voiceBlobs?.[voice.id];
      let stored = fs.existsSync(this.voicePath(voice.id));
      if (!stored && blob) {
        try {
          const bytes = decryptBytesWithKey(blob, bundleKey);
          if (sha256Hex(bytes) !== voice.sha256) {
            throw new Error('özet');
          }
          assertAudioWithinLimits(bytes.length, voice.durationMs, usedBytes);
          writeFileAtomic(
            this.voicePath(voice.id),
            JSON.stringify(encryptBytesWithKey(bytes, key)),
          );
          usedBytes += bytes.length;
          stored = true;
        } catch {
          stored = false;
        }
      }
      if (stored) {
        voiceImported += 1;
        finalEntries.push(entry);
      } else {
        voiceSkipped += 1;
        const { voiceNote: _v, ...rest } = entry;
        finalEntries.push(rest);
      }
    }

    if (merged.result.added > 0 || (merged.result.conflictsKeptBoth ?? 0) > 0) {
      this.writeState({ ...state, entries: finalEntries }, key);
    }
    return {
      ...merged.result,
      ...(voiceImported + voiceSkipped > 0 ? { voiceImported, voiceSkipped } : {}),
    };
  }

  // --- Doğrulanmış değişmez (immutable) geri dönüş anlık görüntüsü ve kontrollü rekey ---

  private get rollbackLatestPointerPath(): string {
    return path.join(this.dataDir, 'rekey-rollback.latest.json');
  }

  private get legacyRollbackSnapshotPath(): string {
    return path.join(this.dataDir, 'rekey-rollback.bundle.enc');
  }

  private resolveLatestRollbackSnapshotPath(): string | null {
    if (fs.existsSync(this.rollbackLatestPointerPath)) {
      try {
        const ptr = JSON.parse(fs.readFileSync(this.rollbackLatestPointerPath, 'utf8')) as {
          fileName?: string;
        };
        if (ptr.fileName && /^[A-Za-z0-9._-]+$/.test(ptr.fileName)) {
          const full = path.join(this.dataDir, ptr.fileName);
          if (fs.existsSync(full)) {
            return full;
          }
        }
      } catch {
        // Eski sabit yedek yoluna düş
      }
    }
    return fs.existsSync(this.legacyRollbackSnapshotPath) ? this.legacyRollbackSnapshotPath : null;
  }

  hasRollbackSnapshot(): boolean {
    return this.resolveLatestRollbackSnapshotPath() !== null;
  }

  listRollbackSnapshots(): string[] {
    if (!fs.existsSync(this.dataDir)) return [];
    return fs
      .readdirSync(this.dataDir)
      .filter((f) => f.startsWith('rekey-rollback.') && f.endsWith('.bundle.enc'))
      .sort();
  }

  createVerifiedRollbackSnapshot(): RollbackSnapshotInfo & { fileName: string } {
    const key = this.requireUnlocked();
    const state = this.readState(key);

    // Tüm yerel ses blobları eksiksiz ve bozulmamış olmalı; eksikse fail-closed.
    const expectedVoiceIds = new Set<string>();
    for (const e of state.entries) {
      if (e.voiceNote) {
        expectedVoiceIds.add(e.voiceNote.id);
        if (!fs.existsSync(this.voicePath(e.voiceNote.id))) {
          throw new Error(
            'Eksik yerel ses dosyası tespit edildi; kayıpsızlık garanti edilemediği için işlem durduruldu.',
          );
        }
      }
    }

    const rawBundle = this.exportBundle();
    const expectedSha = sha256Hex(Buffer.from(rawBundle, 'utf8'));
    const stamp = `${this.now().getTime()}-${this.newId().slice(0, 8)}`;
    const fileName = `rekey-rollback.${stamp}.bundle.enc`;
    const finalPath = path.join(this.dataDir, fileName);
    const stagingPath = `${finalPath}.staging.tmp`;

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(stagingPath, rawBundle, { encoding: 'utf8', mode: 0o600 });

    // Önce geçici staging dosyasını doğrula; hata olursa yalnızca staging silinir,
    // önceden doğrulanmış hiçbir yedek asla silinmez veya üzerine yazılmaz.
    try {
      const diskRaw = fs.readFileSync(stagingPath, 'utf8');
      if (sha256Hex(Buffer.from(diskRaw, 'utf8')) !== expectedSha) {
        throw new Error('Geri dönüş yedeği SHA-256 doğrulaması başarısız.');
      }
      const parsed = parseVaultBundle(diskRaw);
      const decryptedState = parseVaultState(decryptWithKey(parsed.vault, key));
      if (decryptedState.entries.length !== state.entries.length) {
        throw new Error('Geri dönüş yedeği kayıt sayısı uyuşmuyor.');
      }
      const verifiedVoiceIds = new Set<string>();
      for (const e of decryptedState.entries) {
        if (!e.voiceNote) continue;
        const blob = parsed.voiceBlobs?.[e.voiceNote.id];
        if (!blob) {
          throw new Error('Geri dönüş yedeğinde beklenen ses dosyası eksik.');
        }
        const bytes = decryptBytesWithKey(blob, key);
        if (sha256Hex(bytes) !== e.voiceNote.sha256) {
          throw new Error('Geri dönüş yedeği ses özeti uyuşmuyor.');
        }
        verifiedVoiceIds.add(e.voiceNote.id);
      }
      if (verifiedVoiceIds.size !== expectedVoiceIds.size) {
        throw new Error('Geri dönüş yedeği ses sayısı uyuşmuyor.');
      }

      fs.renameSync(stagingPath, finalPath);
      writeFileAtomic(
        this.rollbackLatestPointerPath,
        JSON.stringify({ fileName, sha256: expectedSha, createdAt: this.now().toISOString() }, null, 2),
      );
      return {
        fileName,
        sha256: expectedSha,
        entryCount: decryptedState.entries.length,
        voiceCount: verifiedVoiceIds.size,
      };
    } catch (err) {
      fs.rmSync(stagingPath, { force: true });
      throw err;
    }
  }

  restoreFromRollbackSnapshot(oldPassword: string): boolean {
    const snapshotPath = this.resolveLatestRollbackSnapshotPath();
    if (!snapshotPath) {
      return false;
    }
    const raw = fs.readFileSync(snapshotPath, 'utf8');
    const bundle = parseVaultBundle(raw);
    let oldKey: Buffer;
    let restoredState: VaultState;
    try {
      const kek = deriveKey(oldPassword, Buffer.from(bundle.salt, 'hex'));
      oldKey = Buffer.from(decryptWithKey(bundle.wrappedKey, kek), 'hex');
      restoredState = parseVaultState(decryptWithKey(bundle.vault, oldKey));
    } catch {
      throw new Error('Geri dönüş yedeği açılamadı. Eski kasa parolasını kontrol edin.');
    }

    // Geri yüklemeye başlamadan önce yedekteki tüm ses bloblarını doğrula (fail-closed).
    for (const e of restoredState.entries) {
      if (!e.voiceNote) continue;
      const blob = bundle.voiceBlobs?.[e.voiceNote.id];
      if (!blob) {
        throw new Error('Geri dönüş yedeğinde ses dosyası eksik; geri yükleme durduruldu.');
      }
      const bytes = decryptBytesWithKey(blob, oldKey);
      if (sha256Hex(bytes) !== e.voiceNote.sha256) {
        throw new Error('Geri dönüş yedeğindeki ses dosyası bozuk; geri yükleme durduruldu.');
      }
    }

    // Mevcut kasa dosyalarını geri yükleme öncesi değişmez güvenlik yedeğine kopyala.
    const preStamp = `${this.now().getTime()}-${this.newId().slice(0, 8)}`;
    if (fs.existsSync(this.vaultPath)) {
      fs.copyFileSync(this.vaultPath, path.join(this.dataDir, `pre-restore.${preStamp}.vault.bak`));
      fs.chmodSync(path.join(this.dataDir, `pre-restore.${preStamp}.vault.bak`), 0o600);
    }
    if (fs.existsSync(this.metaPath)) {
      fs.copyFileSync(this.metaPath, path.join(this.dataDir, `pre-restore.${preStamp}.meta.bak`));
      fs.chmodSync(path.join(this.dataDir, `pre-restore.${preStamp}.meta.bak`), 0o600);
    }

    const currentMeta = this.getMeta();
    if (bundle.voiceBlobs) {
      for (const [id, payload] of Object.entries(bundle.voiceBlobs)) {
        writeFileAtomic(this.voicePath(id), JSON.stringify(payload));
      }
    }
    writeFileAtomic(this.vaultPath, JSON.stringify(bundle.vault));
    this.saveMeta({
      version: 1,
      salt: bundle.salt,
      wrappedKey: bundle.wrappedKey,
      biometricEnabled: false,
      autoLockMinutes: currentMeta?.autoLockMinutes ?? 5,
    });
    this.activeKey = oldKey;
    this.syncStateCache = null;
    fs.rmSync(this.syncPath, { force: true });
    fs.rmSync(this.syncConfigPath, { force: true });
    if (this.readState(oldKey).entries.length !== restoredState.entries.length) {
      throw new Error('Geri dönüş doğrulaması başarısız.');
    }
    return true;
  }

  /**
   * Mevcut açık kasayı, doğrulanmış değişmez şifreli geri dönüş yedeği aldıktan sonra uzak kasa
   * anahtarıyla yeniden şifreler. Yarım kalan yazımlarda tüm dosyaları (meta, vault, ses,
   * sync state, sync config) otomatik geri yükler.
   */
  async rekeyToSyncHeader(
    remotePassword: string,
    header: VaultSyncHeader,
    hooks?: { beforeFinalWrite?: () => void },
  ): Promise<RollbackSnapshotInfo> {
    const oldKey = Buffer.from(this.requireUnlocked());
    const oldMeta = this.getMeta();
    if (!oldMeta) {
      throw new Error('Günlük kasası bulunamadı.');
    }

    // 1) Uzak parola ve anahtar parmak izini diske dokunmadan doğrula.
    const { dataKeyHex } = await pairWithHeader(header, remotePassword, {
      deriveKey: async (p, s) => deriveKey(p, Buffer.from(s, 'hex')),
      decryptWithKey: async (p, k) => decryptWithKey(p, Buffer.from(k)),
      fingerprintOfKeyHex: async (hex, id) =>
        sha256Hex(Buffer.from(`gunluk-sync-v1:${id}:${hex}`, 'utf8')),
    });
    const targetKey = Buffer.from(dataKeyHex, 'hex');

    // 2) Mevcut kasanın değişmez ve doğrulanmış şifreli geri dönüş yedeğini al
    //    (eksik veya bozuk ses blobu varsa burada fail-closed durur).
    const snapshot = this.createVerifiedRollbackSnapshot();
    const snapshotFullPath = path.join(this.dataDir, snapshot.fileName);

    // 3) Mevcut sync state + sync config ham şifreli içeriklerini sakla ve tüm sesleri çöz.
    const oldSyncRaw = fs.existsSync(this.syncPath) ? fs.readFileSync(this.syncPath, 'utf8') : null;
    const oldSyncConfigRaw = fs.existsSync(this.syncConfigPath)
      ? fs.readFileSync(this.syncConfigPath, 'utf8')
      : null;

    const state = this.readState(oldKey);
    const decryptedVoices = new Map<string, Uint8Array>();
    for (const e of state.entries) {
      if (!e.voiceNote) continue;
      if (!fs.existsSync(this.voicePath(e.voiceNote.id))) {
        throw new Error('Eksik yerel ses dosyası tespit edildi; rekey durduruldu.');
      }
      const bytes = decryptBytesWithKey(
        JSON.parse(fs.readFileSync(this.voicePath(e.voiceNote.id), 'utf8')) as EncryptedPayload,
        oldKey,
      );
      if (sha256Hex(bytes) !== e.voiceNote.sha256) {
        throw new Error('Yerel ses verisi bozuk; rekey durduruldu.');
      }
      decryptedVoices.set(e.voiceNote.id, bytes);
    }

    // 4) Yeni anahtarla yeniden şifrele; yarıda hata olursa yedekten tam geri alma yap.
    try {
      for (const [id, bytes] of decryptedVoices.entries()) {
        writeFileAtomic(this.voicePath(id), JSON.stringify(encryptBytesWithKey(bytes, targetKey)));
      }
      if (hooks?.beforeFinalWrite) {
        hooks.beforeFinalWrite();
      }
      this.writeState(state, targetKey);
      let biometricEnabled = false;
      let biometricKeyProtected: string | undefined;
      if (oldMeta.biometricEnabled && this.biometricBridge?.isAvailable()) {
        try {
          biometricKeyProtected = this.biometricBridge.protectSecret(targetKey.toString('hex'));
          biometricEnabled = true;
        } catch {
          biometricEnabled = false;
        }
      }
      this.saveMeta({
        version: 1,
        salt: header.salt,
        wrappedKey: header.wrappedKey,
        biometricEnabled,
        biometricKeyProtected,
        autoLockMinutes: oldMeta.autoLockMinutes,
      });
      this.activeKey = targetKey;
      this.syncStateCache = null;
      this.writeSyncState(createInitialSyncState(this.newId(), header.vaultId));
      oldKey.fill(0);
      return {
        sha256: snapshot.sha256,
        entryCount: snapshot.entryCount,
        voiceCount: snapshot.voiceCount,
      };
    } catch (err) {
      // Fail-closed tam geri alma: vault + meta + ses + sync state + sync config
      try {
        const snapBundle = parseVaultBundle(fs.readFileSync(snapshotFullPath, 'utf8'));
        if (snapBundle.voiceBlobs) {
          for (const [id, payload] of Object.entries(snapBundle.voiceBlobs)) {
            writeFileAtomic(this.voicePath(id), JSON.stringify(payload));
          }
        }
        writeFileAtomic(this.vaultPath, JSON.stringify(snapBundle.vault));
        this.saveMeta(oldMeta);
        if (oldSyncRaw !== null) {
          writeFileAtomic(this.syncPath, oldSyncRaw);
        } else {
          fs.rmSync(this.syncPath, { force: true });
        }
        if (oldSyncConfigRaw !== null) {
          writeFileAtomic(this.syncConfigPath, oldSyncConfigRaw);
        } else {
          fs.rmSync(this.syncConfigPath, { force: true });
        }
        this.activeKey = oldKey;
        this.syncStateCache = null;
      } catch {
        // Değişmez yedek dosyası yine de diskte korunur
      }
      throw err;
    }
  }

  // --- Eşitleme bağdaştırıcısı -------------------------------------------------------

  createSyncAdapter(): SyncVaultAdapter {
    return {
      loadVaultState: async () => this.readState(this.requireUnlocked()),
      updateVaultState: async (fn) => {
        const key = this.requireUnlocked();
        this.writeState(fn(this.readState(key)), key);
      },
      loadSyncState: async () => {
        this.requireUnlocked();
        return structuredClone(this.ensureSyncState());
      },
      saveSyncState: async (state) => {
        this.writeSyncState(state);
      },
      getKeyWrapping: async () => {
        const meta = this.getMeta();
        if (!meta) {
          throw new Error('Günlük kasası bulunamadı.');
        }
        return { salt: meta.salt, wrappedKey: meta.wrappedKey };
      },
      readVoiceBlob: async (id) => {
        this.requireUnlocked();
        if (!SAFE_ID_REGEX.test(id) || !fs.existsSync(this.voicePath(id))) {
          return null;
        }
        return JSON.parse(fs.readFileSync(this.voicePath(id), 'utf8')) as EncryptedPayload;
      },
      writeVoiceBlob: async (id, payload) => {
        this.requireUnlocked();
        writeFileAtomic(this.voicePath(id), JSON.stringify(payload));
      },
      deleteVoiceBlob: async (id) => {
        this.requireUnlocked();
        this.removeVoiceFile(id);
      },
    };
  }

  /** Eşitleme motoru için şifreleme köprüsü: anahtar dışarı çıkmaz. */
  createSyncCrypto(): SyncCrypto {
    const key = this.requireUnlocked();
    return {
      encrypt: async (p) => encryptWithKey(p, key),
      decrypt: async (p) => decryptWithKey(p, key),
      sha256Hex: async (s) => sha256Hex(Buffer.from(s, 'utf8')),
      fingerprint: async (vaultId) =>
        sha256Hex(Buffer.from(`gunluk-sync-v1:${vaultId}:${key.toString('hex')}`, 'utf8')),
    };
  }
}
