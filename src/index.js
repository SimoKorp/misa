// Misä. – suomalaisten suoratoistopalveluiden katalogi osoitteessa https://hupari.net/tv/.
// Oma worker `misa`. hupari.net:n custom domain on `nhl`-workerilla, joka välittää /tv/-polut tänne
// service bindingillä (MISA_APP). Suoraan myös misa.<tili>.workers.dev/tv/ testausta varten.
//   GET  /tv/…                 sivu (public/tv/) ja TMDB/OMDb-välitys (src/tv.js)
//   *    /tv/api/push/…, /tv/api/feed   ilmoitukset ja Uutta Suomessa -syöte (src/tvpush.js)
//   *    /tv/api/match/…        mätsäys (src/tvmatch.js)
//   *    /tv/api/sync           lista ja katsotut laitteiden välillä (src/tvpush.js)
//   GET  /tv/update            aja aamuseuranta käsin (kerran puolessa tunnissa)
// Data: KV DATA (sama nimiavaruus kuin nhl-workerilla; Misän avaimet alkavat tv-), secretit TMDB_KEY, OMDB_KEY, VAPID_JWK.

import { tv } from './tv.js';
import { pushApi, tvJob, syncApi } from './tvpush.js';
import { matchApi } from './tvmatch.js';

// Ajastus (wrangler.toml "*/15 6-9 * * *"): seuranta kulkee kursorilla useassa erässä, joka erä omana ajonaan (50 haun raja).
const RUNS = new Set(['06:00', '06:30', '07:00', '07:45', '08:00', '08:15', '08:30', '08:45', '09:15', '09:30', '09:45']);
const MANUAL_GAP_MS = 30 * 60_000;

async function run(env) {
  try {
    const msg = await tvJob(env);
    await env.DATA.put('status_tv', JSON.stringify({ ok: true, at: new Date().toISOString(), msg }));
    return { ok: true, msg };
  } catch (e) {
    await env.DATA.put('status_tv', JSON.stringify({ ok: false, at: new Date().toISOString(), error: String(e.message || e) }));
    return { ok: false, error: String(e.message || e) };
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

export default {
  async scheduled(event, env, ctx) {
    const t = new Date(Math.round(event.scheduledTime / 900_000) * 900_000).toISOString().slice(11, 16);
    if (RUNS.has(t)) ctx.waitUntil(run(env));
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p.startsWith('/tv/api/push/') || p === '/tv/api/feed') return pushApi(req, env, url);
    if (p.startsWith('/tv/api/match/')) return matchApi(req, env, url);
    if (p === '/tv/api/sync') return syncApi(req, env);
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    if (p === '/tv/update') {
      const last = Number(await env.DATA.get('manual_tv') || 0);
      if (Date.now() - last < MANUAL_GAP_MS) return json({ ok: false, error: 'ajettu alle 30 min sitten' }, 429);
      await env.DATA.put('manual_tv', String(Date.now()));
      return json(await run(env));
    }
    if (p === '/') return Response.redirect(url.origin + '/tv/', 302);
    if (/^\/tv(\/|$)/.test(p)) return tv(req, env, url, ctx);
    return new Response('Not found', { status: 404 });
  },
};
