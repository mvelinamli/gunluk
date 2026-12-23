import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JournalStorage } from '../electron/storage';
import { SyncEngine } from '../electron/syncCore';
import { InMemoryFakeSyncProvider } from '../electron/syncProviders';
import { createSyntheticWavAudio } from '../electron/voiceCore';
import { MobileJournalStorage } from '../src/mobile/storage';
import type { FileStore } from '../src/mobile/storage';
import {
  AutoSyncController,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  DEFAULT_AUTO_SYNC_POLL_MS,
  EntriesRefreshGuard,
} from '../src/sync/autoSyncController';
import type { AutoSyncApi, AutoSyncSnapshot } from '../src/sync/autoSyncController';
import type { SyncReport, SyncStatusInfo } from '../src/types/journal';

function memoryFiles(): FileStore {
  const data = new Map<string, string>();
  return {
    read: async (n) => data.get(n) ?? null,
    write: async (n, c) => {
      data.set(n, c);
    },
    remove: async (n) => {
      data.delete(n);
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-01T10:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AutoSyncController (fake timers)', () => {
  it('varsayılan kapalı (kind: none) iken hiç eşitleme çağrısı yapmaz', async () => {
    const syncNow = vi.fn<() => Promise<SyncReport>>();
    const api: AutoSyncApi = {
      getStatus: async (): Promise<SyncStatusInfo> => ({
        configured: false,
        kind: 'none',
        status: 'idle',
        lastSyncAt: null,
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow,
    };
    const snapshots: AutoSyncSnapshot[] = [];
    const ctrl = new AutoSyncController({
      api,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated: vi.fn(),
      onSnapshotChange: (s) => snapshots.push(s),
    });

    await ctrl.start();
    ctrl.notifyMutation();
    ctrl.handleVisibilityChange(true);
    ctrl.handleOnline();
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS * 2);

    expect(syncNow).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().enabled).toBe(false);
    expect(ctrl.getSnapshot().state).toBe('disabled');
  });

  it('ardışık CRUD değişikliklerini tek debounce ile birleştirir ve tek in-flight + rerun korur', async () => {
    const first = deferred<SyncReport>();
    const second = deferred<SyncReport>();
    let calls = 0;
    const api: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'cloudkit',
        status: 'idle',
        lastSyncAt: '2026-07-01T10:00:00Z',
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow: async () => {
        calls += 1;
        if (calls === 1) return first.promise;
        if (calls === 2) return second.promise;
        return { status: 'idle', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0 };
      },
    };

    const ctrl = new AutoSyncController({
      api,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated: vi.fn(),
      onSnapshotChange: vi.fn(),
    });

    // start() ilk eşitlemeyi başlatır (call #1 in-flight)
    await ctrl.start();
    expect(calls).toBe(1);

    // Aynı anda manuel çağrı yeni bir in-flight başlatmaz, aynı promise'i paylaşır
    const manualPromise = ctrl.syncManual();
    expect(calls).toBe(1);

    // In-flight sırasında 3 CRUD değişikliği gelir → tek rerun kuyruklanır
    ctrl.notifyMutation();
    ctrl.notifyMutation();
    ctrl.notifyMutation();
    expect(calls).toBe(1);

    first.resolve({ status: 'idle', pulled: 0, pushed: 1, conflicts: 0, pendingOps: 0 });
    await manualPromise;

    // Debounce süresi dolunca tek takip eşitlemesi çalışır (call #2)
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS);
    expect(calls).toBe(2);

    second.resolve({ status: 'idle', pulled: 0, pushed: 1, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(10);
    ctrl.stop();
  });

  it('kilitlendiğinde (stop) bekleyen eski yanıtı yok sayar ve UI üzerine yazmaz', async () => {
    const slowSync = deferred<SyncReport>();
    const onEntriesUpdated = vi.fn();
    const api: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'cloudkit',
        status: 'idle',
        lastSyncAt: null,
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow: () => slowSync.promise,
    };

    const ctrl = new AutoSyncController({
      api,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated,
      onSnapshotChange: vi.fn(),
    });

    await ctrl.start();
    // Eşitleme sürerken kasa kilitlendi
    ctrl.stop();
    expect(ctrl.getSnapshot().state).toBe('disabled');

    // Eski yanıt geç gelse bile UI yenilenmez
    slowSync.resolve({ status: 'idle', pulled: 5, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS * 2);

    expect(onEntriesUpdated).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().state).toBe('disabled');
  });

  it('arka planda yoklamayı durdurur, ön plana gelince ve çevrimiçi olunca geri çekilmeyi sıfırlayıp dener', async () => {
    let online = false;
    let visible = true;
    let syncCalls = 0;
    let failNext = false;

    const api: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'webdav',
        status: failNext ? 'error' : 'idle',
        lastSyncAt: null,
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow: async () => {
        syncCalls += 1;
        if (failNext) {
          return {
            status: 'error',
            pulled: 0,
            pushed: 0,
            conflicts: 0,
            pendingOps: 1,
            error: 'Geçici hata',
          };
        }
        return { status: 'idle', pulled: 1, pushed: 0, conflicts: 0, pendingOps: 0 };
      },
    };

    const onEntriesUpdated = vi.fn();
    const ctrl = new AutoSyncController({
      api,
      isOnline: () => online,
      isVisible: () => visible,
      onEntriesUpdated,
      onSnapshotChange: vi.fn(),
      baseBackoffMs: 60_000,
    });

    // Çevrimdışı açılış: ağ çağrısı yapılmaz
    await ctrl.start();
    expect(syncCalls).toBe(0);
    expect(ctrl.getSnapshot().state).toBe('offline');

    // Çevrimiçi olunca hemen eşitler (hata ile backoff'a girsin)
    online = true;
    failNext = true;
    ctrl.handleOnline();
    await vi.advanceTimersByTimeAsync(10);
    expect(syncCalls).toBe(1);
    expect(ctrl.getSnapshot().state).toBe('error');

    // Backoff (60s) dolmadan 45s poll yeni çağrı yapmaz
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS);
    expect(syncCalls).toBe(1);

    // Arka plana gidince zamanlayıcılar durur
    visible = false;
    ctrl.handleVisibilityChange(false);
    failNext = false;
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS * 3);
    expect(syncCalls).toBe(1);

    // Ön plana gelip çevrimiçi yeniden bağlanınca backoff sıfırlanır ve çeker
    visible = true;
    ctrl.handleVisibilityChange(true);
    ctrl.handleOnline();
    await vi.advanceTimersByTimeAsync(10);
    expect(syncCalls).toBe(2);
    expect(onEntriesUpdated).toHaveBeenCalledTimes(1);
    ctrl.stop();
  });
});

