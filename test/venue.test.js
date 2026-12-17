import test from 'node:test';
import assert from 'node:assert/strict';
import { unstable_dev } from 'wrangler';

test('closed venue, three PINs, persistent registration, guest quota and closing', { timeout: 120000 }, async t => {
  const password = crypto.randomUUID();
  const worker = await unstable_dev('fixtures/venue.js', {
    local: true, persist: false, port: 0, logLevel: 'error',
    vars: { LOCAL_UPLOAD: '1', ADMIN_PASSWORD: password, RESTRICTED_TEST: '1' },
    experimental: { disableExperimentalWarning: true },
  });
  t.after(() => worker.stop());
  const base = `http://127.0.0.1:${worker.port}`;
  const post = (path, data, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  const deadline = new Date(Date.now() + 3600000).toISOString();
  const admin = '/management/api/admin/entrance';
  const auth = { Authorization: `Basic ${btoa('admin:' + password)}` };
  const rotate = day => post(admin, { action: 'rotate', day, deadline }, auth).then(r => r.json());
  const cookie = response => response.headers.get('set-cookie').split(';')[0];
  const join = (pin, Cookie) => post('/api/join', { name: 'Test Guest', pin }, { Cookie });
  const status = Cookie => fetch(base + '/api/status', { headers: { Cookie } });
  assert.match(await (await fetch(base)).text(), /entry is closed/);
  assert.equal((await post('/api/admin/entrance', {})).status, 404);
  assert.equal((await post(admin, {})).status, 401);
  assert.equal((await post(admin, { action: 'rotate', day: 3, deadline: '2020-01-01' }, auth)).status, 400);
  const first = await rotate(3);
  assert.equal(first.open, true);
  assert.match(first.pin, /^\d{6}$/);
  const page = await fetch(base);
  assert.match(await page.text(), /Pre wedding/);
  const attempt = cookie(page);
  const registered = await join(first.pin, attempt);
  assert.equal(registered.status, 200);
  const session = cookie(registered);
  const second = await rotate(1);
  assert.notEqual(second.pin, first.pin);
  assert.equal(second.registered, 1);
  assert.equal((await join(first.pin, attempt)).status, 401);
  assert.equal((await (await status(session)).json()).day, 1);
  const third = await rotate(2);
  assert.equal((await join(second.pin, attempt)).status, 401);
  assert.match(await (await fetch(base, { headers: { Cookie: session } })).text(), /data-day="2"/);
  const file = { id: crypto.randomUUID(), guest: 'Guest', day: 2, kind: 'image', mime: 'image/png', size: 1024 };
  assert.equal((await post('/api/start', file, { Cookie: session })).status, 200);
  assert.equal((await (await status(session)).json()).quota.used, 1024);
  const another = cookie(await join(third.pin, attempt));
  assert.equal((await (await status(another)).json()).quota.used, 0);
  for (let i = 0; i < 3; i++) assert.equal((await join('wrong', attempt)).status, 401);
  assert.equal((await join(third.pin, attempt)).status, 429);
  const fresh = cookie(await fetch(base));
  for (let i = 0; i < 747; i += 25) {
    const batch = await Promise.all(Array.from({ length: Math.min(25, 747 - i) }, () => join(third.pin, fresh)));
    assert.ok(batch.every(r => r.ok));
  }
  const last = await Promise.all([join(third.pin, fresh), join(third.pin, fresh)]);
  assert.deepEqual(last.map(r => r.status).sort(), [200, 403]);
  assert.equal((await status(session)).status, 200);
  await post(admin, { action: 'close' }, auth);
  assert.equal((await status(session)).status, 403);
  assert.equal((await join(third.pin, attempt)).status, 403);
  assert.match(await (await fetch(base)).text(), /entry is closed/);
});
