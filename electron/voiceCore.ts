// Sesli notların platformdan bağımsız saf mantığı (Node/DOM API'si yok).
// Gerçek mikrofon ve STT motorları dışarıdan verilen bağdaştırıcılarla bağlanır.

export type TranscriptStatus = 'none' | 'local' | 'edited' | 'error';

export interface VoiceAttachmentMeta {
  id: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  transcriptStatus: TranscriptStatus;
  sttEngine?: string;
  sttLocale?: string;
  sttError?: string;
}

export const VoiceLimits = {
  MAX_RECORDING_DURATION_MS: 10 * 60 * 1000,
  MAX_AUDIO_BYTES: 25 * 1024 * 1024,
  MAX_TOTAL_VOICE_BYTES: 200 * 1024 * 1024,
} as const;

export const SUPPORTED_AUDIO_MIME_PREFIXES = [
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/ogg',
  'audio/mpeg',
];

export type VoiceErrorCode =
  | 'PERMISSION_DENIED'
  | 'NO_MICROPHONE'
  | 'CANCELLED'
  | 'DISK_QUOTA_EXCEEDED'
  | 'AUDIO_TOO_LARGE'
  | 'VAULT_LOCKED'
  | 'STT_UNAVAILABLE'
  | 'STT_FAILED'
  | 'OFFLINE_CLOUD_BLOCKED'
  | 'UNSUPPORTED_FORMAT';

const VOICE_ERROR_MESSAGES: Record<VoiceErrorCode, string> = {
  PERMISSION_DENIED: 'Mikrofon izni verilmedi. Ses kaydı için ayarlardan izin verebilirsiniz.',
  NO_MICROPHONE: 'Kullanılabilir bir mikrofon bulunamadı.',
  CANCELLED: 'Ses kaydı iptal edildi.',
  DISK_QUOTA_EXCEEDED: 'Sesli not depolama sınırına ulaşıldı. Eski ses kayıtlarını silin.',
  AUDIO_TOO_LARGE: 'Ses kaydı izin verilen boyutu aşıyor.',
  VAULT_LOCKED: 'Kasa kilitli. Ses kaydı için kilidi açın.',
  STT_UNAVAILABLE: 'Cihaz üstünde Türkçe konuşma tanıma kullanılamıyor. Transkripti elle yazabilirsiniz.',
  STT_FAILED: 'Konuşma tanıma başarısız oldu; ses kaydı korundu. Transkripti elle yazabilirsiniz.',
  OFFLINE_CLOUD_BLOCKED: 'Bulut konuşma tanıma için çevrimiçi olmanız ve açıkça onay vermeniz gerekir.',
  UNSUPPORTED_FORMAT: 'Desteklenmeyen ses biçimi.',
};

export class VoiceError extends Error {
  constructor(
    public readonly code: VoiceErrorCode,
    message?: string,
  ) {
    super(message ?? VOICE_ERROR_MESSAGES[code]);
    this.name = 'VoiceError';
  }
}

export function isSupportedAudioMime(mimeType: string): boolean {
  const base = mimeType.toLowerCase().split(';')[0].trim();
  return SUPPORTED_AUDIO_MIME_PREFIXES.includes(base);
}

/** Bir ses ekinin yeni toplam boyutla kotaları aşıp aşmadığını denetler. */
export function assertAudioWithinLimits(
  sizeBytes: number,
  durationMs: number,
  currentTotalBytes: number,
): void {
  if (sizeBytes > VoiceLimits.MAX_AUDIO_BYTES || durationMs > VoiceLimits.MAX_RECORDING_DURATION_MS) {
    throw new VoiceError('AUDIO_TOO_LARGE');
  }
  if (currentTotalBytes + sizeBytes > VoiceLimits.MAX_TOTAL_VOICE_BYTES) {
    throw new VoiceError('DISK_QUOTA_EXCEEDED');
  }
}