describe('iki cihaz arası uçtan uca otomatik eşitleme (sentetik)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gunluk-autosync-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Mac CRUD debounce ile yükler, iPhone periyodik yoklamada çeker; eşzamanlı düzenleme çakışmasını görünür kılar', async () => {
    const provider = new InMemoryFakeSyncProvider();
    const mac = new JournalStorage(path.join(dir, 'mac'));
    mac.setup('ortak-parola');
    mac.saveSyncConfig({ kind: 'cloudkit' });

    const macEngine = new SyncEngine({
      provider,
      adapter: mac.createSyncAdapter(),
      crypto: mac.createSyncCrypto(),
      deviceId: mac.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    const macApi: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'cloudkit',
        status: mac.getSyncState().status,
        lastSyncAt: mac.getSyncState().lastSyncAt,
        pendingOps: mac.getSyncState().outbox.length,
        conflictCount: mac.listConflicts().length,
      }),
      syncNow: () => macEngine.syncOnce(),
    };

    const macCtrl = new AutoSyncController({
      api: macApi,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated: vi.fn(),
      onSnapshotChange: vi.fn(),
    });
    await macCtrl.start();
    await vi.advanceTimersByTimeAsync(10);

    // iPhone aynı kasaya katılır
    const iphone = new MobileJournalStorage(memoryFiles());
    await iphone.joinFromSyncHeader('ortak-parola', provider.header!);
    await iphone.saveSyncConfig({ kind: 'cloudkit' });
    const iphoneEngine = new SyncEngine({
      provider,
      adapter: iphone.createSyncAdapter(),
      crypto: iphone.createSyncCrypto(),
      deviceId: await iphone.getDeviceId(),
      newId: () => nodeCrypto.randomUUID(),
    });
    const iphoneApi: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'cloudkit',
        status: (await iphone.getSyncState()).status,
        lastSyncAt: (await iphone.getSyncState()).lastSyncAt,
        pendingOps: (await iphone.getSyncState()).outbox.length,
        conflictCount: (await iphone.listConflicts()).length,
      }),
      syncNow: () => iphoneEngine.syncOnce(),
    };
    const iphoneUpdated = deferred<void>();
    const iphoneRefreshes = vi.fn(() => {
      iphoneUpdated.resolve();
    });
    const iphoneCtrl = new AutoSyncController({
      api: iphoneApi,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated: iphoneRefreshes,
      onSnapshotChange: vi.fn(),
    });
    await iphoneCtrl.start();
    await vi.advanceTimersByTimeAsync(10);

    // 1) Mac sesli not oluşturur → debounce sonrası otomatik yüklenir
    const wav = createSyntheticWavAudio(250);
    const voice = mac.saveVoiceAudio(wav, {
      mimeType: 'audio/mp4',
      durationMs: 250,
      transcriptStatus: 'local',
    });
    const entry = mac.createEntry({ title: 'Otomatik Sesli Not', body: 'v1', voiceNote: voice });
    macCtrl.notifyMutation();
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS + 10);
    expect(provider.log.length).toBeGreaterThanOrEqual(1);

    // 2) iPhone 45sn yoklamasında otomatik çeker (WebCrypto async tamamlanmasını bekle)
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS + 10);
    await iphoneUpdated.promise;
    await vi.advanceTimersByTimeAsync(1);
    expect((await iphone.listEntries()).map((e) => e.title)).toEqual(['Otomatik Sesli Not']);
    expect(Buffer.from((await iphone.loadVoiceAudio(voice.id)).bytes).equals(Buffer.from(wav))).toBe(true);
    expect(iphoneRefreshes).toHaveBeenCalled();

    // 3) İki cihaz eşzamanlı düzenler → çakışma görünür olur, veri kaybı olmaz
    vi.advanceTimersByTime(1000);
    mac.updateEntry({ id: entry.id, title: 'Mac Sürümü', body: 'Mac metni' });
    vi.advanceTimersByTime(500);
    await iphone.updateEntry({ id: entry.id, title: 'iPhone Sürümü', body: 'iPhone metni' });

    await macCtrl.syncManual();
    await iphoneCtrl.syncManual();
    expect(iphoneCtrl.getSnapshot().conflictCount).toBe(1);
    expect(await iphone.listConflicts()).toHaveLength(1);

    macCtrl.stop();
    iphoneCtrl.stop();
  });
});

