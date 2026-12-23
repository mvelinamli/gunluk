// Tarayıcı / Electron / Capacitor WebView üzerinde kullanıcı kontrollü ses yakalama
// ve yerel öncelikli STT bağdaştırıcıları. Buluta izinsiz ses göndermez.
import { VoiceError } from '../../electron/voiceCore';
import type { AudioCaptureAdapter, CapturedAudio, SttProvider } from '../../electron/voiceCore';

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function normalizeAudioMime(mimeType: string | undefined): string {
  const cleaned = (mimeType ?? '').trim();
  if (!cleaned) return 'audio/mp4';
  return cleaned;
}

export function base64ToBlobUrl(audioBase64: string, mimeType: string): string {
  const bin = atob(audioBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return URL.createObjectURL(new Blob([bytes], { type: normalizeAudioMime(mimeType) }));
}

/**
 * Hem iOS WebKit hem Electron/Chromium arasında en yüksek oynatma uyumluluğu için
 * öncelikle audio/mp4 (AAC) tercih edilir; desteklenmiyorsa webm/opus veya ogg/wav seçilir.
 */
export function pickSupportedMimeType(
  isTypeSupported?: (mime: string) => boolean,
): string {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : null);
  if (!checker) {
    return 'audio/mp4';
  }
  const candidates = [
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/wav',
  ];
  for (const mime of candidates) {
    if (checker(mime)) {
      return mime;
    }
  }
  return 'audio/mp4';
}

export class BrowserAudioCaptureAdapter implements AudioCaptureAdapter {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private startedAt = 0;
  private mimeType = 'audio/webm';

  async start(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new VoiceError('NO_MICROPHONE');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        throw new VoiceError('PERMISSION_DENIED');
      }
      throw new VoiceError('NO_MICROPHONE');
    }

    this.mimeType = pickSupportedMimeType();
    this.chunks = [];
    this.startedAt = Date.now();
    this.recorder = MediaRecorder.isTypeSupported?.(this.mimeType)
      ? new MediaRecorder(this.stream, { mimeType: this.mimeType })
      : new MediaRecorder(this.stream);
    if (this.recorder.mimeType) {
      this.mimeType = this.recorder.mimeType;
    }
    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };
    this.recorder.start(250);
  }

  async stop(): Promise<CapturedAudio> {
    const recorder = this.recorder;
    if (!recorder) {
      throw new VoiceError('CANCELLED');
    }
    const durationMs = Math.max(100, Date.now() - this.startedAt);
    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      if (recorder.state !== 'inactive') {
        recorder.stop();
      } else {
        resolve();
      }
    });
    const blob = new Blob(this.chunks, { type: this.mimeType });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    this.cleanup();
    return { bytes, mimeType: this.mimeType, durationMs };
  }

  async cancel(): Promise<void> {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.chunks = [];
    this.recorder = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }
}

/**
 * Yerel (cihaz üstü) STT adaptörü. WebView/Electron'da yerel Türkçe model kurulu değilse
 * `isAvailable` false döner; ses asla buluta gönderilmez, kullanıcı transkripti elle düzenleyebilir.
 */
export const localUnavailableSttProvider: SttProvider = {
  id: 'local-device-stt',
  isLocal: true,
  isAvailable: async () => false,
  transcribe: async () => {
    throw new VoiceError('STT_UNAVAILABLE');
  },
};
