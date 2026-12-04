// ═══ SUPABASE CLIENT ═══
import { createVerifiedRest } from './verified-rest.mjs';
import { isOfflineEdition } from './edition.js';
import { downloadVocabularyPack, getDownloadedWords, getLocalUserState,
  logLocalProgress, saveLocalUserRating, updateLocalUserState } from './offline-vocabulary.js';
const SUPABASE_URL = 'https://ulgrfumbwjovbjzjiems.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVsZ3JmdW1id2pvdmJqemppZW1zIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjczNzIyNjcsImV4cCI6MjA4Mjk0ODI2N30.ix5Vh4Y3GXNbQbzVtTD_WSko0L3cr5q_eCnTuDEMh7M';
const STORAGE_KEY = 'burmese_supabase_key';

export class SupabaseClient {
  constructor() {
    this.url = SUPABASE_URL;
    this.key = localStorage.getItem(STORAGE_KEY) || SUPABASE_ANON_KEY;
    this.connected = false;
    this.verified = null;
    this.sessionEpoch = 0;
    this.sessionOwner = null;
    this.sessionHeld = false;
    this.pendingWrites = new Map();
    this.pendingListeners = new Set();
    this.sessionListeners = new Set();
  }

  setKey(key) {
    this.key = key;
    localStorage.setItem(STORAGE_KEY, key);
  }

  holdSession(reason, uid = null) {
    this.connected = false; this.sessionHeld = true; this.sessionEpoch++;
    for (const listener of this.sessionListeners) { try { listener({ reason, uid }); } catch {} }
  }

  useAuthClient(client, fetchImpl = globalThis.fetch, technicalGate = null) {
    if (isOfflineEdition) return;
    this.verified?.close();
    this.authClient = client;
    this.technicalGate = technicalGate;
    this.gateSubscription?.();
    this.gateSubscription = technicalGate?.subscribe(({ event, uid }) => {
      if (event !== 'INITIAL_SESSION' && (this.sessionOwner || event === 'LOCAL_HOLD')) this.holdSession(event, uid);
    });
    this.verified = createVerifiedRest({
      projectRef: 'ulgrfumbwjovbjzjiems', publishableKey: SUPABASE_ANON_KEY,
      createClient: () => client, fetchImpl,
      resources: {
        burmese_app_words: ['GET', 'PATCH'], burmese_app_categories: ['GET'],
        burmese_app_consonants: ['GET'], burmese_app_anchor_words: ['GET'],
        burmese_app_sentences: ['GET'], burmese_app_word_sentences: ['GET', 'POST', 'PATCH', 'DELETE'],
        burmese_app_user_state: ['GET', 'POST', 'PATCH'], burmese_app_progress_events: ['GET', 'POST'],
        speak_log: ['GET', 'POST']
      },
      onInvalidate: detail => this.holdSession(detail.reason, detail.uid)
    });
  }

  subscribePending(listener) { this.pendingListeners.add(listener); return () => this.pendingListeners.delete(listener); }
  notifyPending() { for (const listener of this.pendingListeners) { try { listener(this.pendingWrites.size); } catch {} } }

