import app, { Wedding } from '../src/worker.js';
import guest from '../src/guest.js';

export { Wedding };

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.hostname !== '127.0.0.1') return new Response(null, { status: 403 });
    if (url.pathname.startsWith('/management/')) {
      url.pathname = url.pathname.slice('/management'.length);
      return app.fetch(new Request(url, request), env, ctx);
    }
    return guest.fetch(request, env);
  },
};
