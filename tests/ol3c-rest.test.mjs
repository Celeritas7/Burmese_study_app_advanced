import test from 'node:test';
import assert from 'node:assert/strict';
const data = new Map();
globalThis.localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)) };
const { SupabaseClient, SUPABASE_ANON_KEY } = await import('../js/supabase.js');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const user = id => ({ id, email_confirmed_at: '2026-01-01', is_anonymous: false });
function fixture(transport = async () => new Response('[{"id":7}]')) {
  let session = { access_token: 'token-a', user: user(A) }, listener;
  let verify = async token => ({ data: { user: user(token === 'token-b' ? B : A) } });
  const client = { auth: {
    getSession: async () => ({ data: { session } }),
    getUser: async token => verify(token),
    onAuthStateChange: callback => { listener = callback; return { data: { subscription: { unsubscribe() {} } } }; }
  } };
  const calls = [];
  const db = new SupabaseClient();
  db.useAuthClient(client, async (...args) => { calls.push(args); return transport(...args); });
  return { db, calls, setVerify(fn) { verify = fn; },
    setSession(next) { session = next; },
    emit(id, token = id === A ? 'token-a' : 'token-b') {
    session = id ? { access_token: token, user: user(id) } : null;
    listener(id ? 'SIGNED_IN' : 'SIGNED_OUT', session);
  } };
}

test('online REST uses verified bearer and unchanged row contract', async () => {
  const f = fixture();
  assert.deepEqual(await f.db.query('burmese_app_words', { filters: ['source=eq.fixture'], limit: 1 }), [{ id: 7 }]);
  assert.equal(f.calls.length, 1);
  const [url, options] = f.calls[0];
  assert.equal(new URL(url).pathname, '/rest/v1/burmese_app_words');
  assert.equal(options.headers.Authorization, 'Bearer token-a');
  assert.equal(options.headers.apikey, SUPABASE_ANON_KEY);
  assert.equal(options.redirect, 'error');
});

test('signed-out and out-of-inventory requests dispatch nothing', async () => {
  const f = fixture(); f.emit(null);
  await assert.rejects(f.db.query('burmese_app_words'));
  assert.equal(f.calls.length, 0);
  const g = fixture();
  await assert.rejects(g.db.query('unrelated_table'));
  assert.equal(g.calls.length, 0);
});

test('user-state read/update uses one lease and preserves existing row identity', async () => {
  const f = fixture(async (url, options) => options.method === 'GET'
    ? new Response('[{"id":42,"word_id":7,"mastery_level":1,"correct_count":2}]')
    : new Response('[{"id":42}]'));
  assert.deepEqual(await f.db.upsertUserState(7, 1), [{ id: 42 }]);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1][0], /id=eq\.42$/);
  const payload = JSON.parse(f.calls[1][1].body);
  assert.equal(payload.correct_count, 3);
  assert.equal('user_id' in payload, false);
  assert.equal(f.db.pendingWrites.size, 0);
});

test('A-B-A changes during the read block the followup write and retain local records', async () => {
  let f;
  f = fixture(async () => {
    f.emit(B); f.emit(A);
    return new Response('[{"id":42,"word_id":7}]');
  });
  data.set('legacy-pending-review', 'original bytes');
  await assert.rejects(f.db.upsertUserState(7, 1));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1].method, 'GET');
  assert.equal(data.get('legacy-pending-review'), 'original bytes');
});

test('uncertain mutation is sent once and its exact pending payload is retained', async () => {
  const f = fixture(async () => { throw new Error('lost acknowledgement'); });
  await assert.rejects(f.db.update('burmese_app_words', 7, { hint: 'unsent note' }), { uncertain: true });
  assert.equal(f.calls.length, 1); assert.equal(f.db.pendingWrites.size, 1);
  const pending = [...f.db.pendingWrites.values()][0];
  assert.equal(pending.uid, A); assert.equal(pending.status, 'unconfirmed');
  assert.deepEqual(pending.options.body, { hint: 'unsent note' });
  f.emit(B);
  await assert.rejects(f.db.resumeSession(), /another account/);
  assert.equal(f.calls.length, 1); assert.equal(f.db.pendingWrites.size, 1);
});

