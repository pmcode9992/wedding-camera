import test from 'node:test';
import assert from 'node:assert/strict';
import { unstable_dev } from 'wrangler';
import { identify, signedPart, PART, STOP } from '../src/media.js';

test('R2 part signature binds byte length, key, upload and part', async () => {
  const row = { id: crypto.randomUUID(), upload: 'id+abc/1=' };
  const env = { ACCOUNT_ID: 'demo', R2_ACCESS_KEY_ID: 'demo', R2_SECRET_ACCESS_KEY: 'test' };
  const url = new URL(await signedPart(env, row, 2, 512));
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
  assert.equal(url.searchParams.get('uploadId'), row.upload);
  assert.equal(url.searchParams.get('partNumber'), '2');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '600');
  assert.notEqual(url.href, await signedPart(env, row, 2, 513));
});

function container(brand) {
  return Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);
}

test('camera signature detection rejects type mismatches', async () => {
  const jpeg = Uint8Array.of(255,216,255,224,0,16,74,70,73,70,0,1);
  assert.equal((await identify(jpeg, 'image', 'image/jpeg')).mime, 'image/jpeg');
  for (const [brand, mime] of [['heic','image/heic'], ['qt  ','video/quicktime'], ['mp42','video/mp4']]) {
    const bytes = container(brand);
    assert.equal((await identify(bytes, mime.split('/')[0], mime)).mime, mime);
    assert.equal(await identify(bytes, 'image', 'image/png'), null);
  }
});

