// Masaüstü (Electron) ve mobil (Capacitor) için ortak otomatik eşitleme denetleyicisi.
// Yalnızca kullanıcı etkin bir sağlayıcı seçtiğinde, kasa açıkken ve uygulama ön plandayken çalışır.
// Gerçek backend promise'i bitene dek tek in-flight kilidini korur; kilit/ayar değişiminde
// eski epoch yanıtlarını yok sayar ve yeni oturum için settle sonrası tek güvenli rerun yapar.
import type { SyncProviderKind, SyncReport, SyncStatusInfo } from '../types/journal';

export const DEFAULT_AUTO_SYNC_DEBOUNCE_MS = 1500;
export const DEFAULT_AUTO_SYNC_POLL_MS = 45_000;
export const DEFAULT_AUTO_SYNC_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_AUTO_SYNC_MAX_BACKOFF_MS = 5 * 60_000;

export type AutoSyncState = 'disabled' | 'idle' | 'syncing' | 'offline' | 'error' | 'blocked';

export interface AutoSyncSnapshot {
  enabled: boolean;
  kind: SyncProviderKind;
  state: AutoSyncState;
  lastSyncAt: string | null;
  pendingOps: number;
  conflictCount: number;
  lastError?: string;
}

export interface AutoSyncApi {
  getStatus: () => Promise<SyncStatusInfo>;
  syncNow: () => Promise<SyncReport>;
}

export interface AutoSyncControllerDeps {
  api: AutoSyncApi;
  isOnline: () => boolean;
  isVisible: () => boolean;
  onEntriesUpdated: () => void | Promise<void>;
  onSnapshotChange: (snapshot: AutoSyncSnapshot) => void;
  now?: () => number;
  debounceMs?: number;
  pollMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

const DISABLED_SNAPSHOT: AutoSyncSnapshot = {
  enabled: false,
  kind: 'none',
  state: 'disabled',
  lastSyncAt: null,
  pendingOps: 0,
  conflictCount: 0,
};

/**
 * Asenkron `journal.list()` yanıtlarının kilitlenme, yeniden açılma veya eşzamanlı CRUD
 * sonrası UI durumunu ezmesini engelleyen nesil (generation) koruması.
 */
export class EntriesRefreshGuard {
  private generation = 0;
  private unlocked = false;

  setUnlocked(unlocked: boolean): void {
    this.unlocked = unlocked;
    this.generation += 1;
  }

  invalidate(): void {
    this.generation += 1;
  }

  beginLoad(): number {
    this.generation += 1;
    return this.generation;
  }

  canCommit(token: number): boolean {
    return this.unlocked && token === this.generation;
  }
}

export class AutoSyncController {
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly pollMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  private unlocked = false;
  private enabled = false;
  private epoch = 0;
  private snapshot: AutoSyncSnapshot = { ...DISABLED_SNAPSHOT };

  /** Gerçek backend syncNow() promise'i bitene dek asla sıfırlanmaz. */
  private inFlight: Promise<SyncReport> | null = null;
  private inFlightEpoch: number | null = null;
  private rerunRequested = false;
  private rerunImmediate = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  private consecutiveFailures = 0;
  private nextAllowedAt = 0;

  constructor(private readonly deps: AutoSyncControllerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.debounceMs = deps.debounceMs ?? DEFAULT_AUTO_SYNC_DEBOUNCE_MS;
    this.pollMs = deps.pollMs ?? DEFAULT_AUTO_SYNC_POLL_MS;
    this.baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_AUTO_SYNC_BASE_BACKOFF_MS;
    this.maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_AUTO_SYNC_MAX_BACKOFF_MS;
  }

  getSnapshot(): AutoSyncSnapshot {
    return { ...this.snapshot };
  }

