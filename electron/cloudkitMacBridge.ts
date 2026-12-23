// macOS Electron için CloudKit Private Database köprüsü.
// Derlenmiş Swift yardımcısını (gunluk-cloudkit-helper) güvenli şekilde stdin/stdout JSON ile çağırır.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './crypto';
import { SyncBlockedError, SyncOfflineError, SyncTransientError } from './syncCore';
import type { SyncEnvelope, SyncRecordKind, VaultSyncHeader } from './syncCore';
import { CLOUDKIT_PROVISIONING_MESSAGE } from './syncProviders';
import type { CloudKitNativeBridge } from './syncProviders';
import type { EncryptedPayload } from './vaultCore';

export const DEFAULT_CLOUDKIT_CONTAINER_ID = 'iCloud.com.gunluk.mobile';
export const DEFAULT_CLOUDKIT_ZONE_NAME = 'GunlukVaultZone';
export const TEST_CLOUDKIT_CONTAINER_ID = 'iCloud.com.gunluk.mobile.test';
export const TEST_CLOUDKIT_ZONE_NAME = 'GunlukVaultTestZone';

export interface MacAppProfile {
  isTestMode: boolean;
  appName: string;
  windowTitle: string;
  dataDir: string;
  modelsDir: string;
  cloudKitContainerId: string;
  cloudKitZoneName: string;
}

/** Üretim ve Günlük Test profillerini tamamen izole dizin ve CloudKit hedeflerine ayırır. */
export function resolveMacAppProfile(userDataDir: string, isTestMode: boolean): MacAppProfile {
  const dataDir = path.join(userDataDir, isTestMode ? 'journal-data-test' : 'journal-data');
  return {
    isTestMode,
    appName: isTestMode ? 'Gunluk Test' : 'Gunluk',
    windowTitle: isTestMode ? 'Günlük Test' : 'Günlük',
    dataDir,
    modelsDir: path.join(dataDir, 'stt-models'),
    cloudKitContainerId: isTestMode ? TEST_CLOUDKIT_CONTAINER_ID : DEFAULT_CLOUDKIT_CONTAINER_ID,
    cloudKitZoneName: isTestMode ? TEST_CLOUDKIT_ZONE_NAME : DEFAULT_CLOUDKIT_ZONE_NAME,
  };
}

export interface CloudKitHelperResponse {
  ok: boolean;
  errorCode?: 'OFFLINE' | 'TRANSIENT' | 'BLOCKED' | 'ERROR';
  error?: string;
  available?: boolean;
  headerJson?: string | null;
  records?: Array<{
    id: string;
    kind: SyncRecordKind;
    updatedAt: string;
    revision: number;
    deviceId: string;
    idempotencyKey: string;
    payloadJson: string;
  }>;
  token?: string;
  payloadJson?: string | null;
}

export type CloudKitHelperRunner = (request: Record<string, unknown>) => Promise<CloudKitHelperResponse>;

export function validateMacHelperBinary(helperPath: string, expectedSha256?: string): boolean {
  try {
    const stat = fs.statSync(helperPath);
    if (!stat.isFile()) return false;
    // Çalıştırılabilir olmalı ve herkes tarafından yazılabilir (world-writable) olmamalı.
    if ((stat.mode & 0o111) === 0 || (stat.mode & 0o002) !== 0) return false;
    if (expectedSha256) {
      const actual = sha256Hex(fs.readFileSync(helperPath));
      if (actual !== expectedSha256.toLowerCase()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveMacCloudKitHelperPath(baseDir?: string, expectedSha256?: string): string | null {
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    baseDir ? path.join(baseDir, 'gunluk-cloudkit-helper') : null,
    resourcesPath ? path.join(resourcesPath, 'macos/bin/gunluk-cloudkit-helper') : null,
    path.join(__dirname, '../macos/bin/gunluk-cloudkit-helper'),
    path.join(process.cwd(), 'macos/bin/gunluk-cloudkit-helper'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (validateMacHelperBinary(p, expectedSha256)) {
      return p;
    }
  }
  return null;
}

export function createProcessCloudKitRunner(helperPath: string, timeoutMs = 30_000): CloudKitHelperRunner {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new SyncTransientError('CloudKit yardımcısı zaman aşımına uğradı.'));
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new SyncBlockedError(`${CLOUDKIT_PROVISIONING_MESSAGE} (${err.message})`));
      });
      child.on('close', () => {
        clearTimeout(timer);
        const line = stdout.trim().split('\n').pop() ?? '';
        if (!line) {
          reject(
            new SyncBlockedError(
              stderr.trim() || CLOUDKIT_PROVISIONING_MESSAGE,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(line) as CloudKitHelperResponse);
        } catch {
          reject(new Error('CloudKit yardımcısı geçersiz yanıt döndürdü.'));
        }
      });

      child.stdin.write(JSON.stringify(request));
      child.stdin.end();
    });
}

