import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeCrypto from '../electron/crypto';
import { JournalStorage } from '../electron/storage';
import * as mobileCrypto from '../src/mobile/crypto';
import { BiometricStore, FileStore, MobileJournalStorage } from '../src/mobile/storage';

function memoryFiles(): FileStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    read: async (name) => data.get(name) ?? null,
    write: async (name, content) => {
      data.set(name, content);
    },
  };
}

function memoryBiometrics(): BiometricStore & { secret: string | null; fail: boolean } {
  const store = {
    secret: null as string | null,
    fail: false,
    isAvailable: async () => true,
    save: async (secretHex: string) => {
      store.secret = secretHex;
    },
    load: async () => {
      if (store.fail || store.secret === null) {
        throw new Error('iptal');
      }
      return store.secret;
    },
    clear: async () => {
      store.secret = null;
    },
  };
  return store;
}

function desktopStorage(): JournalStorage {
  return new JournalStorage(fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-test-')));
}

describe('mobil şifreleme, masaüstü (Node) şifrelemesiyle uyumludur', () => {
  it('aynı parola ve tuzdan aynı anahtarı türetir', async () => {
    const salt = nodeCrypto.generateSalt();
    const expected = nodeCrypto.deriveKey('Gizli parola ğüşiöç 123', salt);
    const actual = await mobileCrypto.deriveKey('Gizli parola ğüşiöç 123', new Uint8Array(salt));
    expect(mobileCrypto.bytesToHex(actual)).toBe(expected.toString('hex'));
  });

  it('masaüstünde şifreleneni mobil çözer', async () => {
    const key = nodeCrypto.generateDataKey();
    const payload = nodeCrypto.encryptWithKey('Bugün hava çok güzeldi. 🌤', key);
    expect(await mobileCrypto.decryptWithKey(payload, new Uint8Array(key))).toBe(
      'Bugün hava çok güzeldi. 🌤',
    );
  });

  it('mobilde şifreleneni masaüstü çözer', async () => {
    const key = mobileCrypto.generateDataKey();
    const payload = await mobileCrypto.encryptWithKey('İçten bir not', key);
    expect(nodeCrypto.decryptWithKey(payload, Buffer.from(key))).toBe('İçten bir not');
  });

  it('değiştirilmiş şifreli metni reddeder', async () => {
    const key = mobileCrypto.generateDataKey();
    const payload = await mobileCrypto.encryptWithKey('not', key);
    const flipped = (payload.ciphertext[0] === '0' ? '1' : '0') + payload.ciphertext.slice(1);
    await expect(
      mobileCrypto.decryptWithKey({ ...payload, ciphertext: flipped }, key),
    ).rejects.toThrow();
  });
});

describe('MobileJournalStorage', () => {
  it('kasa oluşturur, kilitler ve parolayla yeniden açar', async () => {
    const files = memoryFiles();
    const storage = new MobileJournalStorage(files);
    expect(await storage.isInitialized()).toBe(false);

    await storage.setup('parola1');
    expect(await storage.isInitialized()).toBe(true);
    const created = await storage.createEntry({ date: '2026-12-01', title: 'İlk', body: 'Gövde' });
    expect(files.data.get('vault.enc')).not.toContain('Gövde');

    storage.lock();
    expect(storage.isUnlocked()).toBe(false);
    await expect(storage.listEntries()).rejects.toThrow('Kasa kilitli');

    expect(await storage.unlockWithPassword('yanlış')).toBe(false);
    expect(await storage.unlockWithPassword('parola1')).toBe(true);
    expect(await storage.listEntries()).toEqual([created]);
  });

  it('kayıtları günceller, siler ve düz metin kuralını uygular', async () => {
    const storage = new MobileJournalStorage(memoryFiles());
    await storage.setup('parola1');
    const entry = await storage.createEntry({ title: 'Başlık', body: 'Gövde' });

    const updated = await storage.updateEntry({ id: entry.id, title: 'Yeni', body: 'Metin' });
    expect(updated.title).toBe('Yeni');
    await expect(
      storage.createEntry({ title: 'Bağlantı', body: 'https://example.com' }),
    ).rejects.toThrow('düz metin');

    await storage.deleteEntry(entry.id);
    expect(await storage.listEntries()).toEqual([]);
    await expect(storage.deleteEntry(entry.id)).rejects.toThrow();
  });

  it('eşzamanlı yazmalarda kayıt kaybetmez', async () => {
    const storage = new MobileJournalStorage(memoryFiles());
    await storage.setup('parola1');
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => storage.createEntry({ title: `Not ${i}`, body: 'x' })),
    );
    storage.lock();
    await storage.unlockWithPassword('parola1');
    expect(await storage.listEntries()).toHaveLength(8);
  });

  it('parola değişikliğinden sonra yalnızca yeni parola çalışır', async () => {
    const storage = new MobileJournalStorage(memoryFiles());
    await storage.setup('eski-parola');
    await storage.createEntry({ title: 'Not', body: 'Gövde' });
    await expect(storage.changePassword('hatalı', 'yeni-parola')).rejects.toThrow(
      'Mevcut parola hatalı',
    );
    await storage.changePassword('eski-parola', 'yeni-parola');
    storage.lock();
    expect(await storage.unlockWithPassword('eski-parola')).toBe(false);
    expect(await storage.unlockWithPassword('yeni-parola')).toBe(true);
    expect(await storage.listEntries()).toHaveLength(1);
  });

  it('biyometriyle açar; devre dışı bırakınca anahtarı siler', async () => {
    const biometrics = memoryBiometrics();
    const storage = new MobileJournalStorage(memoryFiles(), biometrics);
    await storage.setup('parola1', true);
    expect((await storage.getMeta())?.biometricEnabled).toBe(true);
    await storage.createEntry({ title: 'Not', body: 'Gövde' });

    storage.lock();
    expect(await storage.unlockWithBiometric('neden')).toBe(true);
    expect(await storage.listEntries()).toHaveLength(1);

    storage.lock();
    biometrics.fail = true;
    await expect(storage.unlockWithBiometric('neden')).rejects.toThrow();
    expect(storage.isUnlocked()).toBe(false);

    await storage.unlockWithPassword('parola1');
    expect(await storage.setBiometricEnabled(false)).toBe(false);
    expect(biometrics.secret).toBeNull();
    storage.lock();
    expect(await storage.unlockWithBiometric('neden')).toBe(false);
  });
});