export function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const m = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const s = String(totalSeconds % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function isValidVoiceMeta(value: unknown): value is VoiceAttachmentMeta {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(v.id) &&
    typeof v.mimeType === 'string' &&
    typeof v.durationMs === 'number' &&
    typeof v.sizeBytes === 'number' &&
    typeof v.sha256 === 'string' &&
    typeof v.createdAt === 'string' &&
    (v.transcriptStatus === 'none' ||
      v.transcriptStatus === 'local' ||
      v.transcriptStatus === 'edited' ||
      v.transcriptStatus === 'error')
  );
}

// ---------------------------------------------------------------------------
// Konuşma tanıma (STT)
// ---------------------------------------------------------------------------

export interface SttOptions {
  locale: string;
}

export interface SttProvider {
  id: string;
  /** true ise ses cihazdan çıkmaz. */
  isLocal: boolean;
  isAvailable: (locale: string) => Promise<boolean>;
  transcribe: (audio: Uint8Array, mimeType: string, options: SttOptions) => Promise<string>;
}

export interface SttPolicy {
  locale?: string;
  isOnline: boolean;
  /** Kullanıcının bulut STT için verdiği açık onay. Varsayılan: false. */
  allowCloudFallback?: boolean;
}

export interface SttResult {
  text: string;
  engine: string;
  locale: string;
}

/**
 * Yerel sağlayıcıyı önceliklendirir. Yerel olmayan sağlayıcı yalnızca açık kullanıcı
 * onayı VE çevrimiçi bağlantı varsa kullanılır; aksi halde ses asla gönderilmez.
 */
