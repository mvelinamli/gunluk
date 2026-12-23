import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as nodeCryptoLib from '../electron/crypto';
import { JournalStorage } from '../electron/storage';
import { SyncEngine } from '../electron/syncCore';
import { InMemoryFakeSyncProvider } from '../electron/syncProviders';
import type { EncryptedPayload } from '../electron/vaultCore';
import { createSyntheticWavAudio } from '../electron/voiceCore';
import * as mobileCrypto from '../src/mobile/crypto';
import { FileStore, MobileJournalStorage } from '../src/mobile/storage';

const INFO = {
  mimeType: 'audio/wav',
  durationMs: 1000,
  transcriptStatus: 'local' as const,
  sttEngine: 'fake-local-stt',
  sttLocale: 'tr-TR',
};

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

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-voice-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('masaüstü: şifreli sesli not', () => {
  it('sesi şifreli saklar, geri çözer; kilitliyken reddeder', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const audio = createSyntheticWavAudio(1000);
    const voice = s.saveVoiceAudio(audio, INFO);
    const entry = s.createEntry({ title: 'Sesli', body: 'Merhaba transkript', voiceNote: voice });

    const file = JSON.parse(fs.readFileSync(path.join(dir, 'voice', `${voice.id}.enc`), 'utf8')) as EncryptedPayload;
    expect(file.ciphertext).not.toBe(toHex(audio));
    expect(fs.readFileSync(path.join(dir, 'voice', `${voice.id}.enc`), 'utf8')).not.toContain(toHex(audio.subarray(0, 40)));

    expect(Buffer.from(s.loadVoiceAudio(voice.id).bytes).equals(Buffer.from(audio))).toBe(true);
    expect(s.listEntries()[0].voiceNote?.transcriptStatus).toBe('local');
    expect(entry.revision).toBe(1);

    s.lock();
    expect(() => s.loadVoiceAudio(voice.id)).toThrow('Kasa kilitli');
    expect(() => s.saveVoiceAudio(audio, INFO)).toThrow('Kasa kilitli');
  });

  it('bozulmuş şifreli sesi reddeder', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const voice = s.saveVoiceAudio(createSyntheticWavAudio(500), INFO);
    s.createEntry({ title: 'S', body: '', voiceNote: voice });
    const p = path.join(dir, 'voice', `${voice.id}.enc`);
    const payload = JSON.parse(fs.readFileSync(p, 'utf8')) as EncryptedPayload;
    payload.ciphertext = (payload.ciphertext[0] === '0' ? '1' : '0') + payload.ciphertext.slice(1);
    fs.writeFileSync(p, JSON.stringify(payload));
    expect(() => s.loadVoiceAudio(voice.id)).toThrow();
  });

  it('boyut/biçim/kota sınırlarını uygular', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const audio = createSyntheticWavAudio(500);
    expect(() => s.saveVoiceAudio(audio, { ...INFO, durationMs: 11 * 60 * 1000 })).toThrow('boyutu aşıyor');
    expect(() => s.saveVoiceAudio(audio, { ...INFO, mimeType: 'video/mp4' })).toThrow('Desteklenmeyen');
    expect(s.getVoiceStorageStats()).toMatchObject({ totalBytes: 0, count: 0 });
  });

  it('metin notlarını korur; sesli nota boş gövde, metne ise zorunlu gövde', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const plain = s.createEntry({ title: 'Düz', body: 'Metin' });
    expect(() => s.createEntry({ title: 'Boş', body: '' })).toThrow('boş bırakılamaz');
    const voice = s.saveVoiceAudio(createSyntheticWavAudio(300), INFO);
    const v = s.createEntry({ title: 'Sesli', body: '', voiceNote: voice });

    // Transkripti düzenlemek sesi korur
    const edited = s.updateEntry({ id: v.id, title: 'Sesli', body: 'Elle düzeltilmiş transkript' });
    expect(edited.voiceNote?.id).toBe(voice.id);
    expect(edited.revision).toBe(2);
    expect(s.exportPlainText()).toContain('[Ses kaydı: 00:01');
    expect(s.listEntries().find((e) => e.id === plain.id)?.body).toBe('Metin');

    // Ses ekini kaldırınca dosya silinir; gövde boşsa reddedilir
    expect(() => s.updateEntry({ id: v.id, title: 'Sesli', body: '', voiceNote: null })).toThrow();
    s.updateEntry({ id: v.id, title: 'Sesli', body: 'Metin kaldı', voiceNote: null });
    expect(fs.existsSync(path.join(dir, 'voice', `${voice.id}.enc`))).toBe(false);
  });

  it('silme tombstone bırakır ve sesi temizler; bağlı sesi silmeyi reddeder', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const voice = s.saveVoiceAudio(createSyntheticWavAudio(300), INFO);
    const e = s.createEntry({ title: 'S', body: 'x', voiceNote: voice });
    expect(() => s.deleteVoiceAudio(voice.id)).toThrow('bağlı');
    s.deleteEntry(e.id);
    expect(fs.existsSync(path.join(dir, 'voice', `${voice.id}.enc`))).toBe(false);
    const adapterState = JSON.parse(
      nodeCryptoLib.decryptWithKey(JSON.parse(fs.readFileSync(path.join(dir, 'vault.enc'), 'utf8')), unlockKey(s)),
    ) as { tombstones: Array<{ id: string }> };
    expect(adapterState.tombstones.map((t) => t.id)).toEqual([e.id]);
  });

  it('güvensiz ses kimliğini (yol gezintisi) reddeder', async () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const adapter = s.createSyncAdapter();
    await expect(
      adapter.writeVoiceBlob('../../etc/x', { iv: 'a', tag: 'b', ciphertext: 'c' }),
    ).rejects.toThrow('Geçersiz kayıt kimliği');
    expect(await adapter.readVoiceBlob('../x')).toBeNull();
  });
});

