// Mis Horas on Cloudflare: /api goes to the server code, everything else is the page.
import { onRequestPost, onRequestGet } from './functions/api.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api') {
      if (request.method === 'POST') return onRequestPost({ request, env, ctx });
      return onRequestGet();
    }
    return env.ASSETS.fetch(request);
  }
};