export async function transcribeWithPrivacyPolicy(
  providers: SttProvider[],
  audio: Uint8Array,
  mimeType: string,
  policy: SttPolicy,
): Promise<SttResult> {
  const locale = policy.locale ?? 'tr-TR';
  const ordered = [...providers.filter((p) => p.isLocal), ...providers.filter((p) => !p.isLocal)];
  let sawCloudBlocked = false;
  let lastError: unknown = null;

  for (const provider of ordered) {
    if (!provider.isLocal && !(policy.allowCloudFallback === true && policy.isOnline)) {
      sawCloudBlocked = true;
      continue;
    }
    try {
      if (!(await provider.isAvailable(locale))) {
        continue;
      }
      const text = await provider.transcribe(audio, mimeType, { locale });
      return { text, engine: provider.id, locale };
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError) {
    throw new VoiceError('STT_FAILED');
  }
  if (sawCloudBlocked && policy.allowCloudFallback !== true) {
    throw new VoiceError('STT_UNAVAILABLE');
  }
  if (sawCloudBlocked && !policy.isOnline) {
    throw new VoiceError('OFFLINE_CLOUD_BLOCKED');
  }
  throw new VoiceError('STT_UNAVAILABLE');
}

// ---------------------------------------------------------------------------
// Kayıt denetleyicisi
// ---------------------------------------------------------------------------

export type RecorderState =
  | 'idle'
  | 'requesting_permission'
  | 'recording'
  | 'stopping'
  | 'transcribing'
  | 'error';

export interface CapturedAudio {
  bytes: Uint8Array;
  mimeType: string;
  durationMs: number;
}

export interface AudioCaptureAdapter {
  /** İzin ister ve kaydı başlatır. İzin reddinde VoiceError('PERMISSION_DENIED') fırlatır. */
  start: () => Promise<void>;
  stop: () => Promise<CapturedAudio>;
  /** Tamponu atar. */
  cancel: () => Promise<void>;
}

export interface RecordingOutcome {
  audio: CapturedAudio;
  transcript: SttResult | null;
  /** STT başarısızsa ses yine de korunur. */
  sttError: VoiceError | null;
}

export interface RecorderDeps {
  capture: AudioCaptureAdapter;
  stt: SttProvider[];
  isOnline: () => boolean;
  isVaultUnlocked: () => boolean;
  getCurrentVoiceBytes: () => number;
  allowCloudStt?: () => boolean;
  locale?: string;
}

export class VoiceRecorderController {
  private _state: RecorderState = 'idle';
  private lastError: VoiceError | null = null;

  constructor(private readonly deps: RecorderDeps) {}

  get state(): RecorderState {
    return this._state;
  }

  get error(): VoiceError | null {
    return this.lastError;
  }

  async start(): Promise<void> {
    if (this._state !== 'idle' && this._state !== 'error') {
      throw new Error('Kayıt zaten sürüyor.');
    }
    this.lastError = null;
    if (!this.deps.isVaultUnlocked()) {
      this.fail(new VoiceError('VAULT_LOCKED'));
    }
    this._state = 'requesting_permission';
    try {
      await this.deps.capture.start();
    } catch (err) {
      const e = err instanceof VoiceError ? err : new VoiceError('NO_MICROPHONE');
      this.fail(e);
    }
    // Beklerken kasa kilitlenmiş olabilir.
    if (!this.deps.isVaultUnlocked() || (this._state as RecorderState) !== 'requesting_permission') {
      await this.deps.capture.cancel().catch(() => undefined);
      this._state = 'idle';
      throw new VoiceError('VAULT_LOCKED');
    }
    this._state = 'recording';
  }

  async cancel(): Promise<void> {
    if (this._state === 'recording' || this._state === 'requesting_permission') {
      await this.deps.capture.cancel();
    }
    this._state = 'idle';
  }

  /** Uygulama kilidi: kayıt anında iptal edilir ve şifresiz tampon atılır. */
  async handleVaultLocked(): Promise<void> {
    if (this._state === 'recording' || this._state === 'requesting_permission') {
      await this.deps.capture.cancel().catch(() => undefined);
    }
    this._state = 'idle';
  }

  async stop(): Promise<RecordingOutcome> {
    if (this._state !== 'recording') {
      throw new Error('Aktif kayıt yok.');
    }
    this._state = 'stopping';
    let audio: CapturedAudio;
    try {
      audio = await this.deps.capture.stop();
    } catch {
      this._state = 'idle';
      throw new VoiceError('CANCELLED');
    }
    if (!this.deps.isVaultUnlocked()) {
      this._state = 'idle';
      throw new VoiceError('VAULT_LOCKED');
    }
    try {
      assertAudioWithinLimits(audio.bytes.length, audio.durationMs, this.deps.getCurrentVoiceBytes());
    } catch (err) {
      this._state = 'idle';
      throw err;
    }

    this._state = 'transcribing';
    let transcript: SttResult | null = null;
    let sttError: VoiceError | null = null;
    try {
      transcript = await transcribeWithPrivacyPolicy(this.deps.stt, audio.bytes, audio.mimeType, {
        locale: this.deps.locale,
        isOnline: this.deps.isOnline(),
        allowCloudFallback: this.deps.allowCloudStt?.() ?? false,
      });
    } catch (err) {
      sttError = err instanceof VoiceError ? err : new VoiceError('STT_FAILED');
    }
    this._state = 'idle';
    return { audio, transcript, sttError };
  }

  private fail(error: VoiceError): never {
    this.lastError = error;
    this._state = error.code === 'CANCELLED' ? 'idle' : 'error';
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Test yardımcıları (yalnızca sentetik veri)
// ---------------------------------------------------------------------------

/** Sessiz/sentetik 16-bit mono PCM WAV üretir. Gerçek ses içermez. */
export function createSyntheticWavAudio(durationMs: number, sampleRate = 8000): Uint8Array {
  const samples = Math.max(0, Math.round((durationMs / 1000) * sampleRate));
  const dataBytes = samples * 2;
  const buffer = new Uint8Array(44 + dataBytes);
  const view = new DataView(buffer.buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  // Deterministik sentetik dalga (gerçek konuşma değil)
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.sin(i / 8) * 1000), true);
  }
  return buffer;
}

export class FakeSttProvider implements SttProvider {
  public calls = 0;
  constructor(
    public readonly id = 'fake-local-stt',
    public readonly isLocal = true,
    private readonly behavior: { text?: string; available?: boolean; fail?: boolean } = {},
  ) {}

  async isAvailable(): Promise<boolean> {
    return this.behavior.available ?? true;
  }

  async transcribe(): Promise<string> {
    this.calls += 1;
    if (this.behavior.fail) {
      throw new Error('sentetik STT hatası');
    }
    return this.behavior.text ?? 'Bu bir sentetik Türkçe transkripttir.';
  }
}
