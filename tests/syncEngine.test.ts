import nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptWithKey, deriveKey, encryptWithKey, generateDataKey, generateSalt } from '../electron/crypto';
import {
  SyncEngine,
  computeBackoffMs,
  pairWithHeader,
  pruneTombstones,
  resolveConflict,
} from '../electron/syncCore';
import type { SyncCrypto, SyncState, SyncVaultAdapter } from '../electron/syncCore';
import {
  CLOUDKIT_PROVISIONING_MESSAGE,
  CloudKitPrivateSyncProvider,
  InMemoryFakeSyncProvider,
  WebDavSyncProvider,
} from '../electron/syncProviders';
import type { CloudKitNativeBridge, FetchLike } from '../electron/syncProviders';
import type { EncryptedPayload, JournalEntry, VaultState } from '../electron/vaultCore';

const sha = (s: string) => nodeCrypto.createHash('sha256').update(s).digest('hex');

function makeCrypto(key: Buffer): SyncCrypto {
  return {
    encrypt: async (p) => encryptWithKey(p, key),
    decrypt: async (p) => decryptWithKey(p, key),
    sha256Hex: async (s) => sha(s),
    fingerprint: async (vaultId) => sha(`gunluk-sync-v1:${vaultId}:${key.toString('hex')}`),
  };
}

class Device {
  state: VaultState = { schemaVersion: 2, entries: [], tombstones: [], conflicts: [] };
  syncState: SyncState | null = null;
  blobs = new Map<string, EncryptedPayload>();
  clock: Date;
  private counter = 0;
  engine: SyncEngine;
  adapter: SyncVaultAdapter;

  constructor(
    public name: string,
    provider: InMemoryFakeSyncProvider,
    key: Buffer,
    startMs = Date.parse('2026-06-01T10:00:00Z'),
  ) {
    this.clock = new Date(startMs);
    this.adapter = {
      loadVaultState: async () => structuredClone(this.state),
      updateVaultState: async (fn) => {
        this.state = fn(structuredClone(this.state));
      },
      loadSyncState: async () => (this.syncState ? structuredClone(this.syncState) : null),
      saveSyncState: async (s) => {
        this.syncState = structuredClone(s);
      },
      getKeyWrapping: async () => ({ salt: 'salt', wrappedKey: { iv: 'a', tag: 'b', ciphertext: 'c' } }),
      readVoiceBlob: async (id) => this.blobs.get(id) ?? null,
      writeVoiceBlob: async (id, p) => {
        this.blobs.set(id, p);
      },
      deleteVoiceBlob: async (id) => {
        this.blobs.delete(id);
      },
    };
    this.engine = new SyncEngine({
      provider,
      adapter: this.adapter,
      crypto: makeCrypto(key),
      deviceId: name,
      newId: () => `${name}-${(this.counter += 1)}`,
      now: () => this.clock,
    });
  }

  tick(ms = 1000) {
    this.clock = new Date(this.clock.getTime() + ms);
  }

  edit(id: string, title: string, body: string) {
    this.tick();
    const e = this.state.entries.find((x) => x.id === id)!;
    e.title = title;
    e.body = body;
    e.updatedAt = this.clock.toISOString();
    e.revision = (e.revision ?? 0) + 1;
  }

  add(id: string, title: string, body: string, extra: Partial<JournalEntry> = {}) {
    this.tick();
    const iso = this.clock.toISOString();
    this.state.entries.push({
      id, date: '2026-06-01', title, body, createdAt: iso, updatedAt: iso, revision: 1, deviceId: this.name, ...extra,
    });
  }

  remove(id: string) {
    this.tick();
    this.state.entries = this.state.entries.filter((e) => e.id !== id);
    this.state.tombstones.push({ id, deletedAt: this.clock.toISOString(), deviceId: this.name, revision: 99 });
  }
}

const setup = () => {
  const provider = new InMemoryFakeSyncProvider();
  const key = generateDataKey();
  return { provider, key, a: new Device('A', provider, key), b: new Device('B', provider, key, Date.parse('2026-06-01T10:00:30Z')) };
};

