import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  powerMonitor,
  safeStorage,
  systemPreferences,
} from 'electron';
import { BiometricBridge, JournalStorage } from './storage';
import type { VoiceSaveInfo } from './storage';
import { SyncEngine } from './syncCore';
import type { ConflictResolution, SyncReport } from './syncCore';
import {
  CLOUDKIT_PROVISIONING_MESSAGE,
  CloudKitPrivateSyncProvider,
  WebDavSyncProvider,
} from './syncProviders';
import {
  createMacCloudKitBridge,
  resolveMacAppProfile,
} from './cloudkitMacBridge';
import { joinExistingCloudKitVault, rekeyAndJoinCloudKitVault } from './cloudkitJoin';
import { inspectWhisperModels, resolveWhisperBinaryPath } from './localWhisperStt';
import { createElectronLocalSttProviders } from './sttMacBridge';
import { transcribeWithPrivacyPolicy } from './voiceCore';
import type { VoiceAttachmentMeta } from './voiceCore';

interface StoredSyncConfig {
  kind: 'none' | 'webdav' | 'cloudkit';
  baseUrl?: string;
  username?: string;
  password?: string;
  vaultFolder?: string;
}

let mainWindow: BrowserWindow | null = null;
let storage: JournalStorage;
let joinInFlight = false;
let syncInFlight: Promise<SyncReport> | null = null;

const IS_TEST_MODE = process.env.GUNLUK_TEST_MODE === '1' || app.getName() === 'Gunluk Test';
if (IS_TEST_MODE) {
  app.setName('Gunluk Test');
}

function getAppProfile() {
  return resolveMacAppProfile(app.getPath('userData'), IS_TEST_MODE);
}

function getJournalDataDir(): string {
  return getAppProfile().dataDir;
}

function getCloudKitOptions() {
  const p = getAppProfile();
  return { containerId: p.cloudKitContainerId, zoneName: p.cloudKitZoneName };
}

