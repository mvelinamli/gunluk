import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CLOUDKIT_CONTAINER_ID,
  DEFAULT_CLOUDKIT_ZONE_NAME,
  TEST_CLOUDKIT_CONTAINER_ID,
  TEST_CLOUDKIT_ZONE_NAME,
  createMacCloudKitBridge,
  resolveMacAppProfile,
  validateMacHelperBinary,
} from '../electron/cloudkitMacBridge';
import type { CloudKitHelperRunner } from '../electron/cloudkitMacBridge';
import { sha256Hex } from '../electron/crypto';
import {
  LocalWhisperSttProvider,
  WHISPER_MODEL_CATALOG,
  resolveFfmpegBinaryPath,
  resolveWhisperBinaryPath,
  verifyWhisperModelFile,
} from '../electron/localWhisperStt';
import { JournalStorage } from '../electron/storage';
import { MacNativeOnDeviceSttProvider } from '../electron/sttMacBridge';
import { SyncEngine } from '../electron/syncCore';
import { CloudKitPrivateSyncProvider, InMemoryFakeSyncProvider } from '../electron/syncProviders';
import { createSyntheticWavAudio, transcribeWithPrivacyPolicy } from '../electron/voiceCore';
import { createCapacitorCloudKitBridge } from '../src/mobile/cloudkitBridge';
import type { CloudKitPluginInterface } from '../src/mobile/cloudkitBridge';
import { MobileJournalStorage } from '../src/mobile/storage';
import type { FileStore } from '../src/mobile/storage';
import { createCapacitorOnDeviceSttProvider } from '../src/mobile/sttBridge';
import type { OnDeviceSttPluginInterface } from '../src/mobile/sttBridge';

function memoryFiles(): FileStore {
  const data = new Map<string, string>();
  return {
    read: async (n) => data.get(n) ?? null,
    write: async (n, c) => {
      data.set(n, c);
    },
    remove: async (n) => {
      data.delete(n);
    },
  };
}