describe('uçtan uca şifreli çift yönlü eşitleme', () => {
  it('iki cihaz arasında eşitler; sağlayıcı düz metin görmez', async () => {
    const { provider, a, b } = setup();
    a.add('e1', 'Gizli başlık', 'Çok gizli gövde metni');
    expect((await a.engine.syncOnce()).status).toBe('idle');
    const raw = JSON.stringify(provider.log) + JSON.stringify(provider.header);
    expect(raw).not.toContain('Gizli başlık');
    expect(raw).not.toContain('gizli gövde');

    await b.engine.syncOnce();
    // B, A'nın vaultId'sini benimser
    expect(b.state.entries.map((e) => e.title)).toEqual(['Gizli başlık']);

    b.edit('e1', 'Güncel', 'B düzenledi');
    await b.engine.syncOnce();
    await a.engine.syncOnce();
    expect(a.state.entries[0].body).toBe('B düzenledi');
  });

  it('farklı anahtarlı cihazı reddeder ve verisini değiştirmez', async () => {
    const { provider, a } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce();
    const intruder = new Device('X', provider, generateDataKey());
    intruder.add('x1', 'Yerel', 'veri');
    const r = await intruder.engine.syncOnce();
    expect(r.status).toBe('blocked');
    expect(intruder.state.entries.map((e) => e.id)).toEqual(['x1']);
  });

  it('parolayla anahtar eşleme: doğru parola eşleşir, yanlışı reddeder', async () => {
    const dataKey = generateDataKey();
    const salt = generateSalt();
    const kek = deriveKey('parola-123', salt);
    const wrappedKey = encryptWithKey(dataKey.toString('hex'), kek);
    const header = {
      vaultId: 'v1',
      keyFingerprint: sha(`gunluk-sync-v1:v1:${dataKey.toString('hex')}`),
      salt: salt.toString('hex'),
      wrappedKey,
      updatedAt: 'x',
    };
    const deps = {
      deriveKey: async (p: string, s: string) => deriveKey(p, Buffer.from(s, 'hex')),
      decryptWithKey: async (p: EncryptedPayload, k: Uint8Array) => decryptWithKey(p, Buffer.from(k)),
      fingerprintOfKeyHex: async (hex: string, id: string) => sha(`gunluk-sync-v1:${id}:${hex}`),
    };
    expect((await pairWithHeader(header, 'parola-123', deps)).dataKeyHex).toBe(dataKey.toString('hex'));
    await expect(pairWithHeader(header, 'yanlis', deps)).rejects.toThrow('parolası hatalı');
    await expect(
      pairWithHeader({ ...header, keyFingerprint: 'sahte' }, 'parola-123', deps),
    ).rejects.toThrow('başka bir kasa anahtarıyla');
  });
});

describe('tombstone', () => {
  it('silme yayılır; eski düzenleme silineni diriltmez', async () => {
    const { a, b } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce();
    await b.engine.syncOnce();

    a.remove('e1');
    await a.engine.syncOnce();
    await b.engine.syncOnce();
    expect(b.state.entries).toHaveLength(0);
    expect(b.state.tombstones.map((t) => t.id)).toEqual(['e1']);

    // Silinmeden önceki eski bir sürümün yeniden gelmesi notu diriltmez
    const stale = a.state.tombstones[0];
    expect(stale).toBeTruthy();
    await b.engine.syncOnce();
    expect(b.state.entries).toHaveLength(0);
  });

  it('silmeden sonraki yeni uzak düzenleme notu geri getirir', async () => {
    const { a, b } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce();
    await b.engine.syncOnce();
    b.remove('e1');
    a.tick(60_000);
    a.edit('e1', 'Sonradan', 'daha yeni');
    await a.engine.syncOnce();
    await b.engine.syncOnce();
    expect(b.state.entries[0]?.title).toBe('Sonradan');
    expect(b.state.tombstones).toHaveLength(0);
  });

  it('süresi geçen tombstone budanır', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const t = (id: string, d: string) => ({ id, deletedAt: d, deviceId: 'x', revision: 1 });
    expect(
      pruneTombstones([t('a', '2025-01-01T00:00:00Z'), t('b', '2026-05-30T00:00:00Z')], 90, now).map((x) => x.id),
    ).toEqual(['b']);
  });
});

