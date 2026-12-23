// Uçtan uca şifreli, offline-first iki yönlü senkronizasyon çekirdeği.
// Platformdan bağımsız saf mantık (Node/DOM API'si yok): şifreleme, ağ ve depolama
// dışarıdan enjekte edilir. Sağlayıcı (WebDAV, CloudKit...) yalnızca şifreli zarf görür.
import type {
  EncryptedPayload,
  EntryTombstone,
  JournalEntry,
  VaultState,
} from './vaultCore';

// ---------------------------------------------------------------------------
// Türler
// ---------------------------------------------------------------------------

export interface VaultSyncHeader {
  vaultId: string;
  /** Veri anahtarından türetilen, anahtarı sızdırmayan parmak izi. */
  keyFingerprint: string;
  /** Yeni cihazın parolayla veri anahtarını açabilmesi için anahtar sarmalama bilgisi. */
  salt: string;
  wrappedKey: EncryptedPayload;
  updatedAt: string;
}

export type SyncRecordKind = 'entry' | 'tombstone';

export interface SyncEnvelope {
  id: string;
  kind: SyncRecordKind;
  updatedAt: string;
  revision: number;
  deviceId: string;
  idempotencyKey: string;
  /** Kasa anahtarıyla şifreli içerik; sağlayıcı düz metni asla görmez. */
  payload: EncryptedPayload;
}

export type PendingOpKind = 'upsert_entry' | 'delete_entry' | 'put_voice_blob' | 'delete_voice_blob';

export interface PendingSyncOp {
  opId: string;
  idempotencyKey: string;
  kind: PendingOpKind;
  recordId: string;
  queuedAt: string;
  attempts: number;
  nextRetryAt: string;
  lastError?: string;
}

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'blocked';

export interface SyncState {
  deviceId: string;
  vaultId: string;
  cursor: string | null;
  outbox: PendingSyncOp[];
  /** Uzakla en son uzlaşılan sürümler. Tombstone anahtarları `t:` önekiyle başlar. */
  lastSyncedRevisions: Record<string, { updatedAt: string; revision: number }>;
  syncedBlobs: string[];
  missingBlobs: string[];
  lastSyncAt: string | null;
  status: SyncStatus;
  lastError?: string;
}

export interface SyncProviderCapabilities {
  requiresProvisioning: boolean;
  supportsBlobs: boolean;
}

export interface SyncProvider {
  id: string;
  name: string;
  capabilities: SyncProviderCapabilities;
  getVaultHeader: () => Promise<VaultSyncHeader | null>;
  putVaultHeader: (header: VaultSyncHeader) => Promise<void>;
  listChanges: (cursor: string | null) => Promise<{ envelopes: SyncEnvelope[]; cursor: string }>;
  /** `idempotencyKey` aynıysa tekrar gönderim güvenle yok sayılmalıdır. */
  pushRecords: (envelopes: SyncEnvelope[]) => Promise<void>;
  getBlob: (id: string) => Promise<EncryptedPayload | null>;
  putBlob: (id: string, payload: EncryptedPayload) => Promise<void>;
  deleteBlob: (id: string) => Promise<void>;
}

export interface SyncCrypto {
  encrypt: (plaintext: string) => Promise<EncryptedPayload>;
  decrypt: (payload: EncryptedPayload) => Promise<string>;
  sha256Hex: (text: string) => Promise<string>;
  /** Veri anahtarı + kasa kimliğinden parmak izi. */
  fingerprint: (vaultId: string) => Promise<string>;
}

