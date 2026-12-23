import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALREADY_INITIALIZED_JOIN_ERROR,
  NO_REMOTE_VAULT_ERROR,
  joinExistingCloudKitVault,
} from '../electron/cloudkitJoin';
import { JournalStorage } from '../electron/storage';
import { SyncEngine, SyncOfflineError } from '../electron/syncCore';
import { CloudKitPrivateSyncProvider, InMemoryFakeSyncProvider } from '../electron/syncProviders';
import type { CloudKitNativeBridge } from '../electron/syncProviders';
import { createSyntheticWavAudio } from '../electron/voiceCore';
import { MobileJournalStorage } from '../src/mobile/storage';
import type { BiometricStore, FileStore } from '../src/mobile/storage';

function memoryFiles(): FileStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    read: async (n) => data.get(n) ?? null,
    write: async (n, c) => {
      data.set(n, c);
    },
    remove: async (n) => {
      data.delete(n);
    },
  };
}

function fakeCloudKitBridge(store: InMemoryFakeSyncProvider, opts: { offline?: boolean; onFetchHeader?: () => Promise<void> } = {}): CloudKitNativeBridge {
  return {
    isAccountAvailable: async () => {
      if (opts.offline) throw new SyncOfflineError();
      return true;
    },
    fetchHeader: async () => {
      if (opts.onFetchHeader) await opts.onFetchHeader();
      if (opts.offline) throw new SyncOfflineError();
      return store.getVaultHeader();
    },
    saveHeader: (h) => store.putVaultHeader(h),
    fetchChanges: async (t) => {
      const r = await store.listChanges(t);
      return { records: r.envelopes, token: r.cursor };
    },
    saveRecords: (r) => store.pushRecords(r),
    fetchAsset: (id) => store.getBlob(id),
    saveAsset: (id, p) => store.putBlob(id, p),
    deleteAsset: (id) => store.deleteBlob(id),
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-join-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('mevcut iCloud kasasına katılma (joinExistingCloudKitVault)', () => {
  async function seedRemoteVault() {
    const store = new InMemoryFakeSyncProvider();
    const bridge = fakeCloudKitBridge(store);
    const mac = new JournalStorage(path.join(dir, 'source-mac'));
    mac.setup('gizli-parola-42');
    const wav = createSyntheticWavAudio(400);
    const voice = mac.saveVoiceAudio(wav, {
      mimeType: 'audio/wav',
      durationMs: 400,
      transcriptStatus: 'local',
    });
    mac.createEntry({ title: 'Buluttaki Sesli Not', body: 'Sentetik transkript', voiceNote: voice });
    mac.createEntry({ title: 'Düz Metin Notu', body: 'Sadece metin' });

    const engine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await engine.syncOnce()).status).toBe('idle');
    return { store, bridge, wav, voiceId: voice.id };
  }

  it('boş mobil cihaz doğru parolayla katılır, config kaydeder ve not+sesi indirir', async () => {
    const { bridge, wav, voiceId } = await seedRemoteVault();
    const files = memoryFiles();
    let bioSaved: string | null = null;
    const bio: BiometricStore = {
      isAvailable: async () => true,
      save: async (s) => {
        bioSaved = s;
      },
      load: async () => bioSaved ?? '',
      clear: async () => {
        bioSaved = null;
      },
    };
    const mobile = new MobileJournalStorage(files, bio);

    const { syncReport } = await joinExistingCloudKitVault({
      password: 'gizli-parola-42',
      enableBiometric: true,
      bridge,
      storage: mobile,
      newId: () => nodeCrypto.randomUUID(),
      biometricAvailable: true,
    });

    expect(syncReport.status).toBe('idle');
    expect(await mobile.isInitialized()).toBe(true);
    expect(mobile.isUnlocked()).toBe(true);
    expect(bioSaved).toBeTruthy();
    expect(await mobile.loadSyncConfig<{ kind: string }>()).toEqual({ kind: 'cloudkit' });
    expect((await mobile.listEntries()).map((e) => e.title).sort()).toEqual([
      'Buluttaki Sesli Not',
      'Düz Metin Notu',
    ]);
    expect(Buffer.from((await mobile.loadVoiceAudio(voiceId)).bytes).equals(Buffer.from(wav))).toBe(true);
  });

  it('boş masaüstü cihazı da doğru parolayla katılır ve notları indirir', async () => {
    const { bridge } = await seedRemoteVault();
    const desktop2 = new JournalStorage(path.join(dir, 'target-mac'));
    const { syncReport } = await joinExistingCloudKitVault({
      password: 'gizli-parola-42',
      enableBiometric: false,
      bridge,
      storage: desktop2,
      newId: () => nodeCrypto.randomUUID(),
      biometricAvailable: false,
    });
    expect(syncReport.status).toBe('idle');
    expect(desktop2.isInitialized()).toBe(true);
    expect(desktop2.loadSyncConfig<{ kind: string }>()).toEqual({ kind: 'cloudkit' });
    expect(desktop2.listEntries()).toHaveLength(2);
  });

  it('yanlış parolada fail-closed: yerel kasa oluşmaz, dosya yazılmaz', async () => {
    const { bridge } = await seedRemoteVault();
    const files = memoryFiles();
    const mobile = new MobileJournalStorage(files);

    await expect(
      joinExistingCloudKitVault({
        password: 'yanlis-parola',
        enableBiometric: false,
        bridge,
        storage: mobile,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toThrow('parolası hatalı');

    expect(await mobile.isInitialized()).toBe(false);
    expect(mobile.isUnlocked()).toBe(false);
    expect(files.data.size).toBe(0);
  });

  it('çevrimdışı durumda fail-closed: kasa oluşmaz', async () => {
    const { store } = await seedRemoteVault();
    const offlineBridge = fakeCloudKitBridge(store, { offline: true });
    const files = memoryFiles();
    const mobile = new MobileJournalStorage(files);

    await expect(
      joinExistingCloudKitVault({
        password: 'gizli-parola-42',
        enableBiometric: false,
        bridge: offlineBridge,
        storage: mobile,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toMatchObject({ name: 'SyncOfflineError' });

    expect(await mobile.isInitialized()).toBe(false);
    expect(files.data.size).toBe(0);
  });

  it('uzakta kasa başlığı yoksa fail-closed: kasa oluşmaz', async () => {
    const emptyStore = new InMemoryFakeSyncProvider();
    const files = memoryFiles();
    const mobile = new MobileJournalStorage(files);

    await expect(
      joinExistingCloudKitVault({
        password: 'gizli-parola-42',
        enableBiometric: false,
        bridge: fakeCloudKitBridge(emptyStore),
        storage: mobile,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toThrow(NO_REMOTE_VAULT_ERROR);

    expect(await mobile.isInitialized()).toBe(false);
    expect(files.data.size).toBe(0);
  });

  it('cihazda kasa zaten varsa fail-closed: mevcut veri kaybolmaz', async () => {
    const { bridge } = await seedRemoteVault();
    const existing = new JournalStorage(path.join(dir, 'existing-mac'));
    existing.setup('yerel-parola');
    existing.createEntry({ title: 'Yerel Değerli Not', body: 'Asla silinmemeli' });

    await expect(
      joinExistingCloudKitVault({
        password: 'gizli-parola-42',
        enableBiometric: false,
        bridge,
        storage: existing,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toThrow(ALREADY_INITIALIZED_JOIN_ERROR);

    expect(existing.listEntries().map((e) => e.title)).toEqual(['Yerel Değerli Not']);
  });

  it('yarış (race) durumu: başlık okunurken yerel kasa oluşturulursa ezmez', async () => {
    const { store } = await seedRemoteVault();
    const files = memoryFiles();
    const mobile = new MobileJournalStorage(files);
    const racingBridge = fakeCloudKitBridge(store, {
      onFetchHeader: async () => {
        // Ağ beklemesi sırasında kullanıcı yeni yerel kasa oluşturdu
        await mobile.setup('yerel-parola');
        await mobile.createEntry({ title: 'Yarışta Korunan Not', body: 'Yerel veri' });
      },
    });

    await expect(
      joinExistingCloudKitVault({
        password: 'gizli-parola-42',
        enableBiometric: false,
        bridge: racingBridge,
        storage: mobile,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toThrow(ALREADY_INITIALIZED_JOIN_ERROR);

    expect((await mobile.listEntries()).map((e) => e.title)).toEqual(['Yarışta Korunan Not']);
  });

  it('köprü yoksa (provisioning/platform dışı) fail-closed', async () => {
    const mobile = new MobileJournalStorage(memoryFiles());
    await expect(
      joinExistingCloudKitVault({
        password: 'gizli-parola-42',
        enableBiometric: false,
        bridge: null,
        storage: mobile,
        newId: () => nodeCrypto.randomUUID(),
        biometricAvailable: false,
      }),
    ).rejects.toMatchObject({ name: 'SyncBlockedError' });
    expect(await mobile.isInitialized()).toBe(false);
  });
});
