import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPLICIT_REKEY_CONFIRM_ERROR,
  NO_REMOTE_VAULT_ERROR,
  rekeyAndJoinCloudKitVault,
} from '../electron/cloudkitJoin';
import * as nodeCryptoLib from '../electron/crypto';
import { JournalStorage } from '../electron/storage';
import { SyncEngine, SyncOfflineError } from '../electron/syncCore';
import { CloudKitPrivateSyncProvider, InMemoryFakeSyncProvider } from '../electron/syncProviders';
import type { CloudKitNativeBridge } from '../electron/syncProviders';
import { createSyntheticWavAudio } from '../electron/voiceCore';
import { MobileJournalStorage } from '../src/mobile/storage';
import type { FileStore } from '../src/mobile/storage';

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

function fakeBridge(store: InMemoryFakeSyncProvider, opts: { offline?: boolean } = {}): CloudKitNativeBridge {
  return {
    isAccountAvailable: async () => {
      if (opts.offline) throw new SyncOfflineError();
      return true;
    },
    fetchHeader: async () => {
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-rekey-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('iki bağımsız v1/v2 kasa kayıpsız birleştirme ve sayısal önizleme', () => {
  it('farklı parolalı v1 ve v2 kasaları birleştirir: eş ID çatışmasında ikisini saklar, aynısını tekilleştirir, ses bloblarını korur', async () => {
    // 1) Eski v1 kasa (bağımsız parola 1)
    const v1Dir = path.join(dir, 'v1-mac');
    fs.mkdirSync(v1Dir, { recursive: true });
    const salt1 = nodeCryptoLib.generateSalt();
    const key1 = nodeCryptoLib.generateDataKey();
    const sharedSameId = 'same-entry-id';
    const sharedConflictId = 'conflict-entry-id';
    const v1Entries = [
      {
        id: 'mac-only-1',
        date: '2025-05-01',
        title: 'Mac Eski Notu',
        body: 'Yalnızca Mac v1 kasasında',
        createdAt: '2025-05-01T09:00:00.000Z',
        updatedAt: '2025-05-01T09:00:00.000Z',
      },
      {
        id: sharedSameId,
        date: '2025-05-02',
        title: 'Ortak Aynı Not',
        body: 'İçerik birebir aynı',
        createdAt: '2025-05-02T09:00:00.000Z',
        updatedAt: '2025-05-02T09:00:00.000Z',
      },
      {
        id: sharedConflictId,
        date: '2025-05-03',
        title: 'Çakışan Not',
        body: 'Mac sürümü farklı',
        createdAt: '2025-05-03T09:00:00.000Z',
        updatedAt: '2025-05-03T09:00:00.000Z',
      },
    ];
    fs.writeFileSync(
      path.join(v1Dir, 'meta.json'),
      JSON.stringify({
        version: 1,
        salt: salt1.toString('hex'),
        wrappedKey: nodeCryptoLib.encryptWithKey(key1.toString('hex'), nodeCryptoLib.deriveKey('mac-parola-1', salt1)),
        biometricEnabled: false,
        autoLockMinutes: 5,
      }),
    );
    fs.writeFileSync(
      path.join(v1Dir, 'vault.enc'),
      JSON.stringify(nodeCryptoLib.encryptWithKey(JSON.stringify({ entries: v1Entries }), key1)),
    );

    const mac = new JournalStorage(v1Dir);
    expect(mac.unlockWithPassword('mac-parola-1')).toBe(true);

    // 2) Bağımsız v2 iPhone kasası (farklı parola 2 + sesli not + eş ID çakışma + aynı not)
    let idSeq = 0;
    const fixedIds = [sharedSameId, sharedConflictId, 'iphone-voice-id', 'iphone-only-voice'];
    let useFixed = false;
    const iphone = new MobileJournalStorage(memoryFiles(), undefined, {
      newId: () => (useFixed ? (fixedIds[idSeq++] ?? nodeCrypto.randomUUID()) : nodeCrypto.randomUUID()),
    });
    await iphone.setup('iphone-parola-2');
    await iphone.getDeviceId(); // syncState deviceId + vaultId ilk kez üretilsin
    useFixed = true;
    await iphone.createEntry({
      date: '2025-05-02',
      title: 'Ortak Aynı Not',
      body: 'İçerik birebir aynı',
    });
    await iphone.createEntry({
      date: '2025-05-03',
      title: 'Çakışan Not',
      body: 'iPhone sürümü bambaşka',
    });
    const wav = createSyntheticWavAudio(350);
    const voice = await iphone.saveVoiceAudio(wav, {
      mimeType: 'audio/wav',
      durationMs: 350,
      transcriptStatus: 'local',
    });
    await iphone.createEntry({
      date: '2025-05-04',
      title: 'iPhone Sesli Not',
      body: 'iPhone Türkçe transkript',
      voiceNote: voice,
    });

    const iphoneBundle = await iphone.exportBundle();

    // 3) Salt sayısal önizleme — düz metin veya parola içermez
    const preview = mac.previewBundleImport(iphoneBundle, 'iphone-parola-2');
    expect(preview).toEqual({
      totalIncoming: 3,
      toAdd: 1,
      toDeduplicate: 1,
      conflictsToKeepBoth: 1,
      voiceBlobsIncoming: 1,
    });
    expect(JSON.stringify(preview)).not.toContain('iPhone');
    expect(JSON.stringify(preview)).not.toContain('iphone-parola-2');

    // Yanlış parolada önizleme fail-closed
    expect(() => mac.previewBundleImport(iphoneBundle, 'yanlis')).toThrow('çözülemedi');

    // 4) Kayıpsız birleştirme
    const res = mac.importBundleLossless(iphoneBundle, 'iphone-parola-2');
    expect(res).toMatchObject({
      added: 1,
      unchanged: 1,
      conflictsKeptBoth: 1,
      voiceImported: 1,
    });

    const all = mac.listEntries();
    expect(all).toHaveLength(5); // 3 mevcut + 1 yeni sesli + 1 çakışan kopya
    expect(all.some((e) => e.body === 'Mac sürümü farklı')).toBe(true);
    expect(all.some((e) => e.body === 'iPhone sürümü bambaşka')).toBe(true);
    expect(Buffer.from(mac.loadVoiceAudio(voice.id).bytes).equals(Buffer.from(wav))).toBe(true);

    // 5) Yinelenen import: tekrar çalıştırınca çoğaltma yapmaz
    const res2 = mac.importBundleLossless(iphoneBundle, 'iphone-parola-2');
    expect(res2.added).toBe(0);
    expect(res2.conflictsKeptBoth).toBe(0);
    expect(mac.listEntries()).toHaveLength(5);

    // 6) Kaynak iPhone kasasına hiç dokunulmadı
    expect(await iphone.listEntries()).toHaveLength(3);
  });
});

describe('mevcut (initialized) cihaz için kontrollü rekey + doğrulanmış rollback', () => {
  async function seedMacCloudVault() {
    const store = new InMemoryFakeSyncProvider();
    const bridge = fakeBridge(store);
    const mac = new JournalStorage(path.join(dir, 'mac-main'));
    mac.setup('mac-ana-parola');
    mac.createEntry({ title: 'Mac Ana Not', body: 'Buluttaki ana kasa notu' });
    const engine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await engine.syncOnce()).status).toBe('idle');
    return { store, bridge, mac, macEngine: engine };
  }

  it('açık onay, yanlış parola, çevrimdışı ve boş uzak başlık durumlarında fail-closed', async () => {
    const { store, bridge } = await seedMacCloudVault();
    const local = new JournalStorage(path.join(dir, 'existing-local'));
    local.setup('eski-yerel-parola');
    local.createEntry({ title: 'Korunan Yerel Not', body: 'Kaybolmamalı' });

    // 1) Açık onay yok
    await expect(
      rekeyAndJoinCloudKitVault({
        remotePassword: 'mac-ana-parola',
        confirmedExplicitly: false,
        bridge,
        storage: local,
        newId: () => nodeCrypto.randomUUID(),
      }),
    ).rejects.toThrow(EXPLICIT_REKEY_CONFIRM_ERROR);

    // 2) Yanlış uzak parola
    await expect(
      rekeyAndJoinCloudKitVault({
        remotePassword: 'yanlis-uzak-parola',
        confirmedExplicitly: true,
        bridge,
        storage: local,
        newId: () => nodeCrypto.randomUUID(),
      }),
    ).rejects.toThrow('parolası hatalı');

    // 3) Çevrimdışı
    await expect(
      rekeyAndJoinCloudKitVault({
        remotePassword: 'mac-ana-parola',
        confirmedExplicitly: true,
        bridge: fakeBridge(store, { offline: true }),
        storage: local,
        newId: () => nodeCrypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ name: 'SyncOfflineError' });

    // 4) Uzakta başlık yok
    await expect(
      rekeyAndJoinCloudKitVault({
        remotePassword: 'mac-ana-parola',
        confirmedExplicitly: true,
        bridge: fakeBridge(new InMemoryFakeSyncProvider()),
        storage: local,
        newId: () => nodeCrypto.randomUUID(),
      }),
    ).rejects.toThrow(NO_REMOTE_VAULT_ERROR);

    // Eski kasa ve parola hiç değişmedi
    expect(local.hasRollbackSnapshot()).toBe(false);
    local.lock();
    expect(local.unlockWithPassword('eski-yerel-parola')).toBe(true);
    expect(local.listEntries().map((e) => e.title)).toEqual(['Korunan Yerel Not']);
  });

  it('yarım kalan yazım hatasında otomatik geri yükler; veri kaybı olmaz', async () => {
    const { store } = await seedMacCloudVault();
    const local = new JournalStorage(path.join(dir, 'half-write'));
    local.setup('eski-parola');
    const wav = createSyntheticWavAudio(250);
    const voice = local.saveVoiceAudio(wav, {
      mimeType: 'audio/wav',
      durationMs: 250,
      transcriptStatus: 'local',
    });
    local.createEntry({ title: 'Yarım Yazım Test Notu', body: 'Korunmalı', voiceNote: voice });

    await expect(
      local.rekeyToSyncHeader('mac-ana-parola', store.header!, {
        beforeFinalWrite: () => {
          throw new Error('simüle disk hatası');
        },
      }),
    ).rejects.toThrow('simüle disk hatası');

    // Eski parola ve ses verisi eksiksiz çalışır
    local.lock();
    expect(local.unlockWithPassword('eski-parola')).toBe(true);
    expect(local.listEntries().map((e) => e.title)).toEqual(['Yarım Yazım Test Notu']);
    expect(Buffer.from(local.loadVoiceAudio(voice.id).bytes).equals(Buffer.from(wav))).toBe(true);
  });

  it('başarılı rekey + ilk eşitleme (mobil): ses+not korunur, Mac ile eşitlenir ve rollback ile geri alınabilir', async () => {
    const { bridge, mac, macEngine } = await seedMacCloudVault();
    const iphone = new MobileJournalStorage(memoryFiles());
    await iphone.setup('iphone-eski-parola');
    const wav = createSyntheticWavAudio(300);
    const voice = await iphone.saveVoiceAudio(wav, {
      mimeType: 'audio/wav',
      durationMs: 300,
      transcriptStatus: 'local',
    });
    await iphone.createEntry({
      title: 'iPhone Yerel Sesli Not',
      body: 'Eski kasadan taşındı',
      voiceNote: voice,
    });

    const { snapshot, syncReport } = await rekeyAndJoinCloudKitVault({
      remotePassword: 'mac-ana-parola',
      confirmedExplicitly: true,
      bridge,
      storage: iphone,
      newId: () => nodeCrypto.randomUUID(),
    });

    expect(snapshot.entryCount).toBe(1);
    expect(snapshot.voiceCount).toBe(1);
    expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(syncReport.status).toBe('idle');
    expect(await iphone.hasRollbackSnapshot()).toBe(true);

    // iPhone her iki notu da görür ve artık ortak parolayla açılır
    expect((await iphone.listEntries()).map((e) => e.title).sort()).toEqual([
      'Mac Ana Not',
      'iPhone Yerel Sesli Not',
    ]);
    iphone.lock();
    expect(await iphone.unlockWithPassword('mac-ana-parola')).toBe(true);
    expect(Buffer.from((await iphone.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(wav))).toBe(true);

    // Mac de iPhone'dan taşınan sesli notu alır
    await macEngine.syncOnce();
    expect(mac.listEntries().map((e) => e.title).sort()).toEqual([
      'Mac Ana Not',
      'iPhone Yerel Sesli Not',
    ]);
    expect(Buffer.from(mac.loadVoiceAudio(voice.id).bytes).equals(Buffer.from(wav))).toBe(true);

    // Rollback snapshot: yanlış eski parola reddedilir, doğru eski parolayla eski kasa geri döner
    await expect(iphone.restoreFromRollbackSnapshot('yanlis')).rejects.toThrow('açılamadı');
    expect(await iphone.restoreFromRollbackSnapshot('iphone-eski-parola')).toBe(true);
    iphone.lock();
    expect(await iphone.unlockWithPassword('iphone-eski-parola')).toBe(true);
    expect((await iphone.listEntries()).map((e) => e.title)).toEqual(['iPhone Yerel Sesli Not']);
    expect(Buffer.from((await iphone.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(wav))).toBe(true);
  });
});

describe('Mac üretim entitlement least-privilege doğrulaması', () => {
  it('STT helper sıfır yetkili; ana ve CloudKit entitlement dosyalarında kamera/BT/USB/konum yok', () => {
    const forbidden = [
      'device.camera',
      'device.bluetooth',
      'device.usb',
      'personal-information.location',
      'personal-information.addressbook',
      'personal-information.calendars',
      'personal-information.photos',
    ];
    const files = [
      'build/entitlements.mac.plist',
      'build/entitlements.mac.test.plist',
      'build/entitlements.mac.cloudkit-helper.plist',
      'build/entitlements.mac.cloudkit-helper.test.plist',
      'build/entitlements.mac.stt-helper.plist',
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      for (const bad of forbidden) {
        expect(text).not.toContain(bad);
      }
    }
    const sttPlist = fs.readFileSync(
      path.join(process.cwd(), 'build/entitlements.mac.stt-helper.plist'),
      'utf8',
    );
    expect(sttPlist).toContain('<dict/>');
    expect(sttPlist).not.toContain('icloud');
    expect(sttPlist).not.toContain('audio-input');

    for (const cfg of ['electron-builder.yml', 'electron-builder.test.yml']) {
      const yml = fs.readFileSync(path.join(process.cwd(), cfg), 'utf8');
      expect(yml).toContain('hardenedRuntime: true');
      expect(yml).toContain('gunluk-cloudkit-helper');
      expect(yml).toContain('gunluk-stt-helper');
    }
  });
});

describe('son güvenlik denetimi regresyon testleri', () => {
  it('rollback snapshot değişmezdir (immutable): tekrarında eskisini ezmez, hatada silmez', () => {
    const s = new JournalStorage(path.join(dir, 'imm-snap'));
    s.setup('parola-1');
    const wav = createSyntheticWavAudio(250);
    const voice = s.saveVoiceAudio(wav, {
      mimeType: 'audio/wav',
      durationMs: 250,
      transcriptStatus: 'local',
    });
    s.createEntry({ title: 'İlk', body: 'v1', voiceNote: voice });

    const snap1 = s.createVerifiedRollbackSnapshot();
    const firstContent = fs.readFileSync(path.join(dir, 'imm-snap', snap1.fileName), 'utf8');

    s.createEntry({ title: 'İkinci', body: 'v2' });
    const snap2 = s.createVerifiedRollbackSnapshot();
    expect(snap2.fileName).not.toBe(snap1.fileName);
    expect(s.listRollbackSnapshots()).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'imm-snap', snap1.fileName), 'utf8')).toBe(firstContent);

    // Ses dosyası silinirse yeni snapshot fail-closed olur ama ilk iki snapshot korunur
    fs.rmSync(path.join(dir, 'imm-snap', 'voice', `${voice.id}.enc`));
    expect(() => s.createVerifiedRollbackSnapshot()).toThrow('Eksik yerel ses dosyası');
    expect(s.listRollbackSnapshots()).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'imm-snap', snap1.fileName), 'utf8')).toBe(firstContent);
  });

  it('eksik yerel ses blobunda rekey fail-closed olur; meta ve kasa değişmez', async () => {
    const store = new InMemoryFakeSyncProvider();
    const bridge = fakeBridge(store);
    const mac = new JournalStorage(path.join(dir, 'mac-ok'));
    mac.setup('mac-parola');
    mac.createEntry({ title: 'Mac', body: 'Not' });
    const macEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    await macEngine.syncOnce();

    const broken = new JournalStorage(path.join(dir, 'broken-voice'));
    broken.setup('yerel-parola');
    const voice = broken.saveVoiceAudio(createSyntheticWavAudio(200), {
      mimeType: 'audio/wav',
      durationMs: 200,
      transcriptStatus: 'local',
    });
    broken.createEntry({ title: 'Sesli', body: 'Metin', voiceNote: voice });
    // Yerel ses dosyasını diskten kaldır
    fs.rmSync(path.join(dir, 'broken-voice', 'voice', `${voice.id}.enc`));

    await expect(
      rekeyAndJoinCloudKitVault({
        remotePassword: 'mac-parola',
        confirmedExplicitly: true,
        bridge,
        storage: broken,
        newId: () => nodeCrypto.randomUUID(),
      }),
    ).rejects.toThrow('Eksik yerel ses dosyası');

    broken.lock();
    expect(broken.unlockWithPassword('yerel-parola')).toBe(true);
    expect(broken.hasRollbackSnapshot()).toBe(false);
  });

  it('mobil yarım yazım hatasında biyometri anahtarı, sync-config ve kasa tutarlı geri döner', async () => {
    const store = new InMemoryFakeSyncProvider();
    const bridge = fakeBridge(store);
    const mac = new JournalStorage(path.join(dir, 'mac-bio'));
    mac.setup('mac-parola');
    const macEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    await macEngine.syncOnce();

    const files = memoryFiles();
    let keychainSecret: string | null = null;
    const biometrics = {
      isAvailable: async () => true,
      save: async (s: string) => {
        keychainSecret = s;
      },
      load: async () => keychainSecret ?? '',
      clear: async () => {
        keychainSecret = null;
      },
    };
    const mobile = new MobileJournalStorage(files, biometrics);
    await mobile.setup('eski-mobil-parola', true);
    await mobile.saveSyncConfig({ kind: 'webdav', baseUrl: 'https://dav.example.test' });
    await mobile.createEntry({ title: 'Biyometrik Not', body: 'Korunmalı' });
    const oldSecret = keychainSecret;

    await expect(
      mobile.rekeyToSyncHeader('mac-parola', store.header!, {
        beforeFinalWrite: () => {
          throw new Error('simüle mobil çökme');
        },
      }),
    ).rejects.toThrow('simüle mobil çökme');

    expect(keychainSecret).toBe(oldSecret);
    expect(await mobile.loadSyncConfig<{ kind: string }>()).toMatchObject({ kind: 'webdav' });
    mobile.lock();
    expect(await mobile.unlockWithBiometric('test')).toBe(true);
    expect((await mobile.listEntries()).map((e) => e.title)).toEqual(['Biyometrik Not']);
  });

  it('initialized rekey sırasında eş ID + farklı içerik çakışmasında iki sürüm de korunur ve tekrar idempotenttir', async () => {
    const store = new InMemoryFakeSyncProvider();
    const bridge = fakeBridge(store);
    const sharedId = 'shared-rekey-conflict-id';

    let macSeq = 0;
    const mac = new JournalStorage(path.join(dir, 'mac-conflict'), undefined, {
      newId: () => (macSeq++ === 2 ? sharedId : nodeCrypto.randomUUID()),
    });
    mac.setup('mac-parola');
    mac.createEntry({ date: '2026-06-10', title: 'Aynı Gün', body: 'Mac sürümü' });
    const macEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    await macEngine.syncOnce();

    let ipSeq = 0;
    const iphone = new MobileJournalStorage(memoryFiles(), undefined, {
      newId: () => (ipSeq++ === 2 ? sharedId : nodeCrypto.randomUUID()),
    });
    await iphone.setup('iphone-eski-parola');
    await iphone.createEntry({ date: '2026-06-10', title: 'Aynı Gün', body: 'iPhone sürümü' });

    const { syncReport } = await rekeyAndJoinCloudKitVault({
      remotePassword: 'mac-parola',
      confirmedExplicitly: true,
      bridge,
      storage: iphone,
      newId: () => nodeCrypto.randomUUID(),
    });

    expect(syncReport.conflicts).toBe(1);
    const conflicts = await iphone.listConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].localEntry.body).toBe('iPhone sürümü');
    expect(conflicts[0].remoteEntry.body).toBe('Mac sürümü');

    // İkisini de tut → her iki cihazda da 2 kayıt olur, tekrar sync çoğaltma yapmaz
    await iphone.resolveConflict(conflicts[0].id, 'keep_both');
    const ipEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(bridge),
      adapter: iphone.createSyncAdapter(),
      crypto: iphone.createSyncCrypto(),
      deviceId: await iphone.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    await ipEngine.syncOnce();
    await macEngine.syncOnce();
    await ipEngine.syncOnce(); // tekrar idempotent

    expect((await iphone.listEntries()).map((e) => e.body).sort()).toEqual([
      'Mac sürümü',
      'iPhone sürümü',
    ]);
    expect(mac.listEntries().map((e) => e.body).sort()).toEqual(['Mac sürümü', 'iPhone sürümü']);
  });
});