export interface SyncVaultAdapter {
  loadVaultState: () => Promise<VaultState>;
  /** Oku-değiştir-yaz işlemini kasa yazmalarıyla serileştirerek yapar. */
  updateVaultState: (fn: (state: VaultState) => VaultState) => Promise<void>;
  loadSyncState: () => Promise<SyncState | null>;
  saveSyncState: (state: SyncState) => Promise<void>;
  getKeyWrapping: () => Promise<{ salt: string; wrappedKey: EncryptedPayload }>;
  readVoiceBlob: (id: string) => Promise<EncryptedPayload | null>;
  writeVoiceBlob: (id: string, payload: EncryptedPayload) => Promise<void>;
  deleteVoiceBlob: (id: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Hatalar
// ---------------------------------------------------------------------------

/** Ağ yok: kuyruk korunur, deneme sayısı artmaz. */
export class SyncOfflineError extends Error {
  constructor(message = 'Ağ bağlantısı yok.') {
    super(message);
    this.name = 'SyncOfflineError';
  }
}

/** Geçici hata: geri çekilmeyle yeniden denenir. */
export class SyncTransientError extends Error {
  constructor(message = 'Geçici eşitleme hatası.') {
    super(message);
    this.name = 'SyncTransientError';
  }
}

/** Kullanıcı müdahalesi gerekir (anahtar uyuşmazlığı, provisioning yok...). */
export class SyncBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncBlockedError';
  }
}

export const KEY_MISMATCH_MESSAGE =
  'Bu eşitleme alanı başka bir kasa anahtarıyla oluşturulmuş. Aynı kasayı eşleştirmeden devam edilemez.';

// ---------------------------------------------------------------------------
// Yardımcılar
// ---------------------------------------------------------------------------

export function computeBackoffMs(attempts: number, baseMs = 1000, maxMs = 15 * 60 * 1000): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(maxMs, baseMs * 2 ** Math.min(exp, 20));
}

export function createInitialSyncState(deviceId: string, vaultId: string): SyncState {
  return {
    deviceId,
    vaultId,
    cursor: null,
    outbox: [],
    lastSyncedRevisions: {},
    syncedBlobs: [],
    missingBlobs: [],
    lastSyncAt: null,
    status: 'idle',
  };
}

const versionKey = (e: { updatedAt: string; revision?: number }) =>
  `${e.updatedAt}|${e.revision ?? 0}`;
const tombKey = (id: string) => `t:${id}`;

function sameContent(a: JournalEntry, b: JournalEntry): boolean {
  return (
    a.title === b.title &&
    a.body === b.body &&
    a.date === b.date &&
    (a.voiceNote?.id ?? '') === (b.voiceNote?.id ?? '') &&
    (a.voiceNote?.sha256 ?? '') === (b.voiceNote?.sha256 ?? '')
  );
}

export function pruneTombstones(
  tombstones: EntryTombstone[],
  maxAgeDays: number,
  now = new Date(),
  keep: (t: EntryTombstone) => boolean = () => false,
): EntryTombstone[] {
  const cutoff = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000;
  return tombstones.filter((t) => keep(t) || new Date(t.deletedAt).getTime() >= cutoff);
}

// ---------------------------------------------------------------------------
// Anahtar eşleme
// ---------------------------------------------------------------------------

/**
 * Yeni cihaz: eşitleme başlığındaki sarılı anahtarı kasa parolasıyla açar ve
 * parmak izini doğrular. Yanlış parola veya farklı kasa için hata fırlatır.
 */
export async function pairWithHeader(
  header: VaultSyncHeader,
  password: string,
  deps: {
    deriveKey: (password: string, saltHex: string) => Promise<Uint8Array>;
    decryptWithKey: (payload: EncryptedPayload, key: Uint8Array) => Promise<string>;
    fingerprintOfKeyHex: (dataKeyHex: string, vaultId: string) => Promise<string>;
  },
): Promise<{ dataKeyHex: string }> {
  let dataKeyHex: string;
  try {
    const kek = await deps.deriveKey(password, header.salt);
    dataKeyHex = await deps.decryptWithKey(header.wrappedKey, kek);
  } catch {
    throw new Error('Kasa parolası hatalı; cihaz eşleştirilemedi.');
  }
  if ((await deps.fingerprintOfKeyHex(dataKeyHex, header.vaultId)) !== header.keyFingerprint) {
    throw new SyncBlockedError(KEY_MISMATCH_MESSAGE);
  }
  return { dataKeyHex };
}