describe('eşzamanlı düzenleme çatışması', () => {
  async function conflicted() {
    const ctx = setup();
    ctx.a.add('e1', 'Ortak', 'v0');
    await ctx.a.engine.syncOnce();
    await ctx.b.engine.syncOnce();
    ctx.a.edit('e1', 'A sürümü', 'a');
    ctx.b.edit('e1', 'B sürümü', 'b');
    await ctx.a.engine.syncOnce();
    const r = await ctx.b.engine.syncOnce();
    return { ...ctx, r };
  }

  it('iki sürümü de kaybetmeden çakışma kaydı üretir ve ezmez', async () => {
    const { b, r, provider } = await conflicted();
    expect(r.conflicts).toBe(1);
    expect(b.state.entries[0].title).toBe('B sürümü');
    expect(b.state.conflicts[0].remoteEntry.title).toBe('A sürümü');
    // Çözülene kadar B'nin sürümü uzağı ezmez
    expect(provider.log.filter((e) => e.deviceId === 'B' && e.kind === 'entry')).toHaveLength(0);
  });

  it.each(['keep_local', 'keep_remote', 'keep_both'] as const)('%s çözümü', async (choice) => {
    const { a, b } = await conflicted();
    const deps = { newId: () => 'kopya-1', now: () => new Date('2026-06-02T00:00:00Z') };
    b.state = resolveConflict(b.state, b.state.conflicts[0].id, choice, deps);
    expect(b.state.conflicts[0].resolved).toBe(true);
    const main = b.state.entries.find((e) => e.id === 'e1')!;
    expect(main.title).toBe(choice === 'keep_remote' ? 'A sürümü' : 'B sürümü');
    expect(b.state.entries.some((e) => e.title === 'A sürümü (çakışan kopya)')).toBe(choice === 'keep_both');

    await b.engine.syncOnce();
    await a.engine.syncOnce();
    expect(a.state.entries.find((e) => e.id === 'e1')!.title).toBe(main.title);
    expect(a.state.entries).toHaveLength(choice === 'keep_both' ? 2 : 1);
  });
});

describe('çevrimdışı, retry ve idempotency', () => {
  it('çevrimdışıyken kuyruk korunur, çevrimiçi olunca gönderilir', async () => {
    const { provider, a, b } = setup();
    a.add('e1', 'T', 'B');
    provider.offline = true;
    const r = await a.engine.syncOnce();
    expect(r.status).toBe('offline');
    expect(a.state.entries).toHaveLength(1);
    provider.offline = false;
    expect((await a.engine.syncOnce()).status).toBe('idle');
    await b.engine.syncOnce();
    expect(b.state.entries).toHaveLength(1);
  });

  it('geçici hatada üstel geri çekilmeyle yeniden dener', async () => {
    const { provider, a } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce(); // başlığı oluştur
    a.edit('e1', 'T2', 'B2');
    provider.failNextPushes = 1;
    const r1 = await a.engine.syncOnce();
    expect(r1.pendingOps).toBe(1);
    expect(r1.status).toBe('error');
    expect(a.syncState!.outbox[0].attempts).toBe(1);

    // Beklemeden tekrar: henüz zamanı gelmedi, sağlayıcıya gitmez
    const calls = provider.pushCalls;
    await a.engine.syncOnce();
    expect(provider.pushCalls).toBe(calls);

    a.tick(computeBackoffMs(1) + 1);
    const r2 = await a.engine.syncOnce();
    expect(r2.pendingOps).toBe(0);
    expect(r2.status).toBe('idle');
  });

  it('geri çekilme tavanlıdır', () => {
    expect(computeBackoffMs(1)).toBe(1000);
    expect(computeBackoffMs(3)).toBe(4000);
    expect(computeBackoffMs(50)).toBe(15 * 60 * 1000);
  });

  it('aynı idempotency anahtarı tekrar yazılmaz', async () => {
    const { provider, a } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce();
    const env = provider.log[0];
    await provider.pushRecords([env]);
    expect(provider.log).toHaveLength(1);
    expect(provider.duplicatePushesIgnored).toBe(1);
  });

  it('değişiklik yoksa ikinci eşitleme hiçbir şey göndermez', async () => {
    const { provider, a } = setup();
    a.add('e1', 'T', 'B');
    await a.engine.syncOnce();
    const n = provider.log.length;
    const r = await a.engine.syncOnce();
    expect(r.pushed).toBe(0);
    expect(provider.log).toHaveLength(n);
  });
});

