import { describe, expect, it } from 'vitest';
import {
  buildVaultBundle,
  formatEntriesAsPlainText,
  normalizeEntryInput,
  parseVaultBundle,
  parseVaultEntries,
  parseVaultState,
} from '../electron/vaultCore';
import type { JournalEntry } from '../electron/vaultCore';
import {
  FakeSttProvider,
  VoiceError,
  VoiceRecorderController,
  createSyntheticWavAudio,
  transcribeWithPrivacyPolicy,
} from '../electron/voiceCore';
import type { AudioCaptureAdapter, VoiceAttachmentMeta } from '../electron/voiceCore';

const payload = { iv: 'aa', tag: 'bb', ciphertext: 'cc' };

const meta: VoiceAttachmentMeta = {
  id: 'v1',
  mimeType: 'audio/wav',
  durationMs: 65000,
  sizeBytes: 10,
  sha256: 'x',
  createdAt: '2026-01-01T00:00:00.000Z',
  transcriptStatus: 'local',
};

describe('kasa v1 → v2 geçişi', () => {
  it('eski { entries } kasasını kayıp olmadan okur', () => {
    const v1 = JSON.stringify({
      entries: [
        { id: 'a', date: '2026-01-01', title: 'T', body: 'B', createdAt: 'c', updatedAt: 'u' },
      ],
    });
    const state = parseVaultState(v1);
    expect(state.schemaVersion).toBe(2);
    expect(state.entries).toHaveLength(1);
    expect(state.tombstones).toEqual([]);
    expect(state.conflicts).toEqual([]);
    expect(parseVaultEntries(v1)).toEqual(state.entries);
  });

  it('sesli not üst verisini korur, geçersiz olanı atar', () => {
    const base = { date: '2026-01-01', title: 'T', body: '', createdAt: 'c', updatedAt: 'u' };
    const json = JSON.stringify({
      entries: [
        { ...base, id: 'a', voiceNote: meta, revision: 3, deviceId: 'd' },
        { ...base, id: 'b', voiceNote: { bozuk: true } },
      ],
    });
    const [a, b] = parseVaultEntries(json);
    expect(a.voiceNote).toEqual(meta);
    expect(a.revision).toBe(3);
    expect(b.voiceNote).toBeUndefined();
  });
});

describe('normalizeEntryInput', () => {
  it('varsayılan olarak boş gövdeyi reddeder', () => {
    expect(() => normalizeEntryInput({ title: 'T', body: '  ' })).toThrow();
  });
  it('sesli notta boş gövdeye izin verir ama URL kuralı sürer', () => {
    expect(normalizeEntryInput({ title: 'T', body: '' }, { allowEmptyBody: true }).body).toBe('');
    expect(() =>
      normalizeEntryInput({ title: 'T', body: 'https://x.com' }, { allowEmptyBody: true }),
    ).toThrow();
  });
});