/** Testte veri anahtarını parola yoluyla yeniden türetir. */
function unlockKey(_s: JournalStorage): Buffer {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as {
    salt: string;
    wrappedKey: EncryptedPayload;
  };
  const kek = nodeCryptoLib.deriveKey('parola1', Buffer.from(meta.salt, 'hex'));
  return Buffer.from(nodeCryptoLib.decryptWithKey(meta.wrappedKey, kek), 'hex');
}

describe('v1 → v2 geçişi ve geri dönüş', () => {
  const v1Entries = [
    { id: 'old-1', date: '2025-01-01', title: 'Eski not', body: 'Eski gövde', createdAt: '2025-01-01T08:00:00.000Z', updatedAt: '2025-01-01T08:00:00.000Z' },
  ];

  function legacyFiles(password: string) {
    const salt = nodeCryptoLib.generateSalt();
    const dataKey = nodeCryptoLib.generateDataKey();
    const meta = {
      version: 1,
      salt: salt.toString('hex'),
      wrappedKey: nodeCryptoLib.encryptWithKey(dataKey.toString('hex'), nodeCryptoLib.deriveKey(password, salt)),
      biometricEnabled: false,
      autoLockMinutes: 5,
    };
    const vault = nodeCryptoLib.encryptWithKey(JSON.stringify({ entries: v1Entries }), dataKey);
    return { meta: JSON.stringify(meta), vault: JSON.stringify(vault) };
  }

  it('masaüstü: eski kasa kayıpsız açılır, ilk yazımda yedeklenir, geri alınabilir', () => {
    const { meta, vault } = legacyFiles('eski-parola');
    fs.writeFileSync(path.join(dir, 'meta.json'), meta);
    fs.writeFileSync(path.join(dir, 'vault.enc'), vault);

    const s = new JournalStorage(dir);
    expect(s.unlockWithPassword('eski-parola')).toBe(true);
    expect(s.listEntries().map((e) => e.title)).toEqual(['Eski not']);
    expect(fs.existsSync(path.join(dir, 'vault.v1.bak'))).toBe(false); // okumak yedek almaz

    s.createEntry({ title: 'Yeni', body: 'v2 notu' });
    expect(fs.readFileSync(path.join(dir, 'vault.v1.bak'), 'utf8')).toBe(vault);
    expect(fs.existsSync(path.join(dir, 'meta.v1.bak'))).toBe(true);
    expect(s.listEntries()).toHaveLength(2);

    expect(s.rollbackMigration()).toBe(true);
    expect(s.listEntries().map((e) => e.title)).toEqual(['Eski not']);
    expect(fs.existsSync(path.join(dir, 'vault.v2.bak'))).toBe(true);
    const fresh = new JournalStorage(dir);
    expect(fresh.unlockWithPassword('eski-parola')).toBe(true);
    expect(fresh.listEntries()).toHaveLength(1);
  });

  it('yeni kasada yedek oluşmaz ve geri dönüş yoktur', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    s.createEntry({ title: 'A', body: 'b' });
    expect(fs.existsSync(path.join(dir, 'vault.v1.bak'))).toBe(false);
    expect(s.rollbackMigration()).toBe(false);
  });

  it('mobil: eski kasa kayıpsız açılır, yedeklenir, geri alınabilir', async () => {
    const { meta, vault } = legacyFiles('eski-parola');
    const files = memoryFiles();
    files.data.set('meta.json', meta);
    files.data.set('vault.enc', vault);

    const m = new MobileJournalStorage(files);
    expect(await m.unlockWithPassword('eski-parola')).toBe(true);
    expect((await m.listEntries()).map((e) => e.title)).toEqual(['Eski not']);
    await m.createEntry({ title: 'Yeni', body: 'v2' });
    expect(files.data.get('vault.v1.bak')).toBe(vault);
    expect(await m.rollbackMigration()).toBe(true);
    expect(await m.listEntries()).toHaveLength(1);
    expect(files.data.has('vault.v2.bak')).toBe(true);
  });
});

