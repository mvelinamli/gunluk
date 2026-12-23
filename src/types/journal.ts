import type { ImportPreviewResult, SyncConflictRecord } from '../../electron/vaultCore';
import type { ConflictResolution, SyncReport, SyncStatus } from '../../electron/syncCore';
import type { TranscriptStatus, VoiceAttachmentMeta } from '../../electron/voiceCore';

export type {
  ConflictResolution,
  ImportPreviewResult,
  SyncConflictRecord,
  SyncReport,
  SyncStatus,
  TranscriptStatus,
  VoiceAttachmentMeta,
};

export interface AuthStatus {
  initialized: boolean;
  unlocked: boolean;
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  autoLockMinutes: number;
  dataDir: string;
  platform: string; // 'darwin' | 'win32' | 'linux' | 'ios' | 'android' | 'web'
  /** Biyometrik yöntemin kullanıcıya gösterilen adı (ör. Touch ID, Face ID). */
  biometricLabel?: string;
  /** iOS veya macOS üzerinde CloudKit özel veritabanı köprüsü hazırsa true. */
  cloudKitAvailable?: boolean;
}

export interface JoinCloudKitResult {
  status: AuthStatus;
  syncReport: SyncReport;
}

export interface VaultImportResult {
  canceled: boolean;
  added?: number;
  updated?: number;
  unchanged?: number;
  conflictsKeptBoth?: number;
  voiceImported?: number;
  voiceSkipped?: number;
}

export interface VaultImportPreviewResponse {
  canceled: boolean;
  preview?: ImportPreviewResult;
}

export interface RekeyJoinResult {
  snapshot: { sha256: string; entryCount: number; voiceCount: number };
  syncReport: SyncReport;
}

export interface VoiceSaveInfo {
  mimeType: string;
  durationMs: number;
  transcriptStatus?: TranscriptStatus;
  sttEngine?: string;
  sttLocale?: string;
  sttError?: string;
}

export interface VoiceStorageStats {
  totalBytes: number;
  count: number;
  limitBytes: number;
}

export interface SttWhisperModelInfo {
  id: string;
  label: string;
  sizeBytes: number;
  license: string;
  sourceUrl: string;
  sha256: string;
  installed: boolean;
  verified: boolean;
}

export interface SttStatusInfo {
  available: boolean;
  engine: string;
  locale: string;
  modelsDir?: string;
  whisperBinaryFound?: boolean;
  whisperModels?: SttWhisperModelInfo[];
}

export type SyncProviderKind = 'none' | 'webdav' | 'cloudkit';

export interface SyncConfigInput {
  kind: SyncProviderKind;
  baseUrl?: string;
  username?: string;
  password?: string;
  vaultFolder?: string;
}

export interface SyncConfigSummary {
  kind: SyncProviderKind;
  baseUrl?: string;
  username?: string;
  vaultFolder?: string;
  hasPassword: boolean;
}

export interface SyncStatusInfo {
  configured: boolean;
  kind: SyncProviderKind;
  status: SyncStatus;
  lastSyncAt: string | null;
  pendingOps: number;
  conflictCount: number;
  lastError?: string;
  provisioningBlocker?: string;
}

export interface JournalEntry {
  id: string;
  date: string; // YYYY-MM-DD
  title: string;
  body: string;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  revision?: number;
  deviceId?: string;
  voiceNote?: VoiceAttachmentMeta;
}

export interface JournalApi {
  auth: {
    status: () => Promise<AuthStatus>;
    setup: (password: string, enableBiometric: boolean) => Promise<AuthStatus>;
    joinCloudKit: (password: string, enableBiometric: boolean) => Promise<JoinCloudKitResult>;
    unlockPassword: (password: string) => Promise<{ ok: boolean; status: AuthStatus }>;
    unlockBiometric: () => Promise<{ ok: boolean; error?: string; status: AuthStatus }>;
    lock: () => Promise<AuthStatus>;
    changePassword: (currentPassword: string, newPassword: string) => Promise<AuthStatus>;
    setBiometric: (enabled: boolean) => Promise<AuthStatus>;
    setAutoLock: (minutes: number) => Promise<AuthStatus>;
    onLocked: (callback: () => void) => () => void;
  };
  journal: {
    list: () => Promise<JournalEntry[]>;
    create: (payload: {
      date?: string;
      title: string;
      body: string;
      voiceNote?: VoiceAttachmentMeta | null;
    }) => Promise<JournalEntry>;
    update: (payload: {
      id: string;
      title: string;
      body: string;
      voiceNote?: VoiceAttachmentMeta | null;
    }) => Promise<JournalEntry>;
    delete: (id: string) => Promise<{ ok: boolean }>;
    exportTxt: () => Promise<{ canceled: boolean; filePath?: string }>;
    /** Kasanın tamamını şifreli tek dosya olarak dışa aktarır (cihazlar arası taşıma). */
    exportVault: () => Promise<{ canceled: boolean; filePath?: string }>;
    /** Kullanıcıya dosya seçtirir ve o kasanın parolasıyla kayıtları bu kasaya birleştirir. */
    importVault: (password: string) => Promise<VaultImportResult>;
    /** Düz metin göstermeden yalnızca sayısal kayıpsız birleştirme önizlemesi döner. */
    previewImportVault: (password: string) => Promise<VaultImportPreviewResponse>;
    /** Eş ID + farklı içerikte her iki kopyayı da saklayarak kayıpsız birleştirir. */
    importVaultLossless: (password: string) => Promise<VaultImportResult>;
  };
  voice: {
    saveAudio: (audioBase64: string, info: VoiceSaveInfo) => Promise<VoiceAttachmentMeta>;
    loadAudio: (id: string) => Promise<{ audioBase64: string; mimeType: string }>;
    deleteAudio: (id: string) => Promise<{ ok: boolean }>;
    getStats: () => Promise<VoiceStorageStats>;
    getSttStatus: () => Promise<SttStatusInfo>;
    transcribeLocal: (
      audioBase64: string,
      mimeType: string,
      locale?: string,
    ) => Promise<{ text: string; engine: string; locale: string }>;
  };
  sync: {
    getStatus: () => Promise<SyncStatusInfo>;
    getConfig: () => Promise<SyncConfigSummary>;
    saveConfig: (config: SyncConfigInput) => Promise<SyncStatusInfo>;
    syncNow: () => Promise<SyncReport>;
    listConflicts: () => Promise<SyncConflictRecord[]>;
    resolveConflict: (
      conflictId: string,
      resolution: ConflictResolution,
    ) => Promise<{ ok: boolean }>;
    rekeyAndJoinCloudKit: (
      remotePassword: string,
      confirmedExplicitly: boolean,
    ) => Promise<RekeyJoinResult>;
    hasRollbackSnapshot: () => Promise<boolean>;
    restoreRollbackSnapshot: (oldPassword: string) => Promise<{ ok: boolean }>;
  };
}

declare global {
  interface Window {
    journalApi: JournalApi;
  }
}
