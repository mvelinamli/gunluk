import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Lock,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Settings,
} from 'lucide-react';
import { CalendarMode, CalendarView } from './components/CalendarView';
import { DayPanel } from './components/DayPanel';
import { FullScreenEntryView } from './components/FullScreenEntryView';
import { LockScreen } from './components/LockScreen';
import { SearchModal } from './components/SearchModal';
import { SettingsModal } from './components/SettingsModal';
import { AutoSyncController, EntriesRefreshGuard } from './sync/autoSyncController';
import type { AutoSyncSnapshot } from './sync/autoSyncController';
import {
  formatTurkishDateLong,
  getTodayKey,
  parseDateKey,
  shiftDateKey,
  TURKISH_MONTHS,
} from './utils/date';
import { useIsCompact } from './utils/useIsCompact';
import type { AuthStatus, JournalEntry, VoiceAttachmentMeta } from './types/journal';

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [selectedDate, setSelectedDate] = useState<string>(getTodayKey);
  const [calendarMode, setCalendarMode] = useState<CalendarMode>('month');
  const [viewMonthYear, setViewMonthYear] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [showDaySidebar, setShowDaySidebar] = useState(false);
  const [entryPageState, setEntryPageState] = useState<{
    open: boolean;
    dateKey: string;
    entry: JournalEntry | null;
    mode: 'read' | 'edit' | 'create';
  }>({ open: false, dateKey: getTodayKey(), entry: null, mode: 'create' });

  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoSync, setAutoSync] = useState<AutoSyncSnapshot>({
    enabled: false,
    kind: 'none',
    state: 'disabled',
    lastSyncAt: null,
    pendingOps: 0,
    conflictCount: 0,
  });
  const autoSyncRef = useRef<AutoSyncController | null>(null);
  const entriesGuardRef = useRef<EntriesRefreshGuard>(new EntriesRefreshGuard());
  const isCompact = useIsCompact();

  // Android geri tuşu: açık olan en üstteki katmanı kapat; kapatılacak bir şey yoksa
  // olay işlenmeden kalır ve uygulama simge durumuna alınır.
  useEffect(() => {
    const onBack = (event: Event) => {
      if (document.querySelector('dialog.confirm-dialog[open]')) {
        return;
      }
      if (searchOpen) {
        setSearchOpen(false);
      } else if (settingsOpen) {
        setSettingsOpen(false);
      } else if (entryPageState.open) {
        setEntryPageState((prev) => ({ ...prev, open: false }));
      } else {
        return;
      }
      event.preventDefault();
    };
    window.addEventListener('gunluk:back', onBack);
    return () => window.removeEventListener('gunluk:back', onBack);
  }, [searchOpen, settingsOpen, entryPageState.open]);

  const loadEntries = useCallback(async () => {
    const token = entriesGuardRef.current.beginLoad();
    const list = await window.journalApi.journal.list();
    if (!entriesGuardRef.current.canCommit(token)) {
      return;
    }
    setEntries(list);
    // Açık bir okuma görünümü varsa güncel içeriği yansıt; edit/create taslağına asla dokunma.
    setEntryPageState((prev) => {
      if (!prev.open || prev.mode !== 'read' || !prev.entry) return prev;
      const updated = list.find((e) => e.id === prev.entry!.id);
      return updated ? { ...prev, entry: updated } : prev;
    });
  }, []);

  useEffect(() => {
    const controller = new AutoSyncController({
      api: window.journalApi.sync,
      isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
      isVisible: () =>
        typeof document === 'undefined' ? true : document.visibilityState === 'visible',
      onEntriesUpdated: () => loadEntries(),
      onSnapshotChange: setAutoSync,
    });
    autoSyncRef.current = controller;

    const onVisibility = () => {
      controller.handleVisibilityChange(document.visibilityState === 'visible');
    };
    const onFocus = () => {
      controller.handleVisibilityChange(true);
    };
    const onOnline = () => controller.handleOnline();
    const onOffline = () => controller.handleOffline();

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    window.journalApi.auth.status().then((s) => {
      setStatus(s);
      entriesGuardRef.current.setUnlocked(s.unlocked);
      if (s.unlocked) {
        void loadEntries();
        void controller.start();
      }
    });

    const unsubscribe = window.journalApi.auth.onLocked(() => {
      entriesGuardRef.current.setUnlocked(false);
      controller.stop();
      setEntries([]);
      setSearchOpen(false);
      setSettingsOpen(false);
      setEntryPageState((prev) => ({ ...prev, open: false }));
      setStatus((prev) => (prev ? { ...prev, unlocked: false } : prev));
    });

    return () => {
      unsubscribe();
      controller.stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [loadEntries]);

  const handleLock = useCallback(async () => {
    entriesGuardRef.current.setUnlocked(false);
    autoSyncRef.current?.stop();
    const nextStatus = await window.journalApi.auth.lock();
    setEntries([]);
    setSearchOpen(false);
    setSettingsOpen(false);
    setEntryPageState((prev) => ({ ...prev, open: false }));
    setStatus(nextStatus);
  }, []);

  // Inactivity auto-lock
  useEffect(() => {
    if (!status?.unlocked || !status.autoLockMinutes || status.autoLockMinutes <= 0) {
      return;
    }

    let timer: ReturnType<typeof setTimeout>;
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void handleLock();
      }, status.autoLockMinutes * 60 * 1000);
    };

    const events = ['mousedown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((ev) => window.addEventListener(ev, resetTimer, { passive: true }));
    resetTimer();

    return () => {
      clearTimeout(timer);
      events.forEach((ev) => window.removeEventListener(ev, resetTimer));
    };
  }, [status?.unlocked, status?.autoLockMinutes, handleLock]);

  const entriesByDate = useMemo(() => {
    const map: Record<string, JournalEntry[]> = {};
    for (const entry of entries) {
      if (!map[entry.date]) {
        map[entry.date] = [];
      }
      map[entry.date].push(entry);
    }
    for (const key of Object.keys(map)) {
      map[key].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    return map;
  }, [entries]);

  const entriesForSelectedDate = useMemo(
    () => entriesByDate[selectedDate] ?? [],
    [entriesByDate, selectedDate],
  );

  const handleAuthenticated = async (nextStatus: AuthStatus) => {
    setStatus(nextStatus);
    entriesGuardRef.current.setUnlocked(nextStatus.unlocked);
    if (nextStatus.unlocked) {
      await loadEntries();
      void autoSyncRef.current?.start();
    }
  };

  const handleSaveEntry = async (payload: {
    id?: string;
    date: string;
    title: string;
    body: string;
    voiceNote?: VoiceAttachmentMeta | null;
  }) => {
    entriesGuardRef.current.invalidate();
    if (payload.id) {
      const updated = await window.journalApi.journal.update({
        id: payload.id,
        title: payload.title,
        body: payload.body,
        voiceNote: payload.voiceNote,
      });
      entriesGuardRef.current.invalidate();
      setEntries((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } else {
      const created = await window.journalApi.journal.create({
        date: payload.date,
        title: payload.title,
        body: payload.body,
        voiceNote: payload.voiceNote,
      });
      entriesGuardRef.current.invalidate();
      setEntries((prev) => [created, ...prev]);
    }
    autoSyncRef.current?.notifyMutation();
  };

  const handleDelete = async (id: string) => {
    entriesGuardRef.current.invalidate();
    await window.journalApi.journal.delete(id);
    entriesGuardRef.current.invalidate();
    setEntries((prev) => prev.filter((item) => item.id !== id));
    autoSyncRef.current?.notifyMutation();
  };

  const handlePrev = () => {
    if (calendarMode === 'year') {
      setViewMonthYear((prev) => ({ ...prev, year: prev.year - 1 }));
    } else if (calendarMode === 'month') {
      setViewMonthYear((prev) =>
        prev.month === 0
          ? { year: prev.year - 1, month: 11 }
          : { year: prev.year, month: prev.month - 1 },
      );
    } else if (calendarMode === 'week') {
      const nextKey = shiftDateKey(selectedDate, -7);
      const d = parseDateKey(nextKey);
      setSelectedDate(nextKey);
      setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
    } else {
      const nextKey = shiftDateKey(selectedDate, -1);
      const d = parseDateKey(nextKey);
      setSelectedDate(nextKey);
      setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
    }
  };

  const handleNext = () => {
    if (calendarMode === 'year') {
      setViewMonthYear((prev) => ({ ...prev, year: prev.year + 1 }));
    } else if (calendarMode === 'month') {
      setViewMonthYear((prev) =>
        prev.month === 11
          ? { year: prev.year + 1, month: 0 }
          : { year: prev.year, month: prev.month + 1 },
      );
    } else if (calendarMode === 'week') {
      const nextKey = shiftDateKey(selectedDate, 7);
      const d = parseDateKey(nextKey);
      setSelectedDate(nextKey);
      setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
    } else {
      const nextKey = shiftDateKey(selectedDate, 1);
      const d = parseDateKey(nextKey);
      setSelectedDate(nextKey);
      setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
    }
  };

  const handleToday = () => {
    const now = new Date();
    setSelectedDate(getTodayKey());
    setViewMonthYear({ year: now.getFullYear(), month: now.getMonth() });
  };

  if (!status) {
    return (
      <div className="app-loading">
        <span>Yükleniyor...</span>
      </div>
    );
  }

  if (!status.unlocked) {
    return <LockScreen status={status} onAuthenticated={handleAuthenticated} />;
  }

  if (entryPageState.open) {
    return (
      <FullScreenEntryView
        dateKey={entryPageState.dateKey}
        entry={entryPageState.entry}
        initialMode={entryPageState.mode}
        isMac={status.platform === 'darwin'}
        onSave={handleSaveEntry}
        onDelete={handleDelete}
        onBack={() => setEntryPageState((prev) => ({ ...prev, open: false }))}
      />
    );
  }

  // Telefonda ay/hafta ızgarası yalnızca işaret gösterir; seçili günün notları altında listelenir.
  const showCompactDayList = isCompact && (calendarMode === 'month' || calendarMode === 'week');

  const headerTitle =
    calendarMode === 'year' ? (
      <span className="cal-title-bold">{viewMonthYear.year}</span>
    ) : calendarMode === 'day' ? (
      <span className="cal-title-bold">{formatTurkishDateLong(selectedDate)}</span>
    ) : (
      <>
        <span className="cal-title-bold">{TURKISH_MONTHS[viewMonthYear.month]}</span>{' '}
        <span className="cal-title-light">{viewMonthYear.year}</span>
      </>
    );

  return (
    <div className="app-shell">
      <header className={`cal-topbar ${status.platform === 'darwin' ? 'is-mac' : ''}`}>
        <div className="cal-topbar-left">
          <div className="cal-pill-group">
            {!isCompact && (
              <button
                type="button"
                className={`cal-pill-icon ${showDaySidebar ? 'is-active' : ''}`}
                onClick={() => setShowDaySidebar((prev) => !prev)}
                title="Seçili gün listesini göster/gizle"
                aria-label="Seçili gün listesini göster/gizle"
              >
                <PanelRight size={16} />
              </button>
            )}
            <button
              type="button"
              className="cal-pill-icon"
              onClick={() => setSettingsOpen(true)}
              title="Ayarlar ve Güvenlik"
              aria-label="Ayarlar"
            >
              <Settings size={16} />
            </button>
            <button
              type="button"
              className="cal-pill-icon"
              onClick={handleLock}
              title="Uygulamayı kilitle"
              aria-label="Kilitle"
            >
              <Lock size={15} />
            </button>
          </div>

          <button
            type="button"
            className="cal-circle-btn"
            title="Seçili güne yeni günlük notu ekle"
            aria-label="Yeni günlük notu"
            onClick={() =>
              setEntryPageState({
                open: true,
                dateKey: selectedDate,
                entry: null,
                mode: 'create',
              })
            }
          >
            <Plus size={17} />
          </button>
        </div>

        <div className="cal-segmented" role="tablist" aria-label="Takvim görünümü">
          {(
            [
              { id: 'day', label: 'Gün' },
              { id: 'week', label: 'Hafta' },
              { id: 'month', label: 'Ay' },
              { id: 'year', label: 'Yıl' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={calendarMode === tab.id}
              className={`cal-segment-btn ${calendarMode === tab.id ? 'is-active' : ''}`}
              onClick={() => setCalendarMode(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="cal-topbar-right">
          {autoSync.enabled && (
            <button
              type="button"
              className={`sync-pill sync-pill-${autoSync.state}`}
              onClick={() => void autoSyncRef.current?.syncManual().catch(() => undefined)}
              disabled={autoSync.state === 'syncing'}
              title={
                autoSync.lastError ??
                (autoSync.lastSyncAt
                  ? `Son eşitleme: ${new Date(autoSync.lastSyncAt).toLocaleTimeString('tr-TR')}`
                  : 'Şimdi eşitle')
              }
              aria-label="Eşitleme durumu"
            >
              {autoSync.state === 'syncing' ? (
                <RefreshCw size={13} className="sync-spin" />
              ) : autoSync.state === 'offline' ? (
                <CloudOff size={13} />
              ) : (
                <Cloud size={13} />
              )}
              <span>
                {autoSync.state === 'syncing'
                  ? 'Eşitleniyor'
                  : autoSync.state === 'offline'
                    ? 'Çevrimdışı'
                    : autoSync.conflictCount > 0
                      ? `Çakışma (${autoSync.conflictCount})`
                      : autoSync.state === 'error'
                        ? 'Hata'
                        : 'Eşitlendi'}
              </span>
            </button>
          )}
          <button
            type="button"
            className="cal-circle-btn"
            onClick={() => setSearchOpen(true)}
            title="Geçmiş günlüklerde ara"
            aria-label="Ara"
          >
            <Search size={16} />
          </button>
        </div>
      </header>

      <div className="cal-subheader">
        <h1 className="cal-main-title">{headerTitle}</h1>

        <div className="cal-nav-pill">
          <button
            type="button"
            className="cal-nav-arrow"
            onClick={handlePrev}
            aria-label="Önceki"
          >
            <ChevronLeft size={16} />
          </button>
          <button type="button" className="cal-nav-today" onClick={handleToday}>
            Bugün
          </button>
          <button
            type="button"
            className="cal-nav-arrow"
            onClick={handleNext}
            aria-label="Sonraki"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>

      <main
        className={[
          'cal-workspace',
          showDaySidebar && !isCompact && 'with-sidebar',
          showCompactDayList && 'with-day-list',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <CalendarView
          mode={calendarMode}
          viewYear={viewMonthYear.year}
          viewMonth={viewMonthYear.month}
          selectedDate={selectedDate}
          entriesByDate={entriesByDate}
          onSelectDate={(dateKey) => {
            setSelectedDate(dateKey);
            const d = parseDateKey(dateKey);
            if (calendarMode === 'month') {
              setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
            }
          }}
          onOpenEntry={(entry) =>
            setEntryPageState({
              open: true,
              dateKey: entry.date,
              entry,
              mode: 'read',
            })
          }
          onCreateForDate={(dateKey) =>
            setEntryPageState({
              open: true,
              dateKey,
              entry: null,
              mode: 'create',
            })
          }
          onSelectMonthFromYear={(year, month) => {
            setViewMonthYear({ year, month });
            setCalendarMode('month');
          }}
        />

        {showCompactDayList && (
          <CalendarView
            mode="day"
            viewYear={viewMonthYear.year}
            viewMonth={viewMonthYear.month}
            selectedDate={selectedDate}
            entriesByDate={entriesByDate}
            onSelectDate={setSelectedDate}
            onOpenEntry={(entry) =>
              setEntryPageState({ open: true, dateKey: entry.date, entry, mode: 'read' })
            }
            onCreateForDate={(dateKey) =>
              setEntryPageState({ open: true, dateKey, entry: null, mode: 'create' })
            }
            onSelectMonthFromYear={() => undefined}
          />
        )}

        {showDaySidebar && !isCompact && (
          <aside className="cal-sidebar-drawer">
            <DayPanel
              selectedDate={selectedDate}
              entries={entriesForSelectedDate}
              onCreate={async (payload) => handleSaveEntry(payload)}
              onUpdate={async (payload) =>
                handleSaveEntry({ ...payload, date: selectedDate })
              }
              onDelete={handleDelete}
            />
          </aside>
        )}
      </main>

      <SearchModal
        open={searchOpen}
        entries={entries}
        onSelectEntry={(entry) => {
          setSelectedDate(entry.date);
          const d = parseDateKey(entry.date);
          setViewMonthYear({ year: d.getFullYear(), month: d.getMonth() });
          setEntryPageState({
            open: true,
            dateKey: entry.date,
            entry,
            mode: 'read',
          });
        }}
        onClose={() => setSearchOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        status={status}
        onUpdateStatus={setStatus}
        onEntriesChanged={() => void loadEntries()}
        onSyncConfigChanged={() => void autoSyncRef.current?.refreshConfig(true)}
        onManualSync={() =>
          autoSyncRef.current
            ? autoSyncRef.current.syncManual()
            : window.journalApi.sync.syncNow()
        }
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}

export default App;
