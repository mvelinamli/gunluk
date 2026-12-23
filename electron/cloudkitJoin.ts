// Yeni (boş) bir cihazın mevcut iCloud/CloudKit şifreli kasasına katılması için
// masaüstü ve mobil tarafından paylaşılan fail-closed orkestrasyon mantığı.
import { SyncBlockedError, SyncEngine } from './syncCore';
import type { SyncCrypto, SyncReport, SyncVaultAdapter, VaultSyncHeader } from './syncCore';
import { CLOUDKIT_PROVISIONING_MESSAGE, CloudKitPrivateSyncProvider } from './syncProviders';
import type { CloudKitNativeBridge } from './syncProviders';

export interface CloudKitJoinStorage {
  isInitialized: () => boolean | Promise<boolean>;
  isUnlocked?: () => boolean;
  joinFromSyncHeader: (password: string, header: VaultSyncHeader) => Promise<void>;
  rekeyToSyncHeader?: (
    remotePassword: string,
    header: VaultSyncHeader,
  ) => Promise<{ sha256: string; entryCount: number; voiceCount: number }>;
  setBiometricEnabled: (enabled: boolean) => boolean | Promise<boolean>;
  saveSyncConfig: (config: { kind: 'cloudkit' }) => void | Promise<void>;
  createSyncAdapter: () => SyncVaultAdapter;
  createSyncCrypto: () => SyncCrypto;
  getDeviceId: () => string | Promise<string>;
}

export interface JoinCloudKitDeps {
  password: string;
  enableBiometric: boolean;
  bridge: CloudKitNativeBridge | null;
  storage: CloudKitJoinStorage;
  newId: () => string;
  biometricAvailable: boolean;
}

export const ALREADY_INITIALIZED_JOIN_ERROR =
  'Bu cihazda zaten bir günlük kasası var. Mevcut iCloud kasasına yalnızca boş cihazdan katılabilirsiniz.';

export const NO_REMOTE_VAULT_ERROR =
  "iCloud'da kayıtlı bir Günlük kasası bulunamadı. Önce diğer cihazınızdan iCloud eşitlemeyi başlatın.";

export async function joinExistingCloudKitVault(
  deps: JoinCloudKitDeps,
): Promise<{ syncReport: SyncReport }> {
  if (!deps.password) {
    throw new Error('Lütfen mevcut kasanızın parolasını girin.');
  }
  if (await deps.storage.isInitialized()) {
    throw new Error(ALREADY_INITIALIZED_JOIN_ERROR);
  }
  if (!deps.bridge) {
    throw new SyncBlockedError(CLOUDKIT_PROVISIONING_MESSAGE);
  }

  const provider = new CloudKitPrivateSyncProvider(deps.bridge);
  // Başlığı okumadan önce yerel diske hiçbir şey yazılmaz (fail-closed).
  const header = await provider.getVaultHeader();
  if (!header) {
    throw new Error(NO_REMOTE_VAULT_ERROR);
  }

  // Ağ beklemesi sırasında başka bir kurulum tamamlandıysa mevcut kasayı ezme.
  if (await deps.storage.isInitialized()) {
    throw new Error(ALREADY_INITIALIZED_JOIN_ERROR);
  }

  // Parola + sarılı anahtar + parmak izi doğrulanmadan kasa oluşturulmaz.
  await deps.storage.joinFromSyncHeader(deps.password, header);

  if (deps.enableBiometric && deps.biometricAvailable) {
    try {
      await deps.storage.setBiometricEnabled(true);
    } catch {
      // Biyometri izni iptal edilirse katılma yine de parolayla tamamlanır.
    }
  }

  await deps.storage.saveSyncConfig({ kind: 'cloudkit' });

  const engine = new SyncEngine({
    provider,
    adapter: deps.storage.createSyncAdapter(),
    crypto: deps.storage.createSyncCrypto(),
    deviceId: await deps.storage.getDeviceId(),
    newId: deps.newId,
  });
  const syncReport = await engine.syncOnce();
  return { syncReport };
}

export const EXPLICIT_REKEY_CONFIRM_ERROR =
  'Mevcut kasayı başka bir iCloud kasasına bağlamak için açık kullanıcı onayı gereklidir.';

export interface RekeyJoinCloudKitDeps {
  remotePassword: string;
  confirmedExplicitly: boolean;
  bridge: CloudKitNativeBridge | null;
  storage: CloudKitJoinStorage;
  newId: () => string;
}

/**
 * Mevcut (initialized) açık cihazı, doğrulanmış şifreli geri dönüş yedeği oluşturduktan
 * sonra başka bir mevcut iCloud kasasına kayıpsız bağlar. Tüm doğrulamalar bitmeden eski
 * kasayı değiştirmez veya silmez (fail-closed).
 */
export async function rekeyAndJoinCloudKitVault(deps: RekeyJoinCloudKitDeps): Promise<{
  snapshot: { sha256: string; entryCount: number; voiceCount: number };
  syncReport: SyncReport;
}> {
  if (!deps.confirmedExplicitly) {
    throw new Error(EXPLICIT_REKEY_CONFIRM_ERROR);
  }
  if (!deps.remotePassword) {
    throw new Error('Lütfen bağlanılacak iCloud kasasının parolasını girin.');
  }
  if (!(await deps.storage.isInitialized())) {
    throw new Error('Bu cihazda henüz bir kasa yok; ilk kurulum ekranından iCloud kasasına katılın.');
  }
  if (deps.storage.isUnlocked && !deps.storage.isUnlocked()) {
    throw new Error('Kasa kilitli. Devam etmek için önce kilidi açın.');
  }
  if (!deps.storage.rekeyToSyncHeader) {
    throw new Error('Bu depolama katmanı rekey desteklemiyor.');
  }
  if (!deps.bridge) {
    throw new SyncBlockedError(CLOUDKIT_PROVISIONING_MESSAGE);
  }

  const provider = new CloudKitPrivateSyncProvider(deps.bridge);
  // Uzak başlık okunmadan ve doğrulanmadan yerel kasaya dokunulmaz.
  const header = await provider.getVaultHeader();
  if (!header) {
    throw new Error(NO_REMOTE_VAULT_ERROR);
  }

  // Parola doğrulama + doğrulanmış geri dönüş yedeği + atomik yeniden şifreleme
  const snapshot = await deps.storage.rekeyToSyncHeader(deps.remotePassword, header);

  await deps.storage.saveSyncConfig({ kind: 'cloudkit' });

  const engine = new SyncEngine({
    provider,
    adapter: deps.storage.createSyncAdapter(),
    crypto: deps.storage.createSyncCrypto(),
    deviceId: await deps.storage.getDeviceId(),
    newId: deps.newId,
  });
  const syncReport = await engine.syncOnce();
  return { snapshot, syncReport };
}