describe('mobil: şifreli sesli not', () => {
  it('sesi şifreli saklar, çözer, kota ve kilidi uygular', async () => {
    const files = memoryFiles();
    const m = new MobileJournalStorage(files);
    await m.setup('parola1');
    const audio = createSyntheticWavAudio(800);
    const voice = await m.saveVoiceAudio(audio, INFO);
    await m.createEntry({ title: 'Sesli', body: 'Transkript', voiceNote: voice });

    const stored = files.data.get(`voice/${voice.id}.enc`)!;
    expect(stored).not.toContain(toHex(audio.subarray(0, 40)));
    expect(Buffer.from((await m.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(audio))).toBe(true);

    await expect(m.saveVoiceAudio(audio, { ...INFO, durationMs: 11 * 60 * 1000 })).rejects.toThrow('boyutu aşıyor');
    expect(await m.getVoiceStorageStats()).toMatchObject({ count: 1, totalBytes: audio.length });

    m.lock();
    await expect(m.loadVoiceAudio(voice.id)).rejects.toThrow('Kasa kilitli');
  });

  it('bozulmuş sesi reddeder', async () => {
    const files = memoryFiles();
    const m = new MobileJournalStorage(files);
    await m.setup('parola1');
    const voice = await m.saveVoiceAudio(createSyntheticWavAudio(300), INFO);
    await m.createEntry({ title: 'S', body: '', voiceNote: voice });
    const p = JSON.parse(files.data.get(`voice/${voice.id}.enc`)!) as EncryptedPayload;
    p.ciphertext = (p.ciphertext[0] === '0' ? '1' : '0') + p.ciphertext.slice(1);
    files.data.set(`voice/${voice.id}.enc`, JSON.stringify(p));
    await expect(m.loadVoiceAudio(voice.id)).rejects.toThrow();
  });
});

describe('platformlar arası uyum', () => {
  it('node ve WebCrypto bayt şifrelemesi birbirini çözer', async () => {
    const key = nodeCryptoLib.generateDataKey();
    const bytes = createSyntheticWavAudio(200);
    const a = nodeCryptoLib.encryptBytesWithKey(bytes, key);
    expect(Buffer.from(await mobileCrypto.decryptBytesWithKey(a, new Uint8Array(key))).equals(Buffer.from(bytes))).toBe(true);
    const b = await mobileCrypto.encryptBytesWithKey(bytes, new Uint8Array(key));
    expect(nodeCryptoLib.decryptBytesWithKey(b, key).equals(Buffer.from(bytes))).toBe(true);
    expect(await mobileCrypto.sha256Hex(bytes)).toBe(nodeCryptoLib.sha256Hex(bytes));
  });

  it('masaüstü sesli notu şifreli kasa dosyasıyla mobile taşınır ve geri döner', async () => {
    const desktop = new JournalStorage(dir);
    desktop.setup('masaüstü-parola');
    const audio = createSyntheticWavAudio(700);
    const voice = desktop.saveVoiceAudio(audio, INFO);
    const e = desktop.createEntry({ title: 'Sesli', body: 'Transkript', voiceNote: voice });
    const bundle = desktop.exportBundle();
    expect(bundle).not.toContain('Transkript');

    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    expect(await mobile.importBundle(bundle, 'masaüstü-parola')).toMatchObject({
      added: 1,
      voiceImported: 1,
    });
    expect(Buffer.from((await mobile.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(audio))).toBe(true);

    // Mobilde düzenle ve masaüstüne geri aktar
    await new Promise((r) => setTimeout(r, 5));
    await mobile.updateEntry({ id: e.id, title: 'Sesli', body: 'Mobilde düzeltildi' });
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-voice2-'));
    try {
      const desktop2 = new JournalStorage(dir2);
      desktop2.setup('baska');
      const r = desktop2.importBundle(await mobile.exportBundle(), 'mobil-parola');
      expect(r.voiceImported).toBe(1);
      expect(Buffer.from(desktop2.loadVoiceAudio(voice.id).bytes).equals(Buffer.from(audio))).toBe(true);
      expect(desktop2.listEntries()[0].body).toBe('Mobilde düzeltildi');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('ses verisi eksik pakette notu ve transkripti korur, sesi atlar', async () => {
    const desktop = new JournalStorage(dir);
    desktop.setup('masaüstü-parola');
    const voice = desktop.saveVoiceAudio(createSyntheticWavAudio(300), INFO);
    desktop.createEntry({ title: 'Sesli', body: 'Kalıcı transkript', voiceNote: voice });
    const bundle = JSON.parse(desktop.exportBundle()) as { voiceBlobs?: unknown };
    delete bundle.voiceBlobs;

    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    const r = await mobile.importBundle(JSON.stringify(bundle), 'masaüstü-parola');
    expect(r).toMatchObject({ added: 1, voiceSkipped: 1 });
    const [entry] = await mobile.listEntries();
    expect(entry.body).toBe('Kalıcı transkript');
    expect(entry.voiceNote).toBeUndefined();
  });

  it('içe aktarma, yerelde silinmiş notu diriltmez', async () => {
    const desktop = new JournalStorage(dir);
    desktop.setup('masaüstü-parola');
    const e = desktop.createEntry({ title: 'Silinecek', body: 'x' });
    const bundle = desktop.exportBundle();

    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    await mobile.importBundle(bundle, 'masaüstü-parola');
    await mobile.deleteEntry(e.id);
    expect(await mobile.importBundle(bundle, 'masaüstü-parola')).toMatchObject({ added: 0 });
    expect(await mobile.listEntries()).toHaveLength(0);
  });

  it('masaüstü ↔ mobil: anahtar eşleme + sesli not eşitlemesi (sahte sağlayıcı)', async () => {
    const provider = new InMemoryFakeSyncProvider();
    const desktop = new JournalStorage(dir);
    desktop.setup('ortak-parola');
    const audio = createSyntheticWavAudio(600);
    const voice = desktop.saveVoiceAudio(audio, INFO);
    const e = desktop.createEntry({ title: 'Sesli', body: 'Merhaba', voiceNote: voice });
    desktop.createEntry({ title: 'Düz', body: 'Sadece metin' });

    const dEngine = new SyncEngine({
      provider,
      adapter: desktop.createSyncAdapter(),
      crypto: desktop.createSyncCrypto(),
      deviceId: desktop.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await dEngine.syncOnce()).status).toBe('idle');
    expect(JSON.stringify(provider.log)).not.toContain('Merhaba');

    // Yeni cihaz: yanlış parola eşleşemez
    const mobile = new MobileJournalStorage(memoryFiles());
    await expect(mobile.joinFromSyncHeader('yanlış', provider.header!)).rejects.toThrow('parolası hatalı');
    await mobile.joinFromSyncHeader('ortak-parola', provider.header!);
    const mEngine = new SyncEngine({
      provider,
      adapter: mobile.createSyncAdapter(),
      crypto: mobile.createSyncCrypto(),
      deviceId: await mobile.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await mEngine.syncOnce()).status).toBe('idle');
    expect((await mobile.listEntries()).map((x) => x.title).sort()).toEqual(['Düz', 'Sesli']);
    expect(Buffer.from((await mobile.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(audio))).toBe(true);

    // Mobilde sil → masaüstüne tombstone olarak yayılır
    await mobile.deleteEntry(e.id);
    await mEngine.syncOnce();
    await dEngine.syncOnce();
    expect(desktop.listEntries().map((x) => x.title)).toEqual(['Düz']);
    expect(fs.existsSync(path.join(dir, 'voice', `${voice.id}.enc`))).toBe(false);
  });

  it('eşitleme yapılandırması kasa anahtarıyla şifreli saklanır', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    s.saveSyncConfig({ kind: 'webdav', password: 'cok-gizli-dav-parolasi' });
    expect(fs.readFileSync(path.join(dir, 'sync-config.enc'), 'utf8')).not.toContain('cok-gizli');
    expect(s.loadSyncConfig<{ kind: string }>()?.kind).toBe('webdav');
    s.lock();
    expect(() => s.loadSyncConfig()).toThrow('Kasa kilitli');
  });
});
