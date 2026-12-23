import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Cloud,
  Download,
  Fingerprint,
  FolderLock,
  KeyRound,
  Mic,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  AuthStatus,
  ConflictResolution,
  SttStatusInfo,
  SyncConflictRecord,
  SyncProviderKind,
  SyncReport,
  SyncStatusInfo,
  VoiceStorageStats,
} from '../types/journal';

interface SettingsModalProps {
  open: boolean;
  status: AuthStatus;
  onUpdateStatus: (nextStatus: AuthStatus) => void;
  onEntriesChanged: () => void;
  onSyncConfigChanged?: () => void;
  onManualSync?: () => Promise<SyncReport>;
  onClose: () => void;
}

export function SettingsModal({
  open,
  status,
  onUpdateStatus,
  onEntriesChanged,
  onSyncConfigChanged,
  onManualSync,
  onClose,
}: SettingsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [importPassword, setImportPassword] = useState('');
  const [syncKind, setSyncKind] = useState<SyncProviderKind>('none');
  const [davUrl, setDavUrl] = useState('');
  const [davUser, setDavUser] = useState('');
  const [davPass, setDavPass] = useState('');
  const [davHasPass, setDavHasPass] = useState(false);
  const [davFolder, setDavFolder] = useState('gunluk-vault');
  const [syncStatus, setSyncStatus] = useState<SyncStatusInfo | null>(null);
  const [conflicts, setConflicts] = useState<SyncConflictRecord[]>([]);
  const [voiceStats, setVoiceStats] = useState<VoiceStorageStats | null>(null);
  const [sttStatus, setSttStatus] = useState<SttStatusInfo | null>(null);
  const [rekeyPassword, setRekeyPassword] = useState('');
  const [rekeyConfirmed, setRekeyConfirmed] = useState(false);
  const [hasRollback, setHasRollback] = useState(false);
  const [rollbackPassword, setRollbackPassword] = useState('');
  const biometricLabel = status.biometricLabel ?? 'Touch ID';
  const isMobile = status.platform === 'ios' || status.platform === 'android';
  const isDesktop = !isMobile && status.platform !== 'web';

  const refreshSyncAndVoice = async () => {
    try {
      const [cfg, st, cf, vs, stt, rb] = await Promise.all([
        window.journalApi.sync.getConfig(),
        window.journalApi.sync.getStatus(),
        window.journalApi.sync.listConflicts(),
        window.journalApi.voice.getStats(),
        window.journalApi.voice.getSttStatus(),
        window.journalApi.sync.hasRollbackSnapshot(),
      ]);
      setSyncKind(cfg.kind);
      setDavUrl(cfg.baseUrl ?? '');
      setDavUser(cfg.username ?? '');
      setDavFolder(cfg.vaultFolder ?? 'gunluk-vault');
      setDavHasPass(cfg.hasPassword);
      setDavPass('');
      setSyncStatus(st);
      setConflicts(cf);
      setVoiceStats(vs);
      setSttStatus(stt);
      setHasRollback(rb);
    } catch {
      // Kasa kilitliyse sessizce geç
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      setMessage(null);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setImportPassword('');
      void refreshSyncAndVoice();
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSaveSync = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    setBusy(true);
    try {
      const st = await window.journalApi.sync.saveConfig({
        kind: syncKind,
        baseUrl: davUrl,
        username: davUser,
        password: davPass || undefined,
        vaultFolder: davFolder,
      });
      setSyncStatus(st);
      setDavPass('');
      setDavHasPass(syncKind === 'webdav');
      onSyncConfigChanged?.();
      setMessage({ type: 'ok', text: 'Eşitleme ayarları şifreli olarak kaydedildi.' });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Eşitleme ayarları kaydedilemedi.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setMessage(null);
    setBusy(true);
    try {
      const report = await (onManualSync ? onManualSync() : window.journalApi.sync.syncNow());
      await refreshSyncAndVoice();
      onEntriesChanged();
      if (report.status === 'idle') {
        setMessage({
          type: 'ok',
          text: `Eşitleme tamamlandı: ${report.pulled} kayıt alındı, ${report.pushed} kayıt gönderildi.`,
        });
      } else {
        setMessage({
          type: 'err',
          text: report.error ?? 'Eşitleme tamamlanamadı.',
        });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Eşitleme başarısız.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleResolveConflict = async (id: string, resolution: ConflictResolution) => {
    setMessage(null);
    setBusy(true);
    try {
      await window.journalApi.sync.resolveConflict(id, resolution);
      await refreshSyncAndVoice();
      onEntriesChanged();
      onSyncConfigChanged?.();
      setMessage({ type: 'ok', text: 'Çakışma çözüldü.' });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Çakışma çözülemedi.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);

    if (newPassword.length < 4) {
      setMessage({ type: 'err', text: 'Yeni parola en az 4 karakter olmalıdır.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setMessage({ type: 'err', text: 'Yeni parolalar eşleşmiyor.' });
      return;
    }

    setBusy(true);
    try {
      const next = await window.journalApi.auth.changePassword(currentPassword, newPassword);
      onUpdateStatus(next);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setMessage({ type: 'ok', text: 'Parola başarıyla güncellendi.' });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Parola değiştirilemedi.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleBiometric = async () => {
    setMessage(null);
    setBusy(true);
    try {
      const next = await window.journalApi.auth.setBiometric(!status.biometricEnabled);
      onUpdateStatus(next);
      setMessage({
        type: 'ok',
        text: next.biometricEnabled
          ? `${biometricLabel} ile giriş etkinleştirildi.`
          : `${biometricLabel} ile giriş devre dışı bırakıldı.`,
      });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Biyometrik kilit ayarı güncellenemedi.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleAutoLockChange = async (minutes: number) => {
    setMessage(null);
    try {
      const next = await window.journalApi.auth.setAutoLock(minutes);
      onUpdateStatus(next);
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Otomatik kilit ayarı kaydedilemedi.',
      });
    }
  };

  const handleExport = async () => {
    setMessage(null);
    try {
      const res = await window.journalApi.journal.exportTxt();
      if (!res.canceled && res.filePath) {
        setMessage({ type: 'ok', text: `Düz metin yedeği dışa aktarıldı: ${res.filePath}` });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Dışa aktarma başarısız.',
      });
    }
  };

  const handleExportVault = async () => {
    setMessage(null);
    try {
      const res = await window.journalApi.journal.exportVault();
      if (!res.canceled && res.filePath) {
        setMessage({ type: 'ok', text: `Şifreli kasa dışa aktarıldı: ${res.filePath}` });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Kasa dışa aktarılamadı.',
      });
    }
  };

  const handlePreviewImportVault = async () => {
    setMessage(null);
    if (!importPassword) {
      setMessage({ type: 'err', text: 'Önizlenecek kasanın parolasını girin.' });
      return;
    }
    const pending = window.journalApi.journal.previewImportVault(importPassword);
    setBusy(true);
    try {
      const res = await pending;
      if (!res.canceled && res.preview) {
        const p = res.preview;
        setMessage({
          type: 'ok',
          text: `Önizleme: ${p.totalIncoming} not (${p.toAdd} yeni, ${p.toDeduplicate} aynı/tekil, ${p.conflictsToKeepBoth} çakışmada ikisi de saklanacak, ${p.voiceBlobsIncoming} ses kaydı).`,
        });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Kasa önizlenemedi.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleImportVaultLossless = async () => {
    setMessage(null);
    if (!importPassword) {
      setMessage({ type: 'err', text: 'Birleştirilecek kasanın parolasını girin.' });
      return;
    }
    const pending = window.journalApi.journal.importVaultLossless(importPassword);
    setBusy(true);
    try {
      const res = await pending;
      if (!res.canceled) {
        setImportPassword('');
        setMessage({
          type: 'ok',
          text: `Kayıpsız birleştirme tamamlandı: ${res.added ?? 0} yeni, ${res.conflictsKeptBoth ?? 0} çakışma (ikisi de korundu), ${res.unchanged ?? 0} aynı.`,
        });
        if ((res.added ?? 0) + (res.conflictsKeptBoth ?? 0) > 0) {
          onEntriesChanged();
        }
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Kayıpsız birleştirme başarısız.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRekeyJoinCloudKit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    if (!rekeyConfirmed) {
      setMessage({ type: 'err', text: 'Devam etmek için onay kutusunu işaretleyin.' });
      return;
    }
    if (!rekeyPassword) {
      setMessage({ type: 'err', text: 'Bağlanılacak iCloud kasasının parolasını girin.' });
      return;
    }
    setBusy(true);
    try {
      const res = await window.journalApi.sync.rekeyAndJoinCloudKit(rekeyPassword, true);
      setRekeyPassword('');
      setRekeyConfirmed(false);
      await refreshSyncAndVoice();
      onEntriesChanged();
      setMessage({
        type: 'ok',
        text: `iCloud kasasına bağlanıldı (${res.snapshot.entryCount} yerel not yedeklenip korundu, ${res.syncReport.pulled} uzak kayıt alındı).`,
      });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'iCloud kasasına bağlanılamadı.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreRollback = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    if (!rollbackPassword) {
      setMessage({ type: 'err', text: 'Geri dönüş yedeğinin eski parolasını girin.' });
      return;
    }
    setBusy(true);
    try {
      const res = await window.journalApi.sync.restoreRollbackSnapshot(rollbackPassword);
      setRollbackPassword('');
      if (res.ok) {
        await refreshSyncAndVoice();
        onEntriesChanged();
        setMessage({ type: 'ok', text: 'Kasa doğrulanmış geri dönüş yedeğinden geri yüklendi.' });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Geri dönüş başarısız.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleImportVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    if (!importPassword) {
      setMessage({ type: 'err', text: 'İçe aktarılacak kasanın parolasını girin.' });
      return;
    }
    // Mobilde dosya seçici yalnızca dokunuşla aynı anda açılabilir: bu çağrıdan önce await kullanmayın.
    const pending = window.journalApi.journal.importVault(importPassword);
    setBusy(true);
    try {
      const res = await pending;
      if (!res.canceled) {
        setImportPassword('');
        setMessage({
          type: 'ok',
          text: `İçe aktarma tamamlandı: ${res.added ?? 0} yeni not eklendi, ${res.updated ?? 0} not güncellendi, ${res.unchanged ?? 0} not zaten günceldi.`,
        });
        if ((res.added ?? 0) + (res.updated ?? 0) > 0) {
          onEntriesChanged();
        }
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Kasa içe aktarılamadı.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog settings-dialog"
      aria-labelledby="settings-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="modal-card modal-card-lg">
        <div className="modal-header">
          <h2 id="settings-modal-title" className="modal-title">
            Ayarlar ve Güvenlik
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Kapat">
            <X size={18} />
          </button>
        </div>

        {message && (
          <p
            className={message.type === 'ok' ? 'form-success' : 'form-error'}
            role="status"
          >
            {message.text}
          </p>
        )}

        <div className="settings-section">
          <h3>
            <FolderLock size={16} />
            <span>Yerel Veri Konumu</span>
          </h3>
          <p className="settings-hint">
            Günlükleriniz yalnızca {isMobile ? 'bu cihazda' : 'bilgisayarınızda'}, şifreli olarak
            saklanır:
          </p>
          {isDesktop ? (
            <code className="settings-path">{status.dataDir}</code>
          ) : (
            <p className="settings-hint">{status.dataDir}.</p>
          )}
        </div>

        {status.biometricAvailable && (
          <div className="settings-section">
            <h3>
              <Fingerprint size={16} />
              <span>Biyometrik Kilit ({biometricLabel})</span>
            </h3>
            <div className="settings-row">
              <span>Uygulamayı açarken {biometricLabel} kullan</span>
              <button
                type="button"
                className={status.biometricEnabled ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                onClick={handleToggleBiometric}
                disabled={busy}
              >
                {status.biometricEnabled ? 'Etkin (Kapat)' : 'Etkinleştir'}
              </button>
            </div>
          </div>
        )}

        <div className="settings-section">
          <h3>Otomatik Kilitleme</h3>
          <div className="settings-row">
            <span>Hareketsizlik sonrası kilitle</span>
            <select
              value={status.autoLockMinutes}
              onChange={(e) => handleAutoLockChange(Number(e.target.value))}
            >
              <option value={1}>1 dakika</option>
              <option value={5}>5 dakika</option>
              <option value={15}>15 dakika</option>
              <option value={30}>30 dakika</option>
              <option value={0}>Kapalı</option>
            </select>
          </div>
        </div>

        <div className="settings-section">
          <h3>
            <KeyRound size={16} />
            <span>Parola Değiştir</span>
          </h3>
          <form className="settings-password-form" onSubmit={handlePasswordChange}>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="Mevcut parola"
              disabled={busy}
            />
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Yeni parola (en az 4 karakter)"
              disabled={busy}
            />
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Yeni parola (tekrar)"
              disabled={busy}
            />
            <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
              Parolayı Güncelle
            </button>
          </form>
        </div>

        <div className="settings-section">
          <h3>
            <Download size={16} />
            <span>Yerel Yedekleme</span>
          </h3>
          <div className="settings-row">
            <span>Tüm günlükleri düz metin (.txt) olarak dışa aktar</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleExport}>
              Dışa Aktar
            </button>
          </div>
        </div>

        <div className="settings-section">
          <h3>
            <ArrowLeftRight size={16} />
            <span>Cihazlar Arası Aktarım</span>
          </h3>
          <p className="settings-hint">
            Kasanızı şifreli tek bir dosya olarak dışa aktarıp diğer cihazınızdaki Günlük
            uygulamasında içe alabilirsiniz. Dosya yalnızca oluşturulduğu kasanın parolasıyla
            açılır; içe aktarma mevcut notlarınızı silmez, iki kasayı birleştirir.
          </p>
          <div className="settings-row">
            <span>Şifreli kasa dosyası oluştur</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleExportVault}
              disabled={busy}
            >
              Kasayı Dışa Aktar
            </button>
          </div>
          <form className="settings-password-form settings-import-form" onSubmit={handleImportVault}>
            <input
              type="password"
              value={importPassword}
              onChange={(e) => setImportPassword(e.target.value)}
              placeholder="İçe aktarılacak kasanın parolası"
              autoComplete="off"
              disabled={busy}
            />
            <div className="settings-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handlePreviewImportVault}
                disabled={busy}
              >
                Sayısal Önizle
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleImportVaultLossless}
                disabled={busy}
              >
                Kayıpsız Birleştir
              </button>
              <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
                Standart İçe Aktar
              </button>
            </div>
          </form>
        </div>

        <div className="settings-section">
          <h3>
            <Cloud size={16} />
            <span>Uçtan Uca Şifreli Eşitleme</span>
          </h3>
          <p className="settings-hint">
            Veriler cihazınızdan çıkmadan önce kasa anahtarınızla şifrelenir; sunucu düz metin
            veya ses kaydınızı göremez.
          </p>
          <form className="settings-password-form" onSubmit={handleSaveSync}>
            <select
              value={syncKind}
              onChange={(e) => setSyncKind(e.target.value as SyncProviderKind)}
              disabled={busy}
            >
              <option value="none">Kapalı (yalnızca bu cihaz)</option>
              <option value="webdav">WebDAV (Açık Protokol — Tüm Platformlar)</option>
              <option value="cloudkit">iCloud / CloudKit (iOS &amp; macOS Özel Veri)</option>
            </select>

            {syncKind === 'webdav' && (
              <>
                <input
                  type="url"
                  value={davUrl}
                  onChange={(e) => setDavUrl(e.target.value)}
                  placeholder="https://sunucu.ornek/dav"
                  disabled={busy}
                />
                <input
                  type="text"
                  value={davUser}
                  onChange={(e) => setDavUser(e.target.value)}
                  placeholder="Kullanıcı adı"
                  disabled={busy}
                />
                <input
                  type="password"
                  value={davPass}
                  onChange={(e) => setDavPass(e.target.value)}
                  placeholder={davHasPass ? 'Parola kayıtlı (değiştirmek için yazın)' : 'Parola'}
                  autoComplete="off"
                  disabled={busy}
                />
                <input
                  type="text"
                  value={davFolder}
                  onChange={(e) => setDavFolder(e.target.value)}
                  placeholder="Kasa klasörü (varsayılan: gunluk-vault)"
                  disabled={busy}
                />
              </>
            )}

            {syncKind === 'cloudkit' && (
              <p className="settings-hint">
                {syncStatus?.provisioningBlocker ??
                  'iCloud Özel Veritabanı (iCloud.com.gunluk.mobile) yalnızca Apple Developer imzalı derleme ve aktif iCloud oturumuyla çalışır. Veriler cihazdan çıkmadan önce şifrelenir.'}
              </p>
            )}

            <div className="settings-row">
              <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
                Ayarları Kaydet
              </button>
              {syncStatus?.configured && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleSyncNow}
                  disabled={busy || Boolean(syncStatus.provisioningBlocker)}
                >
                  <RefreshCw size={14} />
                  <span>Şimdi Eşitle</span>
                </button>
              )}
            </div>
          </form>

          {syncStatus && syncStatus.configured && (
            <p className="settings-hint">
              Durum: {syncStatus.status}
              {syncStatus.lastSyncAt
                ? ` • Son eşitleme: ${new Date(syncStatus.lastSyncAt).toLocaleString('tr-TR')}`
                : ''}
              {syncStatus.pendingOps > 0 ? ` • Bekleyen: ${syncStatus.pendingOps}` : ''}
            </p>
          )}

          {conflicts.length > 0 && (
            <div className="sync-conflicts-list">
              <p className="settings-hint">Çözülmemiş eşitleme çakışmaları ({conflicts.length}):</p>
              {conflicts.map((c) => (
                <div key={c.id} className="sync-conflict-card">
                  <div>
                    <strong>{c.localEntry.title}</strong> ↔ <strong>{c.remoteEntry.title}</strong>
                  </div>
                  <div className="sync-conflict-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleResolveConflict(c.id, 'keep_local')}
                      disabled={busy}
                    >
                      Yereli Tut
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleResolveConflict(c.id, 'keep_remote')}
                      disabled={busy}
                    >
                      Uzağı Tut
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleResolveConflict(c.id, 'keep_both')}
                      disabled={busy}
                    >
                      İkisini de Tut
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {status.cloudKitAvailable && (
            <form className="settings-password-form" onSubmit={handleRekeyJoinCloudKit}>
              <p className="settings-hint">
                <strong>Mevcut Kasayı Başka Bir iCloud Kasasına Bağla:</strong> Önce bu cihazdaki
                kasanın doğrulanmış şifreli geri dönüş yedeği alınır; ardından yerel notlarınız
                korunarak diğer iCloud kasasına bağlanır.
              </p>
              <input
                type="password"
                value={rekeyPassword}
                onChange={(e) => setRekeyPassword(e.target.value)}
                placeholder="Diğer iCloud kasasının parolası"
                autoComplete="off"
                disabled={busy}
              />
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={rekeyConfirmed}
                  onChange={(e) => setRekeyConfirmed(e.target.checked)}
                  disabled={busy}
                />
                <span>
                  Doğrulanmış geri dönüş yedeği alınarak mevcut kasamın iCloud kasasına bağlanmasını
                  onaylıyorum.
                </span>
              </label>
              <button
                type="submit"
                className="btn btn-secondary btn-sm"
                disabled={busy || !rekeyConfirmed || !rekeyPassword}
              >
                Yedekle ve iCloud Kasasına Bağla
              </button>
            </form>
          )}

          {hasRollback && (
            <form className="settings-password-form" onSubmit={handleRestoreRollback}>
              <p className="settings-hint">
                Bu cihazda doğrulanmış bir rekey geri dönüş yedeği mevcut.
              </p>
              <input
                type="password"
                value={rollbackPassword}
                onChange={(e) => setRollbackPassword(e.target.value)}
                placeholder="Eski kasa parolası"
                autoComplete="off"
                disabled={busy}
              />
              <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
                Geri Dönüş Yedeğini Yükle
              </button>
            </form>
          )}
        </div>

        {voiceStats && (
          <div className="settings-section">
            <h3>
              <Mic size={16} />
              <span>Sesli Not Depolama</span>
            </h3>
            <p className="settings-hint">
              {voiceStats.count} şifreli ses kaydı •{' '}
              {(voiceStats.totalBytes / (1024 * 1024)).toFixed(2)} MB /{' '}
              {Math.round(voiceStats.limitBytes / (1024 * 1024))} MB
            </p>
            {sttStatus && (
              <p className="settings-hint">
                Çevrimdışı Türkçe STT ({sttStatus.locale}):{' '}
                {sttStatus.available
                  ? `Hazır (${sttStatus.engine})`
                  : 'Cihazda kurulu değil — ses yine de şifreli kaydedilir, transkripti elle düzenleyebilirsiniz.'}
              </p>
            )}
            {sttStatus?.whisperModels && sttStatus.whisperModels.length > 0 && (
              <p className="settings-hint">
                İsteğe bağlı yerel Whisper modelleri (izinsiz indirilmez; MIT lisanslı):{' '}
                {sttStatus.whisperModels
                  .map((m) => `${m.label} [${m.installed ? 'Kurulu' : 'Kurulu değil'}]`)
                  .join(' • ')}
              </p>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
