import { useEffect, useRef, useState } from 'react';
import { Mic, Play, Square, Trash2, Volume2, X } from 'lucide-react';
import { VoiceRecorderController, formatDuration } from '../../electron/voiceCore';
import type { VoiceAttachmentMeta } from '../types/journal';
import {
  BrowserAudioCaptureAdapter,
  base64ToBlobUrl,
  bytesToBase64,
} from '../voice/voiceService';
import type { SttProvider } from '../../electron/voiceCore';

const platformLocalSttProvider: SttProvider = {
  id: 'platform-ondevice-stt',
  isLocal: true,
  isAvailable: async () => {
    try {
      return (await window.journalApi.voice.getSttStatus()).available;
    } catch {
      return false;
    }
  },
  transcribe: async (audio, mimeType, options) => {
    const res = await window.journalApi.voice.transcribeLocal(
      bytesToBase64(audio),
      mimeType,
      options.locale,
    );
    return res.text;
  },
};

interface VoiceAudioPlayerProps {
  voiceNote: VoiceAttachmentMeta;
}

export function VoiceAudioPlayer({ voiceNote }: VoiceAudioPlayerProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);

  const revoke = () => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
      setBlobUrl(null);
    }
  };

  useEffect(() => {
    const off = window.journalApi.auth.onLocked(revoke);
    return () => {
      off();
      revoke();
    };
  }, [voiceNote.id]);

  const handleLoad = async () => {
    setLoading(true);
    setError(null);
    try {
      const { audioBase64, mimeType } = await window.journalApi.voice.loadAudio(voiceNote.id);
      revoke();
      const url = base64ToBlobUrl(audioBase64, mimeType);
      urlRef.current = url;
      setBlobUrl(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ses dosyası açılamadı.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="voice-player">
      <div className="voice-player-meta">
        <Volume2 size={15} />
        <span>Şifreli ses kaydı • {formatDuration(voiceNote.durationMs)}</span>
      </div>
      {blobUrl ? (
        <audio
          className="voice-audio-el"
          controls
          preload="auto"
          src={blobUrl}
          onError={(e) => {
            const mediaErr = e.currentTarget.error;
            if (mediaErr?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
              setError('Bu ses biçimi bu cihazda oynatılamıyor veya içerik politikası engelledi.');
            } else if (mediaErr?.code === MediaError.MEDIA_ERR_DECODE) {
              setError('Ses verisi çözümlenemedi.');
            } else {
              setError('Ses kaydı oynatılamadı.');
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={handleLoad}
          disabled={loading}
        >
          <Play size={14} />
          <span>{loading ? 'Çözülüyor...' : 'Dinle'}</span>
        </button>
      )}
      {error && <span className="voice-error-text">{error}</span>}
    </div>
  );
}

interface VoiceNoteRecorderProps {
  voiceNote: VoiceAttachmentMeta | null;
  disabled?: boolean;
  onAttached: (meta: VoiceAttachmentMeta, isNewTemp: boolean) => void;
  onRemove: () => void;
  onTranscript: (text: string) => void;
}

export function VoiceNoteRecorder({
  voiceNote,
  disabled,
  onAttached,
  onRemove,
  onTranscript,
}: VoiceNoteRecorderProps) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const controllerRef = useRef<VoiceRecorderController | null>(null);
  const unlockedRef = useRef(true);
  const usedBytesRef = useRef(0);

  useEffect(() => {
    const off = window.journalApi.auth.onLocked(() => {
      unlockedRef.current = false;
      setRecording(false);
      void controllerRef.current?.handleVaultLocked();
    });
    return () => {
      off();
      void controllerRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (!recording) return;
    const start = Date.now();
    const id = setInterval(() => setElapsedMs(Date.now() - start), 250);
    return () => clearInterval(id);
  }, [recording]);

  const handleStart = async () => {
    setNotice(null);
    setBusy(true);
    try {
      const stats = await window.journalApi.voice.getStats();
      usedBytesRef.current = stats.totalBytes;
      const controller = new VoiceRecorderController({
        capture: new BrowserAudioCaptureAdapter(),
        stt: [platformLocalSttProvider],
        isOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine : false),
        isVaultUnlocked: () => unlockedRef.current,
        getCurrentVoiceBytes: () => usedBytesRef.current,
        allowCloudStt: () => false,
        locale: 'tr-TR',
      });
      controllerRef.current = controller;
      await controller.start();
      setElapsedMs(0);
      setRecording(true);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Ses kaydı başlatılamadı.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setRecording(false);
    await controllerRef.current?.cancel();
    setNotice('Ses kaydı iptal edildi.');
  };

  const handleStop = async () => {
    if (!controllerRef.current) return;
    setRecording(false);
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await controllerRef.current.stop();
      const meta = await window.journalApi.voice.saveAudio(bytesToBase64(outcome.audio.bytes), {
        mimeType: outcome.audio.mimeType,
        durationMs: outcome.audio.durationMs,
        transcriptStatus: outcome.transcript ? 'local' : outcome.sttError ? 'error' : 'none',
        sttEngine: outcome.transcript?.engine,
        sttLocale: outcome.transcript?.locale ?? 'tr-TR',
        sttError: outcome.sttError?.message,
      });
      onAttached(meta, true);
      if (outcome.transcript?.text) {
        onTranscript(outcome.transcript.text);
      } else if (outcome.sttError) {
        setNotice(outcome.sttError.message);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Ses kaydı kaydedilemedi.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="voice-box">
      <div className="voice-box-row">
        {!voiceNote && !recording && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleStart}
            disabled={disabled || busy}
          >
            <Mic size={14} />
            <span>{busy ? 'Hazırlanıyor...' : 'Sesli Not Kaydet'}</span>
          </button>
        )}

        {recording && (
          <div className="voice-recording-bar">
            <span className="voice-rec-dot" aria-hidden="true" />
            <span>Kaydediliyor • {formatDuration(elapsedMs)}</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={handleStop}>
              <Square size={13} />
              <span>Durdur</span>
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleCancel}>
              <X size={14} />
              <span>İptal</span>
            </button>
          </div>
        )}

        {voiceNote && !recording && (
          <div className="voice-attached-row">
            <VoiceAudioPlayer voiceNote={voiceNote} />
            <button
              type="button"
              className="btn btn-danger-ghost btn-sm"
              onClick={onRemove}
              disabled={disabled}
            >
              <Trash2 size={14} />
              <span>Sesi Kaldır</span>
            </button>
          </div>
        )}
      </div>

      <p className="voice-privacy-hint">
        Ses kaydı cihazda şifreli saklanır; onayınız olmadan buluta gönderilmez.
      </p>
      {notice && (
        <p className="voice-notice" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
