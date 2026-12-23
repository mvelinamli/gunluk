// iOS Capacitor CloudKitSyncPlugin için JavaScript köprüsü.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { SyncBlockedError, SyncOfflineError, SyncTransientError } from '../../electron/syncCore';
import type { SyncEnvelope, SyncRecordKind, VaultSyncHeader } from '../../electron/syncCore';
import type { CloudKitNativeBridge } from '../../electron/syncProviders';
import type { EncryptedPayload } from '../../electron/vaultCore';

export const DEFAULT_CLOUDKIT_CONTAINER_ID = 'iCloud.com.gunluk.mobile';
export const DEFAULT_CLOUDKIT_ZONE_NAME = 'GunlukVaultZone';

export interface CloudKitPluginInterface {
  isAccountAvailable: (opts: { containerId?: string; zoneName?: string }) => Promise<{ available: boolean }>;
  fetchHeader: (opts: { containerId?: string; zoneName?: string }) => Promise<{ headerJson: string | null }>;
  saveHeader: (opts: { containerId?: string; zoneName?: string; headerJson: string }) => Promise<{ ok: boolean }>;
  fetchChanges: (opts: { containerId?: string; zoneName?: string; token: string }) => Promise<{
    records: Array<{
      id: string;
      kind: SyncRecordKind;
      updatedAt: string;
      revision: number;
      deviceId: string;
      idempotencyKey: string;
      payloadJson: string;
    }>;
    token: string;
  }>;
  saveRecords: (opts: {
    containerId?: string;
    zoneName?: string;
    records: Array<{
      id: string;
      kind: SyncRecordKind;
      updatedAt: string;
      revision: number;
      deviceId: string;
      idempotencyKey: string;
      payloadJson: string;
    }>;
  }) => Promise<{ ok: boolean }>;
  fetchAsset: (opts: { containerId?: string; zoneName?: string; id: string }) => Promise<{ payloadJson: string | null }>;
  saveAsset: (opts: { containerId?: string; zoneName?: string; id: string; payloadJson: string }) => Promise<{ ok: boolean }>;
  deleteAsset: (opts: { containerId?: string; zoneName?: string; id: string }) => Promise<{ ok: boolean }>;
}

const CloudKitSync = registerPlugin<CloudKitPluginInterface>('CloudKitSync');

function mapNativeError(err: unknown): never {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code;
  if (code === 'OFFLINE' || raw.startsWith('OFFLINE:')) {
    throw new SyncOfflineError(raw.replace(/^OFFLINE:\s*/, ''));
  }
  if (code === 'TRANSIENT' || raw.startsWith('TRANSIENT:')) {
    throw new SyncTransientError(raw.replace(/^TRANSIENT:\s*/, ''));
  }
  if (code === 'BLOCKED' || raw.startsWith('BLOCKED:')) {
    throw new SyncBlockedError(raw.replace(/^BLOCKED:\s*/, ''));
  }
  throw err instanceof Error ? err : new Error(raw);
}

export function createCapacitorCloudKitBridge(options: {
  containerId?: string;
  zoneName?: string;
  plugin?: CloudKitPluginInterface;
} = {}): CloudKitNativeBridge | null {
  const plugin =
    options.plugin ??
    (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios' ? CloudKitSync : null);
  if (!plugin) {
    return null;
  }
  // containerId ve zoneName verilmezse native eklenti Bundle/Info.plist üzerinden
  // üretim (iCloud.com.gunluk.mobile) veya test (iCloud.com.gunluk.mobile.test) hedefini seçer.
  const target = {
    ...(options.containerId ? { containerId: options.containerId } : {}),
    ...(options.zoneName ? { zoneName: options.zoneName } : {}),
  };

  return {
    isAccountAvailable: async () => {
      try {
        const res = await plugin.isAccountAvailable(target);
        return Boolean(res.available);
      } catch (err) {
        mapNativeError(err);
      }
    },
    fetchHeader: async () => {
      try {
        const res = await plugin.fetchHeader(target);
        return res.headerJson ? (JSON.parse(res.headerJson) as VaultSyncHeader) : null;
      } catch (err) {
        mapNativeError(err);
      }
    },
    saveHeader: async (header) => {
      try {
        await plugin.saveHeader({ ...target, headerJson: JSON.stringify(header) });
      } catch (err) {
        mapNativeError(err);
      }
    },
    fetchChanges: async (token) => {
      try {
        const res = await plugin.fetchChanges({ ...target, token: token ?? '' });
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
      } catch (err) {
        mapNativeError(err);
      }
    },
    saveRecords: async (records) => {
      try {
        await plugin.saveRecords({
          ...target,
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
      } catch (err) {
        mapNativeError(err);
      }
    },
    fetchAsset: async (id) => {
      try {
        const res = await plugin.fetchAsset({ ...target, id });
        return res.payloadJson ? (JSON.parse(res.payloadJson) as EncryptedPayload) : null;
      } catch (err) {
        mapNativeError(err);
      }
    },
    saveAsset: async (id, payload) => {
      try {
        await plugin.saveAsset({ ...target, id, payloadJson: JSON.stringify(payload) });
      } catch (err) {
        mapNativeError(err);
      }
    },
    deleteAsset: async (id) => {
      try {
        await plugin.deleteAsset({ ...target, id });
      } catch (err) {
        mapNativeError(err);
      }
    },
  };
}
