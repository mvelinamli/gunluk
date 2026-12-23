// Yerel Whisper.cpp uyumlu çevrimdışı Türkçe STT adaptörü ve model kataloğu.
// Asla kendiliğinden model indirmez veya buluta ses göndermez.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from './crypto';
import { VoiceError } from './voiceCore';
import type { SttOptions, SttProvider } from './voiceCore';

export interface WhisperModelSpec {
  id: 'ggml-base' | 'ggml-small';
  fileName: string;
  label: string;
  sizeBytes: number;
  license: string;
  sourceUrl: string;
  /** Resmi whisper.cpp model ağırlıklarının SHA-256 özeti. */
  sha256: string;
  turkishQuality: string;
}

export const WHISPER_MODEL_CATALOG: readonly WhisperModelSpec[] = [
  {
    id: 'ggml-base',
    fileName: 'ggml-base.bin',
    label: 'Whisper Base (Hızlı, ~148 MB)',
    sizeBytes: 147_951_465,
    license: 'MIT (OpenAI Whisper / whisper.cpp)',
    sourceUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
    turkishQuality: 'Orta — kısa notlar için hızlı',
  },
  {
    id: 'ggml-small',
    fileName: 'ggml-small.bin',
    label: 'Whisper Small (Önerilen Türkçe, ~488 MB)',
    sizeBytes: 487_601_967,
    license: 'MIT (OpenAI Whisper / whisper.cpp)',
    sourceUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
    turkishQuality: 'Yüksek — günlük Türkçe konuşmalar için önerilen',
  },
] as const;

export interface WhisperModelStatus {
  spec: WhisperModelSpec;
  installed: boolean;
  verified: boolean;
  filePath: string;
}

