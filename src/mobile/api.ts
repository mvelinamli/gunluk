// Electron'daki preload + ana süreç ikilisinin mobil karşılığı: arayüzün kullandığı
// window.journalApi sözleşmesini Capacitor üzerinde uygular.
import { App as CapacitorApp } from '@capacitor/app';
import { joinExistingCloudKitVault, rekeyAndJoinCloudKitVault } from '../../electron/cloudkitJoin';
import { SyncEngine } from '../../electron/syncCore';
import type { SyncReport } from '../../electron/syncCore';
import {
  CLOUDKIT_PROVISIONING_MESSAGE,
  CloudKitPrivateSyncProvider,
  WebDavSyncProvider,
} from '../../electron/syncProviders';
import { transcribeWithPrivacyPolicy } from '../../electron/voiceCore';
import { createCapacitorCloudKitBridge } from './cloudkitBridge';
import { createCapacitorOnDeviceSttProvider } from './sttBridge';
import type {
  AuthStatus,
  JournalApi,
  SyncConfigInput,
  SyncStatusInfo,
} from '../types/journal';
import {
  deviceBiometricStore,
  deviceFileStore,
  getBiometricInfo,
  isNative,
  pickTextFile,
  platformName,
  shareTextFile,
} from './platform';
import { MobileJournalStorage } from './storage';

