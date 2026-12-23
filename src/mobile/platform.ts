// Capacitor eklentilerine dayanan cihaz bağdaştırıcıları: uygulamaya özel dosya
// alanı, biyometrik korumalı anahtar saklama, paylaşım sayfası ve dosya seçici.
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  AccessControl,
  BiometryType,
  NativeBiometric,
} from '@capgo/capacitor-native-biometric';
import type { BiometricStore, FileStore } from './storage';

const DATA_FOLDER = 'journal-data';
const BIOMETRIC_KEY = 'gunluk.vault.dataKey';

export const isNative = Capacitor.isNativePlatform();
export const platformName = Capacitor.getPlatform(); // 'ios' | 'android' | 'web'

async function readOrNull(path: string): Promise<string | null> {
  try {
    const result = await Filesystem.readFile({
      path,
      directory: Directory.Library,
      encoding: Encoding.UTF8,
    });
    return typeof result.data === 'string' ? result.data : await result.data.text();
  } catch {
    return null;
  }
}

export const deviceFileStore: FileStore = {
  async read(name) {
    const path = `${DATA_FOLDER}/${name}`;
    // Yazma sırasında uygulama kapanmışsa asıl dosya eksik, geçici dosya tam olabilir.
    return (await readOrNull(path)) ?? (await readOrNull(`${path}.tmp`));
  },
  async remove(name) {
    const path = `${DATA_FOLDER}/${name}`;
    for (const target of [path, `${path}.tmp`]) {
      await Filesystem.deleteFile({ path: target, directory: Directory.Library }).catch(
        () => undefined,
      );
    }
  },
  async write(name, content) {
    const path = `${DATA_FOLDER}/${name}`;
    const tempPath = `${path}.tmp`;
    await Filesystem.writeFile({
      path: tempPath,
      directory: Directory.Library,
      encoding: Encoding.UTF8,
      data: content,
      recursive: true,
    });
    await Filesystem.deleteFile({ path, directory: Directory.Library }).catch(() => undefined);
    await Filesystem.rename({
      from: tempPath,
      to: path,
      directory: Directory.Library,
      toDirectory: Directory.Library,
    });
  },
};

export async function getBiometricInfo(): Promise<{ available: boolean; label: string }> {
  if (!isNative) {
    return { available: false, label: 'Biyometrik doğrulama' };
  }
  try {
    const result = await NativeBiometric.isAvailable({ useFallback: false });
    let label = 'Biyometrik doğrulama';
    switch (result.biometryType) {
      case BiometryType.TOUCH_ID:
        label = 'Touch ID';
        break;
      case BiometryType.FACE_ID:
        label = 'Face ID';
        break;
      case BiometryType.FINGERPRINT:
        label = 'Parmak izi';
        break;
      case BiometryType.FACE_AUTHENTICATION:
        label = 'Yüz tanıma';
        break;
    }
    return { available: result.isAvailable, label };
  } catch {
    return { available: false, label: 'Biyometrik doğrulama' };
  }
}

export const deviceBiometricStore: BiometricStore = {
  isAvailable: async () => (await getBiometricInfo()).available,
  async save(secretHex) {
    await NativeBiometric.deleteData({ key: BIOMETRIC_KEY }).catch(() => undefined);
    // Anahtar Keychain/Keystore'da tutulur; biyometri kayıtları değişirse geçersizleşir.
    await NativeBiometric.setData({
      key: BIOMETRIC_KEY,
      value: secretHex,
      accessControl: AccessControl.BIOMETRY_CURRENT_SET,
      title: 'Günlük',
      negativeButtonText: 'Vazgeç',
    });
  },
  async load(reason) {
    const result = await NativeBiometric.getSecureData({
      key: BIOMETRIC_KEY,
      reason,
      title: 'Günlük',
      subtitle: reason,
      negativeButtonText: 'Parola kullan',
    });
    return result.value;
  },
  async clear() {
    await NativeBiometric.deleteData({ key: BIOMETRIC_KEY });
  },
};

function downloadInBrowser(fileName: string, content: string, mimeType: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * İçeriği sistem paylaşım sayfasıyla (Dosyalar'a kaydet, AirDrop vb.) dışarı verir.
 * Geçici dosya, içerik düz metin olabileceği için paylaşım biter bitmez silinir.
 */
export async function shareTextFile(
  fileName: string,
  content: string,
  mimeType: string,
): Promise<{ canceled: boolean }> {
  if (!isNative) {
    downloadInBrowser(fileName, content, mimeType);
    return { canceled: false };
  }

  const path = `export/${fileName}`;
  const written = await Filesystem.writeFile({
    path,
    directory: Directory.Cache,
    encoding: Encoding.UTF8,
    data: content,
    recursive: true,
  });
  try {
    await Share.share({ title: fileName, files: [written.uri], dialogTitle: 'Günlük' });
    return { canceled: false };
  } catch (err) {
    const message = err instanceof Error ? err.message.toLowerCase() : '';
    if (message.includes('cancel')) {
      return { canceled: true };
    }
    throw err;
  } finally {
    await Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => undefined);
  }
}

/**
 * Sistem dosya seçicisini açar. Kullanıcı dokunuşuyla aynı çağrı zincirinde,
 * herhangi bir await'ten önce çağrılmalıdır; aksi halde seçici açılmaz.
 */
export function pickTextFile(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    document.body.appendChild(input);

    const finish = (action: () => void) => {
      input.remove();
      action();
    };

    input.addEventListener('cancel', () => finish(() => resolve(null)));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) {
        finish(() => resolve(null));
        return;
      }
      if (file.size > 64 * 1024 * 1024) {
        finish(() => reject(new Error('Seçilen dosya bir kasa dosyası olamayacak kadar büyük.')));
        return;
      }
      file.text().then(
        (text) => finish(() => resolve(text)),
        () => finish(() => reject(new Error('Seçilen dosya okunamadı.'))),
      );
    });

    input.click();
  });
}
