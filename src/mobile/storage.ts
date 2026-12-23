// electron/storage.ts içindeki JournalStorage'ın mobil karşılığı. Aynı kasa
// formatını (meta.json + vault.enc) kullanır; dosya ve biyometri erişimi
// dışarıdan verilen bağdaştırıcılar üzerinden yapılır.
import {
  buildVaultBundle,
  formatEntriesAsPlainText,
  mergeEntries,
  mergeEntriesLossless,
  parseVaultBundle,
  parseVaultState,
  previewLosslessMerge,
  sortEntries,
} from '../../electron/vaultCore';
import type {
  EncryptedPayload,
  ImportPreviewResult,
  ImportResult,
  JournalEntry,
  SyncConflictRecord,
  VaultState,
} from '../../electron/vaultCore';
import {
  SAFE_ID_REGEX,
  assertSafeId,
  createEntryInState,
  deleteEntryInState,
  emptyVaultState,
  isVoiceReferenced,
  totalVoiceBytes,
  updateEntryInState,
} from '../../electron/vaultOps';
import type { OpContext } from '../../electron/vaultOps';
import {
  createInitialSyncState,
  pairWithHeader,
  resolveConflict as resolveConflictInState,
} from '../../electron/syncCore';
import type {
  ConflictResolution,
  SyncCrypto,
  SyncState,
  SyncVaultAdapter,
  VaultSyncHeader,
} from '../../electron/syncCore';
import {
  VoiceError,
  VoiceLimits,
  assertAudioWithinLimits,
  isSupportedAudioMime,
} from '../../electron/voiceCore';
import type { TranscriptStatus, VoiceAttachmentMeta } from '../../electron/voiceCore';
import {
  bytesToHex,
  decryptBytesWithKey,
  decryptWithKey,
  deriveKey,
  encryptBytesWithKey,
  encryptWithKey,
  generateDataKey,
  generateSalt,
  hexToBytes,
  sha256Hex,
} from './crypto';

export interface FileStore {
  /** Dosya yoksa null döner. */
  read: (name: string) => Promise<string | null>;
  /** İçeriği yarıda kalmış yazmalara karşı güvenli biçimde yazar. */
  write: (name: string, content: string) => Promise<void>;
  /** Dosyayı siler (yoksa sessizce geçer). Desteklenmiyorsa boş içerik yazılır. */
  remove?: (name: string) => Promise<void>;
}

export interface BiometricStore {
  isAvailable: () => Promise<boolean>;
  /** Gizli değeri yalnızca biyometrik doğrulamayla okunacak şekilde saklar. */
  save: (secretHex: string) => Promise<void>;
  /** Biyometrik doğrulama ister ve saklanan değeri döner; iptalde hata fırlatır. */
  load: (reason: string) => Promise<string>;
  clear: () => Promise<void>;
}

export interface MobileVaultMeta {
  version: number;
  salt: string;
  wrappedKey: EncryptedPayload;
  biometricEnabled: boolean;
  autoLockMinutes: number;
}

export interface VoiceSaveInfo {
  mimeType: string;
  durationMs: number;
  transcriptStatus?: TranscriptStatus;
  sttEngine?: string;
  sttLocale?: string;
  sttError?: string;
}

export interface VoiceStorageStats {
  totalBytes: number;
  count: number;
  limitBytes: number;
}

export interface MobileStorageOptions {
  now?: () => Date;
  newId?: () => string;
}

const META_FILE = 'meta.json';
const VAULT_FILE = 'vault.enc';
const SYNC_FILE = 'sync.enc';
const SYNC_CONFIG_FILE = 'sync-config.enc';
const ROLLBACK_SNAPSHOT_FILE = 'rekey-rollback.bundle.enc';
const LOCKED_MESSAGE = 'Kasa kilitli. Devam etmek için kilidi açın.';

export class MobileJournalStorage {
  private activeKey: Uint8Array | null = null;
  private stateCache: VaultState | null = null;
  private syncStateCache: SyncState | null = null;
  private legacyOnDisk: boolean | null = null;
  /** Yalnızca mevcut açık oturumda kaydedilip henüz nota eklenmemiş taslak ses üst verileri. */
  private readonly draftVoices = new Map<string, VoiceAttachmentMeta>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(
    private readonly files: FileStore,
    private readonly biometrics?: BiometricStore,
    options: MobileStorageOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
  }