test('Worker issues a direct R2 URL for the reserved part only', async t => {
  const worker = await unstable_dev('src/worker.js', {
    local: true, persist: false, port: 0, logLevel: 'error',
    vars: { ACCOUNT_ID: 'demo', R2_ACCESS_KEY_ID: 'demo', R2_SECRET_ACCESS_KEY: crypto.randomUUID(), LOCAL_UPLOAD: '1' },
    experimental: { disableExperimentalWarning: true },
  });
  t.after(() => worker.stop());
  const post = (path, body) => fetch(`http://127.0.0.1:${worker.port}/api/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const id = crypto.randomUUID();
  const start = await post('start', { id, guest: 'Guest', day: 1, kind: 'image', mime: 'image/jpeg', size: 1024 });
  assert.equal(start.status, 200);
  const part = await post('part', { id, number: 1 });
  assert.equal(part.status, 200);
  const url = new URL((await part.json()).url);
  assert.equal(url.origin, 'https://demo.r2.cloudflarestorage.com');
  assert.equal(url.pathname, `/wedding-originals/${id}`);
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
  assert.equal((await post('part', { id, number: 2 })).status, 400);
});

test('restricted test limits reject oversized captures and competing final reservations', async t => {
  const password = crypto.randomUUID();
  const worker = await unstable_dev('src/worker.js', {
    local: true, persist: false, port: 0, logLevel: 'error',
    vars: { LOCAL_UPLOAD: '1', RESTRICTED_TEST: '1', ADMIN_PASSWORD: password },
    experimental: { disableExperimentalWarning: true },
  });
  t.after(() => worker.stop());
  const base = `http://127.0.0.1:${worker.port}`;
  for (const path of ['/', '/admin', '/camera.js']) assert.equal((await fetch(base + path)).status, 200);
  const start = (kind, size) => fetch(`${base}/api/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: crypto.randomUUID(), guest: 'Tester', day: 1, kind, mime: '', size }),
  });
  assert.equal((await start('image', 10e6 + 1)).status, 413);
  assert.equal((await start('video', 100e6 + 1)).status, 413);
  assert.equal((await start('image', 10e6)).status, 200);
  for (let i = 0; i < 19; i++) assert.equal((await start('video', 100e6)).status, 200);
  assert.equal((await start('video', 90e6 + 1)).status, 409);
  const race = await Promise.all([start('video', 90e6), start('video', 90e6)]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const requestSpace = () => fetch(`${base}/api/request-space`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const auth = { Authorization: `Basic ${btoa('admin:' + password)}` };
  const report = () => fetch(`${base}/api/admin/report`, { headers: auth }).then(r => r.json());
  assert.equal((await (await requestSpace()).json()).pending, true);
  await requestSpace();
  const album = await report();
  assert.equal(album.cap, 300e9);
  assert.equal(album.stop, 300e9);
  assert.equal(album.requests.length, 1);
  assert.equal(album.requests[0].used, 2e9);
  const decide = (request, approve, headers = auth) => fetch(`${base}/api/admin/space`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ request, approve }),
  });
  const ticket = album.requests[0].request;
  assert.equal((await decide(ticket, true, {})).status, 401);
  assert.equal((await decide(ticket, false)).status, 200);
  assert.equal((await start('image', 1)).status, 409);
  await requestSpace();
  const next = (await report()).requests[0].request;
  assert.equal((await decide(next, true)).status, 200);
  assert.equal((await decide(next, true)).status, 409);
  assert.equal((await start('image', 1)).status, 200);
  const { quota } = await (await fetch(`${base}/api/status`)).json();
  assert.deepEqual(quota, { used: 2e9 + 1, limit: 4e9, pending: false });
});

test('local Worker, SQLite Durable Object and R2', async t => {
  const password = crypto.randomUUID();
  const worker = await unstable_dev('src/worker.js', {
    local: true, persist: false, port: 0, logLevel: 'error',
    vars: { LOCAL_UPLOAD: '1', ADMIN_PASSWORD: password, RESTRICTED_TEST: '0' },
    experimental: { disableExperimentalWarning: true },
  });
  t.after(() => worker.stop());
  const base = `http://127.0.0.1:${worker.port}`;
  const auth = { Authorization: `Basic ${btoa('admin:' + password)}` };
  const api = (path, body, headers = {}) => fetch(`${base}/api/${path}`, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  const report = () => api('admin/report', undefined, auth).then(r => r.json());
  const meta = size => ({ guest: 'Guest', day: 2, kind: 'video', mime: 'video/mp4', size, id: crypto.randomUUID() });
  const put = async (id, number, body) => {
    const { url } = await (await api('part', { id, number })).json();
    const response = await fetch(base + url, { method: 'PUT', body });
    assert.equal(response.status, 200, await response.text());
    return response.headers.get('etag').replaceAll('"', '');
  };
  assert.equal((await api('admin/report')).status, 401);
  for (const settings of [{ enabled: false, closes: '' }, { enabled: true, closes: '2025-01-01' }]) {
    assert.equal((await api('admin/settings', settings, auth)).status, 200);
    assert.equal((await api('start', meta(100))).status, 403);
  }
  await api('admin/settings', { enabled: true, closes: '' }, auth);
  const bytes = Buffer.concat([container('mp42'), Buffer.alloc(PART * 2, 7)]);
  const file = meta(bytes.length);
  const { id } = file;
  const start = await api('start', file);
  assert.equal(start.status, 200);
  const { upload } = await start.json();
  const tags = [await put(id, 1, bytes.subarray(0, PART))];
  await api('failed', { id });
  assert.equal((await report()).files[0].state, 'failed');
  assert.equal((await (await api('start', file)).json()).upload, upload);
  assert.equal((await api('finish', { id, tags })).status, 400);
  tags.push(await put(id, 2, bytes.subarray(PART, 2 * PART)));
  tags.push(await put(id, 3, bytes.subarray(2 * PART)));
  assert.equal((await (await api('finish', { id, tags })).json()).state, 'completed');
  assert.equal((await (await api('start', file)).json()).state, 'completed');
  assert.equal((await api(`admin/original/${id}`)).status, 401);
  const original = await api(`admin/original/${id}`, undefined, auth);
  assert.ok(bytes.equals(Buffer.from(await original.arrayBuffer())));
  const preview = await api(`admin/preview/${id}`, undefined, { ...auth, Range: 'bytes=0-9' });
  assert.equal(preview.status, 206);
  assert.ok(bytes.subarray(0, 10).equals(Buffer.from(await preview.arrayBuffer())));
  const bad = meta(16);
  await api('start', bad);
  const invalid = await put(bad.id, 1, Buffer.alloc(16));
  assert.equal((await api('finish', { id: bad.id, tags: [invalid] })).status, 422);
  assert.equal((await api(`admin/original/${bad.id}`, undefined, auth)).status, 404);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const photo = { ...meta(png.length), day: i % 4, kind: 'image', guest: `Photographer ${i}`, mime: 'image/png' };
    assert.equal((await api('start', photo)).status, 200);
    const tag = await put(photo.id, 1, png);
    const result = await api('finish', { id: photo.id, tags: [tag] });
    assert.equal((await result.json()).state, 'completed');
  }));
  const stored = bytes.length + 16 + png.length * 12;
  const album = await report();
  assert.equal(album.stored, stored);
  assert.equal(album.files.filter(f => f.day === 3 && f.state === 'completed').length, 3);
  assert.equal((await api('start', { ...meta(100), day: 4 })).status, 400);

  const sessions = Array.from({ length: 500 }, (_, i) => ({ ...meta(160e6), guest: `Guest ${i}` }));
  const responses = await Promise.all(sessions.map(f => api('start', f)));
  assert.ok(responses.every(r => r.ok), responses.filter(r => !r.ok).map(r => r.status).join());
  const usage = await report();
  assert.equal(usage.reserved, 80e9);
  assert.ok(usage.reserved + stored >= usage.warn);
  const remaining = STOP - stored - usage.reserved;
  const race = await Promise.all([api('start', meta(remaining)), api('start', meta(remaining))]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 403]);
  const full = await report();
  assert.equal(full.stored + full.reserved, STOP);
  assert.ok(full.stored + full.reserved < full.cap);
  assert.equal((await api('start', meta(1))).status, 403);
});