function canUseBiometrics(): boolean {
  if (process.platform === 'darwin') {
    try {
      return systemPreferences.canPromptTouchID() && safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }
  return false;
}

const biometricBridge: BiometricBridge = {
  isAvailable: () => canUseBiometrics(),
  protectSecret: (secretHex: string) => {
    const encrypted = safeStorage.encryptString(secretHex);
    return encrypted.toString('base64');
  },
  unprotectSecret: (protectedBase64: string) => {
    const buffer = Buffer.from(protectedBase64, 'base64');
    return safeStorage.decryptString(buffer);
  },
};

function getAuthStatus() {
  const meta = storage.getMeta();
  return {
    initialized: storage.isInitialized(),
    unlocked: storage.isUnlocked(),
    biometricAvailable: canUseBiometrics(),
    biometricEnabled: Boolean(meta?.biometricEnabled && canUseBiometrics()),
    autoLockMinutes: meta?.autoLockMinutes ?? 5,
    dataDir: getJournalDataDir(),
    platform: process.platform,
    cloudKitAvailable: createMacCloudKitBridge(getCloudKitOptions()) !== null,
  };
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    title: IS_TEST_MODE ? 'Günlük Test' : 'Günlük',
    icon: path.join(__dirname, '../build/icon.png'),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 18, y: 18 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Block any external navigation or popup windows
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl && url.startsWith(devUrl)) {
      return;
    }
    if (!url.startsWith('file://')) {
      event.preventDefault();
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('auth:status', () => getAuthStatus());

  ipcMain.handle('auth:setup', (_event, payload: { password: string; enableBiometric: boolean }) => {
    if (joinInFlight) {
      throw new Error('iCloud katılma işlemi sürerken yeni kasa oluşturulamaz.');
    }
    storage.setup(payload.password, payload.enableBiometric);
    return getAuthStatus();
  });

  ipcMain.handle(
    'auth:joinCloudKit',
    async (_event, payload: { password: string; enableBiometric: boolean }) => {
      if (joinInFlight) {
        throw new Error('Katılma işlemi zaten sürüyor.');
      }
      joinInFlight = true;
      try {
        const { syncReport } = await joinExistingCloudKitVault({
          password: payload.password,
          enableBiometric: payload.enableBiometric,
          bridge: createMacCloudKitBridge(getCloudKitOptions()),
          storage,
          newId: () => crypto.randomUUID(),
          biometricAvailable: canUseBiometrics(),
        });
        return { status: getAuthStatus(), syncReport };
      } finally {
        joinInFlight = false;
      }
    },
  );

  ipcMain.handle('auth:unlockPassword', (_event, password: string) => {
    const ok = storage.unlockWithPassword(password);
    return { ok, status: getAuthStatus() };
  });

  ipcMain.handle('auth:unlockBiometric', async () => {
    if (!canUseBiometrics()) {
      return { ok: false, error: 'Bu cihazda Touch ID kullanılamıyor.', status: getAuthStatus() };
    }
    try {
      await systemPreferences.promptTouchID('Günlüğünüzün kilidini açmak için doğrulayın');
      const ok = storage.unlockWithBiometric();
      return {
        ok,
        error: ok ? undefined : 'Biyometrik kasa anahtarı çözülemedi. Parolanızı girin.',
        status: getAuthStatus(),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Touch ID doğrulaması iptal edildi.';
      return { ok: false, error: message, status: getAuthStatus() };
    }
  });

  ipcMain.handle('auth:lock', () => {
    storage.lock();
    return getAuthStatus();
  });

  ipcMain.handle(
    'auth:changePassword',
    (_event, payload: { currentPassword: string; newPassword: string }) => {
      storage.changePassword(payload.currentPassword, payload.newPassword);
      return getAuthStatus();
    },
  );

  ipcMain.handle('auth:setBiometric', async (_event, enabled: boolean) => {
    if (enabled && canUseBiometrics()) {
      await systemPreferences.promptTouchID('Touch ID ile günlük kilidini etkinleştirin');
    }
    storage.setBiometricEnabled(enabled);
    return getAuthStatus();
  });

  ipcMain.handle('auth:setAutoLock', (_event, minutes: number) => {
    storage.setAutoLockMinutes(minutes);
    return getAuthStatus();
  });

  ipcMain.handle('journal:list', () => storage.listEntries());

  ipcMain.handle(
    'journal:create',
    (
      _event,
      payload: {
        date?: string;
        title: string;
        body: string;
        voiceNote?: VoiceAttachmentMeta | null;
      },
    ) => {
      return storage.createEntry(payload);
    },
  );

  ipcMain.handle(
    'journal:update',
    (
      _event,
      payload: {
        id: string;
        title: string;
        body: string;
        voiceNote?: VoiceAttachmentMeta | null;
      },
    ) => {
      return storage.updateEntry(payload);
    },
  );

  ipcMain.handle('journal:delete', (_event, id: string) => {
    storage.deleteEntry(id);
    return { ok: true };
  });

  ipcMain.handle('journal:exportTxt', async () => {
    const content = storage.exportPlainText();
    const result = await dialog.showSaveDialog(mainWindow ?? undefined!, {
      title: 'Günlüğü Düz Metin Olarak Dışa Aktar',
      defaultPath: `gunluk-yedek-${new Date().toISOString().slice(0, 10)}.txt`,
      filters: [{ name: 'Düz Metin', extensions: ['txt'] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }
    fs.writeFileSync(result.filePath, content, { encoding: 'utf8', mode: 0o600 });
    return { canceled: false, filePath: result.filePath };
  });

  ipcMain.handle('journal:exportVault', async () => {
    const content = storage.exportBundle();
    const result = await dialog.showSaveDialog(mainWindow ?? undefined!, {
      title: 'Şifreli Kasayı Dışa Aktar',
      defaultPath: `gunluk-kasa-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'Günlük Kasası', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }
    fs.writeFileSync(result.filePath, content, { encoding: 'utf8', mode: 0o600 });
    return { canceled: false, filePath: result.filePath };
  });

  ipcMain.handle('journal:importVault', async (_event, password: string) => {
    if (!storage.isUnlocked()) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
    }
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: 'Şifreli Kasa Dosyasını Seç',
      properties: ['openFile'],
      filters: [{ name: 'Günlük Kasası', extensions: ['json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const raw = fs.readFileSync(result.filePaths[0], 'utf8');
    return { canceled: false, ...storage.importBundle(raw, password) };
  });

  ipcMain.handle('journal:previewImportVault', async (_event, password: string) => {
    if (!storage.isUnlocked()) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
    }
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: 'Önizlenecek Şifreli Kasa Dosyasını Seç',
      properties: ['openFile'],
      filters: [{ name: 'Günlük Kasası', extensions: ['json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const raw = fs.readFileSync(result.filePaths[0], 'utf8');
    return { canceled: false, preview: storage.previewBundleImport(raw, password) };
  });

  ipcMain.handle('journal:importVaultLossless', async (_event, password: string) => {
    if (!storage.isUnlocked()) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
    }
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: 'Kayıpsız Birleştirilecek Kasa Dosyasını Seç',
      properties: ['openFile'],
      filters: [{ name: 'Günlük Kasası', extensions: ['json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const raw = fs.readFileSync(result.filePaths[0], 'utf8');
    return { canceled: false, ...storage.importBundleLossless(raw, password) };
  });

  // --- Şifreli ses ---
  ipcMain.handle(
    'voice:saveAudio',
    (_event, payload: { audioBase64: string; info: VoiceSaveInfo }) => {
      const bytes = Buffer.from(payload.audioBase64, 'base64');
      return storage.saveVoiceAudio(bytes, payload.info);
    },
  );

  ipcMain.handle('voice:loadAudio', (_event, id: string) => {
    const { bytes, mimeType } = storage.loadVoiceAudio(id);
    return { audioBase64: Buffer.from(bytes).toString('base64'), mimeType };
  });

  ipcMain.handle('voice:deleteAudio', (_event, id: string) => {
    storage.deleteVoiceAudio(id);
    return { ok: true };
  });

  ipcMain.handle('voice:getStats', () => storage.getVoiceStorageStats());

  const getModelsDir = () => path.join(getJournalDataDir(), 'stt-models');

  ipcMain.handle('voice:getSttStatus', async () => {
    const modelsDir = getModelsDir();
    const providers = createElectronLocalSttProviders({ modelsDir });
    const locale = 'tr-TR';
    let activeEngine = 'none';
    for (const p of providers) {
      if (await p.isAvailable(locale)) {
        activeEngine = p.id;
        break;
      }
    }
    const whisperModels = inspectWhisperModels(modelsDir, false).map((m) => ({
      id: m.spec.id,
      label: m.spec.label,
      sizeBytes: m.spec.sizeBytes,
      license: m.spec.license,
      sourceUrl: m.spec.sourceUrl,
      sha256: m.spec.sha256,
      installed: m.installed,
      verified: m.verified,
    }));
    return {
      available: activeEngine !== 'none',
      engine: activeEngine,
      locale,
      modelsDir,
      whisperBinaryFound: resolveWhisperBinaryPath() !== null,
      whisperModels,
    };
  });

  ipcMain.handle(
    'voice:transcribeLocal',
    async (_event, payload: { audioBase64: string; mimeType: string; locale?: string }) => {
      if (!storage.isUnlocked()) {
        throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
      }
      const bytes = Buffer.from(payload.audioBase64, 'base64');
      const providers = createElectronLocalSttProviders({ modelsDir: getModelsDir() });
      return transcribeWithPrivacyPolicy(providers, bytes, payload.mimeType, {
        locale: payload.locale ?? 'tr-TR',
        isOnline: false,
        allowCloudFallback: false,
      });
    },
  );

  // --- Uçtan uca şifreli eşitleme ---
  const buildSyncStatus = () => {
    const cfg = storage.loadSyncConfig<StoredSyncConfig>() ?? { kind: 'none' as const };
    const sync = storage.getSyncState();
    const conflicts = storage.listConflicts();
    const macCloudKitReady =
      cfg.kind === 'cloudkit' ? createMacCloudKitBridge(getCloudKitOptions()) !== null : true;
    return {
      configured: cfg.kind !== 'none',
      kind: cfg.kind,
      status: cfg.kind === 'cloudkit' && !macCloudKitReady ? ('blocked' as const) : sync.status,
      lastSyncAt: sync.lastSyncAt,
      pendingOps: sync.outbox.length,
      conflictCount: conflicts.length,
      lastError: sync.lastError,
      provisioningBlocker:
        cfg.kind === 'cloudkit' && !macCloudKitReady ? CLOUDKIT_PROVISIONING_MESSAGE : undefined,
    };
  };

  ipcMain.handle('sync:getStatus', () => buildSyncStatus());

  ipcMain.handle('sync:getConfig', () => {
    const cfg = storage.loadSyncConfig<StoredSyncConfig>() ?? { kind: 'none' as const };
    return {
      kind: cfg.kind,
      baseUrl: cfg.baseUrl,
      username: cfg.username,
      vaultFolder: cfg.vaultFolder,
      hasPassword: Boolean(cfg.password),
    };
  });

  ipcMain.handle('sync:saveConfig', (_event, input: StoredSyncConfig) => {
    if (input.kind === 'none') {
      storage.clearSyncConfig();
      return buildSyncStatus();
    }
    const existing = storage.loadSyncConfig<StoredSyncConfig>();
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
      // URL geçerliliğini (https) hemen doğrula
      new WebDavSyncProvider(
        {
          baseUrl: next.baseUrl,
          username: next.username,
          password: next.password,
          vaultFolder: next.vaultFolder,
        },
        fetch as never,
        (s) => Buffer.from(s, 'utf8').toString('base64'),
      );
    }
    storage.saveSyncConfig(next);
    return buildSyncStatus();
  });

  ipcMain.handle('sync:syncNow', async () => {
    if (!storage.isUnlocked()) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
    }
    if (syncInFlight) {
      return syncInFlight;
    }
    const cfg = storage.loadSyncConfig<StoredSyncConfig>();
    if (!cfg || cfg.kind === 'none') {
      throw new Error('Eşitleme yapılandırılmamış.');
    }
    const provider =
      cfg.kind === 'cloudkit'
        ? new CloudKitPrivateSyncProvider(createMacCloudKitBridge(getCloudKitOptions()))
        : new WebDavSyncProvider(
            {
              baseUrl: cfg.baseUrl ?? '',
              username: cfg.username ?? '',
              password: cfg.password ?? '',
              vaultFolder: cfg.vaultFolder,
            },
            fetch as never,
            (s) => Buffer.from(s, 'utf8').toString('base64'),
          );
    const engine = new SyncEngine({
      provider,
      adapter: storage.createSyncAdapter(),
      crypto: storage.createSyncCrypto(),
      deviceId: storage.getDeviceId(),
      newId: () => crypto.randomUUID(),
    });
    const run = engine.syncOnce().finally(() => {
      if (syncInFlight === run) {
        syncInFlight = null;
      }
    });
    syncInFlight = run;
    return run;
  });

  ipcMain.handle('sync:listConflicts', () => storage.listConflicts());

  ipcMain.handle(
    'sync:resolveConflict',
    (_event, payload: { conflictId: string; resolution: ConflictResolution }) => {
      storage.resolveConflict(payload.conflictId, payload.resolution);
      return { ok: true };
    },
  );

  ipcMain.handle(
    'sync:rekeyAndJoinCloudKit',
    async (_event, payload: { remotePassword: string; confirmedExplicitly: boolean }) => {
      if (joinInFlight) {
        throw new Error('Katılma işlemi zaten sürüyor.');
      }
      joinInFlight = true;
      try {
        return await rekeyAndJoinCloudKitVault({
          remotePassword: payload.remotePassword,
          confirmedExplicitly: payload.confirmedExplicitly,
          bridge: createMacCloudKitBridge(getCloudKitOptions()),
          storage,
          newId: () => crypto.randomUUID(),
        });
      } finally {
        joinInFlight = false;
      }
    },
  );

  ipcMain.handle('sync:hasRollbackSnapshot', () => storage.hasRollbackSnapshot());

  ipcMain.handle('sync:restoreRollbackSnapshot', (_event, oldPassword: string) => {
    const ok = storage.restoreFromRollbackSnapshot(oldPassword);
    return { ok };
  });
}

app.whenReady().then(() => {
  const dataDir = getJournalDataDir();
  storage = new JournalStorage(dataDir, biometricBridge);

  registerIpcHandlers();
  createWindow();

  const lockAndNotify = () => {
    if (storage.isUnlocked()) {
      storage.lock();
      mainWindow?.webContents.send('auth:locked');
    }
  };

  powerMonitor.on('suspend', lockAndNotify);
  powerMonitor.on('lock-screen', lockAndNotify);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  storage?.lock();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