test('403 without an Auth event closes the presentation and does not replay', async () => {
  const f = fixture(async () => new Response('', { status: 403 }));
  const notices = []; f.db.subscribeSession(detail => notices.push(detail.reason));
  await assert.rejects(f.db.query('burmese_app_words'), { status: 403 });
  assert.equal(f.db.sessionHeld, true);
  assert.ok(notices.includes('ACCESS_REJECTED'));
  await assert.rejects(f.db.query('burmese_app_words'));
  assert.equal(f.calls.length, 1);
});

test('failed live verification without an Auth event holds previously visible data', async () => {
  const f = fixture(); await f.db.query('burmese_app_words');
  f.setVerify(async () => ({ error: { message: 'revoked' } }));
  await assert.rejects(f.db.query('burmese_app_words'));
  assert.equal(f.db.sessionHeld, true); assert.equal(f.calls.length, 1);
});

test('combined Study/quiz recording pins the whole log-read-update operation', async () => {
  const f = fixture(async (url, options) => {
    if (new URL(url).pathname.endsWith('burmese_app_progress_events')) return new Response('[{"id":99}]');
    if (options.method === 'GET') return new Response('[{"id":42,"word_id":7,"mastery_level":1}]');
    return new Response('[{"id":42}]');
  });
  await f.db.recordRating(7, 6, { type: 'rating', wordId: 7, result: 'Write' });
  assert.deepEqual(f.calls.map(([, options]) => options.method), ['POST', 'GET', 'PATCH']);
  assert.equal(JSON.parse(f.calls[2][1].body).mastery_level, 3);
  assert.ok(f.calls.every(([, options]) => options.headers.Authorization === 'Bearer token-a'));
});

test('an empty mutation representation is held instead of reporting a confirmed save', async () => {
  const f = fixture(async () => new Response('[]'));
  await assert.rejects(f.db.update('burmese_app_words', 7, { hint: 'original edit' }), { code: 'TECHNICAL_WRITE_UNCONFIRMED' });
  assert.equal(f.db.pendingWrites.size, 1);
  assert.deepEqual([...f.db.pendingWrites.values()][0].options.body, { hint: 'original edit' });
  assert.equal(f.calls[0][1].headers.Prefer, 'return=representation');
});

test('a partially acknowledged rating retains its full logical input and cannot resend the first step', async () => {
  const f = fixture(async url => new URL(url).pathname.endsWith('burmese_app_progress_events') ?
    new Response('[{"id":99}]') : new Response(null, { status: 503 }));
  const event = { type: 'rating', wordId: 7, result: 'Write' };
  await assert.rejects(f.db.recordRating(7, 6, event));
  const original = [...f.db.pendingWrites.values()].find(item => item.kind === 'logical');
  assert.equal(original.uid, A); assert.deepEqual(original.completed, ['progress-event']);
  assert.deepEqual(original.input, { wordId: 7, rating: 6, event });
  const dispatched = f.calls.length;
  await assert.rejects(f.db.recordRating(7, 6, event), /awaiting confirmation/);
  assert.equal(f.calls.length, dispatched); assert.equal(original.status, 'unconfirmed');
});

test('a silent account change closes the retained tab before another request', async () => {
  const f = fixture(); await f.db.query('burmese_app_words');
  const notices = []; f.db.subscribeSession(detail => notices.push(detail.reason));
  f.setSession({ access_token: 'token-b', user: user(B) });
  await assert.rejects(f.db.query('burmese_app_words'));
  assert.equal(f.calls.length, 1); assert.equal(f.db.sessionHeld, true);
  assert.ok(notices.includes('ACCOUNT_CHANGED'));
});
