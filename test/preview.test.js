import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import '../preview/build.js';

test('preview requires a Cloudflare-authenticated email before serving any asset', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.preview.jsonc', import.meta.url), 'utf8'));
  const { default: guard } = await import('../preview/guard.js');
  assert.equal(config.assets, undefined);
  assert.equal(config.preview_urls, false);
  const env = {};
  const signedIn = { access: { getIdentity: async () => ({ email: 'tester@example.com' }) } };
  for (const path of ['/', '/camera.js', '/events.js', '/style.css']) {
    const request = new Request(`https://example.com${path}`);
    for (const ctx of [{}, { access: { getIdentity: async () => ({}) } }]) {
      assert.equal((await guard.fetch(request, env, ctx)).status, 403);
    }
    const response = await guard.fetch(request, env, signedIn);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.ok((await response.text()).length > 0);
  }
  const upload = new Request('https://example.com/api/start', { method: 'POST' });
  assert.equal((await guard.fetch(upload, env, signedIn)).status, 405);
});