// ---------------------------------------------------------------------------
// Uzlaştırma
// ---------------------------------------------------------------------------

export type DecodedRecord =
  | { kind: 'entry'; entry: JournalEntry }
  | { kind: 'tombstone'; tombstone: EntryTombstone };

export interface ReconcileReport {
  added: number;
  updated: number;
  deleted: number;
  conflicts: number;
}

export function reconcileSyncChanges(
  local: VaultState,
  sync: SyncState,
  remote: DecodedRecord[],
  deps: { newId: () => string; now: () => Date },
): { state: VaultState; sync: SyncState; report: ReconcileReport } {
  const entries = new Map(local.entries.map((e) => [e.id, e]));
  const tombs = new Map(local.tombstones.map((t) => [t.id, t]));
  const conflicts = [...local.conflicts];
  const synced = { ...sync.lastSyncedRevisions };
  const report: ReconcileReport = { added: 0, updated: 0, deleted: 0, conflicts: 0 };

  for (const rec of remote) {
    if (rec.kind === 'entry') {
      const R = rec.entry;
      const tomb = tombs.get(R.id);
      if (tomb) {
        if (tomb.deletedAt >= R.updatedAt) {
          continue; // Eski düzenleme silinmiş notu diriltmez.
        }
        tombs.delete(R.id); // Silmeden sonraki yeni uzak düzenleme notu geri getirir.
        delete synced[tombKey(R.id)];
      }
      const E = entries.get(R.id);
      const B = synced[R.id];
      const baseKey = B ? versionKey(B) : null;
      if (!E) {
        entries.set(R.id, R);
        synced[R.id] = { updatedAt: R.updatedAt, revision: R.revision ?? 0 };
        report.added += 1;
        continue;
      }
      if (versionKey(E) === versionKey(R)) {
        synced[R.id] = { updatedAt: R.updatedAt, revision: R.revision ?? 0 };
        continue;
      }
      if (B && R.updatedAt < B.updatedAt) {
        continue; // Eski bir zarfın tekrarı.
      }
      const localChanged = baseKey === null || versionKey(E) !== baseKey;
      if (!localChanged) {
        entries.set(R.id, R);
        synced[R.id] = { updatedAt: R.updatedAt, revision: R.revision ?? 0 };
        report.updated += 1;
        continue;
      }
      if (baseKey !== null && versionKey(R) === baseKey) {
        continue; // Uzak değişmemiş; yerel değişiklik gönderilecek.
      }
      if (sameContent(E, R)) {
        entries.set(R.id, R); // Aynı içerik: sürümleri birleştir.
        synced[R.id] = { updatedAt: R.updatedAt, revision: R.revision ?? 0 };
        continue;
      }
      // Eşzamanlı düzenleme: iki sürüm de korunur, kullanıcı çözer.
      const existing = conflicts.find((c) => !c.resolved && c.entryId === R.id);
      if (existing) {
        if (existing.remoteEntry.updatedAt < R.updatedAt) {
          existing.remoteEntry = R;
          existing.localEntry = E;
        }
      } else {
        conflicts.push({
          id: deps.newId(),
          entryId: R.id,
          detectedAt: deps.now().toISOString(),
          localEntry: E,
          remoteEntry: R,
          resolved: false,
        });
        report.conflicts += 1;
      }
    } else {
      const T = rec.tombstone;
      const E = entries.get(T.id);
      if (E) {
        if (T.deletedAt >= E.updatedAt) {
          entries.delete(T.id);
          tombs.set(T.id, T);
          synced[tombKey(T.id)] = { updatedAt: T.deletedAt, revision: T.revision };
          delete synced[T.id];
          report.deleted += 1;
        }
        // Yerelde daha yeni düzenleme varsa o kazanır ve gönderilir.
      } else {
        const ex = tombs.get(T.id);
        if (!ex || ex.deletedAt < T.deletedAt) {
          tombs.set(T.id, T);
        }
        synced[tombKey(T.id)] = { updatedAt: T.deletedAt, revision: T.revision };
      }
    }
  }

  return {
    state: {
      ...local,
      entries: [...entries.values()],
      tombstones: [...tombs.values()],
      conflicts,
    },
    sync: { ...sync, lastSyncedRevisions: synced },
    report,
  };
}

