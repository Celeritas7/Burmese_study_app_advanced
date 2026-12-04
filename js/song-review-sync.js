// Phase 4D: optional private sync for Song & Chants reviews only.
// OL-3C candidate: share this Auth client with the verified Study REST adapter.
import { createVerifiedTechnicalClient, observeVerifiedUser } from './technical-session.mjs';
import { SONG_REVIEW_ACCOUNT_KEY, mergeSongReviewRecords, readAllSongReviewQueue, replaceSongReviewQueue,
  switchSongReviewAccount } from './song-review-queue.js';

export const SONG_REVIEW_TABLE = 'burmese_app_song_review_state';
const AUTH_SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.57.0/+esm';

export const fromCloudRecord = row => ({
  wordId: String(row.word_id), songId: row.song_id,
  dueAt: new Date(row.due_at).toISOString(),
  masteryLevel: row.mastery_level, attempts: row.attempts,
  removed: row.removed, updatedAt: new Date(row.updated_at).toISOString()
});

export const toCloudRecord = row => ({
  word_id: row.wordId, song_id: row.songId, due_at: row.dueAt,
  mastery_level: row.masteryLevel, attempts: row.attempts,
  removed: row.removed, updated_at: row.updatedAt
});

function expectData(result, action) {
  if (result.error) throw new Error(`${action}: ${result.error.message || 'Server unavailable'}`);
  return result.data || [];
}

// Dependency-injected to test failures, concurrent local edits and safe merging.
export async function syncSongReviewData(client, storage, userId, isCurrent = () => true) {
  if (!userId) throw new Error('Sign in before syncing reviews');
  if (storage.getItem(SONG_REVIEW_ACCOUNT_KEY) !== userId)
    throw new Error('The local review owner is unconfirmed. Reviews stay on this device.');
  const checkAccount = () => {
    if (!isCurrent() || storage.getItem(SONG_REVIEW_ACCOUNT_KEY) !== userId)
      throw new Error('Account changed during sync');
  };
  const readRemote = async () => expectData(await client.from(SONG_REVIEW_TABLE)
    .select('word_id,song_id,due_at,mastery_level,attempts,removed,updated_at')
    .eq('user_id', userId), 'Download song reviews').map(fromCloudRecord);

  const remote = await readRemote();
  checkAccount();
  const local = readAllSongReviewQueue(storage);
  const merged = mergeSongReviewRecords(local, remote);
  const remoteById = new Map(remote.map(row => [row.wordId, row]));
  const pending = merged.filter(row => !remoteById.has(row.wordId) ||
    row.updatedAt > remoteById.get(row.wordId).updatedAt);

  // The SQL RPC derives user_id from auth.uid(), not from client-supplied data,
  // and updates only when incoming.updated_at is newer (including tombstones).
  for (let i = 0; i < pending.length; i += 400) {
    checkAccount();
    expectData(await client.rpc('burmese_merge_song_reviews', {
      p_rows: pending.slice(i, i + 400).map(toCloudRecord)
    }), 'Upload song reviews');
  }

  // Re-read cloud and local after uploads. A second device—or this tab—may have
  // changed a review while our first request was in flight.
  const confirmed = await readRemote();
  checkAccount();
  const latestLocal = readAllSongReviewQueue(storage);
  const resolved = mergeSongReviewRecords(latestLocal, confirmed);
  if (!replaceSongReviewQueue(storage, resolved)) {
    throw new Error('Cannot save synced reviews on this device');
  }
  const confirmedById = new Map(confirmed.map(row => [row.wordId, row]));
  return {
    uploaded: pending.length,
    total: resolved.filter(row => !row.removed).length,
    needsRetry: resolved.some(row => !confirmedById.has(row.wordId) ||
      row.updatedAt > confirmedById.get(row.wordId).updatedAt)
  };
}

export class SongReviewCloudSync {
  constructor(storage = localStorage, sdkLoader = () => import(AUTH_SDK)) {
    this.storage = storage;
    this.sdkLoader = sdkLoader;
    this.client = null;
    this.user = null;
    this.status = 'local';
    this.message = '';
    this.lastSynced = null;
    this.listeners = new Set();
    this.starting = null;
    this.inFlight = null;
    this.syncUserId = null;
    this.dirty = false;
  }

