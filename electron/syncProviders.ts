// Eşitleme sağlayıcıları: WebDAV (açık protokol), CloudKit özel veritabanı köprüsü ve
// testler için bellek içi sahte sağlayıcı. Hepsi yalnızca şifreli zarf/blob görür.
import {
  SyncBlockedError,
  SyncOfflineError,
  SyncTransientError,
} from './syncCore';
import type {
  SyncEnvelope,
  SyncProvider,
  SyncProviderCapabilities,
  VaultSyncHeader,
} from './syncCore';
import type { EncryptedPayload } from './vaultCore';

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; ok: boolean; text: () => Promise<string>; headers: { get: (n: string) => string | null } }>;

// ---------------------------------------------------------------------------
// WebDAV
// ---------------------------------------------------------------------------

export interface WebDavConfig {
  baseUrl: string;
  username: string;
  password: string;
  /** Aynı sunucuda birden çok kasa için klasör adı. */
  vaultFolder?: string;
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export class WebDavSyncProvider implements SyncProvider {
  readonly id = 'webdav';
  readonly name = 'WebDAV';
  readonly capabilities: SyncProviderCapabilities = { requiresProvisioning: false, supportsBlobs: true };
  private readonly root: string;
  private readonly auth: string;
  private dirsReady = false;

  constructor(
    config: WebDavConfig,
    private readonly fetchFn: FetchLike,
    toBase64: (s: string) => string = (s) => btoa(unescape(encodeURIComponent(s))),
  ) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
      throw new SyncBlockedError('WebDAV adresi https:// ile başlamalıdır (yalnızca yerel testte http izinlidir).');
    }
    const folder = encodeURIComponent(config.vaultFolder ?? 'gunluk-vault');
    this.root = `${config.baseUrl.replace(/\/+$/, '')}/${folder}`;
    this.auth = `Basic ${toBase64(`${config.username}:${config.password}`)}`;
  }

  private async request(
    method: string,
    url: string,
    opts: { body?: string; headers?: Record<string, string> } = {},
  ) {
    try {
      return await this.fetchFn(url, {
        method,
        headers: { Authorization: this.auth, ...opts.headers },
        body: opts.body,
      });
    } catch {
      throw new SyncOfflineError();
    }
  }

  private fail(status: number, what: string): never {
    if (status === 401 || status === 403) {
      throw new SyncBlockedError('WebDAV kimlik doğrulaması reddedildi.');
    }
    if (status === 408 || status === 409 || status === 412 || status === 423 || status === 429 || status >= 500) {
      throw new SyncTransientError(`WebDAV ${what} geçici olarak başarısız (${status}).`);
    }
    throw new Error(`WebDAV ${what} başarısız (${status}).`);
  }

  private async ensureDirs(): Promise<void> {
    if (this.dirsReady) return;
    const parts = [this.root, `${this.root}/records`, `${this.root}/blobs`];
    // Taban klasör sunucuda önceden var olmalıdır; kasa klasörleri oluşturulur.
    for (const dir of parts) {
      const res = await this.request('MKCOL', dir);
      if (res.status !== 201 && res.status !== 405 && res.status !== 200) {
        this.fail(res.status, 'klasör oluşturma');
      }
    }
    this.dirsReady = true;
  }

  async getVaultHeader(): Promise<VaultSyncHeader | null> {
    const res = await this.request('GET', `${this.root}/header.json`);
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res.status, 'başlık okuma');
    return JSON.parse(await res.text()) as VaultSyncHeader;
  }

  async putVaultHeader(header: VaultSyncHeader): Promise<void> {
    await this.ensureDirs();
    const res = await this.request('PUT', `${this.root}/header.json`, {
      body: JSON.stringify(header),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) this.fail(res.status, 'başlık yazma');
  }

  async listChanges(cursor: string | null): Promise<{ envelopes: SyncEnvelope[]; cursor: string }> {
    const known: Record<string, string> = cursor ? (JSON.parse(cursor) as Record<string, string>) : {};
    const res = await this.request('PROPFIND', `${this.root}/records/`, {
      headers: { Depth: '1', 'Content-Type': 'application/xml' },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
    });
    if (res.status === 404) return { envelopes: [], cursor: JSON.stringify(known) };
    if (res.status !== 207 && !res.ok) this.fail(res.status, 'listeleme');

    const xml = await res.text();
    const next: Record<string, string> = {};
    const envelopes: SyncEnvelope[] = [];
    const responses = xml.match(/<(?:\w+:)?response[\s>][\s\S]*?<\/(?:\w+:)?response>/g) ?? [];
    for (const block of responses) {
      const href = /<(?:\w+:)?href>([^<]*)</.exec(block)?.[1];
      const etag = /<(?:\w+:)?getetag>([^<]*)</.exec(block)?.[1]?.replace(/&quot;/g, '"');
      const file = href ? decodeURIComponent(href).split('/').filter(Boolean).pop() : undefined;
      if (!file || !file.endsWith('.json') || !etag) continue;
      const id = file.slice(0, -'.json'.length);
      next[id] = etag;
      if (known[id] === etag) continue;
      const get = await this.request('GET', `${this.root}/records/${encodeURIComponent(id)}.json`);
      if (get.status === 404) continue;
      if (!get.ok) this.fail(get.status, 'kayıt okuma');
      envelopes.push(JSON.parse(await get.text()) as SyncEnvelope);
    }
    return { envelopes, cursor: JSON.stringify(next) };
  }

  async pushRecords(envelopes: SyncEnvelope[]): Promise<void> {
    await this.ensureDirs();
    for (const env of envelopes) {
      const url = `${this.root}/records/${encodeURIComponent(env.id)}.json`;
      const existing = await this.request('GET', url);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (existing.status === 404) {
        headers['If-None-Match'] = '*';
      } else if (existing.ok) {
        const current = JSON.parse(await existing.text()) as SyncEnvelope;
        if (current.idempotencyKey === env.idempotencyKey) continue; // Zaten yazılmış.
        // Uzakta daha yeni bir sürüm varsa ezme; sonraki turda çekilip uzlaştırılır.
        if (current.updatedAt > env.updatedAt && current.deviceId !== env.deviceId) {
          throw new SyncTransientError('Uzakta daha yeni bir sürüm var; önce uzlaştırılacak.');
        }
        const etag = existing.headers.get('ETag');
        if (etag) headers['If-Match'] = etag;
      } else {
        this.fail(existing.status, 'kayıt okuma');
      }
      const res = await this.request('PUT', url, { body: JSON.stringify(env), headers });
      if (!res.ok) this.fail(res.status, 'kayıt yazma');
    }
  }

  async getBlob(id: string): Promise<EncryptedPayload | null> {
    const res = await this.request('GET', `${this.root}/blobs/${encodeURIComponent(id)}.json`);
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res.status, 'ses okuma');
    return JSON.parse(await res.text()) as EncryptedPayload;
  }

  async putBlob(id: string, payload: EncryptedPayload): Promise<void> {
    await this.ensureDirs();
    const res = await this.request('PUT', `${this.root}/blobs/${encodeURIComponent(id)}.json`, {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) this.fail(res.status, 'ses yazma');
  }

  async deleteBlob(id: string): Promise<void> {
    const res = await this.request('DELETE', `${this.root}/blobs/${encodeURIComponent(id)}.json`);
    if (!res.ok && res.status !== 404) this.fail(res.status, 'ses silme');
  }
}