describe('son denetim: true single-flight, config switch race ve EntriesRefreshGuard', () => {
  it('slow sync → stop → hemen start: eski bitmeden ikinci sync başlamaz, bitince eski yok sayılır ve tek yeni sync çalışır', async () => {
    const first = deferred<SyncReport>();
    const second = deferred<SyncReport>();
    let calls = 0;
    const onEntriesUpdated = vi.fn();

    const api: AutoSyncApi = {
      getStatus: async () => ({
        configured: true,
        kind: 'cloudkit',
        status: 'idle',
        lastSyncAt: '2026-07-01T10:00:00Z',
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow: async () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    };

    const ctrl = new AutoSyncController({
      api,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated,
      onSnapshotChange: vi.fn(),
    });

    await ctrl.start();
    expect(calls).toBe(1);

    // Kilitlenip hemen geri açılıyor; ilk backend promise hâlâ bitmedi!
    ctrl.stop();
    await ctrl.start();
    expect(calls).toBe(1); // İkinci eşzamanlı sync başlatılmamalı!

    // İlk (eski epoch) yanıt çözülür → eski sonuç yok sayılır, ardından yeni oturum için tek rerun başlar
    first.resolve({ status: 'idle', pulled: 5, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(10);

    expect(onEntriesUpdated).not.toHaveBeenCalled();
    expect(calls).toBe(2);

    // Yeni oturumun yanıtı çözülünce UI güncellenir
    second.resolve({ status: 'idle', pulled: 1, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(onEntriesUpdated).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    ctrl.stop();
  });

  it('config disable ve provider switch yarışı: eski yanıt yeni ayarı ezmez, disable sonrası rerun olmaz', async () => {
    const slowWebdav = deferred<SyncReport>();
    const nextCloudkit = deferred<SyncReport>();
    let kind: 'none' | 'webdav' | 'cloudkit' = 'webdav';
    let calls = 0;
    const onEntriesUpdated = vi.fn();

    const api: AutoSyncApi = {
      getStatus: async () => ({
        configured: kind !== 'none',
        kind,
        status: 'idle',
        lastSyncAt: null,
        pendingOps: 0,
        conflictCount: 0,
      }),
      syncNow: async () => {
        calls += 1;
        return calls === 1 ? slowWebdav.promise : nextCloudkit.promise;
      },
    };

    const ctrl = new AutoSyncController({
      api,
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated,
      onSnapshotChange: vi.fn(),
    });

    // 1) WebDAV in-flight iken kullanıcı eşitlemeyi kapatır (kind: none)
    await ctrl.start();
    expect(calls).toBe(1);

    kind = 'none';
    await ctrl.refreshConfig(false);
    expect(ctrl.getSnapshot().state).toBe('disabled');

    slowWebdav.resolve({ status: 'idle', pulled: 3, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_POLL_MS);
    expect(onEntriesUpdated).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    expect(ctrl.getSnapshot().state).toBe('disabled');

    // 2) Provider switch: WebDAV → CloudKit in-flight yarışında tek yeni uçuş
    const slow2 = deferred<SyncReport>();
    const cloud2 = deferred<SyncReport>();
    let switchCalls = 0;
    let switchKind: 'webdav' | 'cloudkit' = 'webdav';
    const switchCtrl = new AutoSyncController({
      api: {
        getStatus: async () => ({
          configured: true,
          kind: switchKind,
          status: 'idle',
          lastSyncAt: null,
          pendingOps: 0,
          conflictCount: 0,
        }),
        syncNow: async () => {
          switchCalls += 1;
          return switchCalls === 1 ? slow2.promise : cloud2.promise;
        },
      },
      isOnline: () => true,
      isVisible: () => true,
      onEntriesUpdated: vi.fn(),
      onSnapshotChange: vi.fn(),
    });

    await switchCtrl.start();
    expect(switchCalls).toBe(1);
    switchKind = 'cloudkit';
    await switchCtrl.refreshConfig(true);
    expect(switchCalls).toBe(1); // Eski bitmeden yenisi başlamaz
    expect(switchCtrl.getSnapshot().kind).toBe('cloudkit');

    slow2.resolve({ status: 'idle', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(switchCalls).toBe(2); // Eski bitince CloudKit için tek yeni uçuş

    cloud2.resolve({ status: 'idle', pulled: 0, pushed: 0, conflicts: 0, pendingOps: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(switchCtrl.getSnapshot().kind).toBe('cloudkit');
    switchCtrl.stop();
    ctrl.stop();
  });

  it('EntriesRefreshGuard: kilit veya CRUD sırasında dönen eski loadEntries yanıtını engeller', () => {
    const guard = new EntriesRefreshGuard();
    guard.setUnlocked(true);

    // Kilitlenme yarışı
    const t1 = guard.beginLoad();
    expect(guard.canCommit(t1)).toBe(true);
    guard.setUnlocked(false);
    expect(guard.canCommit(t1)).toBe(false);

    // Yeniden açılışta eski token hâlâ geçersiz
    guard.setUnlocked(true);
    expect(guard.canCommit(t1)).toBe(false);

    // CRUD yarışı
    const t2 = guard.beginLoad();
    guard.invalidate();
    expect(guard.canCommit(t2)).toBe(false);

    // Temiz yükleme geçerli
    const t3 = guard.beginLoad();
    expect(guard.canCommit(t3)).toBe(true);
  });
});