describe('dışa aktarım ve paket biçimi', () => {
  it('sesli notu düz metin dışa aktarımında işaretler; salt metin değişmez', () => {
    const plain: JournalEntry = {
      id: '1', date: '2026-01-01', title: 'A', body: 'Gövde', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    const voice: JournalEntry = { ...plain, id: '2', voiceNote: meta };
    expect(formatEntriesAsPlainText([plain])).not.toContain('Ses kaydı');
    expect(formatEntriesAsPlainText([voice])).toContain('[Ses kaydı: 01:05');
  });

  it('ses yoksa v1, varsa v2 paket üretir; ikisi de okunur', () => {
    const v1 = buildVaultBundle('s', payload, payload);
    expect(v1.version).toBe(1);
    const v2 = buildVaultBundle('s', payload, payload, { v1: payload });
    expect(v2.version).toBe(2);
    expect(parseVaultBundle(JSON.stringify(v1)).voiceBlobs).toBeUndefined();
    expect(parseVaultBundle(JSON.stringify(v2)).voiceBlobs).toEqual({ v1: payload });
    expect(() => parseVaultBundle(JSON.stringify({ ...v2, version: 3 }))).toThrow('daha yeni');
    expect(() => parseVaultBundle(JSON.stringify({ ...v2, voiceBlobs: { x: 1 } }))).toThrow();
  });
});

function fakeCapture(opts: { denyPermission?: boolean; durationMs?: number } = {}) {
  const state = { cancelled: 0, started: 0 };
  const adapter: AudioCaptureAdapter = {
    start: async () => {
      if (opts.denyPermission) {
        throw new VoiceError('PERMISSION_DENIED');
      }
      state.started += 1;
    },
    stop: async () => ({
      bytes: createSyntheticWavAudio(opts.durationMs ?? 1000),
      mimeType: 'audio/wav',
      durationMs: opts.durationMs ?? 1000,
    }),
    cancel: async () => {
      state.cancelled += 1;
    },
  };
  return { adapter, state };
}

describe('VoiceRecorderController (sentetik ses, sahte STT)', () => {
  const make = (
    capture: AudioCaptureAdapter,
    stt: FakeSttProvider[],
    extra: { unlocked?: () => boolean; online?: boolean; cloud?: boolean; bytes?: number } = {},
  ) =>
    new VoiceRecorderController({
      capture,
      stt,
      isOnline: () => extra.online ?? true,
      isVaultUnlocked: extra.unlocked ?? (() => true),
      getCurrentVoiceBytes: () => extra.bytes ?? 0,
      allowCloudStt: () => extra.cloud ?? false,
    });

  it('kaydeder, durdurur ve Türkçe transkript üretir', async () => {
    const { adapter } = fakeCapture();
    const c = make(adapter, [new FakeSttProvider('local', true, { text: 'Merhaba dünya' })]);
    await c.start();
    expect(c.state).toBe('recording');
    const out = await c.stop();
    expect(out.transcript?.text).toBe('Merhaba dünya');
    expect(out.transcript?.locale).toBe('tr-TR');
    expect(c.state).toBe('idle');
  });

  it('mikrofon izni reddini bildirir', async () => {
    const { adapter } = fakeCapture({ denyPermission: true });
    const c = make(adapter, []);
    await expect(c.start()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(c.state).toBe('error');
  });

  it('iptal tamponu atar', async () => {
    const { adapter, state } = fakeCapture();
    const c = make(adapter, []);
    await c.start();
    await c.cancel();
    expect(state.cancelled).toBe(1);
    expect(c.state).toBe('idle');
  });

  it('kilit kaydı iptal eder; kilitliyken başlamaz', async () => {
    const { adapter, state } = fakeCapture();
    const c = make(adapter, []);
    await c.start();
    await c.handleVaultLocked();
    expect(state.cancelled).toBe(1);
    expect(c.state).toBe('idle');

    const locked = make(adapter, [], { unlocked: () => false });
    await expect(locked.start()).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });

  it('STT hatasında sesi korur', async () => {
    const { adapter } = fakeCapture();
    const c = make(adapter, [new FakeSttProvider('l', true, { fail: true })]);
    await c.start();
    const out = await c.stop();
    expect(out.audio.bytes.length).toBeGreaterThan(44);
    expect(out.transcript).toBeNull();
    expect(out.sttError?.code).toBe('STT_FAILED');
  });

  it('boyut ve kota sınırlarını uygular', async () => {
    const { adapter } = fakeCapture();
    const c = make(adapter, [], { bytes: 200 * 1024 * 1024 });
    await c.start();
    await expect(c.stop()).rejects.toMatchObject({ code: 'DISK_QUOTA_EXCEEDED' });

    const long = fakeCapture({ durationMs: 11 * 60 * 1000 });
    const c2 = make(long.adapter, []);
    await c2.start();
    await expect(c2.stop()).rejects.toMatchObject({ code: 'AUDIO_TOO_LARGE' });
  });
});

describe('STT gizlilik politikası', () => {
  const audio = createSyntheticWavAudio(100);

  it('onay olmadan bulut sağlayıcıyı asla çağırmaz', async () => {
    const cloud = new FakeSttProvider('cloud', false);
    await expect(
      transcribeWithPrivacyPolicy([cloud], audio, 'audio/wav', { isOnline: true }),
    ).rejects.toMatchObject({ code: 'STT_UNAVAILABLE' });
    expect(cloud.calls).toBe(0);
  });

  it('onay olsa bile çevrimdışıyken bulutu çağırmaz', async () => {
    const cloud = new FakeSttProvider('cloud', false);
    await expect(
      transcribeWithPrivacyPolicy([cloud], audio, 'audio/wav', {
        isOnline: false,
        allowCloudFallback: true,
      }),
    ).rejects.toMatchObject({ code: 'OFFLINE_CLOUD_BLOCKED' });
    expect(cloud.calls).toBe(0);
  });

  it('yerel sağlayıcı varken bulutu kullanmaz', async () => {
    const cloud = new FakeSttProvider('cloud', false);
    const local = new FakeSttProvider('local', true, { text: 'yerel' });
    const r = await transcribeWithPrivacyPolicy([cloud, local], audio, 'audio/wav', {
      isOnline: true,
      allowCloudFallback: true,
    });
    expect(r.engine).toBe('local');
    expect(cloud.calls).toBe(0);
  });

  it('yerel kullanılamazsa ve açık onay varsa buluta düşer', async () => {
    const cloud = new FakeSttProvider('cloud', false, { text: 'bulut' });
    const local = new FakeSttProvider('local', true, { available: false });
    const r = await transcribeWithPrivacyPolicy([local, cloud], audio, 'audio/wav', {
      isOnline: true,
      allowCloudFallback: true,
    });
    expect(r.engine).toBe('cloud');
  });
});