export type ConflictResolution = 'keep_local' | 'keep_remote' | 'keep_both';

export function resolveConflict(
  state: VaultState,
  conflictId: string,
  resolution: ConflictResolution,
  deps: { newId: () => string; now: () => Date },
): VaultState {
  const conflict = state.conflicts.find((c) => c.id === conflictId && !c.resolved);
  if (!conflict) {
    throw new Error('Çakışma kaydı bulunamadı.');
  }
  const nowIso = deps.now().toISOString();
  const current = state.entries.find((e) => e.id === conflict.entryId) ?? conflict.localEntry;
  const nextRevision = Math.max(current.revision ?? 0, conflict.remoteEntry.revision ?? 0) + 1;
  const entries = state.entries.filter((e) => e.id !== conflict.entryId);

  const winner: JournalEntry =
    resolution === 'keep_remote'
      ? { ...conflict.remoteEntry, updatedAt: nowIso, revision: nextRevision }
      : { ...current, updatedAt: nowIso, revision: nextRevision };
  entries.push(winner);

  if (resolution === 'keep_both') {
    entries.push({
      ...conflict.remoteEntry,
      id: deps.newId(),
      title: `${conflict.remoteEntry.title} (çakışan kopya)`,
      createdAt: nowIso,
      updatedAt: nowIso,
      revision: 1,
    });
  }

  return {
    ...state,
    entries,
    conflicts: state.conflicts.map((c) => (c.id === conflictId ? { ...c, resolved: true } : c)),
  };
}

// ---------------------------------------------------------------------------
// Motor
// ---------------------------------------------------------------------------

export interface SyncReport {
  status: SyncStatus;
  pulled: number;
  pushed: number;
  conflicts: number;
  pendingOps: number;
  error?: string;
}

export interface SyncEngineDeps {
  provider: SyncProvider;
  adapter: SyncVaultAdapter;
  crypto: SyncCrypto;
  deviceId: string;
  newId: () => string;
  now?: () => Date;
}