  subscribe(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  emit(queueChanged = false) {
    for (const callback of this.listeners) callback({ queueChanged });
  }

  getState() {
    return {
      signedIn: !!this.user,
      email: this.user?.email || '',
      status: this.status,
      message: this.message,
      lastSynced: this.lastSynced
    };
  }

  async initialize() {
    if (this.starting) return this.starting;
    this.status = 'connecting';
    this.emit();
    this.starting = (async () => {
      try {
        const { createClient } = await this.sdkLoader();
        const { db, SUPABASE_ANON_KEY } = await import('./supabase.js');
        // Always use the public anon key, never a legacy custom REST key.
        const verified = createVerifiedTechnicalClient(createClient, db.url, SUPABASE_ANON_KEY, {
          auth: { detectSessionInUrl: true, flowType: 'pkce' }
        });
        this.client = verified.client;
        this.technicalSession = verified.gate;
        db.useAuthClient(this.client, globalThis.fetch, this.technicalSession);
        this.db = db;
        this.observer = observeVerifiedUser(this.technicalSession, next => {
          this.handleSession(null);
          if (!next) return;
          // This callback is outside the SDK Auth lock. Reopen only for the
          // verified owner of this tab; another account needs a fresh tab.
          this.acceptVerifiedUser(next).catch(err => {
            this.status = 'error'; this.message = err.message; this.emit();
          });
        });
        await this.observer.ready;
      } catch (err) {
        this.status = 'error';
        this.message = `Online sync unavailable: ${err.message}`;
        if (!this.client) this.starting = null; // Retry when connectivity returns.
        this.emit();
      }
    })();
    return this.starting;
  }

  async acceptVerifiedUser(next) {
    const lease = await this.db.resumeSession();
    try {
      if (lease.uid !== next.id) throw new Error('Account changed during verification');
      await this.db.verified.assert(lease);
      if (!this.handleSession({ user: next })) return;
      for (const listener of this.db.sessionListeners) listener({ reason: 'VERIFIED', uid: lease.uid });
      await this.sync();
    } finally { this.db.verified.release(lease); }
  }

  handleSession(session) {
    const next = session?.user || null;
    const changed = next?.id !== this.user?.id;
    if (changed && next && !switchSongReviewAccount(this.storage, next.id)) {
      this.status = 'error';
      this.user = null;
      this.message = 'Local review ownership is unconfirmed. Existing reviews remain on this device and will not upload automatically.';
      this.emit();
      return false;
    }
    this.user = next;
    if (!next) { this.status = 'local'; this.message = ''; }
    this.emit(changed && !!next);
    return true;
  }

  async signInGoogle() {
    await this.initialize();
    if (!this.client) throw new Error(this.message || 'Authentication is unavailable');
    this.technicalSession?.resume();
    const redirectTo = new URL('./', window.location.href).href;
    const { error } = await this.client.auth.signInWithOAuth({
      provider: 'google', options: { redirectTo }
    });
    if (error) throw error;
  }

  async signOut() {
    if (!this.client) return;
    this.technicalSession?.pause();
    if (this.db) {
      this.db.sessionHeld = true; this.db.connected = false; this.db.sessionEpoch++;
      for (const listener of this.db.sessionListeners) listener({ reason: 'SIGN_OUT_PENDING', uid: null });
    }
    const { error } = await this.client.auth.signOut({ scope: 'local' });
    if (error) throw error;
    this.handleSession(null);
    // Reviews stay in device storage so offline practice is still possible.
  }

  async sync() {
    if (!this.client || !this.user) return null;
    if (this.inFlight) {
      if (this.syncUserId === this.user.id) return this.inFlight;
      // A different account signed in while the earlier request was finishing.
      this.dirty = true;
      return null;
    }
    const userId = this.user.id;
    const sessionEpoch = this.db?.sessionEpoch;
    this.syncUserId = userId;
    this.status = 'syncing';
    this.message = '';
    this.emit();
    this.inFlight = (async () => {
      let lease, sdkLease;
      try {
        if (this.db) {
          lease = await this.db.beginSession();
          if (lease.uid !== userId) throw new Error('Account changed during sync');
        }
        if (this.technicalSession) {
          sdkLease = await this.technicalSession.begin();
          if (sdkLease.uid !== userId) throw new Error('Account changed during sync');
        }
        const scoped = sdkLease ? this.technicalSession.scope(sdkLease) : this.client;
        const result = await syncSongReviewData(scoped, this.storage, userId,
          () => this.user?.id === userId && this.db?.sessionEpoch === sessionEpoch);
        if (lease) await this.db.verified.assert(lease);
        if (sdkLease) await this.technicalSession.assert(sdkLease);
        if (this.user?.id === userId) {
          this.lastSynced = new Date().toISOString();
          this.status = 'synced';
          this.emit(true);
        }
        return result;
      } catch (err) {
        this.status = 'error';
        this.message = `Reviews remain on this device. ${err.message}`;
        this.emit();
        throw err;
      } finally { if (lease) this.db.verified.release(lease); if (sdkLease) this.technicalSession.release(sdkLease); }
    })();
    try {
      const result = await this.inFlight;
      if (result?.needsRetry) this.dirty = true;
      return result;
    } finally {
      this.inFlight = null;
      this.syncUserId = null;
      const needsSync = this.dirty;
      this.dirty = false;
      if (needsSync && this.user) Promise.resolve().then(() => this.sync().catch(() => {}));
    }
  }

  // Never blocks the local Save / Review / Remove action.
  afterLocalChange() {
    if (!this.user) return;
    if (this.inFlight) this.dirty = true;
    else this.sync().catch(() => {});
  }
}