describe('cihazlar arası kasa aktarımı', () => {
  it('masaüstü kasası mobile aktarılır ve birleştirilir', async () => {
    const desktop = desktopStorage();
    desktop.setup('masaüstü-parola');
    const a = desktop.createEntry({ date: '2026-11-01', title: 'Masaüstü notu', body: 'A' });
    const bundle = desktop.exportBundle();
    expect(bundle).not.toContain('Masaüstü notu');

    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    const b = await mobile.createEntry({ date: '2026-11-02', title: 'Mobil notu', body: 'B' });

    await expect(mobile.importBundle(bundle, 'yanlış-parola')).rejects.toThrow('çözülemedi');
    expect(await mobile.importBundle(bundle, 'masaüstü-parola')).toEqual({
      added: 1,
      updated: 0,
      unchanged: 0,
    });
    expect((await mobile.listEntries()).map((e) => e.id)).toEqual([b.id, a.id]);

    // Aynı dosyayı yeniden içe almak çoğaltma yapmaz
    expect(await mobile.importBundle(bundle, 'masaüstü-parola')).toEqual({
      added: 0,
      updated: 0,
      unchanged: 1,
    });

    // Mobil kasa kendi parolasıyla açılmaya devam eder
    mobile.lock();
    expect(await mobile.unlockWithPassword('mobil-parola')).toBe(true);
    expect(await mobile.listEntries()).toHaveLength(2);
  });

  it('mobil kasası masaüstüne aktarılır; yeni düzenleme eskisinin yerini alır', async () => {
    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    const entry = await mobile.createEntry({ date: '2026-11-03', title: 'Taslak', body: 'v1' });

    const desktop = desktopStorage();
    desktop.setup('masaüstü-parola');
    expect(desktop.importBundle(await mobile.exportBundle(), 'mobil-parola').added).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await mobile.updateEntry({ id: entry.id, title: 'Son hali', body: 'v2' });
    expect(desktop.importBundle(await mobile.exportBundle(), 'mobil-parola')).toEqual({
      added: 0,
      updated: 1,
      unchanged: 0,
    });
    expect(desktop.listEntries()[0].body).toBe('v2');

    // Eski bir dışa aktarım, daha yeni olan yerel kaydı ezmez
    const stale = desktop.exportBundle();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await mobile.updateEntry({ id: entry.id, title: 'En son', body: 'v3' });
    expect((await mobile.importBundle(stale, 'masaüstü-parola')).unchanged).toBe(1);
    expect((await mobile.listEntries())[0].body).toBe('v3');
  });

  it('geçersiz dosyaları reddeder', async () => {
    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.setup('mobil-parola');
    await expect(mobile.importBundle('düz metin', 'x')).rejects.toThrow('geçerli bir Günlük');
    await expect(mobile.importBundle('{"format":"baska"}', 'x')).rejects.toThrow(
      'geçerli bir Günlük',
    );
  });
});