// ---------------------------------------------------------------------------
// CloudKit (iOS/macOS özel veritabanı)
// ---------------------------------------------------------------------------

export const CLOUDKIT_PROVISIONING_MESSAGE =
  'Gerçek iCloud/CloudKit provisioning ve Apple Developer entitlement gerekli. Bu sürümde iCloud eşitleme kullanılamaz.';

/** Yerel (Swift) CloudKit özel veritabanı köprüsünün sözleşmesi. */
export interface CloudKitNativeBridge {
  isAccountAvailable: () => Promise<boolean>;
  fetchHeader: () => Promise<VaultSyncHeader | null>;
  saveHeader: (header: VaultSyncHeader) => Promise<void>;
  /** serverChangeToken ile değişiklikleri getirir. */
  fetchChanges: (token: string | null) => Promise<{ records: SyncEnvelope[]; token: string }>;
  saveRecords: (records: SyncEnvelope[]) => Promise<void>;
  fetchAsset: (id: string) => Promise<EncryptedPayload | null>;
  saveAsset: (id: string, payload: EncryptedPayload) => Promise<void>;
  deleteAsset: (id: string) => Promise<void>;
}

export class CloudKitPrivateSyncProvider implements SyncProvider {
  readonly id = 'cloudkit';
  readonly name = 'iCloud (CloudKit)';
  readonly capabilities: SyncProviderCapabilities;