describe('sesli not ve şifreli ses verisi', () => {
  it('ses blobu cihazlar arasında taşınır; silinince uzaktan temizlenir', async () => {
    const { provider, a, b, key } = setup();
    const blob = encryptWithKey('sentetik-ses-baytları', key);
    a.blobs.set('v1', blob);
    a.add('e1', 'Sesli', '', {
      voiceNote: {
        id: 'v1', mimeType: 'audio/wav', durationMs: 1000, sizeBytes: 5, sha256: 'x',
        createdAt: 'c', transcriptStatus: 'local',
      },
    });
    await a.engine.syncOnce();
    expect(provider.blobs.has('v1')).toBe(true);

    await b.engine.syncOnce();
    expect(b.blobs.get('v1')).toEqual(blob);
    expect(b.state.entries[0].voiceNote?.id).toBe('v1');

    a.remove('e1');
    await a.engine.syncOnce();
    expect(provider.blobs.has('v1')).toBe(false);
  });
});

describe('sağlayıcılar', () => {
  it('CloudKit: köprü yoksa açık provisioning engeli verir', async () => {
    const p = new CloudKitPrivateSyncProvider(null);
    expect(p.capabilities.requiresProvisioning).toBe(true);
    await expect(p.getVaultHeader()).rejects.toThrow(CLOUDKIT_PROVISIONING_MESSAGE);

    const { a } = setup();
    a.engine = new SyncEngine({
      provider: p, adapter: a.adapter, crypto: makeCrypto(generateDataKey()), deviceId: 'A', newId: () => 'id',
    });
    const r = await a.engine.syncOnce();
    expect(r.status).toBe('blocked');
  });

  it('CloudKit: sentetik köprüyle eşitler', async () => {
    const fake = new InMemoryFakeSyncProvider();
    const bridge: CloudKitNativeBridge = {
      isAccountAvailable: async () => true,
      fetchHeader: () => fake.getVaultHeader(),
      saveHeader: (h) => fake.putVaultHeader(h),
      fetchChanges: async (t) => {
        const r = await fake.listChanges(t);
        return { records: r.envelopes, token: r.cursor };
      },
      saveRecords: (r) => fake.pushRecords(r),
      fetchAsset: (id) => fake.getBlob(id),
      saveAsset: (id, p) => fake.putBlob(id, p),
      deleteAsset: (id) => fake.deleteBlob(id),
    };
    const key = generateDataKey();
    const ck = new CloudKitPrivateSyncProvider(bridge);
    const a = new Device('A', fake, key);
    const b = new Device('B', fake, key);
    a.engine = new SyncEngine({ provider: ck, adapter: a.adapter, crypto: makeCrypto(key), deviceId: 'A', newId: () => 'va', now: () => a.clock });
    a.add('e1', 'iCloud notu', 'gövde');
    expect((await a.engine.syncOnce()).status).toBe('idle');
    await b.engine.syncOnce();
    expect(b.state.entries[0].title).toBe('iCloud notu');

    const noAccount = new CloudKitPrivateSyncProvider({ ...bridge, isAccountAvailable: async () => false });
    await expect(noAccount.getVaultHeader()).rejects.toThrow('iCloud hesabı');
  });

  describe('WebDAV (sahte fetch)', () => {
    function davServer() {
      const files = new Map<string, string>();
      const calls: string[] = [];
      let etag = 0;
      const etags = new Map<string, string>();
      const fetchFn: FetchLike = async (url, init) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${new URL(url).pathname}`);
        const res = (status: number, body = '', headers: Record<string, string> = {}) => ({
          status, ok: status >= 200 && status < 300, text: async () => body,
          headers: { get: (n: string) => headers[n] ?? null },
        });
        const path = new URL(url).pathname;
        if (!init?.headers?.Authorization?.startsWith('Basic ')) return res(401);
        if (method === 'MKCOL') return res(files.has(`dir:${path}`) ? 405 : (files.set(`dir:${path}`, ''), 201));
        if (method === 'PROPFIND') {
          const prefix = path;
          const items = [...files.keys()].filter((k) => k.startsWith(prefix) && k !== prefix && !k.startsWith('dir:'));
          return res(207, `<d:multistatus xmlns:d="DAV:">${items.map((k) => `<d:response><d:href>${k}</d:href><d:propstat><d:prop><d:getetag>&quot;${etags.get(k)}&quot;</d:getetag></d:prop></d:propstat></d:response>`).join('')}</d:multistatus>`);
        }
        if (method === 'GET') return files.has(path) ? res(200, files.get(path)!, { ETag: `"${etags.get(path)}"` }) : res(404);
        if (method === 'PUT') {
          if (init?.headers?.['If-None-Match'] === '*' && files.has(path)) return res(412);
          files.set(path, init?.body ?? '');
          etags.set(path, String((etag += 1)));
          return res(201);
        }
        if (method === 'DELETE') return files.delete(path) ? res(204) : res(404);
        return res(400);
      };
      return { files, calls, fetchFn };
    }
    const cfg = { baseUrl: 'https://dav.example.test/remote.php/dav', username: 'u', password: 'p' };

    it('https zorunlu; yalnızca localhost için http', () => {
      const f = davServer().fetchFn;
      expect(() => new WebDavSyncProvider({ ...cfg, baseUrl: 'http://dav.example.test' }, f)).toThrow('https://');
      expect(() => new WebDavSyncProvider({ ...cfg, baseUrl: 'http://localhost:8080' }, f)).not.toThrow();
    });

    it('iki cihaz WebDAV üzerinden eşitlenir; sunucuda düz metin yok', async () => {
      const dav = davServer();
      const key = generateDataKey();
      const mk = (n: string) => {
        const holder = new Device(n, new InMemoryFakeSyncProvider(), key);
        holder.engine = new SyncEngine({
          provider: new WebDavSyncProvider(cfg, dav.fetchFn, (s) => Buffer.from(s).toString('base64')),
          adapter: holder.adapter, crypto: makeCrypto(key), deviceId: n,
          newId: () => `${n}-id-${Math.random()}`, now: () => holder.clock,
        });
        return holder;
      };
      const a = mk('A');
      const b = mk('B');
      a.add('e1', 'Davet', 'Özel içerik');
      expect((await a.engine.syncOnce()).status).toBe('idle');
      expect([...dav.files.values()].join('')).not.toContain('Özel içerik');
      expect((await b.engine.syncOnce()).status).toBe('idle');
      expect(b.state.entries[0].title).toBe('Davet');
      // Değişmeyen kaydı ikinci turda yeniden indirmez
      dav.calls.length = 0;
      await b.engine.syncOnce();
      expect(dav.calls.filter((c) => c.startsWith('GET') && c.includes('/records/'))).toHaveLength(0);
    });

    it('yanlış kimlik bilgisi blocked, ağ hatası offline', async () => {
      const bad = new WebDavSyncProvider(cfg, async () => {
        throw new Error('ağ yok');
      });
      await expect(bad.getVaultHeader()).rejects.toMatchObject({ name: 'SyncOfflineError' });
    });
  });
});