  private emit(next: AutoSyncSnapshot): void {
    this.snapshot = next;
    this.deps.onSnapshotChange({ ...next });
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private startPollingIfEligible(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.unlocked || !this.enabled || !this.deps.isVisible()) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.triggerAuto('poll');
    }, this.pollMs);
  }

  /** Kasa açıldığında çağrılır: yapılandırmayı okur, etkinse ilk eşitlemeyi ve yoklamayı başlatır. */
  async start(): Promise<void> {
    this.unlocked = true;
    this.epoch += 1;
    this.consecutiveFailures = 0;
    this.nextAllowedAt = 0;
    await this.refreshConfig(true);
  }

  /**
   * Kasa kilitlendiğinde, bileşen kapandığında veya oturum bittiğinde zamanlayıcıları durdurur.
   * Sürmekte olan gerçek backend `inFlight` promise'i sıfırlanmaz; bitene dek yeni uçuş engellenir
   * ve bittiğinde eski epoch yanıtı tamamen yok sayılır.
   */
  stop(): void {
    this.unlocked = false;
    this.enabled = false;
    this.rerunRequested = false;
    this.rerunImmediate = false;
    this.epoch += 1;
    this.clearTimers();
    this.emit({ ...DISABLED_SNAPSHOT });
  }

  /** Ayarlar modalında sağlayıcı değiştiğinde veya kapatıldığında çağrılır. */
  async refreshConfig(triggerInitialSync = false): Promise<void> {
    if (!this.unlocked) return;
    // Önceki getStatus/syncNow çağrılarını geçersiz kılmak için epoch ilerlet.
    const runEpoch = (this.epoch += 1);
    let info: SyncStatusInfo;
    try {
      info = await this.deps.api.getStatus();
    } catch {
      return;
    }
    if (runEpoch !== this.epoch || !this.unlocked) {
      return;
    }

    const canAutoSync =
      info.configured && info.kind !== 'none' && !info.provisioningBlocker;

    if (!canAutoSync) {
      this.enabled = false;
      this.rerunRequested = false;
      this.rerunImmediate = false;
      this.clearTimers();
      this.emit({
        enabled: false,
        kind: info.kind,
        state: info.provisioningBlocker ? 'blocked' : 'disabled',
        lastSyncAt: info.lastSyncAt,
        pendingOps: info.pendingOps,
        conflictCount: info.conflictCount,
        lastError: info.provisioningBlocker ?? info.lastError,
      });
      return;
    }

    this.enabled = true;
    this.emit({
      enabled: true,
      kind: info.kind,
      state: !this.deps.isOnline()
        ? 'offline'
        : this.inFlight
          ? 'syncing'
          : info.status === 'syncing'
            ? 'idle'
            : info.status,
      lastSyncAt: info.lastSyncAt,
      pendingOps: info.pendingOps,
      conflictCount: info.conflictCount,
      lastError: info.lastError,
    });
    this.startPollingIfEligible();

    if (triggerInitialSync && this.deps.isVisible()) {
      void this.triggerAuto('unlock');
    }
  }

  /** Not oluşturma/güncelleme/silme/ses ekleme/çakışma çözümü sonrası çağrılır. */
  notifyMutation(): void {
    if (!this.unlocked || !this.enabled) return;
    if (this.inFlight) {
      this.rerunRequested = true;
      return;
    }
    if (!this.deps.isVisible()) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.triggerAuto('mutation');
    }, this.debounceMs);
  }

  handleVisibilityChange(visible: boolean): void {
    if (!this.unlocked || !this.enabled) return;
    if (!visible) {
      this.clearTimers();
      return;
    }
    this.startPollingIfEligible();
    void this.triggerAuto('foreground');
  }

  handleOnline(): void {
    if (!this.unlocked || !this.enabled) return;
    this.consecutiveFailures = 0;
    this.nextAllowedAt = 0;
    if (this.deps.isVisible()) {
      void this.triggerAuto('online');
    }
  }

  handleOffline(): void {
    if (!this.unlocked || !this.enabled) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.emit({
      ...this.snapshot,
      state: 'offline',
      lastError: 'Ağ bağlantısı yok.',
    });
  }

  /** Manuel "Şimdi Eşitle" çağrısı — otomatik eşitleme ile aynı tek in-flight kilidini paylaşır. */
  async syncManual(): Promise<SyncReport> {
    if (!this.unlocked) {
      throw new Error('Kasa kilitli. Devam etmek için kilidi açın.');
    }
    this.consecutiveFailures = 0;
    this.nextAllowedAt = 0;
    // Eski bir oturumdan/ayardan kalan gerçek inFlight varsa önce onun bitmesini bekle.
    if (this.inFlight && this.inFlightEpoch !== this.epoch) {
      const waitEpoch = this.epoch;
      await this.inFlight.catch(() => undefined);
      if (!this.unlocked || this.epoch !== waitEpoch) {
        throw new Error('Kasa kilitli veya eşitleme ayarı değişti.');
      }
    }
    return this.runSingleFlight(true);
  }

  private async triggerAuto(
    reason: 'unlock' | 'mutation' | 'foreground' | 'online' | 'poll',
  ): Promise<void> {
    if (!this.unlocked || !this.enabled) return;
    if (!this.deps.isVisible()) return;
    if (!this.deps.isOnline()) {
      this.emit({
        ...this.snapshot,
        state: 'offline',
        lastError: 'Ağ bağlantısı yok.',
      });
      return;
    }
    if (reason !== 'online' && reason !== 'unlock' && this.now() < this.nextAllowedAt) {
      return;
    }
    if (this.inFlight) {
      // Eski oturumdan/ayardan kalan uçuş veya yeni yerel değişiklik için tek rerun kuyrukla.
      // Aynı epoch içinde zaten yürüyen uçuş, foreground/online tetiklerini zaten kapsar.
      if (this.inFlightEpoch !== this.epoch || reason === 'mutation') {
        this.rerunRequested = true;
        if (this.inFlightEpoch !== this.epoch) {
          this.rerunImmediate = true;
        }
      }
      return;
    }
    try {
      await this.runSingleFlight(false);
    } catch {
      // Hata snapshot içinde kullanıcıya görünür biçimde yansıtıldı
    }
  }

  private runSingleFlight(isManual: boolean): Promise<SyncReport> {
    if (this.inFlight && this.inFlightEpoch === this.epoch) {
      return this.inFlight;
    }
    const runEpoch = this.epoch;
    this.inFlightEpoch = runEpoch;
    const task = this.execute(runEpoch, isManual).finally(() => {
      // Gerçek backend promise'i bittiğinde her zaman single-flight kilidini serbest bırak.
      if (this.inFlight === task) {
        this.inFlight = null;
        this.inFlightEpoch = null;
      }
      if (this.rerunRequested && this.unlocked && this.enabled && this.deps.isVisible()) {
        const immediate = this.rerunImmediate;
        this.rerunRequested = false;
        this.rerunImmediate = false;
        if (immediate) {
          void this.triggerAuto('unlock');
        } else {
          this.notifyMutation();
        }
      }
    });
    this.inFlight = task;
    return task;
  }

  private async execute(runEpoch: number, isManual: boolean): Promise<SyncReport> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.enabled && runEpoch === this.epoch) {
      this.emit({ ...this.snapshot, state: 'syncing' });
    }

    let report: SyncReport;
    try {
      report = await this.deps.api.syncNow();
    } catch (err) {
      if (runEpoch !== this.epoch || !this.unlocked) {
        return { status: 'error', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0 };
      }
      const message = err instanceof Error ? err.message : 'Eşitleme başarısız.';
      this.applyBackoff();
      if (this.enabled) {
        this.emit({ ...this.snapshot, state: 'error', lastError: message });
      }
      if (isManual) {
        throw err;
      }
      return { status: 'error', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0, error: message };
    }

    // Kasa kilitlendiyse, yeniden açıldıysa veya ayar değiştiyse eski yanıtı tamamen yok say.
    if (runEpoch !== this.epoch || !this.unlocked) {
      return report;
    }

    let statusInfo: SyncStatusInfo | null = null;
    try {
      statusInfo = await this.deps.api.getStatus();
    } catch {
      statusInfo = null;
    }
    if (runEpoch !== this.epoch || !this.unlocked) {
      return report;
    }

    if (report.status === 'idle') {
      this.consecutiveFailures = 0;
      this.nextAllowedAt = 0;
    } else if (report.status === 'error' || report.status === 'offline') {
      this.applyBackoff();
    }

    const stillEnabled = statusInfo
      ? statusInfo.configured && statusInfo.kind !== 'none' && !statusInfo.provisioningBlocker
      : this.enabled;
    this.enabled = stillEnabled;

    this.emit({
      enabled: stillEnabled,
      kind: statusInfo?.kind ?? this.snapshot.kind,
      state: stillEnabled ? (report.status === 'syncing' ? 'idle' : report.status) : 'disabled',
      lastSyncAt: statusInfo?.lastSyncAt ?? this.snapshot.lastSyncAt,
      pendingOps: statusInfo?.pendingOps ?? report.pendingOps,
      conflictCount: statusInfo?.conflictCount ?? report.conflicts,
      lastError: report.error ?? statusInfo?.lastError,
    });

    if (stillEnabled && (report.pulled > 0 || report.conflicts > 0)) {
      await this.deps.onEntriesUpdated();
    }

    return report;
  }

  private applyBackoff(): void {
    this.consecutiveFailures += 1;
    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.min(this.consecutiveFailures - 1, 10),
    );
    this.nextAllowedAt = this.now() + delay;
  }
}