  subscribeSession(listener) { this.sessionListeners.add(listener); return () => this.sessionListeners.delete(listener); }
  async resumeSession() {
    if (!this.verified) throw new Error('Open Account & sync to sign in first.');
    let lease;
    try {
      lease = await this.verified.begin();
      if (this.sessionOwner && this.sessionOwner !== lease.uid)
        throw new Error('This tab contains work for another account. Return to that account or open a fresh tab.');
      this.sessionOwner = lease.uid; this.sessionHeld = false;
      return lease;
    } catch (error) { if (lease) this.verified.release(lease); if (this.sessionOwner) this.holdSession('VERIFICATION_FAILED'); throw error; }
  }
  async beginSession() {
    if (this.sessionHeld) throw new Error('Account changed. Recheck online access before continuing.');
    if (!this.verified) throw new Error('Sign in from Account & sync to use online study data.');
    let lease;
    try { lease = await this.verified.begin(); }
    catch (error) { if (this.sessionOwner) this.holdSession('VERIFICATION_FAILED'); throw error; }
    if (this.sessionOwner && this.sessionOwner !== lease.uid) {
      this.verified.release(lease); this.holdSession('ACCOUNT_CHANGED');
      throw new Error('Account changed. Existing work remains in this tab.');
    }
    this.sessionOwner = lease.uid;
    return lease;
  }
  async request(table, options, suppliedLease) {
    const lease = suppliedLease || await this.beginSession();
    const mutation = options?.method && !['GET', 'HEAD'].includes(options.method);
    if (mutation) options = { ...options, prefer: options.prefer || 'return=representation' };
    const operationId = mutation ? crypto.randomUUID() : null;
    if (mutation) this.pendingWrites.set(operationId, {
      operationId, uid: lease.uid, table, options: structuredClone(options), status: 'pending'
    });
    if (mutation) this.notifyPending();
    try {
      const result = await this.verified.request(lease, table, options);
      if (mutation && (!Array.isArray(result.data) ||
          (options.method !== 'DELETE' && result.data.length === 0))) {
        const error = new Error('The changed record was not returned. The original edit is retained for review.');
        error.code = 'TECHNICAL_WRITE_UNCONFIRMED'; error.uncertain = true;
        throw error;
      }
      if (mutation) { this.pendingWrites.delete(operationId); this.notifyPending(); }
      return result;
    } catch (error) {
      if (mutation) { this.pendingWrites.get(operationId).status = error.uncertain ? 'unconfirmed' : 'rejected'; this.notifyPending(); }
      if ([401,403].includes(error.status) || /^TECHNICAL_(?:SIGN_IN_REQUIRED|SESSION_|VERIFICATION_FAILED|READ_UNAVAILABLE)/.test(error.code || ''))
        this.holdSession('ACCESS_REJECTED');
      throw error;
    } finally { if (!suppliedLease) this.verified.release(lease); }
  }

  async query(table, { select = '*', filters = [], order, limit, single = false, lease } = {}) {
    if (isOfflineEdition) {
      // The separate edition never reads legacy shared-user tables. Word
      // packs are explicit downloads, and practice history stays device-only.
      if (table === 'burmese_app_words') {
        const source = filters.find(f => f.startsWith('source=eq.'))?.slice(10);
        const categoryId = filters.find(f => f.startsWith('category_id=eq.'))?.slice(15);
        const words = await getDownloadedWords({ source, categoryId, limit });
        return single ? words[0] || null : words;
      }
      if (table === 'burmese_app_user_state') {
        const states = await getLocalUserState();
        return single ? states[0] || null : states;
      }
      throw new Error(`${table} is not included in downloaded offline vocabulary packs.`);
    }
    let query = `select=${encodeURIComponent(select)}`;
    for (const f of filters) query += `&${f}`;
    if (order) query += `&order=${order}`;
    if (limit) query += `&limit=${limit}`;
    const { data } = await this.request(table, { query }, lease);
    return single ? data[0] || null : data;
  }

  async insert(table, row, lease) {
    if (isOfflineEdition) {
      if (table === 'burmese_app_progress_events') return logLocalProgress(row);
      throw new Error('Offline edition cannot write to shared Supabase tables.');
    }
    const { data } = await this.request(table, {
      method: 'POST', body: row, prefer: 'return=representation'
    }, lease);
    return data;
  }

  async update(table, id, updates, lease) {
    if (isOfflineEdition) {
      if (table === 'burmese_app_user_state' && String(id).startsWith('device:'))
        return [await updateLocalUserState(Number(String(id).slice(7)), updates)];
      throw new Error('Offline edition cannot update shared Supabase tables.');
    }
    const { data } = await this.request(table, {
      method: 'PATCH', query: `id=eq.${encodeURIComponent(id)}`, body: updates,
      prefer: 'return=representation'
    }, lease);
    return data;
  }

  async testConnection() {
    if (isOfflineEdition) { this.connected = false; return false; }
    try {
      await this.query('burmese_app_consonants', { limit: 1 });
      this.connected = true;
      return true;
    } catch {
      this.connected = false;
      return false;
    }
  }

  // ─── APP-SPECIFIC QUERIES ───

  async getWords({ source, categoryId, limit: lim } = {}) {
    if (isOfflineEdition) return getDownloadedWords({ source, categoryId, limit: lim });
    const filters = [];
    if (source) filters.push(`source=eq.${source}`);
    if (categoryId) filters.push(`category_id=eq.${categoryId}`);
    return this.query('burmese_app_words', {
      select: '*',
      filters,
      order: 'id',
      limit: lim
    });
  }

