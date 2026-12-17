import { DurableObject } from 'cloudflare:workers';
import { events } from '../public/events.js';
import files from '../.wrangler/wedding/files.js';
import { PART, CAP, WARN, STOP, TTL, identify, allowed, normalize, signedPart } from './media.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const pool = 300e9;
const allowance = 2e9;
const restricted = { warn: 240e9, stop: pool, cap: pool, image: 10e6, video: 100e6 };

async function digest(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

function asset(path, body = files[path]?.[1], cookie) {
  if (!files[path]) return fail('Not found', 404);
  return new Response(body, { headers: {
    'Content-Type': `${files[path][0]}; charset=utf-8`, 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' https://*.r2.cloudflarestorage.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...(cookie ? { 'Set-Cookie': cookie } : {}),
  } });
}

function newPin(previous) {
  const random = new Uint32Array(1);
  let pin;
  do {
    crypto.getRandomValues(random);
    pin = String(random[0] % 1000000).padStart(6, '0');
  } while (random[0] >= 4294000000 || pin === previous);
  return pin;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let email = 'local@example.test';
    if (!(env.LOCAL_UPLOAD === '1' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
      const identity = await ctx.access?.getIdentity();
      const testers = env.TESTER_EMAILS?.split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
      if (!identity?.email || !testers || testers.length > 2 || !testers.includes(identity.email.toLowerCase())) {
        return fail('Approved tester sign-in required.', 403);
      }
      email = identity.email.toLowerCase();
    }
    if (!url.pathname.startsWith('/api/')) {
      const path = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
      const file = files[path];
      if (!file) return fail('Not found', 404);
      let body = file[1];
      if (path === '/index.html') {
        body = body.replace('QUEUE_OWNER', await digest(email));
      }
      return asset(path, request.method === 'HEAD' ? null : body);
    }
    if (url.pathname.startsWith('/api/admin/')) {
      if (!env.ADMIN_PASSWORD || request.headers.get('Authorization') !== `Basic ${btoa('admin:' + env.ADMIN_PASSWORD)}`) {
        return new Response('Admin password required.', { status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="Wedding album"', 'Cache-Control': 'no-store' } });
      }
    }
    const forwarded = new Request(request);
    forwarded.headers.set('X-Wedding-Owner', email);
    return env.EVENT.getByName('wedding').fetch(forwarded);
  },
};

export class Wedding extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.busy = new Set();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings(enabled INTEGER, closes TEXT);
      INSERT INTO settings SELECT 1,'' WHERE NOT EXISTS (SELECT 1 FROM settings);
      CREATE TABLE IF NOT EXISTS files(
        id TEXT PRIMARY KEY, guest TEXT, day INTEGER, kind TEXT, mime TEXT,
        size INTEGER, created INTEGER, updated INTEGER, state TEXT, upload TEXT,
        ext TEXT, error TEXT
      );
      CREATE INDEX IF NOT EXISTS active ON files(state,updated);
      CREATE TABLE IF NOT EXISTS quotas(email TEXT PRIMARY KEY, limitBytes INTEGER, request TEXT);
      CREATE TABLE IF NOT EXISTS entrance(day INTEGER, pin TEXT, deadline INTEGER);
      INSERT INTO entrance SELECT 0,NULL,0 WHERE NOT EXISTS (SELECT 1 FROM entrance);
      CREATE TABLE IF NOT EXISTS browsers(tokenHash TEXT PRIMARY KEY, owner TEXT UNIQUE, name TEXT);
      CREATE TABLE IF NOT EXISTS attempts(key TEXT PRIMARY KEY, failures INTEGER, untilMs INTEGER);
    `);
    if (!this.sql.exec('PRAGMA table_info(files)').toArray().some(field => field.name === 'owner')) {
      this.sql.exec('ALTER TABLE files ADD COLUMN owner TEXT');
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_owner ON files(owner)');
    // Keep the single shared ledger current without scanning every guest's files on each reservation.
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_totals'").toArray().length) {
      this.ctx.storage.transactionSync(() => this.sql.exec(`
        CREATE TABLE storage_totals(stored INTEGER, reserved INTEGER);
        INSERT INTO storage_totals
          SELECT coalesce(sum(CASE WHEN state IN ('completed','rejected') THEN size ELSE 0 END),0),
                 coalesce(sum(CASE WHEN state IN ('pending','uploading','failed') THEN size ELSE 0 END),0)
          FROM files;
        CREATE TRIGGER reserve_file AFTER INSERT ON files BEGIN
          UPDATE storage_totals SET reserved=reserved+NEW.size;
        END;
        CREATE TRIGGER settle_file AFTER UPDATE OF state ON files
          WHEN OLD.state IN ('pending','uploading','failed') AND NEW.state IN ('completed','rejected','expired')
        BEGIN
          UPDATE storage_totals SET reserved=reserved-OLD.size,
            stored=stored+CASE WHEN NEW.state='expired' THEN 0 ELSE NEW.size END;
        END;
      `));
    }
  }

  entrance(countBrowsers = true) {
    const gate = this.sql.exec('SELECT * FROM entrance').one();
    const { enabled, closes } = this.sql.exec('SELECT * FROM settings').one();
    const registered = countBrowsers ? this.sql.exec('SELECT count(*) registered FROM browsers').one().registered : undefined;
    const open = Boolean(gate.pin && gate.deadline > Date.now() && enabled &&
      (!closes || Date.parse(closes) > Date.now()));
    return { ...gate, open, registered, pin: open ? gate.pin : null };
  }

  configureEntrance(data) {
    if (data?.action === 'close') {
      this.sql.exec('UPDATE entrance SET pin=NULL');
      return json(this.entrance());
    }
    const current = this.entrance();
    const deadline = Date.parse(data?.deadline);
    if (data?.action !== 'rotate' || !events.has(data.day) || !(deadline > Date.now())) {
      return fail('Choose an event and a future final closing time.');
    }
    if (current.deadline > Date.now() && current.deadline !== deadline) {
      return fail('Keep the original final closing time when rotating the PIN.', 409);
    }
    const { enabled, closes } = this.sql.exec('SELECT * FROM settings').one();
    if (!enabled || (closes && Date.parse(closes) < deadline)) {
      return fail('Enable uploads and clear or extend the earlier upload closing time first.');
    }
    if (current.deadline <= Date.now()) this.sql.exec('DELETE FROM browsers');
    this.sql.exec('UPDATE entrance SET day=?,pin=?,deadline=?', data.day, newPin(current.pin), deadline);
    return json(this.entrance());
  }

  join(data, gate, browser, device, network, token, tokenHash) {
    if (browser) return json({ joined: true });
    if (gate.registered >= 750) return fail('All guest registrations are in use.', 403);
    if (!device) return fail('Enable cookies and reload the page.');
    if (typeof data?.name !== 'string' || !data.name.trim() || data.name.length > 80) return fail('Enter your name.');
    const now = Date.now();
    const keys = [[device, 5], [network, 50]];
    for (const [key, max] of keys) {
      const attempt = this.sql.exec('SELECT * FROM attempts WHERE key=?', key).toArray()[0];
      if (attempt?.untilMs > now && attempt.failures >= max) return fail('Too many attempts. Wait one minute.', 429);
    }
    if (typeof data.pin !== 'string' || data.pin !== gate.pin) {
      for (const [key] of keys) {
        this.sql.exec(`INSERT INTO attempts VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
          failures=CASE WHEN untilMs<=? THEN 1 ELSE failures+1 END, untilMs=excluded.untilMs`,
          key, now + 60000, now);
      }
      return fail('Check the current PIN at the venue.', 401);
    }
    this.sql.exec('INSERT INTO browsers VALUES(?,?,?)', tokenHash, `guest:${crypto.randomUUID()}`, data.name.trim());
    return Response.json({ joined: true }, { headers: {
      'Cache-Control': 'no-store',
      'Set-Cookie': `__Host-wedding=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Expires=${new Date(gate.deadline).toUTCString()}`,
    } });
  }

  row(id) {
    return this.sql.exec('SELECT * FROM files WHERE id=?', id).toArray()[0];
  }

  status() {
    const { enabled, closes } = this.sql.exec('SELECT * FROM settings').one();
    const { stored, reserved } = this.sql.exec('SELECT stored,reserved FROM storage_totals').one();
    const limits = this.env.RESTRICTED_TEST === '1'
      ? restricted
      : { warn: WARN, stop: STOP, cap: CAP };
    const reason = !enabled ? 'Uploads are paused.' :
      closes && Date.parse(closes) <= Date.now() ? 'The upload window has closed.' :
      stored + reserved >= limits.stop ? 'Wedding storage is full.' : '';
    return { enabled, closes, stored, reserved, reason, ...limits };
  }

  quota(email) {
    const { used } = this.sql.exec(`SELECT coalesce(sum(size),0) used FROM files
      WHERE owner=? AND state != 'expired'`, email).one();
    const entry = this.sql.exec('SELECT * FROM quotas WHERE email=?', email).toArray()[0];
    return { used, limit: entry?.limitBytes ?? allowance, pending: Boolean(entry?.request) };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const venue = url.pathname.startsWith('/guest/');
    const path = venue ? url.pathname.slice('/guest'.length) : url.pathname;
    let owner = request.headers.get('X-Wedding-Owner');
    let data;
    let gate;
    if (venue) {
      if (['/join.js', '/camera.js', '/events.js', '/style.css'].includes(path)) return asset(path);
      if (request.method === 'POST') {
        try {
          data = await request.json();
        } catch {
          return fail('Invalid JSON.');
        }
      }
      const cookies = request.headers.get('Cookie') || '';
      const session = cookies.match(/(?:^|;\s*)__Host-wedding=([^;]+)/)?.[1];
      const device = cookies.match(/(?:^|;\s*)__Host-attempt=([^;]+)/)?.[1];
      const hash = session && uuid.test(session) ? await digest(session) : null;
      const joining = path === '/api/join';
      const token = joining ? crypto.randomUUID() : null;
      const tokenHash = joining ? await digest(token) : null;
      const network = joining ? await digest(request.headers.get('CF-Connecting-IP') || 'local') : null;
      gate = this.entrance(joining || path === '/');
      const browser = hash && this.sql.exec('SELECT owner,name FROM browsers WHERE tokenHash=?', hash).toArray()[0];
      if (path === '/') {
        if (gate.open && browser) {
          const html = files['/index.html'][1].replace('QUEUE_OWNER', browser.owner)
            .replace('<main>', `<main data-name="${encodeURIComponent(browser.name)}" data-day="${gate.day}">`);
          return asset('/index.html', html);
        }
        const available = gate.open && gate.registered < 750;
        const message = !gate.open ? 'Guest entry is closed. Please check back at the venue.' :
          available ? events.get(gate.day) : 'All guest registrations are in use.';
        let html = files['/join.html'][1].replace('GUEST_EVENT', message);
        if (available) html = html.replace('method="post" hidden', 'method="post"');
        return asset('/join.html', html, available && !uuid.test(device)
          ? `__Host-attempt=${crypto.randomUUID()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400` : null);
      }
      if (!gate.open) return fail('Guest entry is closed.', 403);
      if (joining) return this.join(data, gate, browser, uuid.test(device) ? device : null, network, token, tokenHash);
      if (!browser) return fail('Reload and enter the current wedding PIN.', 401);
      owner = browser.owner;
    }
    if (!owner) return fail('Sign in again.', 403);
    const limited = this.env.RESTRICTED_TEST === '1';
    const local = this.env.LOCAL_UPLOAD === '1' && !this.env.R2_ACCESS_KEY_ID && ['localhost', '127.0.0.1'].includes(url.hostname);
    if (path === '/api/status') {
      const { reason, image, video } = this.status();
      return json({ reason, image, video, day: gate?.day, quota: limited ? this.quota(owner) : null });
    }
    if (path === '/api/admin/report') {
      const offset = Number(url.searchParams.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return fail('Invalid offset.');
      const files = this.sql.exec(`SELECT id,guest,day,kind,size,created,updated,state,ext,error
        FROM files ORDER BY rowid LIMIT 500 OFFSET ?`, offset).toArray();
      const requests = this.sql.exec(`SELECT email,request,name FROM quotas LEFT JOIN browsers
        ON browsers.owner=quotas.email WHERE request IS NOT NULL`).toArray()
        .map(item => ({ ...item, ...this.quota(item.email) }));
      return json({ ...this.status(), files, requests, entrance: this.entrance() });
    }
    const download = path.match(/^\/api\/admin\/(original|preview)\/([^/]+)$/);
    if (download) {
      const row = this.row(download[2]);
      if (row?.state !== 'completed') return fail('Original unavailable.', 404);
      const inline = download[1] === 'preview';
      const file = await this.env.MEDIA.get(row.id, inline ? { range: request.headers } : {});
      if (!file) return fail('Missing original.', 502);
      const { offset = 0, length = file.size } = file.range || {};
      return new Response(file.body, { status: file.range ? 206 : 200, headers: {
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${row.id}.${row.ext}"`,
        'Content-Type': row.mime, 'Content-Length': String(length), 'Accept-Ranges': 'bytes',
        ...(file.range ? { 'Content-Range': `bytes ${offset}-${offset + length - 1}/${file.size}` } : {}),
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    }
    if (local && path === '/api/local' && request.method === 'PUT') {
      data = { id: url.searchParams.get('id'), number: Number(url.searchParams.get('number')) };
    } else if (!venue) {
      if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json' ||
          Number(request.headers.get('content-length')) > 2e6) return fail('Expected JSON POST.');
      try {
        data = await request.json();
      } catch {
        return fail('Invalid JSON.');
      }
    }
    if (path === '/api/admin/entrance') return this.configureEntrance(data);
    if (limited && path === '/api/request-space') {
      const { used, limit, pending } = this.quota(owner);
      if (limit >= pool || limit - used >= restricted.video) return fail('Enough space remains for another file.', 409);
      if (!pending) this.sql.exec(`INSERT INTO quotas VALUES(?,?,?)
        ON CONFLICT(email) DO UPDATE SET request=excluded.request`, owner, limit, crypto.randomUUID());
      return json(this.quota(owner));
    }
    if (limited && path === '/api/admin/space') {
      if (typeof data?.request !== 'string' || typeof data.approve !== 'boolean') return fail('Invalid decision.');
      const changed = this.sql.exec(`UPDATE quotas SET limitBytes=min(?,limitBytes+?),request=NULL
        WHERE request=? RETURNING email`, pool, data.approve ? allowance : 0, data.request).toArray();
      if (!changed.length) return fail('This request has already been reviewed.', 409);
      return json({ reviewed: true });
    }
    if (path === '/api/admin/settings') {
      if (typeof data?.enabled !== 'boolean' || typeof data.closes !== 'string' ||
          (data.closes && !Number.isFinite(Date.parse(data.closes)))) return fail('Invalid settings.');
      this.sql.exec('UPDATE settings SET enabled=?,closes=?', Number(data.enabled), data.closes);
      return json(this.status());
    }
    const id = data?.id;
    if (typeof id !== 'string' || !uuid.test(id)) return fail('Invalid upload ID.');
    if (this.busy.has(id)) return fail('Upload is busy. Retry shortly.', 503);
    this.busy.add(id);
    try {
      let row = this.row(id);
      if (row && (venue || row.owner) && row.owner !== owner) return fail('Upload belongs to a different account.', 403);
      if (row?.state === 'completed') return json({ state: 'completed' });
      if (row?.state === 'rejected') return fail(row.error, 422);
      if (path === '/api/start') {
        if (!local && (!this.env.ACCOUNT_ID || !this.env.R2_ACCESS_KEY_ID || !this.env.R2_SECRET_ACCESS_KEY)) {
          return fail('Storage is not configured.', 503);
        }
        const { guest, day, kind, size, mime } = data;
        if (typeof guest !== 'string' || !guest.trim() || guest.length > 80 || (day !== 0 && !events.has(day)) ||
            !Number.isSafeInteger(size) || size <= 0 || typeof mime !== 'string' || mime.length > 120 ||
            !allowed(kind, normalize(mime))) return fail('Check your name, file size and camera format.');
        if (row && (row.size !== size || row.guest !== guest || row.kind !== kind ||
            row.mime !== normalize(mime) || row.day !== day)) return fail('Upload details changed.', 409);
        if (!row || row.state === 'expired') {
          // No await between the quota check and insert in this singleton.
          const status = this.status();
          if (status.reason) return fail(status.reason, 403);
          if (status[kind] && size > status[kind]) return fail(`Test limit: ${status[kind] / 1e6} MB per ${kind}.`, 413);
          if (status.stored + status.reserved + size > status.stop) return fail('Not enough wedding storage.', 413);
          if (limited) {
            const { used, limit } = this.quota(owner);
            if (used + size > limit) return fail('Personal allowance reached. Request more space, then retry.', 409);
          }
          this.sql.exec(`INSERT OR REPLACE INTO files
            (id,guest,day,kind,mime,size,created,updated,state,owner) VALUES(?,?,?,?,?,?,?,?,'pending',?)`,
            id, guest, day, kind, normalize(mime), size, Date.now(), Date.now(), owner);
          row = this.row(id);
        }
        if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 3600000);
        if (!row.upload) {
          const upload = await this.env.MEDIA.createMultipartUpload(id);
          this.sql.exec("UPDATE files SET upload=? WHERE id=?", upload.uploadId, id);
          row = this.row(id);
        } else if (await this.env.MEDIA.head(id)) {
          return await this.verify(row);
        }
        this.sql.exec("UPDATE files SET state='uploading',updated=?,error=NULL WHERE id=?", Date.now(), id);
        return json({ part: PART, upload: row.upload });
      }
      if (!row?.upload || row.state === 'expired') return fail('Reservation expired. Retry the file.', 409);
      const count = Math.ceil(row.size / PART);
      const upload = this.env.MEDIA.resumeMultipartUpload(id, row.upload);
      if (path === '/api/part' || (local && path === '/api/local' && request.method === 'PUT')) {
        const n = data.number;
        if (!Number.isInteger(n) || n < 1 || n > count) return fail('Invalid part.');
        const length = Math.min(PART, row.size - (n - 1) * PART);
        this.sql.exec("UPDATE files SET updated=? WHERE id=?", Date.now(), id);
        if (path === '/api/local') {
          if (Number(request.headers.get('Content-Length')) !== length) return fail('Wrong size.');
          const result = await upload.uploadPart(n, request.body);
          return new Response(null, { headers: { ETag: result.etag } });
        }
        return json({ url: local ? `/api/local?id=${id}&number=${n}` :
          await signedPart(this.env, row, n, length) });
      }
      if (path === '/api/failed') {
        this.failed(id, 'Transfer interrupted');
        return json({ state: 'failed' });
      }
      if (path !== '/api/finish') return fail('Unknown operation.', 404);
      if (!Array.isArray(data.tags) || data.tags.length !== count ||
          data.tags.some(tag => typeof tag !== 'string' || !tag || tag.length > 200)) return fail('Incomplete parts.');
      if (!(await this.env.MEDIA.head(id))) {
        await upload.complete(data.tags.map((etag, i) => ({ partNumber: i + 1, etag })));
      }
      return await this.verify(row);
    } catch (error) {
      console.error(path, error.message);
      this.failed(id, 'Storage or verification error');
      return fail('Storage could not confirm the upload. Please retry.', 503);
    } finally {
      this.busy.delete(id);
    }
  }

  failed(id, message) {
    this.sql.exec(`UPDATE files SET state='failed',error=?,updated=? WHERE id=?
      AND state IN ('pending','uploading','failed')`, message, Date.now(), id);
  }

  async verify(row) {
    const object = await this.env.MEDIA.get(row.id, { range: { offset: 0, length: Math.min(row.size, 65536) } });
    if (!object) throw new Error('Missing R2 object');
    const type = await identify(new Uint8Array(await object.arrayBuffer()), row.kind, row.mime);
    if (!type || object.size !== row.size) {
      const error = 'File size or media signature did not match the capture.';
      this.sql.exec("UPDATE files SET state='rejected',error=?,size=?,updated=? WHERE id=?",
        error, object.size, Date.now(), row.id);
      return fail(error, 422);
    }
    this.sql.exec("UPDATE files SET state='completed',mime=?,ext=?,updated=?,error=NULL WHERE id=?",
      type.mime, type.ext, Date.now(), row.id);
    return json({ state: 'completed' });
  }

  async alarm() {
    this.sql.exec('DELETE FROM attempts WHERE untilMs<=?', Date.now());
    const stale = this.sql.exec(`SELECT * FROM files WHERE state IN ('pending','uploading','failed')
      AND updated < ? LIMIT 20`, Date.now() - TTL).toArray();
    await this.ctx.storage.setAlarm(Date.now() + (stale.length === 20 ? 60000 : 3600000));
    for (const row of stale) {
      if (this.busy.has(row.id) || this.row(row.id).updated !== row.updated) continue;
      this.busy.add(row.id);
      try {
        if (await this.env.MEDIA.head(row.id)) {
          await this.verify(row);
          continue;
        }
        if (row.upload) await this.env.MEDIA.resumeMultipartUpload(row.id, row.upload).abort();
        this.sql.exec("UPDATE files SET state='expired',error='Transfer expired',updated=? WHERE id=?", Date.now(), row.id);
      } catch (error) {
        console.error('Reservation reconciliation failed', error.message);
      } finally {
        this.busy.delete(row.id);
      }
    }
  }
}
