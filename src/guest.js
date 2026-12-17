const reads = new Set(['/', '/style.css', '/events.js', '/camera.js', '/join.js', '/api/status']);
const writes = new Set(['/api/join', '/api/start', '/api/part', '/api/finish', '/api/failed', '/api/request-space']);

export default {
  fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'POST' && writes.has(pathname)) {
      if (request.headers.get('Origin') !== origin || request.headers.get('Content-Type') !== 'application/json') {
        return Response.json({ error: 'Use the wedding page to continue.' }, { status: 403 });
      }
      const length = Number(request.headers.get('Content-Length'));
      if (!length || length > 8192) return Response.json({ error: 'Invalid request size.' }, { status: 413 });
    } else if (!['GET', 'HEAD'].includes(request.method) || !reads.has(pathname)) {
      return new Response('Not found', { status: 404 });
    }
    const headers = new Headers();
    for (const key of ['Cookie', 'Content-Type', 'CF-Connecting-IP']) {
      if (request.headers.has(key)) headers.set(key, request.headers.get(key));
    }
    return env.EVENT.getByName('wedding').fetch(`${origin}/guest${pathname}`, {
      method: request.method, headers, body: request.body,
    });
  },
};