/** Aynı CloudKit özel veritabanı şemasını simüle eden paylaşımlı arka uç. */
function makeSharedCloudKitBackends() {
  const store = new InMemoryFakeSyncProvider();
  const state = {
    accountAvailable: true,
    nextError: null as null | { code: 'OFFLINE' | 'TRANSIENT' | 'BLOCKED'; msg: string },
  };

  const popError = () => {
    const err = state.nextError;
    state.nextError = null;
    return err;
  };

  const macRunner: CloudKitHelperRunner = async (req) => {
    const err = popError();
    if (err) return { ok: false, errorCode: err.code, error: err.msg };
    switch (req.op) {
      case 'isAccountAvailable':
        return { ok: true, available: state.accountAvailable };
      case 'fetchHeader': {
        const h = await store.getVaultHeader();
        return { ok: true, headerJson: h ? JSON.stringify(h) : null };
      }
      case 'saveHeader':
        await store.putVaultHeader(JSON.parse(String(req.headerJson)));
        return { ok: true };
      case 'fetchChanges': {
        const res = await store.listChanges((req.token as string) || null);
        return {
          ok: true,
          token: res.cursor,
          records: res.envelopes.map((e) => ({
            id: e.id,
            kind: e.kind,
            updatedAt: e.updatedAt,
            revision: e.revision,
            deviceId: e.deviceId,
            idempotencyKey: e.idempotencyKey,
            payloadJson: JSON.stringify(e.payload),
          })),
        };
      }
      case 'saveRecords': {
        const recs = (req.records as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          kind: r.kind as 'entry' | 'tombstone',
          updatedAt: String(r.updatedAt),
          revision: Number(r.revision),
          deviceId: String(r.deviceId),
          idempotencyKey: String(r.idempotencyKey),
          payload: JSON.parse(String(r.payloadJson)),
        }));
        await store.pushRecords(recs);
        return { ok: true };
      }
      case 'fetchAsset': {
        const p = await store.getBlob(String(req.id));
        return { ok: true, payloadJson: p ? JSON.stringify(p) : null };
      }
      case 'saveAsset':
        await store.putBlob(String(req.id), JSON.parse(String(req.payloadJson)));
        return { ok: true };
      case 'deleteAsset':
        await store.deleteBlob(String(req.id));
        return { ok: true };
      default:
        return { ok: false, errorCode: 'ERROR', error: 'bilinmeyen' };
    }
  };

  const iosPlugin: CloudKitPluginInterface = {
    isAccountAvailable: async () => {
      const err = popError();
      if (err) throw Object.assign(new Error(`${err.code}: ${err.msg}`), { code: err.code });
      return { available: state.accountAvailable };
    },
    fetchHeader: async () => {
      const h = await store.getVaultHeader();
      return { headerJson: h ? JSON.stringify(h) : null };
    },
    saveHeader: async ({ headerJson }) => {
      await store.putVaultHeader(JSON.parse(headerJson));
      return { ok: true };
    },
    fetchChanges: async ({ token }) => {
      const res = await store.listChanges(token || null);
      return {
        token: res.cursor,
        records: res.envelopes.map((e) => ({
          id: e.id,
          kind: e.kind,
          updatedAt: e.updatedAt,
          revision: e.revision,
          deviceId: e.deviceId,
          idempotencyKey: e.idempotencyKey,
          payloadJson: JSON.stringify(e.payload),
        })),
      };
    },
    saveRecords: async ({ records }) => {
      await store.pushRecords(
        records.map((r) => ({
          ...r,
          payload: JSON.parse(r.payloadJson),
        })),
      );
      return { ok: true };
    },
    fetchAsset: async ({ id }) => {
      const p = await store.getBlob(id);
      return { payloadJson: p ? JSON.stringify(p) : null };
    },
    saveAsset: async ({ id, payloadJson }) => {
      await store.putBlob(id, JSON.parse(payloadJson));
      return { ok: true };
    },
    deleteAsset: async ({ id }) => {
      await store.deleteBlob(id);
      return { ok: true };
    },
  };

  return { store, state, macRunner, iosPlugin };
}