  constructor(private readonly bridge: CloudKitNativeBridge | null) {
    this.capabilities = { requiresProvisioning: bridge === null, supportsBlobs: true };
  }

  private async ready(): Promise<CloudKitNativeBridge> {
    if (!this.bridge) {
      throw new SyncBlockedError(CLOUDKIT_PROVISIONING_MESSAGE);
    }
    if (!(await this.bridge.isAccountAvailable())) {
      throw new SyncBlockedError('iCloud hesabı kullanılamıyor. Cihazda iCloud\'a giriş yapın.');
    }
    return this.bridge;
  }

  async getVaultHeader() {
    return (await this.ready()).fetchHeader();
  }
  async putVaultHeader(header: VaultSyncHeader) {
    await (await this.ready()).saveHeader(header);
  }
  async listChanges(cursor: string | null) {
    const { records, token } = await (await this.ready()).fetchChanges(cursor);
    return { envelopes: records, cursor: token };
  }
  async pushRecords(envelopes: SyncEnvelope[]) {
    await (await this.ready()).saveRecords(envelopes);
  }
  async getBlob(id: string) {
    return (await this.ready()).fetchAsset(id);
  }
  async putBlob(id: string, payload: EncryptedPayload) {
    await (await this.ready()).saveAsset(id, payload);
  }
  async deleteBlob(id: string) {
    await (await this.ready()).deleteAsset(id);
  }
}

// ---------------------------------------------------------------------------
// Bellek içi sahte sağlayıcı (yalnızca testler / sentetik veri)
// ---------------------------------------------------------------------------

export class InMemoryFakeSyncProvider implements SyncProvider {
  readonly id = 'fake';
  readonly name = 'Sahte sağlayıcı';
  readonly capabilities: SyncProviderCapabilities = { requiresProvisioning: false, supportsBlobs: true };

  header: VaultSyncHeader | null = null;
  readonly log: SyncEnvelope[] = [];
  readonly blobs = new Map<string, EncryptedPayload>();
  private readonly seenKeys = new Set<string>();

  /** Test kancaları */
  offline = false;
  failNextPushes = 0;
  pushCalls = 0;
  duplicatePushesIgnored = 0;

  private guard() {
    if (this.offline) throw new SyncOfflineError();
  }

  async getVaultHeader() {
    this.guard();
    return this.header;
  }
  async putVaultHeader(header: VaultSyncHeader) {
    this.guard();
    this.header = header;
  }
  async listChanges(cursor: string | null) {
    this.guard();
    const from = cursor ? Number(cursor) : 0;
    return { envelopes: this.log.slice(from), cursor: String(this.log.length) };
  }
  async pushRecords(envelopes: SyncEnvelope[]) {
    this.guard();
    this.pushCalls += 1;
    if (this.failNextPushes > 0) {
      this.failNextPushes -= 1;
      throw new SyncTransientError('sentetik geçici hata');
    }
    for (const env of envelopes) {
      if (this.seenKeys.has(env.idempotencyKey)) {
        this.duplicatePushesIgnored += 1;
        continue;
      }
      this.seenKeys.add(env.idempotencyKey);
      this.log.push(env);
    }
  }
  async getBlob(id: string) {
    this.guard();
    return this.blobs.get(id) ?? null;
  }
  async putBlob(id: string, payload: EncryptedPayload) {
    this.guard();
    this.blobs.set(id, payload);
  }
  async deleteBlob(id: string) {
    this.guard();
    this.blobs.delete(id);
  }
}