export class SyncEngine {
  private inFlight: Promise<SyncReport> | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: SyncEngineDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Aynı anda tek eşitleme çalışır; eşzamanlı çağrılar aynı sonucu paylaşır. */
  syncOnce(): Promise<SyncReport> {
    if (!this.inFlight) {
      this.inFlight = this.run().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async run(): Promise<SyncReport> {
    const { adapter, provider } = this.deps;
    let sync =
      (await adapter.loadSyncState()) ??
      createInitialSyncState(this.deps.deviceId, this.deps.newId());
    const report: SyncReport = { status: 'syncing', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0 };

    try {
      if (provider.capabilities.requiresProvisioning) {
        throw new SyncBlockedError('Bu eşitleme sağlayıcısı için sağlayıcı kurulumu (provisioning) gerekli.');
      }
      await this.ensureHeader(sync);

      // 1) Çek
      const { envelopes, cursor } = await provider.listChanges(sync.cursor);
      const decoded: DecodedRecord[] = [];
      for (const env of envelopes) {
        try {
          const parsed = JSON.parse(await this.deps.crypto.decrypt(env.payload)) as {
            entry?: JournalEntry;
            tombstone?: EntryTombstone;
          };
          if (env.kind === 'entry' && parsed.entry) {
            decoded.push({ kind: 'entry', entry: parsed.entry });
          } else if (env.kind === 'tombstone' && parsed.tombstone) {
            decoded.push({ kind: 'tombstone', tombstone: parsed.tombstone });
          }
        } catch {
          // Başka anahtarla şifrelenmiş/bozuk zarf: atla, mevcut veriyi bozma.
        }
      }
      if (decoded.length > 0) {
        let working = sync;
        let reconcileReport: ReconcileReport | null = null;
        let orphanedVoiceIds: string[] = [];
        await adapter.updateVaultState((state) => {
          const prevVoiceIds = new Set<string>();
          for (const e of state.entries) {
            if (e.voiceNote) prevVoiceIds.add(e.voiceNote.id);
          }
          const r = reconcileSyncChanges(state, sync, decoded, {
            newId: this.deps.newId,
            now: this.now,
          });
          const nextVoiceIds = new Set<string>();
          for (const e of r.state.entries) {
            if (e.voiceNote) nextVoiceIds.add(e.voiceNote.id);
          }
          for (const c of r.state.conflicts) {
            if (!c.resolved) {
              if (c.localEntry.voiceNote) nextVoiceIds.add(c.localEntry.voiceNote.id);
              if (c.remoteEntry.voiceNote) nextVoiceIds.add(c.remoteEntry.voiceNote.id);
            }
          }
          orphanedVoiceIds = [...prevVoiceIds].filter((id) => !nextVoiceIds.has(id));
          working = r.sync;
          reconcileReport = r.report;
          return r.state;
        });
        for (const id of orphanedVoiceIds) {
          await adapter.deleteVoiceBlob(id);
        }
        sync = working;
        const rr = reconcileReport as ReconcileReport | null;
        report.pulled = decoded.length;
        report.conflicts = rr?.conflicts ?? 0;
      }
      await this.fetchMissingBlobs(sync);
      sync.cursor = cursor;

      // 2) Gönder
      const state = await adapter.loadVaultState();
      await this.enqueueDirty(sync, state);
      report.pushed = await this.processOutbox(sync);
      sync.lastSyncAt = this.now().toISOString();
      sync.status = 'idle';
      sync.lastError = undefined;
    } catch (err) {
      if (err instanceof SyncOfflineError) {
        sync.status = 'offline';
        sync.lastError = err.message;
      } else if (err instanceof SyncBlockedError) {
        sync.status = 'blocked';
        sync.lastError = err.message;
      } else {
        sync.status = 'error';
        sync.lastError = err instanceof Error ? err.message : 'Bilinmeyen eşitleme hatası.';
      }
    }

    if (sync.status === 'idle' && sync.outbox.some((op) => op.lastError)) {
      sync.status = 'error';
      sync.lastError = sync.outbox.find((op) => op.lastError)?.lastError;
    }
    await adapter.saveSyncState(sync);
    report.status = sync.status;
    report.error = sync.lastError;
    report.pendingOps = sync.outbox.length;
    return report;
  }

  private async ensureHeader(sync: SyncState): Promise<void> {
    const { provider, adapter, crypto } = this.deps;
    const localFp = await crypto.fingerprint(sync.vaultId);
    const wrapping = await adapter.getKeyWrapping();
    const remote = await provider.getVaultHeader();
    if (!remote) {
      await provider.putVaultHeader({
        vaultId: sync.vaultId,
        keyFingerprint: localFp,
        salt: wrapping.salt,
        wrappedKey: wrapping.wrappedKey,
        updatedAt: this.now().toISOString(),
      });
      return;
    }
    // Uzak başlıktaki kasa kimliğini benimse; parmak izi bu kimlikle doğrulanır.
    if (remote.vaultId !== sync.vaultId) {
      const fp = await crypto.fingerprint(remote.vaultId);
      if (fp !== remote.keyFingerprint) {
        throw new SyncBlockedError(KEY_MISMATCH_MESSAGE);
      }
      sync.vaultId = remote.vaultId;
      return;
    }
    if (remote.keyFingerprint !== localFp) {
      throw new SyncBlockedError(KEY_MISMATCH_MESSAGE);
    }
    // Parola değişmişse sarılı anahtarı güncelle (veri anahtarı aynı kalır).
    if (remote.salt !== wrapping.salt) {
      await provider.putVaultHeader({
        ...remote,
        salt: wrapping.salt,
        wrappedKey: wrapping.wrappedKey,
        updatedAt: this.now().toISOString(),
      });
    }
  }

  private async fetchMissingBlobs(sync: SyncState): Promise<void> {
    const { adapter, provider } = this.deps;
    const state = await adapter.loadVaultState();
    const wanted = new Set(sync.missingBlobs);
    for (const e of state.entries) {
      if (e.voiceNote && !(await adapter.readVoiceBlob(e.voiceNote.id))) {
        wanted.add(e.voiceNote.id);
      }
    }
    const stillMissing: string[] = [];
    for (const id of wanted) {
      const referenced = state.entries.some((e) => e.voiceNote?.id === id);
      if (!referenced || (await adapter.readVoiceBlob(id))) {
        continue;
      }
      try {
        const blob = await provider.getBlob(id);
        if (blob) {
          await adapter.writeVoiceBlob(id, blob);
          if (!sync.syncedBlobs.includes(id)) {
            sync.syncedBlobs.push(id);
          }
        } else {
          stillMissing.push(id);
        }
      } catch (err) {
        if (err instanceof SyncOfflineError) {
          throw err;
        }
        stillMissing.push(id);
      }
    }
    sync.missingBlobs = stillMissing;
  }

  private async enqueueDirty(sync: SyncState, state: VaultState): Promise<void> {
    const queued = new Set(sync.outbox.map((op) => op.idempotencyKey));
    const nowIso = this.now().toISOString();
    const add = (kind: PendingOpKind, recordId: string, version: string) => {
      const key = `${kind}:${recordId}:${version}:${this.deps.deviceId}`;
      if (queued.has(key)) {
        return;
      }
      // Aynı kayıt ve tür için eski sürüm işlemlerini yenisiyle değiştir.
      sync.outbox = sync.outbox.filter((op) => !(op.kind === kind && op.recordId === recordId));
      sync.outbox.push({
        opId: this.deps.newId(),
        idempotencyKey: key,
        kind,
        recordId,
        queuedAt: nowIso,
        attempts: 0,
        nextRetryAt: nowIso,
      });
      queued.add(key);
    };

    const held = new Set(state.conflicts.filter((c) => !c.resolved).map((c) => c.entryId));
    const referenced = new Set<string>();
    for (const e of state.entries) {
      if (held.has(e.id)) {
        continue; // Çözülmemiş çakışmada uzak sürüm ezilmez.
      }
      const base = sync.lastSyncedRevisions[e.id];
      if (!base || versionKey(base) !== versionKey(e)) {
        if (e.voiceNote && !sync.syncedBlobs.includes(e.voiceNote.id)) {
          add('put_voice_blob', e.voiceNote.id, '1');
        }
        add('upsert_entry', e.id, versionKey(e));
      }
    }
    for (const e of state.entries) {
      if (e.voiceNote) referenced.add(e.voiceNote.id);
    }
    for (const c of state.conflicts) {
      if (!c.resolved) {
        if (c.localEntry.voiceNote) referenced.add(c.localEntry.voiceNote.id);
        if (c.remoteEntry.voiceNote) referenced.add(c.remoteEntry.voiceNote.id);
      }
    }
    for (const t of state.tombstones) {
      const base = sync.lastSyncedRevisions[tombKey(t.id)];
      if (!base || base.updatedAt !== t.deletedAt) {
        add('delete_entry', t.id, `${t.deletedAt}|${t.revision}`);
      }
    }
    // Hiçbir nota bağlı olmayan, eşitlenmiş ses verilerini uzaktan temizle.
    for (const id of sync.syncedBlobs) {
      if (!referenced.has(id)) {
        add('delete_voice_blob', id, '1');
      }
    }
  }

  private async makeEnvelope(
    kind: SyncRecordKind,
    id: string,
    updatedAt: string,
    revision: number,
    body: object,
    version: string,
  ): Promise<SyncEnvelope> {
    return {
      id,
      kind,
      updatedAt,
      revision,
      deviceId: this.deps.deviceId,
      idempotencyKey: `${kind}:${id}:${version}:${this.deps.deviceId}`,
      payload: await this.deps.crypto.encrypt(JSON.stringify(body)),
    };
  }

  private async processOutbox(sync: SyncState): Promise<number> {
    const { provider, adapter } = this.deps;
    const nowMs = this.now().getTime();
    let pushed = 0;
    const remaining: PendingSyncOp[] = [];
    let offline = false;
    const ordered = [...sync.outbox].sort(
      (a, b) => Number(b.kind.endsWith('voice_blob') && b.kind.startsWith('put')) - Number(a.kind.endsWith('voice_blob') && a.kind.startsWith('put')),
    );

    for (const op of ordered) {
      if (offline || new Date(op.nextRetryAt).getTime() > nowMs) {
        remaining.push(op);
        continue;
      }
      try {
        const state = await adapter.loadVaultState();
        switch (op.kind) {
          case 'put_voice_blob': {
            const blob = await adapter.readVoiceBlob(op.recordId);
            if (blob) {
              await provider.putBlob(op.recordId, blob);
              if (!sync.syncedBlobs.includes(op.recordId)) sync.syncedBlobs.push(op.recordId);
              pushed += 1;
            }
            break;
          }
          case 'delete_voice_blob': {
            const stillUsed = state.entries.some((e) => e.voiceNote?.id === op.recordId);
            if (!stillUsed) {
              await provider.deleteBlob(op.recordId);
              sync.syncedBlobs = sync.syncedBlobs.filter((b) => b !== op.recordId);
              pushed += 1;
            }
            break;
          }
          case 'upsert_entry': {
            const e = state.entries.find((x) => x.id === op.recordId);
            const base = e ? sync.lastSyncedRevisions[e.id] : undefined;
            if (e && (!base || versionKey(base) !== versionKey(e))) {
              const env = await this.makeEnvelope('entry', e.id, e.updatedAt, e.revision ?? 0, { entry: e }, versionKey(e));
              await provider.pushRecords([env]);
              sync.lastSyncedRevisions[e.id] = { updatedAt: e.updatedAt, revision: e.revision ?? 0 };
              pushed += 1;
            }
            break;
          }
          case 'delete_entry': {
            const t = state.tombstones.find((x) => x.id === op.recordId);
            if (t) {
              const env = await this.makeEnvelope('tombstone', t.id, t.deletedAt, t.revision, { tombstone: t }, `${t.deletedAt}|${t.revision}`);
              await provider.pushRecords([env]);
              sync.lastSyncedRevisions[tombKey(t.id)] = { updatedAt: t.deletedAt, revision: t.revision };
              delete sync.lastSyncedRevisions[t.id];
              pushed += 1;
            }
            break;
          }
        }
      } catch (err) {
        if (err instanceof SyncOfflineError) {
          offline = true;
          remaining.push(op);
          sync.status = 'offline';
          sync.lastError = err.message;
          continue;
        }
        if (err instanceof SyncTransientError) {
          const attempts = op.attempts + 1;
          remaining.push({
            ...op,
            attempts,
            lastError: err.message,
            nextRetryAt: new Date(nowMs + computeBackoffMs(attempts)).toISOString(),
          });
          continue;
        }
        throw err;
      }
    }
    sync.outbox = remaining;
    if (offline) {
      throw new SyncOfflineError(sync.lastError);
    }
    return pushed;
  }
}