let tempDir: string;
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-native-'));
});
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('macOS ve iOS CloudKit yerel köprüleri (simülasyon)', () => {
  it('macOS ↔ iOS aynı şema üzerinden şifreli not ve ses eşitler', async () => {
    const { store, macRunner, iosPlugin } = makeSharedCloudKitBackends();
    const macBridge = createMacCloudKitBridge({ runner: macRunner })!;
    const iosBridge = createCapacitorCloudKitBridge({ plugin: iosPlugin })!;

    const desktop = new JournalStorage(path.join(tempDir, 'mac'));
    desktop.setup('ortak-parola');
    const audio = createSyntheticWavAudio(500);
    const voice = desktop.saveVoiceAudio(audio, {
      mimeType: 'audio/wav',
      durationMs: 500,
      transcriptStatus: 'local',
    });
    desktop.createEntry({ title: 'Mac Sesli Not', body: 'Türkçe metin', voiceNote: voice });

    const macEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(macBridge),
      adapter: desktop.createSyncAdapter(),
      crypto: desktop.createSyncCrypto(),
      deviceId: desktop.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await macEngine.syncOnce()).status).toBe('idle');
    expect(JSON.stringify(store.log)).not.toContain('Türkçe metin');

    const mobile = new MobileJournalStorage(memoryFiles());
    await mobile.joinFromSyncHeader('ortak-parola', store.header!);
    const iosEngine = new SyncEngine({
      provider: new CloudKitPrivateSyncProvider(iosBridge),
      adapter: mobile.createSyncAdapter(),
      crypto: mobile.createSyncCrypto(),
      deviceId: await mobile.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    expect((await iosEngine.syncOnce()).status).toBe('idle');
    expect((await mobile.listEntries())[0].title).toBe('Mac Sesli Not');
    expect(Buffer.from((await mobile.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(audio))).toBe(true);
  });

  it('OFFLINE, TRANSIENT ve BLOCKED hatalarını doğru sınıflandırır', async () => {
    const { state, macRunner, iosPlugin } = makeSharedCloudKitBackends();
    const macBridge = createMacCloudKitBridge({ runner: macRunner })!;
    const iosBridge = createCapacitorCloudKitBridge({ plugin: iosPlugin })!;

    state.nextError = { code: 'OFFLINE', msg: 'Ağ yok' };
    await expect(macBridge.isAccountAvailable()).rejects.toMatchObject({ name: 'SyncOfflineError' });

    state.nextError = { code: 'TRANSIENT', msg: '503' };
    await expect(macBridge.isAccountAvailable()).rejects.toMatchObject({ name: 'SyncTransientError' });

    state.nextError = { code: 'BLOCKED', msg: 'Entitlement eksik' };
    await expect(iosBridge.isAccountAvailable()).rejects.toMatchObject({ name: 'SyncBlockedError' });
  });
});

describe('cihaz-üstü Türkçe STT adaptörleri (sentetik ses)', () => {
  const wav = createSyntheticWavAudio(300);

  it('macOS SFSpeechRecognizer köprüsü onDeviceSupported=true iken Türkçe döndürür', async () => {
    const provider = new MacNativeOnDeviceSttProvider({
      runner: async (req) => {
        if (req.op === 'checkCapability') {
          return { ok: true, available: true, onDeviceSupported: true };
        }
        return { ok: true, text: 'Bugün hava çok güzel', engine: 'macos-sfspeech-ondevice', locale: 'tr-TR' };
      },
    });
    expect(provider.isLocal).toBe(true);
    const res = await transcribeWithPrivacyPolicy([provider], wav, 'audio/wav', {
      locale: 'tr-TR',
      isOnline: false,
      allowCloudFallback: false,
    });
    expect(res.text).toBe('Bugün hava çok güzel');
    expect(res.engine).toBe('macos-sfspeech-ondevice');
  });

  it('macOS on-device desteklenmiyorsa buluta düşmez, STT_UNAVAILABLE verir', async () => {
    const provider = new MacNativeOnDeviceSttProvider({
      runner: async () => ({ ok: true, available: false, onDeviceSupported: false }),
    });
    await expect(
      transcribeWithPrivacyPolicy([provider], wav, 'audio/wav', {
        locale: 'tr-TR',
        isOnline: true,
        allowCloudFallback: false,
      }),
    ).rejects.toMatchObject({ code: 'STT_UNAVAILABLE' });
  });

  it('yerel Whisper: model kataloğu şeffaf, bozuk checksum reddedilir, geçerli modelle çalışır', async () => {
    expect(WHISPER_MODEL_CATALOG.length).toBeGreaterThanOrEqual(2);
    for (const m of WHISPER_MODEL_CATALOG) {
      expect(m.license).toContain('MIT');
      expect(m.sourceUrl).toMatch(/^https:\/\//);
      expect(m.sha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const modelsDir = path.join(tempDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const fakeBin = path.join(tempDir, 'whisper-cli');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    const fakeModelPath = path.join(modelsDir, 'ggml-base.bin');
    fs.writeFileSync(fakeModelPath, 'sahte-model-icerigi');

    // Varsayılan doğrulama: yanlış SHA-256 reddedilir
    expect(verifyWhisperModelFile(fakeModelPath, WHISPER_MODEL_CATALOG[0].sha256)).toBe(false);
    const strictProvider = new LocalWhisperSttProvider({ modelsDir, binaryPath: fakeBin });
    expect(await strictProvider.isAvailable('tr-TR')).toBe(false);

    // Gerçek hash ile doğrulama ve sentetik runner ile transkript
    expect(verifyWhisperModelFile(fakeModelPath, sha256Hex(Buffer.from('sahte-model-icerigi')))).toBe(true);
    let capturedArgs: string[] = [];
    const testProvider = new LocalWhisperSttProvider({
      modelsDir,
      binaryPath: fakeBin,
      skipChecksumVerify: true,
      runner: async (_bin, args) => {
        capturedArgs = args;
        return { exitCode: 0, stdout: 'Yerel Whisper Türkçe çıktısı\n', stderr: '' };
      },
    });
    expect(await testProvider.isAvailable('tr-TR')).toBe(true);
    const text = await testProvider.transcribe(wav, 'audio/wav', { locale: 'tr-TR' });
    expect(text).toBe('Yerel Whisper Türkçe çıktısı');
    expect(capturedArgs).toContain('-l');
    expect(capturedArgs).toContain('tr');
  });

  it('iOS ve Android Capacitor OnDeviceStt bağdaştırıcısı yalnızca cihaz-üstü çalışır', async () => {
    const fakePlugin: OnDeviceSttPluginInterface = {
      checkCapability: async ({ locale }) => ({
        available: true,
        onDeviceSupported: true,
        engine: 'ios-sfspeech-ondevice',
        locale,
      }),
      transcribe: async ({ locale }) => ({
        text: 'Mobil cihaz üstü transkript',
        engine: 'ios-sfspeech-ondevice',
        locale,
      }),
    };
    const ios = createCapacitorOnDeviceSttProvider({ plugin: fakePlugin, platform: 'ios' });
    const android = createCapacitorOnDeviceSttProvider({ plugin: fakePlugin, platform: 'android' });
    expect(ios.id).toBe('ios-sfspeech-ondevice');
    expect(android.id).toBe('android-ondevice-speech');

    const res = await transcribeWithPrivacyPolicy([ios], wav, 'audio/wav', {
      locale: 'tr-TR',
      isOnline: false,
      allowCloudFallback: false,
    });
    expect(res.text).toBe('Mobil cihaz üstü transkript');
  });

  it('izole Günlük Test CloudKit hedefi üretimden tamamen ayrıdır', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const bridge = createMacCloudKitBridge({
      containerId: TEST_CLOUDKIT_CONTAINER_ID,
      zoneName: TEST_CLOUDKIT_ZONE_NAME,
      runner: async (req) => {
        seen.push(req);
        return { ok: true, available: true };
      },
    })!;
    expect(TEST_CLOUDKIT_CONTAINER_ID).not.toBe(DEFAULT_CLOUDKIT_CONTAINER_ID);
    expect(TEST_CLOUDKIT_ZONE_NAME).not.toBe(DEFAULT_CLOUDKIT_ZONE_NAME);
    expect(await bridge.isAccountAvailable()).toBe(true);
    expect(seen[0].containerId).toBe('iCloud.com.gunluk.mobile.test');
    expect(seen[0].zoneName).toBe('GunlukVaultTestZone');

    // userData / dataDir / modelsDir izolasyonu
    const prodProfile = resolveMacAppProfile('/Users/test/Library/Application Support/Gunluk', false);
    const testProfile = resolveMacAppProfile('/Users/test/Library/Application Support/Gunluk Test', true);
    expect(prodProfile.dataDir).not.toBe(testProfile.dataDir);
    expect(prodProfile.modelsDir).not.toBe(testProfile.modelsDir);
    expect(testProfile.dataDir).toContain('journal-data-test');
    expect(testProfile.modelsDir).toContain(path.join('journal-data-test', 'stt-models'));
    expect(prodProfile.cloudKitContainerId).toBe('iCloud.com.gunluk.mobile');
    expect(testProfile.cloudKitContainerId).toBe('iCloud.com.gunluk.mobile.test');
  });

  it('helper ikilisi izin ve SHA-256 doğrulamasını uygular', () => {
    const helper = path.join(tempDir, 'helper-bin');
    fs.writeFileSync(helper, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const hash = sha256Hex(fs.readFileSync(helper));
    expect(validateMacHelperBinary(helper, hash)).toBe(true);
    expect(validateMacHelperBinary(helper, '0'.repeat(64))).toBe(false);

    // World-writable ikili reddedilir
    fs.chmodSync(helper, 0o777);
    expect(validateMacHelperBinary(helper)).toBe(false);
    // Çalıştırılamayan dosya reddedilir
    fs.chmodSync(helper, 0o600);
    expect(validateMacHelperBinary(helper)).toBe(false);
  });

  it('model yoksa veya checksum bozuksa fail-closed davranır', async () => {
    const emptyModelsDir = path.join(tempDir, 'empty-models');
    fs.mkdirSync(emptyModelsDir, { recursive: true });
    const fakeBin = path.join(tempDir, 'whisper-cli-2');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

    const missingProvider = new LocalWhisperSttProvider({
      modelsDir: emptyModelsDir,
      binaryPath: fakeBin,
    });
    expect(await missingProvider.isAvailable('tr-TR')).toBe(false);
    await expect(missingProvider.transcribe(wav, 'audio/wav', { locale: 'tr-TR' })).rejects.toMatchObject({
      code: 'STT_UNAVAILABLE',
    });
  });

  const realModelDir = '/tmp/gunluk-test-stt-models';
  const realModelFile = path.join(realModelDir, 'ggml-small.bin');
  const realTurkishWav = '/tmp/gunluk-test-tr.wav';
  const realTurkishWebm = '/tmp/gunluk-test-tr.webm';
  const hasRealWhisperSetup =
    resolveWhisperBinaryPath() !== null &&
    fs.existsSync(realModelFile) &&
    fs.existsSync(realTurkishWav);
  const hasRealWebmSetup =
    hasRealWhisperSetup &&
    resolveFfmpegBinaryPath() !== null &&
    fs.existsSync(realTurkishWebm);

  it.skipIf(!hasRealWhisperSetup)(
    'gerçek çevrimdışı whisper-cli + ggml-small.bin ile sentetik Türkçe WAV transkripsiyonu',
    async () => {
      const smallSpec = WHISPER_MODEL_CATALOG.find((m) => m.id === 'ggml-small')!;
      expect(verifyWhisperModelFile(realModelFile, smallSpec.sha256)).toBe(true);

      const provider = new LocalWhisperSttProvider({ modelsDir: realModelDir });
      expect(await provider.isAvailable('tr-TR')).toBe(true);

      const audioBytes = new Uint8Array(fs.readFileSync(realTurkishWav));
      const res = await transcribeWithPrivacyPolicy([provider], audioBytes, 'audio/wav', {
        locale: 'tr-TR',
        isOnline: false,
        allowCloudFallback: false,
      });
      expect(res.engine).toBe('local-whisper-cpp');
      expect(res.text.toLocaleLowerCase('tr-TR')).toContain('bugün hava çok güzel');
      expect(res.text.toLocaleLowerCase('tr-TR')).toContain('başarılı');
    },
    30_000,
  );

  it.skipIf(!hasRealWebmSetup)(
    'sentetik WebM/Opus verisini yerel PCM WAVa dönüştürür, Türkçe çevirir ve geçici alanı temizler',
    async () => {
      const beforeTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gunluk-whisper-'));
      const provider = new LocalWhisperSttProvider({ modelsDir: realModelDir });
      const webmBytes = new Uint8Array(fs.readFileSync(realTurkishWebm));

      const res = await transcribeWithPrivacyPolicy(
        [provider],
        webmBytes,
        'audio/webm;codecs=opus',
        {
          locale: 'tr-TR',
          isOnline: false,
          allowCloudFallback: false,
        },
      );
      expect(res.engine).toBe('local-whisper-cpp');
      expect(res.text.toLocaleLowerCase('tr-TR')).toContain('bugün hava çok güzel');
      expect(res.text.toLocaleLowerCase('tr-TR')).toContain('başarılı');

      const afterTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gunluk-whisper-'));
      expect(afterTmp).toEqual(beforeTmp);
    },
    30_000,
  );
});
