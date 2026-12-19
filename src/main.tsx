import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import type { JournalApi } from './types/journal';
import './index.css';

async function bootstrap() {
  // Electron'da journalApi preload tarafından sağlanır. Mobilde (Capacitor) ve
  // düz tarayıcıda aynı sözleşmenin cihaz üstü uygulaması yüklenir.
  const host = window as { journalApi?: JournalApi };
  if (!host.journalApi) {
    const { createMobileJournalApi } = await import('./mobile/api');
    host.journalApi = createMobileJournalApi();
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void bootstrap();
