// macOS Electron için cihaz-üstü SFSpeechRecognizer (tr-TR) ve yerel Whisper.cpp STT zinciri.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { validateMacHelperBinary } from './cloudkitMacBridge';
import { LocalWhisperSttProvider } from './localWhisperStt';
import { VoiceError } from './voiceCore';
import type { SttOptions, SttProvider } from './voiceCore';

export interface MacSttHelperResponse {
  ok: boolean;
  available?: boolean;
  onDeviceSupported?: boolean;
  authorizationStatus?: string;
  text?: string;
  engine?: string;
  locale?: string;
  errorCode?: string;
  error?: string;
}

export type MacSttHelperRunner = (request: Record<string, unknown>) => Promise<MacSttHelperResponse>;

export function resolveMacSttHelperPath(baseDir?: string, expectedSha256?: string): string | null {
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    baseDir ? path.join(baseDir, 'gunluk-stt-helper') : null,
    resourcesPath ? path.join(resourcesPath, 'macos/bin/gunluk-stt-helper') : null,
    path.join(__dirname, '../macos/bin/gunluk-stt-helper'),
    path.join(process.cwd(), 'macos/bin/gunluk-stt-helper'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (validateMacHelperBinary(p, expectedSha256)) return p;
  }
  return null;
}

export function createProcessMacSttRunner(helperPath: string, timeoutMs = 45_000): MacSttHelperRunner {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new VoiceError('STT_FAILED', 'Yerel konuşma tanıma zaman aşımına uğradı.'));
      }, timeoutMs);

      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ ok: false, available: false, errorCode: 'STT_UNAVAILABLE' });
      });
      child.on('close', () => {
        clearTimeout(timer);
        const line = stdout.trim().split('\n').pop() ?? '';
        if (!line) {
          resolve({ ok: false, available: false, errorCode: 'STT_UNAVAILABLE', error: stderr.trim() });
          return;
        }
        try {
          resolve(JSON.parse(line) as MacSttHelperResponse);
        } catch {
          resolve({ ok: false, available: false, errorCode: 'STT_FAILED' });
        }
      });

      child.stdin.write(JSON.stringify(request));
      child.stdin.end();
    });
}

export class MacNativeOnDeviceSttProvider implements SttProvider {
  readonly id = 'macos-sfspeech-ondevice';
  readonly isLocal = true;
  private readonly runner: MacSttHelperRunner | null;

  constructor(options: { runner?: MacSttHelperRunner; helperPath?: string | null } = {}) {
    if (options.runner) {
      this.runner = options.runner;
    } else if (process.platform === 'darwin') {
      const helperPath =
        options.helperPath !== undefined ? options.helperPath : resolveMacSttHelperPath();
      this.runner = helperPath ? createProcessMacSttRunner(helperPath) : null;
    } else {
      this.runner = null;
    }
  }

  async isAvailable(locale: string): Promise<boolean> {
    if (!this.runner) return false;
    const res = await this.runner({ op: 'checkCapability', locale });
    return Boolean(res.ok && res.available && res.onDeviceSupported);
  }

  async transcribe(audio: Uint8Array, mimeType: string, options: SttOptions): Promise<string> {
    if (!this.runner) {
      throw new VoiceError('STT_UNAVAILABLE');
    }
    const res = await this.runner({
      op: 'transcribe',
      locale: options.locale,
      mimeType,
      audioBase64: Buffer.from(audio).toString('base64'),
    });
    if (!res.ok) {
      if (res.errorCode === 'PERMISSION_DENIED') {
        throw new VoiceError('PERMISSION_DENIED', res.error);
      }
      if (res.errorCode === 'STT_UNAVAILABLE') {
        throw new VoiceError('STT_UNAVAILABLE', res.error);
      }
      throw new VoiceError('STT_FAILED', res.error);
    }
    return res.text ?? '';
  }
}

export function createElectronLocalSttProviders(options: {
  modelsDir: string;
  macSttRunner?: MacSttHelperRunner;
  whisperBinaryPath?: string;
}): SttProvider[] {
  return [
    new MacNativeOnDeviceSttProvider({ runner: options.macSttRunner }),
    new LocalWhisperSttProvider({
      modelsDir: options.modelsDir,
      binaryPath: options.whisperBinaryPath,
    }),
  ];
}
