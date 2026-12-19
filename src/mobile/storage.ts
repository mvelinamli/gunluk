// electron/storage.ts içindeki JournalStorage'ın mobil karşılığı. Aynı kasa
// formatını (meta.json + vault.enc) kullanır; dosya ve biyometri erişimi
// dışarıdan verilen bağdaştırıcılar üzerinden yapılır.
import {
  DATE_KEY_REGEX,
  buildVaultBundle,
  formatEntriesAsPlainText,
  getLocalDateKey,
  mergeEntries,
  normalizeEntryInput,
  parseVaultBundle,
  parseVaultEntries,
  sortEntries,
} from '../../electron/vaultCore';
import type { EncryptedPayload, ImportResult, JournalEntry } from '../../electron/vaultCore';
import {
  bytesToHex,
  decryptWithKey,
  deriveKey,
  encryptWithKey,
  generateDataKey,
  generateSalt,
  hexToBytes,
} from './crypto';

export interface FileStore {
  /** Dosya yoksa null döner. */
  read: (name: string) => Promise<string | null>;
  /** İçeriği yarıda kalmış yazmalara karşı güvenli biçimde yazar. */
  write: (name: string, content: string) => Promise<void>;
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

const META_FILE = 'meta.json';
const VAULT_FILE = 'vault.enc';

export class MobileJournalStorage {
  private activeKey: Uint8Array | null = null;
  private entriesCache: JournalEntry[] | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly files: FileStore,
    private readonly biometrics?: BiometricStore,
  ) {}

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
    this.entriesCache = null;
  }

  private requireUnlocked(): Uint8Array {
    if (!this.activeKey) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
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

  private async writeEntries(entries: JournalEntry[], key: Uint8Array): Promise<void> {
    const payload = await encryptWithKey(JSON.stringify({ entries }), key);
    await this.files.write(VAULT_FILE, JSON.stringify(payload));
    if (key === this.activeKey) {
      this.entriesCache = entries;
    }
  }

  private async decryptVault(key: Uint8Array): Promise<JournalEntry[]> {
    const raw = await this.files.read(VAULT_FILE);
    if (raw === null) {
      return [];
    }
    return parseVaultEntries(await decryptWithKey(JSON.parse(raw) as EncryptedPayload, key));
  }

  private async readEntries(): Promise<JournalEntry[]> {
    const key = this.requireUnlocked();
    if (!this.entriesCache) {
      this.entriesCache = await this.decryptVault(key);
    }
    return [...this.entriesCache];
  }

  private async activate(dataKey: Uint8Array): Promise<void> {
    // Kasanın bu anahtarla okunabildiğini doğrula
    const entries = await this.decryptVault(dataKey);
    this.activeKey = dataKey;
    this.entriesCache = entries;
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

      await this.writeEntries([], dataKey);
      await this.saveMeta({
        version: 1,
        salt: bytesToHex(salt),
        wrappedKey,
        biometricEnabled,
        autoLockMinutes: 5,
      });
      this.activeKey = dataKey;
      this.entriesCache = [];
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

  listEntries(): Promise<JournalEntry[]> {
    return this.serialize(async () => sortEntries(await this.readEntries()));
  }

  createEntry(input: { date?: string; title: string; body: string }): Promise<JournalEntry> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const { title, body } = normalizeEntryInput(input);

      const now = new Date();
      const timestamp = now.toISOString();
      const entry: JournalEntry = {
        id: crypto.randomUUID(),
        date: input.date && DATE_KEY_REGEX.test(input.date) ? input.date : getLocalDateKey(now),
        title,
        body,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const entries = await this.readEntries();
      entries.push(entry);
      await this.writeEntries(entries, key);
      return entry;
    });
  }

  updateEntry(input: { id: string; title: string; body: string }): Promise<JournalEntry> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const { title, body } = normalizeEntryInput(input);

      const entries = await this.readEntries();
      const index = entries.findIndex((item) => item.id === input.id);
      if (index === -1) {
        throw new Error('Günlük kaydı bulunamadı.');
      }
      const updated: JournalEntry = {
        ...entries[index],
        title,
        body,
        updatedAt: new Date().toISOString(),
      };
      entries[index] = updated;
      await this.writeEntries(entries, key);
      return updated;
    });
  }

  deleteEntry(id: string): Promise<void> {
    return this.serialize(async () => {
      const key = this.requireUnlocked();
      const entries = await this.readEntries();
      const filtered = entries.filter((item) => item.id !== id);
      if (filtered.length === entries.length) {
        throw new Error('Silinecek günlük kaydı bulunamadı.');
      }
      await this.writeEntries(filtered, key);
    });
  }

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
      return JSON.stringify(
        buildVaultBundle(meta.salt, meta.wrappedKey, JSON.parse(rawVault) as EncryptedPayload),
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

      let incoming: JournalEntry[];
      try {
        const kek = await deriveKey(bundlePassword, hexToBytes(bundle.salt));
        const bundleKey = hexToBytes(await decryptWithKey(bundle.wrappedKey, kek));
        incoming = parseVaultEntries(await decryptWithKey(bundle.vault, bundleKey));
      } catch {
        throw new Error('Kasa dosyası çözülemedi. Dosyanın parolasını kontrol edin.');
      }

      const { entries, result } = mergeEntries(await this.readEntries(), incoming);
      if (result.added > 0 || result.updated > 0) {
        await this.writeEntries(entries, key);
      }
      return result;
    });
  }
}