interface StoredSyncConfig {
  kind: 'none' | 'webdav' | 'cloudkit';
  baseUrl?: string;
  username?: string;
  password?: string;
  vaultFolder?: string;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** Android geri tuşu için arayüze gönderilen, iptal edilebilir olay. */
export const BACK_EVENT = 'gunluk:back';

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

export function createMobileJournalApi(): JournalApi {
  const storage = new MobileJournalStorage(deviceFileStore, deviceBiometricStore);
  const lockListeners = new Set<() => void>();
  let joinInFlight = false;
  let syncInFlight: Promise<SyncReport> | null = null;
  // Dosya seçici, paylaşım sayfası ve biyometri penceresi uygulamayı kısa süreliğine
  // arka plana alır; bu sırada kasanın kilitlenmemesi gerekir.
  let systemSheetOpen = 0;

  const withSystemSheet = async <T>(task: () => Promise<T>): Promise<T> => {
    systemSheetOpen += 1;
    try {
      return await task();
    } finally {
      // Sayfa kapanırken gelen gecikmeli 'pause' olaylarını da kapsa
      setTimeout(() => {
        systemSheetOpen -= 1;
      }, 800);
    }
  };

  const getStatus = async (): Promise<AuthStatus> => {
    const [meta, initialized, biometric] = await Promise.all([
      storage.getMeta(),
      storage.isInitialized(),
      getBiometricInfo(),
    ]);
    return {
      initialized,
      unlocked: storage.isUnlocked(),
      biometricAvailable: biometric.available,
      biometricEnabled: Boolean(meta?.biometricEnabled && biometric.available),
      autoLockMinutes: meta?.autoLockMinutes ?? 5,
      dataDir: isNative
        ? 'Uygulamanın bu cihazdaki özel depolama alanı'
        : 'Tarayıcının bu siteye ayırdığı yerel depolama',
      platform: platformName,
      biometricLabel: biometric.label,
      cloudKitAvailable: createCapacitorCloudKitBridge() !== null,
    };
  };

  if (isNative) {
    // Uygulama arka plana alındığında kasayı hemen kilitle (masaüstündeki ekran kilidi davranışı)
    void CapacitorApp.addListener('pause', () => {
      if (systemSheetOpen === 0 && storage.isUnlocked()) {
        storage.lock();
        lockListeners.forEach((listener) => listener());
      }
    });

    void CapacitorApp.addListener('backButton', () => {
      const handled = !window.dispatchEvent(new CustomEvent(BACK_EVENT, { cancelable: true }));
      if (!handled) {
        void CapacitorApp.minimizeApp();
      }
    });
  }

  return {
    auth: {
      status: getStatus,
      setup: async (password, enableBiometric) => {
        if (joinInFlight) {
          throw new Error('iCloud katılma işlemi sürerken yeni kasa oluşturulamaz.');
        }
        await withSystemSheet(() => storage.setup(password, enableBiometric));
        return getStatus();
      },
      joinCloudKit: async (password, enableBiometric) => {
        if (joinInFlight) {
          throw new Error('Katılma işlemi zaten sürüyor.');
        }
        joinInFlight = true;
        try {
          const { available } = await getBiometricInfo();
          const { syncReport } = await withSystemSheet(() =>
            joinExistingCloudKitVault({
              password,
              enableBiometric,
              bridge: createCapacitorCloudKitBridge(),
              storage,
              newId: () => crypto.randomUUID(),
              biometricAvailable: available,
            }),
          );
          return { status: await getStatus(), syncReport };
        } finally {
          joinInFlight = false;
        }
      },
      unlockPassword: async (password) => {
        const ok = await storage.unlockWithPassword(password);
        return { ok, status: await getStatus() };
      },
      unlockBiometric: async () => {
        const { available, label } = await getBiometricInfo();
        if (!available) {
          return {
            ok: false,
            error: 'Bu cihazda biyometrik doğrulama kullanılamıyor.',
            status: await getStatus(),
          };
        }
        try {
          const ok = await withSystemSheet(() =>
            storage.unlockWithBiometric('Günlüğünüzün kilidini açmak için doğrulayın'),
          );
          return {
            ok,
            error: ok ? undefined : 'Biyometrik kasa anahtarı çözülemedi. Parolanızı girin.',
            status: await getStatus(),
          };
        } catch {
          return {
            ok: false,
            error: `${label} doğrulaması tamamlanamadı. Parolanızı girebilirsiniz.`,
            status: await getStatus(),
          };
        }
      },
      lock: async () => {
        storage.lock();
        return getStatus();
      },
      changePassword: async (currentPassword, newPassword) => {
        await storage.changePassword(currentPassword, newPassword);
        return getStatus();
      },
      setBiometric: async (enabled) => {
        try {
          await withSystemSheet(() => storage.setBiometricEnabled(enabled));
        } catch (err) {
          if (err instanceof Error && /kasa|cihazda/i.test(err.message)) {
            throw err;
          }
          throw new Error('Biyometrik doğrulama tamamlanamadı; ayar değiştirilmedi.');
        }
        return getStatus();
      },
      setAutoLock: async (minutes) => {
        await storage.setAutoLockMinutes(minutes);
        return getStatus();
      },
      onLocked: (callback) => {
        lockListeners.add(callback);
        return () => {
          lockListeners.delete(callback);
        };
      },
    },
    journal: {
      list: () => storage.listEntries(),
      create: (payload) => storage.createEntry(payload),
      update: (payload) => storage.updateEntry(payload),
      delete: async (id) => {
        await storage.deleteEntry(id);
        return { ok: true };
      },
      exportTxt: async () => {
        const content = await storage.exportPlainText();
        const fileName = `gunluk-yedek-${todayStamp()}.txt`;
        const { canceled } = await withSystemSheet(() =>
          shareTextFile(fileName, content, 'text/plain'),
        );
        return canceled ? { canceled } : { canceled, filePath: fileName };
      },
      exportVault: async () => {
        const content = await storage.exportBundle();
        const fileName = `gunluk-kasa-${todayStamp()}.json`;
        const { canceled } = await withSystemSheet(() =>
          shareTextFile(fileName, content, 'application/json'),
        );
        return canceled ? { canceled } : { canceled, filePath: fileName };
      },
      // Not: async değil; dosya seçici kullanıcı dokunuşuyla eşzamanlı açılmalı.
      importVault: (password) => {
        if (!storage.isUnlocked()) {
          return Promise.reject(new Error('Kasa kilitli. Devam etmek için kilidi açın.'));
        }
        return withSystemSheet(async () => {
          const raw = await pickTextFile();
          if (raw === null) {
            return { canceled: true };
          }
          return { canceled: false, ...(await storage.importBundle(raw, password)) };
        });
      },
      previewImportVault: (password) => {
        if (!storage.isUnlocked()) {
          return Promise.reject(new Error('Kasa kilitli. Devam etmek için kilidi açın.'));
        }
        return withSystemSheet(async () => {
          const raw = await pickTextFile();
          if (raw === null) {
            return { canceled: true };
          }
          return { canceled: false, preview: await storage.previewBundleImport(raw, password) };
        });
      },
      importVaultLossless: (password) => {
        if (!storage.isUnlocked()) {
          return Promise.reject(new Error('Kasa kilitli. Devam etmek için kilidi açın.'));
        }
        return withSystemSheet(async () => {
          const raw = await pickTextFile();
          if (raw === null) {
            return { canceled: true };
          }
          return { canceled: false, ...(await storage.importBundleLossless(raw, password)) };
        });
      },
    },
    voice: {
      saveAudio: (audioBase64, info) => storage.saveVoiceAudio(base64ToBytes(audioBase64), info),
      loadAudio: async (id) => {
        const { bytes, mimeType } = await storage.loadVoiceAudio(id);
        return { audioBase64: bytesToBase64(bytes), mimeType };
      },
      deleteAudio: async (id) => {
        await storage.deleteVoiceAudio(id);
        return { ok: true };
      },
      getStats: () => storage.getVoiceStorageStats(),
      getSttStatus: async () => {
        const provider = createCapacitorOnDeviceSttProvider();
        const locale = 'tr-TR';
        const available = await provider.isAvailable(locale);
        return {
          available,
          engine: available ? provider.id : 'none',
          locale,
        };
      },
      transcribeLocal: async (audioBase64, mimeType, locale = 'tr-TR') => {
        if (!storage.isUnlocked()) {
          throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
        }
        const provider = createCapacitorOnDeviceSttProvider();
        return transcribeWithPrivacyPolicy([provider], base64ToBytes(audioBase64), mimeType, {
          locale,
          isOnline: false,
          allowCloudFallback: false,
        });
      },
    },
    sync: {
      getStatus: async (): Promise<SyncStatusInfo> => {
        const cfg = (await storage.loadSyncConfig<StoredSyncConfig>()) ?? { kind: 'none' as const };
        const [sync, conflicts] = await Promise.all([
          storage.getSyncState(),
          storage.listConflicts(),
        ]);
        const iosCloudKitReady =
          cfg.kind === 'cloudkit' ? createCapacitorCloudKitBridge() !== null : true;
        return {
          configured: cfg.kind !== 'none',
          kind: cfg.kind,
          status: cfg.kind === 'cloudkit' && !iosCloudKitReady ? 'blocked' : sync.status,
          lastSyncAt: sync.lastSyncAt,
          pendingOps: sync.outbox.length,
          conflictCount: conflicts.length,
          lastError: sync.lastError,
          provisioningBlocker:
            cfg.kind === 'cloudkit' && !iosCloudKitReady
              ? CLOUDKIT_PROVISIONING_MESSAGE
              : undefined,
        };
      },
      getConfig: async () => {
        const cfg = (await storage.loadSyncConfig<StoredSyncConfig>()) ?? { kind: 'none' as const };
        return {
          kind: cfg.kind,
          baseUrl: cfg.baseUrl,
          username: cfg.username,
          vaultFolder: cfg.vaultFolder,
          hasPassword: Boolean(cfg.password),
        };
      },
      saveConfig: async (input: SyncConfigInput) => {
        if (input.kind === 'none') {
          await storage.clearSyncConfig();
        } else {
          const existing = await storage.loadSyncConfig<StoredSyncConfig>();
          const next: StoredSyncConfig = {
            kind: input.kind,
            baseUrl: input.baseUrl?.trim(),
            username: input.username?.trim(),
            password: input.password ? input.password : existing?.password,
            vaultFolder: input.vaultFolder?.trim() || 'gunluk-vault',
          };
          if (next.kind === 'webdav') {
            if (!next.baseUrl || !next.username || !next.password) {
              throw new Error('WebDAV için sunucu adresi, kullanıcı adı ve parola gereklidir.');
            }
            new WebDavSyncProvider(
              {
                baseUrl: next.baseUrl,
                username: next.username,
                password: next.password,
                vaultFolder: next.vaultFolder,
              },
              fetch as never,
            );
          }
          await storage.saveSyncConfig(next);
        }
        const cfg = (await storage.loadSyncConfig<StoredSyncConfig>()) ?? { kind: 'none' as const };
        const [sync, conflicts] = await Promise.all([
          storage.getSyncState(),
          storage.listConflicts(),
        ]);
        const iosCloudKitReady =
          cfg.kind === 'cloudkit' ? createCapacitorCloudKitBridge() !== null : true;
        return {
          configured: cfg.kind !== 'none',
          kind: cfg.kind,
          status: cfg.kind === 'cloudkit' && !iosCloudKitReady ? 'blocked' : sync.status,
          lastSyncAt: sync.lastSyncAt,
          pendingOps: sync.outbox.length,
          conflictCount: conflicts.length,
          lastError: sync.lastError,
          provisioningBlocker:
            cfg.kind === 'cloudkit' && !iosCloudKitReady
              ? CLOUDKIT_PROVISIONING_MESSAGE
              : undefined,
        };
      },
      syncNow: async () => {
        if (!storage.isUnlocked()) {
          throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
        }
        if (syncInFlight) {
          return syncInFlight;
        }
        const cfg = await storage.loadSyncConfig<StoredSyncConfig>();
        if (!cfg || cfg.kind === 'none') {
          throw new Error('Eşitleme yapılandırılmamış.');
        }
        const provider =
          cfg.kind === 'cloudkit'
            ? new CloudKitPrivateSyncProvider(createCapacitorCloudKitBridge())
            : new WebDavSyncProvider(
                {
                  baseUrl: cfg.baseUrl ?? '',
                  username: cfg.username ?? '',
                  password: cfg.password ?? '',
                  vaultFolder: cfg.vaultFolder,
                },
                fetch as never,
              );
        const engine = new SyncEngine({
          provider,
          adapter: storage.createSyncAdapter(),
          crypto: storage.createSyncCrypto(),
          deviceId: await storage.getDeviceId(),
          newId: () => crypto.randomUUID(),
        });
        const run = engine.syncOnce().finally(() => {
          if (syncInFlight === run) {
            syncInFlight = null;
          }
        });
        syncInFlight = run;
        return run;
      },
      listConflicts: () => storage.listConflicts(),
      resolveConflict: async (conflictId, resolution) => {
        await storage.resolveConflict(conflictId, resolution);
        return { ok: true };
      },
      rekeyAndJoinCloudKit: async (remotePassword, confirmedExplicitly) => {
        if (joinInFlight) {
          throw new Error('Katılma işlemi zaten sürüyor.');
        }
        joinInFlight = true;
        try {
          return await withSystemSheet(() =>
            rekeyAndJoinCloudKitVault({
              remotePassword,
              confirmedExplicitly,
              bridge: createCapacitorCloudKitBridge(),
              storage,
              newId: () => crypto.randomUUID(),
            }),
          );
        } finally {
          joinInFlight = false;
        }
      },
      hasRollbackSnapshot: () => storage.hasRollbackSnapshot(),
      restoreRollbackSnapshot: async (oldPassword) => {
        const ok = await storage.restoreFromRollbackSnapshot(oldPassword);
        return { ok };
      },
    },
  };
}
