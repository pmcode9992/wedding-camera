// The static assets router does not forward ctx.access. Serve the small bundle directly.
import files from '../.wrangler/camera-preview/files.js';

export default {
  async fetch(request, env, ctx) {
    const headers = {
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; media-src blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    };
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('Read-only preview.', { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
    }
    const identity = await ctx.access?.getIdentity();
    if (typeof identity?.email !== 'string' || !identity.email.trim()) {
      return new Response('Cloudflare Access email sign-in required.', { status: 403, headers });
    }
    const file = files[new URL(request.url).pathname];
    if (!file) return new Response('Not found.', { status: 404, headers });
    headers['Content-Type'] = `${file[0]}; charset=utf-8`;
    return new Response(request.method === 'HEAD' ? null : file[1], { headers });
  },
};
