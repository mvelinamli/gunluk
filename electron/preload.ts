import { contextBridge, ipcRenderer } from 'electron';
import type { SyncConflictRecord } from './vaultCore';
import type { ConflictResolution, SyncReport } from './syncCore';
import type { VoiceAttachmentMeta } from './voiceCore';
import type { VoiceSaveInfo, VoiceStorageStats } from './storage';

export interface AuthStatus {
  initialized: boolean;
  unlocked: boolean;
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  autoLockMinutes: number;
  dataDir: string;
  platform: string;
  cloudKitAvailable?: boolean;
}

export interface JournalEntry {
  id: string;
  date: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  revision?: number;
  deviceId?: string;
  voiceNote?: VoiceAttachmentMeta;
}

contextBridge.exposeInMainWorld('journalApi', {
  auth: {
    status: (): Promise<AuthStatus> => ipcRenderer.invoke('auth:status'),
    setup: (password: string, enableBiometric: boolean): Promise<AuthStatus> =>
      ipcRenderer.invoke('auth:setup', { password, enableBiometric }),
    joinCloudKit: (
      password: string,
      enableBiometric: boolean,
    ): Promise<{ status: AuthStatus; syncReport: SyncReport }> =>
      ipcRenderer.invoke('auth:joinCloudKit', { password, enableBiometric }),
    unlockPassword: (
      password: string,
    ): Promise<{ ok: boolean; status: AuthStatus }> =>
      ipcRenderer.invoke('auth:unlockPassword', password),
    unlockBiometric: (): Promise<{
      ok: boolean;
      error?: string;
      status: AuthStatus;
    }> => ipcRenderer.invoke('auth:unlockBiometric'),
    lock: (): Promise<AuthStatus> => ipcRenderer.invoke('auth:lock'),
    changePassword: (
      currentPassword: string,
      newPassword: string,
    ): Promise<AuthStatus> =>
      ipcRenderer.invoke('auth:changePassword', { currentPassword, newPassword }),
    setBiometric: (enabled: boolean): Promise<AuthStatus> =>
      ipcRenderer.invoke('auth:setBiometric', enabled),
    setAutoLock: (minutes: number): Promise<AuthStatus> =>
      ipcRenderer.invoke('auth:setAutoLock', minutes),
    onLocked: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('auth:locked', listener);
      return () => ipcRenderer.removeListener('auth:locked', listener);
    },
  },
  journal: {
    list: (): Promise<JournalEntry[]> => ipcRenderer.invoke('journal:list'),
    create: (payload: {
      date?: string;
      title: string;
      body: string;
      voiceNote?: VoiceAttachmentMeta | null;
    }): Promise<JournalEntry> => ipcRenderer.invoke('journal:create', payload),
    update: (payload: {
      id: string;
      title: string;
      body: string;
      voiceNote?: VoiceAttachmentMeta | null;
    }): Promise<JournalEntry> => ipcRenderer.invoke('journal:update', payload),
    delete: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('journal:delete', id),
    exportTxt: (): Promise<{ canceled: boolean; filePath?: string }> =>
      ipcRenderer.invoke('journal:exportTxt'),
    exportVault: (): Promise<{ canceled: boolean; filePath?: string }> =>
      ipcRenderer.invoke('journal:exportVault'),
    importVault: (
      password: string,
    ): Promise<{
      canceled: boolean;
      added?: number;
      updated?: number;
      unchanged?: number;
      conflictsKeptBoth?: number;
      voiceImported?: number;
      voiceSkipped?: number;
    }> => ipcRenderer.invoke('journal:importVault', password),
    previewImportVault: (password: string) =>
      ipcRenderer.invoke('journal:previewImportVault', password),
    importVaultLossless: (password: string) =>
      ipcRenderer.invoke('journal:importVaultLossless', password),
  },
  voice: {
    saveAudio: (audioBase64: string, info: VoiceSaveInfo): Promise<VoiceAttachmentMeta> =>
      ipcRenderer.invoke('voice:saveAudio', { audioBase64, info }),
    loadAudio: (id: string): Promise<{ audioBase64: string; mimeType: string }> =>
      ipcRenderer.invoke('voice:loadAudio', id),
    deleteAudio: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('voice:deleteAudio', id),
    getStats: (): Promise<VoiceStorageStats> => ipcRenderer.invoke('voice:getStats'),
    getSttStatus: () => ipcRenderer.invoke('voice:getSttStatus'),
    transcribeLocal: (
      audioBase64: string,
      mimeType: string,
      locale = 'tr-TR',
    ): Promise<{ text: string; engine: string; locale: string }> =>
      ipcRenderer.invoke('voice:transcribeLocal', { audioBase64, mimeType, locale }),
  },
  sync: {
    getStatus: () => ipcRenderer.invoke('sync:getStatus'),
    getConfig: () => ipcRenderer.invoke('sync:getConfig'),
    saveConfig: (config: unknown) => ipcRenderer.invoke('sync:saveConfig', config),
    syncNow: (): Promise<SyncReport> => ipcRenderer.invoke('sync:syncNow'),
    listConflicts: (): Promise<SyncConflictRecord[]> => ipcRenderer.invoke('sync:listConflicts'),
    resolveConflict: (
      conflictId: string,
      resolution: ConflictResolution,
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('sync:resolveConflict', { conflictId, resolution }),
    rekeyAndJoinCloudKit: (remotePassword: string, confirmedExplicitly: boolean) =>
      ipcRenderer.invoke('sync:rekeyAndJoinCloudKit', { remotePassword, confirmedExplicitly }),
    hasRollbackSnapshot: (): Promise<boolean> => ipcRenderer.invoke('sync:hasRollbackSnapshot'),
    restoreRollbackSnapshot: (oldPassword: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('sync:restoreRollbackSnapshot', oldPassword),
  },
});
