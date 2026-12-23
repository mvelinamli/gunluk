// iOS ve Android Capacitor OnDeviceStt eklentisi için SttProvider bağdaştırıcısı.
// Yalnızca cihaz-üstü çevrimdışı tanıma kullanır; buluta asla ses göndermez.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { VoiceError } from '../../electron/voiceCore';
import type { SttOptions, SttProvider } from '../../electron/voiceCore';

export interface OnDeviceSttCapability {
  available: boolean;
  onDeviceSupported: boolean;
  engine: string;
  locale: string;
  authorizationStatus?: string;
}

export interface OnDeviceSttPluginInterface {
  checkCapability: (opts: { locale: string }) => Promise<OnDeviceSttCapability>;
  transcribe: (opts: {
    audioBase64: string;
    mimeType: string;
    locale: string;
  }) => Promise<{ text: string; engine: string; locale: string }>;
}

const OnDeviceStt = registerPlugin<OnDeviceSttPluginInterface>('OnDeviceStt');

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function createCapacitorOnDeviceSttProvider(options: {
  plugin?: OnDeviceSttPluginInterface;
  platform?: string;
} = {}): SttProvider {
  const platform = options.platform ?? Capacitor.getPlatform();
  const plugin = options.plugin ?? (Capacitor.isNativePlatform() ? OnDeviceStt : null);

  return {
    id: platform === 'android' ? 'android-ondevice-speech' : 'ios-sfspeech-ondevice',
    isLocal: true,
    async isAvailable(locale: string): Promise<boolean> {
      if (!plugin) return false;
      try {
        const cap = await plugin.checkCapability({ locale });
        return Boolean(cap.available && cap.onDeviceSupported);
      } catch {
        return false;
      }
    },
    async transcribe(audio: Uint8Array, mimeType: string, opts: SttOptions): Promise<string> {
      if (!plugin) {
        throw new VoiceError('STT_UNAVAILABLE');
      }
      try {
        const res = await plugin.transcribe({
          audioBase64: toBase64(audio),
          mimeType,
          locale: opts.locale,
        });
        return res.text;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : undefined;
        if (code === 'PERMISSION_DENIED') {
          throw new VoiceError('PERMISSION_DENIED', msg);
        }
        if (code === 'STT_UNAVAILABLE') {
          throw new VoiceError('STT_UNAVAILABLE', msg);
        }
        throw new VoiceError('STT_FAILED', msg);
      }
    },
  };
}