  async getCategories() {
    return this.query('burmese_app_categories', { order: 'display_order' });
  }

  async getConsonants() {
    return this.query('burmese_app_consonants', { order: 'display_order' });
  }

  async getAnchorWords() {
    return this.query('burmese_app_anchor_words', { order: 'id' });
  }

  async getAnchorForWord(wordText) {
    const anchors = await this.query('burmese_app_anchor_words');
    return anchors.filter(a => wordText.includes(a.burmese_word));
  }

  async getSpokesForAnchor(anchorWord) {
    const words = await this.query('burmese_app_words');
    return words.filter(w => w.burmese_word.includes(anchorWord) && w.burmese_word !== anchorWord);
  }

  async getSentences() {
    return this.query('burmese_app_sentences', { order: 'id' });
  }

  // ─── JUNCTION TABLE QUERIES ───

  // Get sentences linked to a word via junction table
  async getSentencesForWord(wordId) {
    if (isOfflineEdition) return [];
    return this.query('burmese_app_word_sentences', {
      select: 'sentence_id,rating,burmese_app_sentences(id,burmese_text,english_text,category)',
      filters: [`word_id=eq.${wordId}`]
    });
  }

  // Rate a word↔sentence link (0-3 stars)
  async rateSentenceLink(wordId, sentenceId, rating) {
    if (isOfflineEdition) throw new Error('Offline edition cannot write to shared Supabase tables.');
    await this.request('burmese_app_word_sentences', {
      method: 'PATCH', query: `word_id=eq.${encodeURIComponent(wordId)}&sentence_id=eq.${encodeURIComponent(sentenceId)}`,
      body: { rating }
    });
  }

  // Batch: get sentence counts for multiple word IDs
  async getSentenceCountsForWords(wordIds) {
    if (isOfflineEdition) return {};
    if (!wordIds || wordIds.length === 0) return {};
    const links = await this.query('burmese_app_word_sentences', {
      select: 'word_id,sentence_id',
      filters: [`word_id=in.(${wordIds.join(',')})`]
    });
    const counts = {};
    for (const link of links) {
      counts[link.word_id] = (counts[link.word_id] || 0) + 1;
    }
    return counts;
  }

  // Search sentences containing a word (text match)
  async searchSentencesByText(wordText) {
    if (!wordText || wordText.length < 2) return [];
    const all = await this.getSentences();
    return all.filter(s => s.burmese_text && s.burmese_text.includes(wordText));
  }

  // Link a word to a sentence
  async linkWordSentence(wordId, sentenceId) {
    return this.insert('burmese_app_word_sentences', {
      word_id: wordId,
      sentence_id: sentenceId
    });
  }

  // Unlink a word from a sentence
  async unlinkWordSentence(wordId, sentenceId) {
    if (isOfflineEdition) throw new Error('Offline edition cannot write to shared Supabase tables.');
    await this.request('burmese_app_word_sentences', {
      method: 'DELETE', query: `word_id=eq.${encodeURIComponent(wordId)}&sentence_id=eq.${encodeURIComponent(sentenceId)}`
    });
  }

  async getUserState() {
    if (isOfflineEdition) return getLocalUserState();
    return this.query('burmese_app_user_state', { order: 'next_review_at' });
  }

  async logProgress(event, lease) {
    return this.insert('burmese_app_progress_events', {
      event_type: event.type,
      word_id: event.wordId,
      word_type: event.wordType || 'word',
      result: event.result,
      metadata: event.metadata || {}
    }, lease);
  }

  async withSession(action) {
    if (isOfflineEdition) return action(null);
    const lease = await this.beginSession();
    try { const value = await action(lease); await this.verified.assert(lease); return value; }
    finally { this.verified.release(lease); }
  }

  async recordRating(wordId, rating, event) {
    return this.recordOperation(`rating:${wordId}`, { wordId, rating, event }, async (lease, completed) => {
      await this.logProgress(event, lease);
      completed('progress-event');
      const result = await this.upsertUserState(wordId, rating, lease);
      completed('user-state');
      return result;
    });
  }

  async recordSrsReview(stateId, updates, event) {
    return this.recordOperation(`srs:${stateId ?? event.wordId}`, { stateId, updates, event }, async (lease, completed) => {
      if (stateId !== null) {
        await this.update('burmese_app_user_state', stateId, updates, lease);
        completed('user-state');
      }
      const result = await this.logProgress(event, lease);
      completed('progress-event');
      return result;
    });
  }