export type WhisperCliRunner = (
  binaryPath: string,
  args: string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export function verifyWhisperModelFile(filePath: string, expectedSha256: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const bytes = fs.readFileSync(filePath);
  return sha256Hex(bytes) === expectedSha256.toLowerCase();
}

export function inspectWhisperModels(modelsDir: string, verifyHash = false): WhisperModelStatus[] {
  return WHISPER_MODEL_CATALOG.map((spec) => {
    const filePath = path.join(modelsDir, spec.fileName);
    const installed = fs.existsSync(filePath);
    const verified = installed && verifyHash ? verifyWhisperModelFile(filePath, spec.sha256) : false;
    return { spec, installed, verified, filePath };
  });
}

export function resolveWhisperBinaryPath(explicitPath?: string): string | null {
  const candidates = [
    explicitPath,
    process.env.GUNLUK_WHISPER_BIN,
    '/opt/homebrew/bin/whisper-cli',
    '/usr/local/bin/whisper-cli',
    '/opt/homebrew/bin/whisper-cpp',
    '/usr/local/bin/whisper-cpp',
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function defaultWhisperRunner(
  binaryPath: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function resolveFfmpegBinaryPath(explicitPath?: string): string | null {
  const candidates = [
    explicitPath,
    process.env.GUNLUK_FFMPEG_BIN,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function extensionForMime(mimeType: string): string {
  const base = mimeType.toLowerCase().split(';')[0].trim();
  switch (base) {
    case 'audio/webm':
      return 'webm';
    case 'audio/mp4':
    case 'audio/aac':
      return 'm4a';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/mpeg':
      return 'mp3';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    default:
      return 'bin';
  }
}

function isRiffWaveAudio(audio: Uint8Array, mimeType: string): boolean {
  const base = mimeType.toLowerCase().split(';')[0].trim();
  if (base !== 'audio/wav' && base !== 'audio/x-wav') return false;
  if (audio.length < 12) return false;
  return (
    audio[0] === 0x52 && // R
    audio[1] === 0x49 && // I
    audio[2] === 0x46 && // F
    audio[3] === 0x46 && // F
    audio[8] === 0x57 && // W
    audio[9] === 0x41 && // A
    audio[10] === 0x56 && // V
    audio[11] === 0x45 // E
  );
}

export class LocalWhisperSttProvider implements SttProvider {
  readonly id = 'local-whisper-cpp';
  readonly isLocal = true;

  private readonly modelsDir: string;
  private readonly binaryPath?: string;
  private readonly ffmpegPath?: string;
  private readonly runner: WhisperCliRunner;
  private readonly skipChecksumVerify: boolean;

  constructor(options: {
    modelsDir: string;
    binaryPath?: string;
    ffmpegPath?: string;
    runner?: WhisperCliRunner;
    skipChecksumVerify?: boolean;
  }) {
    this.modelsDir = options.modelsDir;
    this.binaryPath = options.binaryPath;
    this.ffmpegPath = options.ffmpegPath;
    this.runner = options.runner ?? defaultWhisperRunner;
    this.skipChecksumVerify = options.skipChecksumVerify ?? false;
  }

  private findReadySetup(): { binary: string; modelPath: string } | null {
    const binary = resolveWhisperBinaryPath(this.binaryPath);
    if (!binary) return null;
    // Daha yüksek kaliteli (small) model varsa onu, yoksa base modeli seç.
    for (const spec of [...WHISPER_MODEL_CATALOG].reverse()) {
      const modelPath = path.join(this.modelsDir, spec.fileName);
      if (!fs.existsSync(modelPath)) continue;
      if (!this.skipChecksumVerify && !verifyWhisperModelFile(modelPath, spec.sha256)) {
        continue;
      }
      return { binary, modelPath };
    }
    return null;
  }

  async isAvailable(_locale: string): Promise<boolean> {
    return this.findReadySetup() !== null;
  }

  async transcribe(audio: Uint8Array, mimeType: string, options: SttOptions): Promise<string> {
    const setup = this.findReadySetup();
    if (!setup) {
      throw new VoiceError('STT_UNAVAILABLE');
    }
    const lang = options.locale.split('-')[0].toLowerCase() || 'tr';
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-whisper-'));
    fs.chmodSync(tempDir, 0o700);
    const wavPath = path.join(tempDir, 'input.wav');
    try {
      if (isRiffWaveAudio(audio, mimeType)) {
        fs.writeFileSync(wavPath, Buffer.from(audio), { mode: 0o600 });
      } else {
        const ffmpeg = resolveFfmpegBinaryPath(this.ffmpegPath);
        if (!ffmpeg) {
          throw new VoiceError(
            'STT_FAILED',
            'WebM/MP4 sesini yerel WAV biçimine dönüştürmek için ffmpeg bulunamadı.',
          );
        }
        const rawPath = path.join(tempDir, `raw.${extensionForMime(mimeType)}`);
        fs.writeFileSync(rawPath, Buffer.from(audio), { mode: 0o600 });
        const conv = await this.runner(ffmpeg, [
          '-y',
          '-loglevel',
          'error',
          '-i',
          rawPath,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          wavPath,
        ]);
        if (conv.exitCode !== 0 || !fs.existsSync(wavPath)) {
          throw new VoiceError(
            'STT_FAILED',
            `Ses WAV dönüşümü başarısız: ${conv.stderr.trim() || conv.exitCode}`,
          );
        }
        fs.chmodSync(wavPath, 0o600);
      }

      const baseArgs = [
        '-m',
        setup.modelPath,
        '-f',
        wavPath,
        '-l',
        lang,
        '--no-timestamps',
      ];
      let res = await this.runner(setup.binary, baseArgs);
      // Kısıtlı/sandbox ortamlarda Metal GPU başlatılamazsa CPU (--no-gpu) ile güvenle yeniden dene.
      if (res.exitCode !== 0) {
        const cpuRes = await this.runner(setup.binary, ['--no-gpu', ...baseArgs]);
        if (cpuRes.exitCode === 0) {
          res = cpuRes;
        }
      }
      if (res.exitCode !== 0) {
        throw new VoiceError('STT_FAILED', `Yerel Whisper başarısız: ${res.stderr.trim() || res.exitCode}`);
      }
      const text = res.stdout.trim();
      if (!text) {
        throw new VoiceError('STT_FAILED', 'Yerel Whisper konuşma metni üretemedi.');
      }
      return text;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