  /** Oku-değiştir-yaz işlemlerinin üst üste binmesini önler. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async getMeta(): Promise<MobileVaultMeta | null> {
    const raw = await this.files.read(META_FILE);
    return raw ? (JSON.parse(raw) as MobileVaultMeta) : null;
  }

  private saveMeta(meta: MobileVaultMeta): Promise<void> {
    return this.files.write(META_FILE, JSON.stringify(meta, null, 2));
  }

  async isInitialized(): Promise<boolean> {
    const [meta, vault] = await Promise.all([
      this.files.read(META_FILE),
      this.files.read(VAULT_FILE),
    ]);
    return meta !== null && vault !== null;
  }

  isUnlocked(): boolean {
    return this.activeKey !== null;
  }

  lock(): void {
    if (this.activeKey) {
      this.activeKey.fill(0);
      this.activeKey = null;
    }
    this.stateCache = null;
    this.syncStateCache = null;
    this.draftVoices.clear();
  }

  private requireUnlocked(): Uint8Array {
    if (!this.activeKey) {
      throw new Error(LOCKED_MESSAGE);
    }
    return this.activeKey;
  }

  private async requireMeta(): Promise<MobileVaultMeta> {
    const meta = await this.getMeta();
    if (!meta) {
      throw new Error('Günlük kasası bulunamadı.');
    }
    return meta;
  }

  // --- Kasa durumu (v2) ve v1 → v2 geçişi ----------------------------------

  private async writeState(state: VaultState, key: Uint8Array): Promise<void> {
    if (this.legacyOnDisk === true) {
      // İlk v2 yazımından önce eski (v1) şifreli kasayı ve üst verisini yedekle.
      if ((await this.files.read('vault.v1.bak')) === null) {
        const oldVault = await this.files.read(VAULT_FILE);
        if (oldVault !== null) {
          await this.files.write('vault.v1.bak', oldVault);
          const oldMeta = await this.files.read(META_FILE);
          if (oldMeta !== null) {
            await this.files.write('meta.v1.bak', oldMeta);
          }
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
    const payload = await encryptWithKey(JSON.stringify(body), key);
    await this.files.write(VAULT_FILE, JSON.stringify(payload));
    if (key === this.activeKey) {
      this.stateCache = state;
    }
  }

  private async decryptVault(key: Uint8Array): Promise<VaultState> {
    const raw = await this.files.read(VAULT_FILE);
    if (raw === null) {
      return emptyVaultState();
    }
    const decrypted = await decryptWithKey(JSON.parse(raw) as EncryptedPayload, key);
    this.legacyOnDisk = (JSON.parse(decrypted) as { schemaVersion?: unknown }).schemaVersion === undefined;
    return parseVaultState(decrypted);
  }

  private async readState(): Promise<VaultState> {
    const key = this.requireUnlocked();
    if (!this.stateCache) {
      this.stateCache = await this.decryptVault(key);
    }
    return this.stateCache;
  }

  private async activate(dataKey: Uint8Array): Promise<void> {
    // Kasanın bu anahtarla okunabildiğini doğrula
    const state = await this.decryptVault(dataKey);
    this.activeKey = dataKey;
    this.stateCache = state;
    this.syncStateCache = null;
  }

  /** v1 yedeği varsa kasayı o sürüme döndürür; v2 değişiklikleri `vault.v2.bak` olarak kalır. */
  rollbackMigration(): Promise<boolean> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const bak = await this.files.read('vault.v1.bak');
      if (bak === null) {
        return false;
      }
      await decryptWithKey(JSON.parse(bak) as EncryptedPayload, key); // okunabilir olmalı
      const current = await this.files.read(VAULT_FILE);
      if (current !== null) {
        await this.files.write('vault.v2.bak', current);
      }
      await this.files.write(VAULT_FILE, bak);
      this.stateCache = await this.decryptVault(key);
      return true;
    });
  }

  setup(password: string, enableBiometric = false): Promise<void> {
    return this.serialize(async () => {
      if (await this.isInitialized()) {
        throw new Error('Günlük kasası zaten oluşturulmuş.');
      }
      if (password.length < 4) {
        throw new Error('Parola en az 4 karakter olmalıdır.');
      }

      const salt = generateSalt();
      const kek = await deriveKey(password, salt);
      const dataKey = generateDataKey();
      const wrappedKey = await encryptWithKey(bytesToHex(dataKey), kek);

      let biometricEnabled = false;
      if (enableBiometric && this.biometrics && (await this.biometrics.isAvailable())) {
        try {
          await this.biometrics.save(bytesToHex(dataKey));
          biometricEnabled = true;
        } catch {
          // Biyometri kaydı iptal edilirse kasa yine de parolayla oluşturulur.
        }
      }

      this.legacyOnDisk = false;
      await this.writeState(emptyVaultState(), dataKey);
      await this.saveMeta({
        version: 1,
        salt: bytesToHex(salt),
        wrappedKey,
        biometricEnabled,
        autoLockMinutes: 5,
      });
      this.activeKey = dataKey;
      this.stateCache = emptyVaultState();
      this.syncStateCache = null;
    });
  }

  /**
   * Yeni (boş) cihaz: aynı kasayı eşitleme başlığındaki sarılı anahtarla, kasa parolasıyla
   * eşleştirir. Veri anahtarı ve parola kasa genelinde aynı kalır.
   */
  joinFromSyncHeader(password: string, header: VaultSyncHeader): Promise<void> {
    return this.serialize(async () => {
      if (await this.isInitialized()) {
        throw new Error('Günlük kasası zaten oluşturulmuş.');
      }
      const enc = new TextEncoder();
      const { dataKeyHex } = await pairWithHeader(header, password, {
        deriveKey: (p, s) => deriveKey(p, hexToBytes(s)),
        decryptWithKey,
        fingerprintOfKeyHex: (hex, id) => sha256Hex(enc.encode(`gunluk-sync-v1:${id}:${hex}`)),
      });
      const dataKey = hexToBytes(dataKeyHex);
      this.legacyOnDisk = false;
      await this.writeState(emptyVaultState(), dataKey);
      await this.saveMeta({
        version: 1,
        salt: header.salt,
        wrappedKey: header.wrappedKey,
        biometricEnabled: false,
        autoLockMinutes: 5,
      });
      this.activeKey = dataKey;
      this.stateCache = emptyVaultState();
      await this.writeSyncState(createInitialSyncState(this.newId(), header.vaultId));
    });
  }

  unlockWithPassword(password: string): Promise<boolean> {
    return this.serialize(async () => {
      const meta = await this.getMeta();
      if (!meta) {
        throw new Error('Günlük kasası henüz oluşturulmamış.');
      }
      try {
        const kek = await deriveKey(password, hexToBytes(meta.salt));
        const dataKey = hexToBytes(await decryptWithKey(meta.wrappedKey, kek));
        await this.activate(dataKey);
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Biyometrik doğrulama iptal edilirse veya başarısız olursa hata fırlatır. */
  unlockWithBiometric(reason: string): Promise<boolean> {
    return this.serialize(async () => {
      const meta = await this.getMeta();
      if (!meta?.biometricEnabled || !this.biometrics) {
        return false;
      }
      const dataKeyHex = await this.biometrics.load(reason);
      try {
        await this.activate(hexToBytes(dataKeyHex));
        return true;
      } catch {
        return false;
      }
    });
  }

  changePassword(currentPassword: string, newPassword: string): Promise<void> {
    return this.serialize(async () => {
      if (newPassword.length < 4) {
        throw new Error('Yeni parola en az 4 karakter olmalıdır.');
      }
      const meta = await this.requireMeta();

      let dataKeyHex: string;
      try {
        const currentKek = await deriveKey(currentPassword, hexToBytes(meta.salt));
        dataKeyHex = await decryptWithKey(meta.wrappedKey, currentKek);
      } catch {
        throw new Error('Mevcut parola hatalı.');
      }

      const newSalt = generateSalt();
      const newKek = await deriveKey(newPassword, newSalt);
      await this.saveMeta({
        ...meta,
        salt: bytesToHex(newSalt),
        wrappedKey: await encryptWithKey(dataKeyHex, newKek),
      });
    });
  }

  setBiometricEnabled(enabled: boolean): Promise<boolean> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const meta = await this.requireMeta();

      if (enabled) {
        if (!this.biometrics || !(await this.biometrics.isAvailable())) {
          throw new Error('Bu cihazda biyometrik kilit desteklenmiyor.');
        }
        await this.biometrics.save(bytesToHex(key));
        await this.saveMeta({ ...meta, biometricEnabled: true });
        return true;
      }

      await this.saveMeta({ ...meta, biometricEnabled: false });
      await this.biometrics?.clear().catch(() => undefined);
      return false;
    });
  }

  setAutoLockMinutes(minutes: number): Promise<number> {
    return this.serialize(async () => {
      this.requireUnlocked();
      const meta = await this.requireMeta();
      const clamped = Math.max(0, Math.min(120, Math.round(minutes)));
      await this.saveMeta({ ...meta, autoLockMinutes: clamped });
      return clamped;
    });
  }

  // --- Eşitleme durumu ---------------------------------------------------------

  private async readSyncState(): Promise<SyncState | null> {
    if (this.syncStateCache) {
      return this.syncStateCache;
    }
    const raw = await this.files.read(SYNC_FILE);
    if (!raw) {
      return null;
    }
    const key = this.requireUnlocked();
    this.syncStateCache = JSON.parse(
      await decryptWithKey(JSON.parse(raw) as EncryptedPayload, key),
    ) as SyncState;
    return this.syncStateCache;
  }

  private async writeSyncState(state: SyncState): Promise<void> {
    const key = this.requireUnlocked();
    const payload = await encryptWithKey(JSON.stringify(state), key);
    await this.files.write(SYNC_FILE, JSON.stringify(payload));
    this.syncStateCache = state;
  }

  private async ensureSyncState(): Promise<SyncState> {
    const existing = await this.readSyncState();
    if (existing) {
      return existing;
    }
    const created = createInitialSyncState(this.newId(), this.newId());
    await this.writeSyncState(created);
    return created;
  }

  getDeviceId(): Promise<string> {
    return this.serialize(async () => {
      this.requireUnlocked();
      return (await this.ensureSyncState()).deviceId;
    });
  }

  getSyncState(): Promise<SyncState> {
    return this.serialize(async () => {
      this.requireUnlocked();
      return structuredClone(await this.ensureSyncState());
    });
  }

  /** Eşitleme yapılandırması (ör. WebDAV kimlik bilgileri) kasa anahtarıyla şifreli saklanır. */
  loadSyncConfig<T = unknown>(): Promise<T | null> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const raw = await this.files.read(SYNC_CONFIG_FILE);
      if (!raw) {
        return null;
      }
      return JSON.parse(await decryptWithKey(JSON.parse(raw) as EncryptedPayload, key)) as T;
    });
  }

  saveSyncConfig(config: unknown): Promise<void> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const payload = await encryptWithKey(JSON.stringify(config), key);
      await this.files.write(SYNC_CONFIG_FILE, JSON.stringify(payload));
    });
  }

  clearSyncConfig(): Promise<void> {
    return this.serialize(async () => {
      this.requireUnlocked();
      await this.removeFile(SYNC_CONFIG_FILE);
    });
  }

  private async ctx(): Promise<OpContext> {
    return { deviceId: (await this.ensureSyncState()).deviceId, now: this.now(), newId: this.newId };
  }

  private async removeFile(name: string): Promise<void> {
    if (this.files.remove) {
      await this.files.remove(name);
    } else {
      await this.files.write(name, '');
    }
  }

  // --- Notlar ------------------------------------------------------------------

  listEntries(): Promise<JournalEntry[]> {
    return this.serialize(async () => sortEntries([...(await this.readState()).entries]));
  }

  createEntry(input: {
    date?: string;
    title: string;
    body: string;
    voiceNote?: VoiceAttachmentMeta | null;
  }): Promise<JournalEntry> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const state = await this.readState();
      if (input.voiceNote) {
        await this.assertVoiceBlobExists(input.voiceNote.id);
      }
      const result = createEntryInState(state, input, await this.ctx());
      await this.writeState(result.state, key);
      if (input.voiceNote) {
        this.draftVoices.delete(input.voiceNote.id);
      }
      return result.entry;
    });
  }

  updateEntry(input: {
    id: string;
    title: string;
    body: string;
    voiceNote?: VoiceAttachmentMeta | null;
  }): Promise<JournalEntry> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const state = await this.readState();
      if (input.voiceNote) {
        await this.assertVoiceBlobExists(input.voiceNote.id);
      }
      const result = updateEntryInState(state, input, await this.ctx());
      await this.writeState(result.state, key);
      if (input.voiceNote) {
        this.draftVoices.delete(input.voiceNote.id);
      }
      if (result.removedVoiceId) {
        await this.removeFile(this.voiceName(result.removedVoiceId));
      }
      return result.entry;
    });
  }

  deleteEntry(id: string): Promise<void> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const state = await this.readState();
      const result = deleteEntryInState(state, id, await this.ctx());
      await this.writeState(result.state, key);
      if (result.removedVoiceId) {
        await this.removeFile(this.voiceName(result.removedVoiceId));
      }
    });
  }

  // --- Çakışmalar --------------------------------------------------------------

  listConflicts(): Promise<SyncConflictRecord[]> {
    return this.serialize(async () =>
      (await this.readState()).conflicts.filter((c) => !c.resolved),
    );
  }

  resolveConflict(conflictId: string, resolution: ConflictResolution): Promise<void> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const next = resolveConflictInState(await this.readState(), conflictId, resolution, {
        newId: this.newId,
        now: this.now,
      });
      await this.writeState(next, key);
    });
  }

  // --- Şifreli ses ---------------------------------------------------------------

  private voiceName(id: string): string {
    assertSafeId(id);
    return `voice/${id}.enc`;
  }

  private async readVoiceFile(id: string): Promise<EncryptedPayload | null> {
    const raw = await this.files.read(this.voiceName(id));
    return raw ? (JSON.parse(raw) as EncryptedPayload) : null;
  }

  private async assertVoiceBlobExists(id: string): Promise<void> {
    if (!(await this.readVoiceFile(id))) {
      throw new Error('Ses verisi bulunamadı; önce ses kaydedilmelidir.');
    }
  }

  getVoiceStorageStats(): Promise<VoiceStorageStats> {
    return this.serialize(async () => {
      const state = await this.readState();
      return {
        totalBytes: totalVoiceBytes(state),
        count: state.entries.filter((e) => e.voiceNote).length,
        limitBytes: VoiceLimits.MAX_TOTAL_VOICE_BYTES,
      };
    });
  }

  /** Sesi kasa anahtarıyla şifreleyip cihazda saklar; nota `voiceNote` olarak eklenmelidir. */
  saveVoiceAudio(bytes: Uint8Array, info: VoiceSaveInfo): Promise<VoiceAttachmentMeta> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      if (!isSupportedAudioMime(info.mimeType)) {
        throw new VoiceError('UNSUPPORTED_FORMAT');
      }
      const state = await this.readState();
      assertAudioWithinLimits(bytes.length, info.durationMs, totalVoiceBytes(state));
      const meta: VoiceAttachmentMeta = {
        id: this.newId(),
        mimeType: info.mimeType,
        durationMs: Math.round(info.durationMs),
        sizeBytes: bytes.length,
        sha256: await sha256Hex(bytes),
        createdAt: this.now().toISOString(),
        transcriptStatus: info.transcriptStatus ?? 'none',
        ...(info.sttEngine ? { sttEngine: info.sttEngine } : {}),
        ...(info.sttLocale ? { sttLocale: info.sttLocale } : {}),
        ...(info.sttError ? { sttError: info.sttError } : {}),
      };
      const payload = await encryptBytesWithKey(bytes, key);
      await this.files.write(this.voiceName(meta.id), JSON.stringify(payload));
      this.draftVoices.set(meta.id, meta);
      return meta;
    });
  }

  loadVoiceAudio(id: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const state = await this.readState();
      const meta =
        state.entries.find((e) => e.voiceNote?.id === id)?.voiceNote ?? this.draftVoices.get(id);
      if (!meta) {
        throw new Error('Sesli not bulunamadı.');
      }
      const blob = await this.readVoiceFile(id);
      if (!blob) {
        throw new Error('Ses verisi bu cihazda yok (henüz eşitlenmemiş olabilir).');
      }
      const bytes = await decryptBytesWithKey(blob, key);
      if ((await sha256Hex(bytes)) !== meta.sha256) {
        throw new Error('Ses verisi bozulmuş (özet uyuşmuyor).');
      }
      return { bytes, mimeType: meta.mimeType };
    });
  }

  /** Henüz bir nota eklenmemiş (iptal edilen) sesi siler; bağlı sesi silmez. */
  deleteVoiceAudio(id: string): Promise<void> {
    return this.serialize(async () => {
      this.requireUnlocked();
      if (isVoiceReferenced(await this.readState(), id)) {
        throw new Error('Ses bir nota bağlı; notu düzenleyerek kaldırın.');
      }
      this.draftVoices.delete(id);
      await this.removeFile(this.voiceName(id));
    });
  }

  // --- Dışa / içe aktarma ----------------------------------------------------------

  async exportPlainText(): Promise<string> {
    return formatEntriesAsPlainText(await this.listEntries());
  }

  /** Kasanın tamamını, başka bir cihaza taşınabilecek tek bir şifreli dosya olarak verir. */
  exportBundle(): Promise<string> {
    return this.serialize(async () => {
      this.requireUnlocked();
      const meta = await this.requireMeta();
      const rawVault = await this.files.read(VAULT_FILE);
      if (rawVault === null) {
        throw new Error('Günlük kasası bulunamadı.');
      }
      const voiceBlobs: Record<string, EncryptedPayload> = {};
      for (const e of (await this.readState()).entries) {
        const blob = e.voiceNote ? await this.readVoiceFile(e.voiceNote.id) : null;
        if (e.voiceNote && blob) {
          voiceBlobs[e.voiceNote.id] = blob;
        }
      }
      return JSON.stringify(
        buildVaultBundle(meta.salt, meta.wrappedKey, JSON.parse(rawVault) as EncryptedPayload, voiceBlobs),
      );
    });
  }

  /**
   * Başka bir cihazdan dışa aktarılmış kasa dosyasını, o kasanın parolasıyla çözer ve
   * kayıtlarını bu kasayla birleştirir. Bu kasanın parolası ve anahtarı değişmez.
   */
  importBundle(raw: string, bundlePassword: string): Promise<ImportResult> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const bundle = parseVaultBundle(raw);

      let incomingState: VaultState;
      let bundleKey: Uint8Array;
      try {
        const kek = await deriveKey(bundlePassword, hexToBytes(bundle.salt));
        bundleKey = hexToBytes(await decryptWithKey(bundle.wrappedKey, kek));
        incomingState = parseVaultState(await decryptWithKey(bundle.vault, bundleKey));
      } catch {
        throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
      }

      const state = await this.readState();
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
        let stored = (await this.readVoiceFile(voice.id)) !== null;
        if (!stored && blob) {
          try {
            const bytes = await decryptBytesWithKey(blob, bundleKey);
            if ((await sha256Hex(bytes)) !== voice.sha256) {
              throw new Error('özet');
            }
            assertAudioWithinLimits(bytes.length, voice.durationMs, usedBytes);
            await this.files.write(
              this.voiceName(voice.id),
              JSON.stringify(await encryptBytesWithKey(bytes, key)),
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
        await this.writeState({ ...state, entries: finalEntries }, key);
      }
      return {
        ...merged.result,
        ...(voiceImported + voiceSkipped > 0 ? { voiceImported, voiceSkipped } : {}),
      };
    });
  }

  /** Kasa dosyasını diske dokunmadan yalnızca sayısal olarak önizler (metin/parola sızdırmaz). */
  previewBundleImport(raw: string, bundlePassword: string): Promise<ImportPreviewResult> {
    return this.serialize(async () => {
      this.requireUnlocked();
      const bundle = parseVaultBundle(raw);
      let incomingState: VaultState;
      try {
        const kek = await deriveKey(bundlePassword, hexToBytes(bundle.salt));
        const bundleKey = hexToBytes(await decryptWithKey(bundle.wrappedKey, kek));
        incomingState = parseVaultState(await decryptWithKey(bundle.vault, bundleKey));
      } catch {
        throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
      }
      const state = await this.readState();
      return previewLosslessMerge(state.entries, incomingState.entries, bundle.voiceBlobs);
    });
  }

  /**
   * İki bağımsız kasayı kayıpsız birleştirir: eş ID + farklı içerik çakışmalarında
   * her iki kopyayı da saklar, aynı içerikleri tekilleştirir, kaynak notları silmez.
   */
  importBundleLossless(raw: string, bundlePassword: string): Promise<ImportResult> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const bundle = parseVaultBundle(raw);

      let incomingState: VaultState;
      let bundleKey: Uint8Array;
      try {
        const kek = await deriveKey(bundlePassword, hexToBytes(bundle.salt));
        bundleKey = hexToBytes(await decryptWithKey(bundle.wrappedKey, kek));
        incomingState = parseVaultState(await decryptWithKey(bundle.vault, bundleKey));
      } catch {
        throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
      }

      const state = await this.readState();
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
        let stored = (await this.readVoiceFile(voice.id)) !== null;
        if (!stored && blob) {
          try {
            const bytes = await decryptBytesWithKey(blob, bundleKey);
            if ((await sha256Hex(bytes)) !== voice.sha256) {
              throw new Error('özet');
            }
            assertAudioWithinLimits(bytes.length, voice.durationMs, usedBytes);
            await this.files.write(
              this.voiceName(voice.id),
              JSON.stringify(await encryptBytesWithKey(bytes, key)),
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
        await this.writeState({ ...state, entries: finalEntries }, key);
      }
      return {
        ...merged.result,
        ...(voiceImported + voiceSkipped > 0 ? { voiceImported, voiceSkipped } : {}),
      };
    });
  }

  // --- Doğrulanmış değişmez (immutable) geri dönüş yedeği ve kontrollü rekey ---

  private async resolveLatestRollbackFileName(): Promise<string | null> {
    const ptrRaw = await this.files.read('rekey-rollback.latest.json');
    if (ptrRaw) {
      try {
        const ptr = JSON.parse(ptrRaw) as { fileName?: string };
        if (
          ptr.fileName &&
          /^[A-Za-z0-9._-]+$/.test(ptr.fileName) &&
          (await this.files.read(ptr.fileName)) !== null
        ) {
          return ptr.fileName;
        }
      } catch {
        // Eski sabit yedek adına düş
      }
    }
    return (await this.files.read(ROLLBACK_SNAPSHOT_FILE)) !== null ? ROLLBACK_SNAPSHOT_FILE : null;
  }

  async hasRollbackSnapshot(): Promise<boolean> {
    return (await this.resolveLatestRollbackFileName()) !== null;
  }

  private async createVerifiedRollbackSnapshotUnlocked(key: Uint8Array): Promise<{
    fileName: string;
    sha256: string;
    entryCount: number;
    voiceCount: number;
  }> {
    const meta = await this.requireMeta();
    const rawVault = await this.files.read(VAULT_FILE);
    if (rawVault === null) {
      throw new Error('Günlük kasası bulunamadı.');
    }
    const state = await this.readState();
    const expectedVoiceIds = new Set<string>();
    const voiceBlobs: Record<string, EncryptedPayload> = {};
    for (const e of state.entries) {
      if (!e.voiceNote) continue;
      expectedVoiceIds.add(e.voiceNote.id);
      const blob = await this.readVoiceFile(e.voiceNote.id);
      if (!blob) {
        throw new Error(
          'Eksik yerel ses dosyası tespit edildi; kayıpsızlık garanti edilemediği için işlem durduruldu.',
        );
      }
      voiceBlobs[e.voiceNote.id] = blob;
    }

    const rawBundle = JSON.stringify(
      buildVaultBundle(meta.salt, meta.wrappedKey, JSON.parse(rawVault) as EncryptedPayload, voiceBlobs),
    );
    const enc = new TextEncoder();
    const expectedSha = await sha256Hex(enc.encode(rawBundle));
    const stamp = `${this.now().getTime()}-${this.newId().slice(0, 8)}`;
    const fileName = `rekey-rollback.${stamp}.bundle.enc`;
    const stagingName = `${fileName}.staging.tmp`;
    await this.files.write(stagingName, rawBundle);

    try {
      const diskRaw = await this.files.read(stagingName);
      if (diskRaw === null || (await sha256Hex(enc.encode(diskRaw))) !== expectedSha) {
        throw new Error('Geri dönüş yedeği SHA-256 doğrulaması başarısız.');
      }
      const parsed = parseVaultBundle(diskRaw);
      const decryptedState = parseVaultState(await decryptWithKey(parsed.vault, key));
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
        const bytes = await decryptBytesWithKey(blob, key);
        if ((await sha256Hex(bytes)) !== e.voiceNote.sha256) {
          throw new Error('Geri dönüş yedeği ses özeti uyuşmuyor.');
        }
        verifiedVoiceIds.add(e.voiceNote.id);
      }
      if (verifiedVoiceIds.size !== expectedVoiceIds.size) {
        throw new Error('Geri dönüş yedeği ses sayısı uyuşmuyor.');
      }

      await this.files.write(fileName, diskRaw);
      await this.removeFile(stagingName);
      await this.files.write(
        'rekey-rollback.latest.json',
        JSON.stringify({ fileName, sha256: expectedSha, createdAt: this.now().toISOString() }, null, 2),
      );
      return {
        fileName,
        sha256: expectedSha,
        entryCount: decryptedState.entries.length,
        voiceCount: verifiedVoiceIds.size,
      };
    } catch (err) {
      await this.removeFile(stagingName);
      throw err;
    }
  }

  restoreFromRollbackSnapshot(oldPassword: string): Promise<boolean> {
    return this.serialize(async () => {
      const fileName = await this.resolveLatestRollbackFileName();
      if (!fileName) {
        return false;
      }
      const raw = await this.files.read(fileName);
      if (!raw) {
        return false;
      }
      const bundle = parseVaultBundle(raw);
      let oldKey: Uint8Array;
      let restoredState: VaultState;
      try {
        const kek = await deriveKey(oldPassword, hexToBytes(bundle.salt));
        oldKey = hexToBytes(await decryptWithKey(bundle.wrappedKey, kek));
        restoredState = parseVaultState(await decryptWithKey(bundle.vault, oldKey));
      } catch {
        throw new Error('Geri dönüş yedeği açılamadı. Eski kasa parolasını kontrol edin.');
      }

      // Geri yüklemeden önce tüm ses bloblarını doğrula (fail-closed).
      for (const e of restoredState.entries) {
        if (!e.voiceNote) continue;
        const blob = bundle.voiceBlobs?.[e.voiceNote.id];
        if (!blob) {
          throw new Error('Geri dönüş yedeğinde ses dosyası eksik; geri yükleme durduruldu.');
        }
        const bytes = await decryptBytesWithKey(blob, oldKey);
        if ((await sha256Hex(bytes)) !== e.voiceNote.sha256) {
          throw new Error('Geri dönüş yedeğindeki ses dosyası bozuk; geri yükleme durduruldu.');
        }
      }

      // Geri yükleme öncesi mevcut kasayı değişmez güvenlik yedeğine kopyala.
      const preStamp = `${this.now().getTime()}-${this.newId().slice(0, 8)}`;
      const curVault = await this.files.read(VAULT_FILE);
      if (curVault !== null) {
        await this.files.write(`pre-restore.${preStamp}.vault.bak`, curVault);
      }
      const curMeta = await this.files.read(META_FILE);
      if (curMeta !== null) {
        await this.files.write(`pre-restore.${preStamp}.meta.bak`, curMeta);
      }

      const currentMeta = await this.getMeta();
      if (bundle.voiceBlobs) {
        for (const [id, payload] of Object.entries(bundle.voiceBlobs)) {
          await this.files.write(this.voiceName(id), JSON.stringify(payload));
        }
      }
      await this.files.write(VAULT_FILE, JSON.stringify(bundle.vault));
      await this.saveMeta({
        version: 1,
        salt: bundle.salt,
        wrappedKey: bundle.wrappedKey,
        biometricEnabled: false,
        autoLockMinutes: currentMeta?.autoLockMinutes ?? 5,
      });
      await this.biometrics?.clear().catch(() => undefined);
      this.activeKey = oldKey;
      this.stateCache = restoredState;
      this.syncStateCache = null;
      await this.removeFile(SYNC_FILE);
      await this.removeFile(SYNC_CONFIG_FILE);
      return true;
    });
  }

  rekeyToSyncHeader(
    remotePassword: string,
    header: VaultSyncHeader,
    hooks?: { beforeFinalWrite?: () => void },
  ): Promise<{ sha256: string; entryCount: number; voiceCount: number }> {
    return this.serialize(async () => {
      const oldKey = new Uint8Array(this.requireUnlocked());
      const oldMeta = await this.requireMeta();
      const enc = new TextEncoder();

      // 1) Uzak parola ve anahtar parmak izini diske dokunmadan doğrula.
      const { dataKeyHex } = await pairWithHeader(header, remotePassword, {
        deriveKey: (p, s) => deriveKey(p, hexToBytes(s)),
        decryptWithKey,
        fingerprintOfKeyHex: (hex, id) => sha256Hex(enc.encode(`gunluk-sync-v1:${id}:${hex}`)),
      });
      const targetKey = hexToBytes(dataKeyHex);

      // 2) Değişmez doğrulanmış geri dönüş yedeğini al (eksik/bozuk ses varsa fail-closed).
      const snapshot = await this.createVerifiedRollbackSnapshotUnlocked(oldKey);

      // 3) Eski sync state + config ham içeriğini sakla ve tüm ses bloblarını çöz.
      const oldSyncRaw = await this.files.read(SYNC_FILE);
      const oldSyncConfigRaw = await this.files.read(SYNC_CONFIG_FILE);
      const state = await this.readState();
      const decryptedVoices = new Map<string, Uint8Array>();
      for (const e of state.entries) {
        if (!e.voiceNote) continue;
        const blob = await this.readVoiceFile(e.voiceNote.id);
        if (!blob) {
          throw new Error('Eksik yerel ses dosyası tespit edildi; rekey durduruldu.');
        }
        const bytes = await decryptBytesWithKey(blob, oldKey);
        if ((await sha256Hex(bytes)) !== e.voiceNote.sha256) {
          throw new Error('Yerel ses verisi bozuk; rekey durduruldu.');
        }
        decryptedVoices.set(e.voiceNote.id, bytes);
      }

      // 4) Yeni anahtarla yeniden şifrele; yarıda hata olursa tam geri alma yap.
      try {
        for (const [id, bytes] of decryptedVoices.entries()) {
          await this.files.write(
            this.voiceName(id),
            JSON.stringify(await encryptBytesWithKey(bytes, targetKey)),
          );
        }
        if (hooks?.beforeFinalWrite) {
          hooks.beforeFinalWrite();
        }
        await this.writeState(state, targetKey);
        await this.saveMeta({
          version: 1,
          salt: header.salt,
          wrappedKey: header.wrappedKey,
          biometricEnabled: false,
          autoLockMinutes: oldMeta.autoLockMinutes,
        });
        // Biyometrik anahtar yalnızca meta.json başarıyla yazıldıktan sonra güncellenir.
        if (oldMeta.biometricEnabled && this.biometrics && (await this.biometrics.isAvailable())) {
          try {
            await this.biometrics.save(bytesToHex(targetKey));
            await this.saveMeta({
              version: 1,
              salt: header.salt,
              wrappedKey: header.wrappedKey,
              biometricEnabled: true,
              autoLockMinutes: oldMeta.autoLockMinutes,
            });
          } catch {
            // Biyometri güncellenemezse parola ile açılış tutarlı kalır
          }
        }
        this.activeKey = targetKey;
        this.stateCache = state;
        this.syncStateCache = null;
        await this.writeSyncState(createInitialSyncState(this.newId(), header.vaultId));
        oldKey.fill(0);
        return {
          sha256: snapshot.sha256,
          entryCount: snapshot.entryCount,
          voiceCount: snapshot.voiceCount,
        };
      } catch (err) {
        try {
          const rawSnap = await this.files.read(snapshot.fileName);
          if (rawSnap) {
            const snapBundle = parseVaultBundle(rawSnap);
            if (snapBundle.voiceBlobs) {
              for (const [id, payload] of Object.entries(snapBundle.voiceBlobs)) {
                await this.files.write(this.voiceName(id), JSON.stringify(payload));
              }
            }
            await this.files.write(VAULT_FILE, JSON.stringify(snapBundle.vault));
            await this.saveMeta(oldMeta);
          }
          if (oldSyncRaw !== null) {
            await this.files.write(SYNC_FILE, oldSyncRaw);
          } else {
            await this.removeFile(SYNC_FILE);
          }
          if (oldSyncConfigRaw !== null) {
            await this.files.write(SYNC_CONFIG_FILE, oldSyncConfigRaw);
          } else {
            await this.removeFile(SYNC_CONFIG_FILE);
          }
          if (oldMeta.biometricEnabled && this.biometrics) {
            await this.biometrics.save(bytesToHex(oldKey)).catch(() => undefined);
          }
          this.activeKey = oldKey;
          this.stateCache = state;
          this.syncStateCache = null;
        } catch {
          // Değişmez yedek dosyası yine de korunur
        }
        throw err;
      }
    });
  }

  // --- Eşitleme bağdaştırıcısı -------------------------------------------------------

  createSyncAdapter(): SyncVaultAdapter {
    return {
      loadVaultState: () => this.serialize(async () => structuredClone(await this.readState())),
      updateVaultState: (fn) =>
        this.serialize(async () => {
          const key = this.requireUnlocked();
          await this.writeState(fn(structuredClone(await this.readState())), key);
        }),
      loadSyncState: () =>
        this.serialize(async () => {
          this.requireUnlocked();
          return structuredClone(await this.ensureSyncState());
        }),
      saveSyncState: (state) => this.serialize(() => this.writeSyncState(state)),
      getKeyWrapping: async () => {
        const meta = await this.requireMeta();
        return { salt: meta.salt, wrappedKey: meta.wrappedKey };
      },
      readVoiceBlob: (id) =>
        this.serialize(async () => {
          this.requireUnlocked();
          return SAFE_ID_REGEX.test(id) ? this.readVoiceFile(id) : null;
        }),
      writeVoiceBlob: (id, payload) =>
        this.serialize(async () => {
          this.requireUnlocked();
          await this.files.write(this.voiceName(id), JSON.stringify(payload));
        }),
      deleteVoiceBlob: (id) =>
        this.serialize(async () => {
          this.requireUnlocked();
          await this.removeFile(this.voiceName(id));
        }),
    };
  }

  /** Eşitleme motoru için şifreleme köprüsü: anahtar dışarı çıkmaz. */
  createSyncCrypto(): SyncCrypto {
    const key = this.requireUnlocked();
    const enc = new TextEncoder();
    return {
      encrypt: (p) => encryptWithKey(p, key),
      decrypt: (p) => decryptWithKey(p, key),
      sha256Hex: (s) => sha256Hex(enc.encode(s)),
      fingerprint: (vaultId) =>
        sha256Hex(enc.encode(`gunluk-sync-v1:${vaultId}:${bytesToHex(key)}`)),
    };
  }
}