function assertOk(res: CloudKitHelperResponse): void {
  if (res.ok) return;
  const msg = res.error ?? 'CloudKit işlemi başarısız.';
  switch (res.errorCode) {
    case 'OFFLINE':
      throw new SyncOfflineError(msg);
    case 'TRANSIENT':
      throw new SyncTransientError(msg);
    case 'BLOCKED':
      throw new SyncBlockedError(msg);
    default:
      throw new Error(msg);
  }
}

export function createMacCloudKitBridge(options: {
  containerId?: string;
  zoneName?: string;
  runner?: CloudKitHelperRunner;
  helperPath?: string | null;
} = {}): CloudKitNativeBridge | null {
  const containerId = options.containerId ?? DEFAULT_CLOUDKIT_CONTAINER_ID;
  const zoneName = options.zoneName ?? DEFAULT_CLOUDKIT_ZONE_NAME;
  let runner = options.runner;
  if (!runner) {
    if (process.platform !== 'darwin') {
      return null;
    }
    const helperPath =
      options.helperPath !== undefined ? options.helperPath : resolveMacCloudKitHelperPath();
    if (!helperPath) {
      return null;
    }
    runner = createProcessCloudKitRunner(helperPath);
  }

  const invoke = async (op: string, extra: Record<string, unknown> = {}) => {
    const res = await runner!({ op, containerId, zoneName, ...extra });
    assertOk(res);
    return res;
  };

  return {
    isAccountAvailable: async () => {
      const res = await invoke('isAccountAvailable');
      return Boolean(res.available);
    },
    fetchHeader: async () => {
      const res = await invoke('fetchHeader');
      return res.headerJson ? (JSON.parse(res.headerJson) as VaultSyncHeader) : null;
    },
    saveHeader: async (header) => {
      await invoke('saveHeader', { headerJson: JSON.stringify(header) });
    },
    fetchChanges: async (token) => {
      const res = await invoke('fetchChanges', { token: token ?? '' });
      const records: SyncEnvelope[] = (res.records ?? []).map((r) => ({
        id: r.id,
        kind: r.kind,
        updatedAt: r.updatedAt,
        revision: r.revision,
        deviceId: r.deviceId,
        idempotencyKey: r.idempotencyKey,
        payload: JSON.parse(r.payloadJson) as EncryptedPayload,
      }));
      return { records, token: res.token ?? '' };
    },
    saveRecords: async (records) => {
      await invoke('saveRecords', {
        records: records.map((r) => ({
          id: r.id,
          kind: r.kind,
          updatedAt: r.updatedAt,
          revision: r.revision,
          deviceId: r.deviceId,
          idempotencyKey: r.idempotencyKey,
          payloadJson: JSON.stringify(r.payload),
        })),
      });
    },
    fetchAsset: async (id) => {
      const res = await invoke('fetchAsset', { id });
      return res.payloadJson ? (JSON.parse(res.payloadJson) as EncryptedPayload) : null;
    },
    saveAsset: async (id, payload) => {
      await invoke('saveAsset', { id, payloadJson: JSON.stringify(payload) });
    },
    deleteAsset: async (id) => {
      await invoke('deleteAsset', { id });
    },
  };
}
