import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encryptBytesWithKey } from '../electron/crypto';
import { JournalStorage } from '../electron/storage';
import { SyncEngine } from '../electron/syncCore';
import { InMemoryFakeSyncProvider } from '../electron/syncProviders';
import { createSyntheticWavAudio, isSupportedAudioMime } from '../electron/voiceCore';
import { MobileJournalStorage } from '../src/mobile/storage';
import type { FileStore } from '../src/mobile/storage';
import { pickSupportedMimeType } from '../src/voice/voiceService';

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

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-playback-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('taslak (draft) ve kaydedilmiş sesli not oynatma akışı', () => {
  it('masaüstü: durdur → taslak dinle → kaydet → kilit/yeniden aç → dinle', () => {
    const s = new JournalStorage(dir);
    s.setup('parola1');
    const wav = createSyntheticWavAudio(450);

    // 1) Durdur sonrası henüz not kaydedilmeden taslak dinleme çalışır
    const draftMeta = s.saveVoiceAudio(wav, {
      mimeType: 'audio/mp4',
      durationMs: 450,
      transcriptStatus: 'local',
    });
    const draftLoaded = s.loadVoiceAudio(draftMeta.id);
    expect(draftLoaded.mimeType).toBe('audio/mp4');
    expect(Buffer.from(draftLoaded.bytes).equals(Buffer.from(wav))).toBe(true);

    // 2) Başlık yazıp kaydet → yeniden yükle (lock + unlock) → dinle
    const saved = s.createEntry({
      title: 'Kayıtlı Sesli Not',
      body: 'Düzenlenebilir transkript',
      voiceNote: draftMeta,
    });
    expect(saved.voiceNote?.id).toBe(draftMeta.id);

    s.lock();
    expect(() => s.loadVoiceAudio(draftMeta.id)).toThrow('Kasa kilitli');
    expect(s.unlockWithPassword('parola1')).toBe(true);

    const reloaded = s.loadVoiceAudio(draftMeta.id);
    expect(reloaded.mimeType).toBe('audio/mp4');
    expect(Buffer.from(reloaded.bytes).equals(Buffer.from(wav))).toBe(true);
  });

  it('mobil: taslak dinle → iptal temizliği → kilitte taslak erişimi kapanır → yetim blob reddedilir', async () => {
    const files = memoryFiles();
    const m = new MobileJournalStorage(files);
    await m.setup('parola1');
    const wav = createSyntheticWavAudio(300);

    // Taslak oynatma ve iptal
    const cancelled = await m.saveVoiceAudio(wav, {
      mimeType: 'audio/webm;codecs=opus',
      durationMs: 300,
    });
    expect((await m.loadVoiceAudio(cancelled.id)).mimeType).toBe('audio/webm;codecs=opus');
    await m.deleteVoiceAudio(cancelled.id);
    await expect(m.loadVoiceAudio(cancelled.id)).rejects.toThrow('Sesli not bulunamadı');

    // Kaydedilmemiş taslak, kasa kilitlenip tekrar açılınca artık erişilemez (oturum kapsamlı)
    const unattached = await m.saveVoiceAudio(wav, { mimeType: 'audio/wav', durationMs: 300 });
    expect((await m.loadVoiceAudio(unattached.id)).bytes.length).toBe(wav.length);
    m.lock();
    await m.unlockWithPassword('parola1');
    await expect(m.loadVoiceAudio(unattached.id)).rejects.toThrow('Sesli not bulunamadı');

    // Diskte rastgele duran yetim (orphan) şifreli blob asla ifşa edilmez
    files.data.set(
      'voice/orphan-123.enc',
      JSON.stringify(encryptBytesWithKey(wav, nodeCrypto.randomBytes(32))),
    );
    await expect(m.loadVoiceAudio('orphan-123')).rejects.toThrow('Sesli not bulunamadı');
  });

  it('iki yönlü eşitleme sonrası karşı cihazda ses kaydı ve MIME türü birebir oynatılır', async () => {
    const provider = new InMemoryFakeSyncProvider();
    const mac = new JournalStorage(path.join(dir, 'mac'));
    mac.setup('ortak-parola');
    const wav = createSyntheticWavAudio(400);
    const meta = mac.saveVoiceAudio(wav, {
      mimeType: 'audio/mp4',
      durationMs: 400,
      transcriptStatus: 'local',
    });
    mac.createEntry({ title: 'Eşitlenen Ses', body: 'Metin', voiceNote: meta });

    const macEngine = new SyncEngine({
      provider,
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await macEngine.syncOnce()).status).toBe('idle');

    const iphone = new MobileJournalStorage(memoryFiles());
    await iphone.joinFromSyncHeader('ortak-parola', provider.header!);
    const iphoneEngine = new SyncEngine({
      provider,
      adapter: iphone.createSyncAdapter(),
      crypto: iphone.createSyncCrypto(),
      deviceId: await iphone.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await iphoneEngine.syncOnce()).status).toBe('idle');

    // Yeniden açılış simülasyonu (lock + unlock)
    iphone.lock();
    expect(await iphone.unlockWithPassword('ortak-parola')).toBe(true);
    const loaded = await iphone.loadVoiceAudio(meta.id);
    expect(loaded.mimeType).toBe('audio/mp4');
    expect(Buffer.from(loaded.bytes).equals(Buffer.from(wav))).toBe(true);
  });
});

describe('CSP ve iOS WebKit / Electron MIME uyumluluğu', () => {
  it('index.html CSP yalnızca yerel blob: medyasına izin verir, uzak medyayı engeller', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain('media-src blob:;');
    expect(html).not.toContain("media-src 'none'");
    expect(html).not.toContain('media-src *');
    expect(html).not.toContain('media-src https:');
    expect(html).not.toContain('media-src http:');
    expect(html).toContain("img-src 'none'");
    expect(html).toContain("frame-src 'none'");
    expect(html).toContain("object-src 'none'");
  });

  it('pickSupportedMimeType iOS WebKit ve Electron için çapraz uyumlu MIME seçer', () => {
    // iOS WebKit: yalnızca audio/mp4 destekler
    expect(pickSupportedMimeType((m) => m === 'audio/mp4')).toBe('audio/mp4');
    // Hem mp4 hem webm destekleyen Electron/Chromium: iOS ile uyumlu audio/mp4 öncelikli
    expect(pickSupportedMimeType((m) => m === 'audio/mp4' || m === 'audio/webm;codecs=opus')).toBe(
      'audio/mp4',
    );
    // Yalnızca webm/opus destekleyen ortam: webm/opus'a düşer
    expect(pickSupportedMimeType((m) => m === 'audio/webm;codecs=opus')).toBe(
      'audio/webm;codecs=opus',
    );

    expect(isSupportedAudioMime('audio/mp4')).toBe(true);
    expect(isSupportedAudioMime('audio/x-m4a')).toBe(true);
    expect(isSupportedAudioMime('audio/webm;codecs=opus')).toBe(true);
    expect(isSupportedAudioMime('audio/wav')).toBe(true);
  });
});
