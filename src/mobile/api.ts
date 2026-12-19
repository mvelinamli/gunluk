// Electron'daki preload + ana süreç ikilisinin mobil karşılığı: arayüzün kullandığı
// window.journalApi sözleşmesini Capacitor üzerinde uygular.
import { App as CapacitorApp } from '@capacitor/app';
import type { AuthStatus, JournalApi } from '../types/journal';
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

/** Android geri tuşu için arayüze gönderilen, iptal edilebilir olay. */
export const BACK_EVENT = 'gunluk:back';

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

export function createMobileJournalApi(): JournalApi {
  const storage = new MobileJournalStorage(deviceFileStore, deviceBiometricStore);
  const lockListeners = new Set<() => void>();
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
        await withSystemSheet(() => storage.setup(password, enableBiometric));
        return getStatus();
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
    },
  };
}
