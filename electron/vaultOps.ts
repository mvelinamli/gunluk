// Masaüstü ve mobil depolamanın paylaştığı, saf kasa durumu işlemleri.
// Not oluşturma/güncelleme/silme; sürüm sayacı, tombstone ve ses eki kurallarını tek yerde tutar.
import { DATE_KEY_REGEX, getLocalDateKey, normalizeEntryInput } from './vaultCore';
import type { EntryTombstone, JournalEntry, VaultState } from './vaultCore';
import { VoiceError, isValidVoiceMeta } from './voiceCore';
import type { VoiceAttachmentMeta } from './voiceCore';

export interface OpContext {
  deviceId: string;
  now: Date;
  newId: () => string;
}

export const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export function assertSafeId(id: string): void {
  if (!SAFE_ID_REGEX.test(id)) {
    throw new Error('Geçersiz kayıt kimliği.');
  }
}

export function emptyVaultState(): VaultState {
  return { schemaVersion: 2, entries: [], tombstones: [], conflicts: [] };
}

export function isVoiceReferenced(state: VaultState, voiceId: string): boolean {
  return (
    state.entries.some((e) => e.voiceNote?.id === voiceId) ||
    state.conflicts.some(
      (c) =>
        !c.resolved &&
        (c.localEntry.voiceNote?.id === voiceId || c.remoteEntry.voiceNote?.id === voiceId),
    )
  );
}

export function totalVoiceBytes(state: VaultState): number {
  return state.entries.reduce((sum, e) => sum + (e.voiceNote?.sizeBytes ?? 0), 0);
}

export function createEntryInState(
  state: VaultState,
  input: { date?: string; title: string; body: string; voiceNote?: VoiceAttachmentMeta | null },
  ctx: OpContext,
): { state: VaultState; entry: JournalEntry } {
  if (input.voiceNote && !isValidVoiceMeta(input.voiceNote)) {
    throw new VoiceError('UNSUPPORTED_FORMAT');
  }
  const { title, body } = normalizeEntryInput(input, { allowEmptyBody: Boolean(input.voiceNote) });
  const timestamp = ctx.now.toISOString();
  const entry: JournalEntry = {
    id: ctx.newId(),
    date: input.date && DATE_KEY_REGEX.test(input.date) ? input.date : getLocalDateKey(ctx.now),
    title,
    body,
    createdAt: timestamp,
    updatedAt: timestamp,
    revision: 1,
    deviceId: ctx.deviceId,
    ...(input.voiceNote ? { voiceNote: input.voiceNote } : {}),
  };
  return { state: { ...state, entries: [...state.entries, entry] }, entry };
}

export function updateEntryInState(
  state: VaultState,
  input: { id: string; title: string; body: string; voiceNote?: VoiceAttachmentMeta | null },
  ctx: OpContext,
): { state: VaultState; entry: JournalEntry; removedVoiceId?: string } {
  const index = state.entries.findIndex((e) => e.id === input.id);
  if (index === -1) {
    throw new Error('Günlük kaydı bulunamadı.');
  }
  const current = state.entries[index];
  if (input.voiceNote && !isValidVoiceMeta(input.voiceNote)) {
    throw new VoiceError('UNSUPPORTED_FORMAT');
  }
  // undefined: mevcut ses ekini koru; null: kaldır; nesne: değiştir.
  const nextVoice = input.voiceNote === undefined ? current.voiceNote : (input.voiceNote ?? undefined);
  const { title, body } = normalizeEntryInput(input, { allowEmptyBody: Boolean(nextVoice) });

  const { voiceNote: _old, ...rest } = current;
  const entry: JournalEntry = {
    ...rest,
    title,
    body,
    updatedAt: ctx.now.toISOString(),
    revision: (current.revision ?? 0) + 1,
    deviceId: ctx.deviceId,
    ...(nextVoice ? { voiceNote: nextVoice } : {}),
  };
  const entries = [...state.entries];
  entries[index] = entry;
  const next: VaultState = { ...state, entries };

  const oldId = current.voiceNote?.id;
  const removedVoiceId =
    oldId && oldId !== nextVoice?.id && !isVoiceReferenced(next, oldId) ? oldId : undefined;
  return { state: next, entry, removedVoiceId };
}

export function deleteEntryInState(
  state: VaultState,
  id: string,
  ctx: OpContext,
): { state: VaultState; removedVoiceId?: string } {
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) {
    throw new Error('Silinecek günlük kaydı bulunamadı.');
  }
  const tombstone: EntryTombstone = {
    id,
    deletedAt: ctx.now.toISOString(),
    deviceId: ctx.deviceId,
    revision: (entry.revision ?? 0) + 1,
  };
  const next: VaultState = {
    ...state,
    entries: state.entries.filter((e) => e.id !== id),
    tombstones: [...state.tombstones.filter((t) => t.id !== id), tombstone],
  };
  const voiceId = entry.voiceNote?.id;
  return {
    state: next,
    removedVoiceId: voiceId && !isVoiceReferenced(next, voiceId) ? voiceId : undefined,
  };
}