  async recordOperation(target, input, action) {
    if (isOfflineEdition) return action(null, () => {});
    const original = structuredClone(input);
    const lease = await this.beginSession();
    let operation;
    try {
      if ([...this.pendingWrites.values()].some(item => item.kind === 'logical' && item.uid === lease.uid && item.target === target))
        throw new Error('An earlier result for this item is awaiting confirmation. Review it before trying again.');
      const operationId = crypto.randomUUID();
      operation = { kind: 'logical', operationId, uid: lease.uid, target, input: original, completed: [], status: 'pending' };
      this.pendingWrites.set(operationId, operation); this.notifyPending();
      const value = await action(lease, step => operation.completed.push(step));
      await this.verified.assert(lease);
      this.pendingWrites.delete(operationId); this.notifyPending();
      return value;
    } catch (error) {
      if (operation) { operation.status = 'unconfirmed'; this.notifyPending(); }
      if (/^TECHNICAL_(?:SIGN_IN_REQUIRED|SESSION_|VERIFICATION_FAILED)/.test(error.code || ''))
        this.holdSession('ACCESS_REJECTED');
      throw error;
    } finally { this.verified.release(lease); }
  }

  async upsertUserState(wordId, rating, suppliedLease) {
    if (isOfflineEdition) return [await saveLocalUserRating(wordId, rating)];
    const lease = suppliedLease || await this.beginSession();
    try {
    const existing = await this.query('burmese_app_user_state', {
      filters: [`word_id=eq.${wordId}`],
      single: true, lease
    });

    const isStrong = rating === 6; // ✍ Write — knew it and can write it
    const isCorrect = [1, 3].includes(rating) || isStrong;
    const now = new Date().toISOString();
    const intervals = [0, 4, 8, 24, 72, 168]; // mastery 0→5, hours

    if (existing) {
      const streak = isCorrect ? (existing.streak || 0) + 1 : 0;
      const delta = isStrong ? 2 : (isCorrect ? 1 : -1);
      const mastery = Math.min(5, Math.max(0, (existing.mastery_level || 0) + delta));
      const nextReview = new Date(Date.now() + intervals[mastery] * 3600000).toISOString();

      return await this.update('burmese_app_user_state', existing.id, {
        correct_count: (existing.correct_count || 0) + (isCorrect ? 1 : 0),
        incorrect_count: (existing.incorrect_count || 0) + (isCorrect ? 0 : 1),
        streak,
        mastery_level: mastery,
        next_review_at: nextReview,
        last_practiced_at: now
      }, lease);
    } else {
      const mastery = isStrong ? 2 : (isCorrect ? 1 : 0);
      const nextReview = new Date(Date.now() + intervals[mastery] * 3600000).toISOString();
      return await this.insert('burmese_app_user_state', {
        word_id: wordId,
        word_type: 'word',
        correct_count: isCorrect ? 1 : 0,
        incorrect_count: isCorrect ? 0 : 1,
        streak: isCorrect ? 1 : 0,
        mastery_level: mastery,
        next_review_at: nextReview,
        last_practiced_at: now
      }, lease);
    }
    } finally { if (!suppliedLease) this.verified.release(lease); }
  }

  async getWordCounts() {
    const words = await this.getWords();
    const counts = {};
    for (const w of words) {
      const src = w.source || 'unknown';
      counts[src] = (counts[src] || 0) + 1;
    }
    return counts;
  }

  // Download only public vocabulary records into the separate device origin.
  // Legacy account progress, private song queues and any other table are excluded.
  async downloadPublicWordPack(source, onProgress) {
    if (!isOfflineEdition) throw new Error('Vocabulary packs belong to the separate offline edition.');
    return downloadVocabularyPack(source, async (src, offset, limit) => {
      const url = `${this.url}/rest/v1/burmese_app_words?select=*&source=eq.${encodeURIComponent(src)}` +
        `&order=id.asc&limit=${limit}&offset=${offset}`;
      const headers = { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` };
      const response = await fetch(url, { headers, cache: 'no-store' });
      if (!response.ok) throw new Error(`Vocabulary download failed (HTTP ${response.status}). Previous pack retained.`);
      return response.json();
    }, onProgress);
  }
}

export const db = new SupabaseClient();
