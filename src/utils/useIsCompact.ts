import { useEffect, useState } from 'react';

const COMPACT_QUERY = '(max-width: 720px)';

/** Telefon genişliğindeki ekranlarda true döner; index.css'teki kırılma noktasıyla aynıdır. */
export function useIsCompact(): boolean {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_QUERY).matches);

  useEffect(() => {
    const query = window.matchMedia(COMPACT_QUERY);
    const onChange = () => setCompact(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return compact;
}
