// Streamikatalogi osoitteessa https://hupari.net/tv/ (sivu: repon kansio tv/).
//   GET /tv/api/<polku>?<parametrit>  välittää sallitut TMDB-kutsut (v3) palvelimen avaimella (secret TMDB_KEY),
//                                      joten avain ei näy selaimelle. Vastaukset Cloudflaren välimuistissa 6 h.
//   GET /tv/api/x/ratings/<movie|tv>/<id>  IMDb-, Rotten Tomatoes- ja Metacritic-arviot OMDb:stä (secret OMDB_KEY,
//                                      ilman sitä vain TMDB-arvio ja IMDb-tunnus). Välimuistissa 24 h.
//   GET /tv/api/x/episodes/<id>[?season=n]  sarjan kauden jaksot arvioineen: TMDB + IMDb (OMDb), oletuksena
//                                      viimeisin esitetty kausi. Välimuistissa 6 h.
//   GET /tv/api/x/upcoming/<id>        sarjan tuoreet ja tulevat jaksot (viimeisin ja seuraava kausi) sekä kanavat
//                                      (Suomen julkaisupäivän arviota varten). Välimuistissa 6 h.
// Data: TMDB (watch/providers-tiedot JustWatchilta), OMDb. Vain ei-kaupallinen käyttö, lähdemaininta sivulla.

const TMDB = 'https://api.themoviedb.org/3';
const OMDB = 'https://www.omdbapi.com/';
const TTL = 6 * 3600;
// Vain sivun tarvitsemat polut, jottei välityspalvelinta voi käyttää koko TMDB:n rajapintana.
const ALLOWED = [
  /^\/search\/multi$/,
  /^\/discover\/(movie|tv)$/,
  /^\/trending\/(all|movie|tv)\/(day|week)$/,
  /^\/(movie|tv)\/\d{1,9}\/(watch\/providers|recommendations|similar|keywords)$/,
  /^\/movie\/\d{1,9}\/release_dates$/,
  /^\/(movie|tv)\/\d{1,9}$/,
  /^\/watch\/providers\/(movie|tv)$/,
];
const PARAMS = ['query', 'page', 'language', 'include_adult', 'watch_region', 'with_watch_providers',
  'with_watch_monetization_types', 'sort_by', 'with_genres', 'with_keywords', 'without_genres', 'vote_count.gte', 'vote_average.gte',
  'primary_release_date.gte', 'primary_release_date.lte', 'first_air_date.gte', 'first_air_date.lte'];

export async function tv(req, env, url, ctx) {
  if (url.pathname === '/tv') return Response.redirect(url.origin + '/tv/' + url.search, 301);
  const path = url.pathname.slice('/tv'.length).replace(/\/{2,}/g, '/');
  if (path.startsWith('/api/x/')) return extra(env, url, path.slice('/api/x'.length), ctx);
  if (path.startsWith('/api/')) return api(env, url, path.slice(4), ctx);
  return env.ASSETS.fetch(new Request(new URL('/tv' + path + url.search, url.origin), req));
}

const out = (body, status, maxAge) => new Response(body, {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}` },
});

// Välimuisti Cloudflaren Cache API:lla: make() palauttaa JSON-tekstin tai heittää virheen (ei tallenneta).
async function cachedJson(ctx, key, ttl, make) {
  const k = new Request('https://hupari.net/tv/__cache' + key);
  const hit = await caches.default.match(k);
  if (hit) return hit.text();
  const body = await make();
  ctx.waitUntil(caches.default.put(k, new Response(body, { headers: { 'Cache-Control': `public, max-age=${ttl}` } })));
  return body;
}

async function tmdb(env, path, params = {}) {
  const q = new URLSearchParams(params);
  q.set('api_key', env.TMDB_KEY);
  const r = await fetch(TMDB + path + '?' + q, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('TMDB ' + r.status);
  return r.json();
}

async function omdb(env, params) {
  if (!env.OMDB_KEY) return null;
  const q = new URLSearchParams(params);
  q.set('apikey', env.OMDB_KEY);
  try {
    const r = await fetch(OMDB + '?' + q);
    if (!r.ok) return null;
    const d = await r.json();
    return d.Response === 'True' ? d : null;
  } catch (e) {
    return null;
  }
}

const num = (s) => { const n = parseFloat(String(s || '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

async function api(env, url, path, ctx) {
  if (!ALLOWED.some((r) => r.test(path))) return out('{"error":"not allowed"}', 404, 0);
  if (!env.TMDB_KEY) return out('{"error":"TMDB_KEY puuttuu"}', 500, 0);
  // parametrit aakkosjärjestykseen, jotta välimuistin avain on sama samalle kyselylle
  const q = {};
  for (const k of PARAMS.filter((k) => url.searchParams.has(k)).sort()) q[k] = url.searchParams.get(k).slice(0, 200);
  try {
    const body = await cachedJson(ctx, path + '?' + new URLSearchParams(q), TTL, async () => JSON.stringify(await tmdb(env, path, q)));
    return out(body, 200, 3600);
  } catch (e) {
    return out(JSON.stringify({ error: e.message.startsWith('TMDB') ? e.message : 'TMDB ei vastaa' }), 502, 0);
  }
}

async function extra(env, url, path, ctx) {
  if (!env.TMDB_KEY) return out('{"error":"TMDB_KEY puuttuu"}', 500, 0);
  const o = env.OMDB_KEY ? 1 : 0; // avaimen lisäys ei jää vanhan välimuistin taakse
  let m;
  try {
    if ((m = path.match(/^\/ratings\/(movie|tv)\/(\d{1,9})$/))) {
      const [, type, id] = m;
      const body = await cachedJson(ctx, `/x/ratings/${type}/${id}?o=${o}`, 24 * 3600, async () => {
        const d = await tmdb(env, `/${type}/${id}`, { append_to_response: 'external_ids' });
        const imdbId = d.imdb_id || d.external_ids?.imdb_id || null;
        const res = { imdbId, tmdb: d.vote_count ? { rating: d.vote_average, votes: d.vote_count } : null, omdb: !!o };
        const om = imdbId ? await omdb(env, { i: imdbId }) : null;
        if (om) {
          const src = (name) => (om.Ratings || []).find((r) => r.Source === name)?.Value || null;
          res.imdb = num(om.imdbRating) != null ? { rating: num(om.imdbRating), votes: num(om.imdbVotes) || 0 } : null;
          res.rt = src('Rotten Tomatoes'); // esim. "93%" – sarjoilla usein puuttuu
          res.mc = num(om.Metascore);
        }
        return JSON.stringify(res);
      });
      return out(body, 200, 1800);
    }
    if ((m = path.match(/^\/episodes\/(\d{1,9})$/))) {
      const id = m[1];
      const want = url.searchParams.get('season');
      if (want && !/^\d{1,3}$/.test(want)) return out('{"error":"bad season"}', 400, 0);
      const body = await cachedJson(ctx, `/x/episodes/${id}?s=${want || ''}&o=${o}`, TTL, async () => {
        const d = await tmdb(env, `/tv/${id}`, { append_to_response: 'external_ids', language: 'fi-FI' });
        const season = want ? +want : (d.last_episode_to_air?.season_number ?? null);
        const base = { id: +id, name: d.name, poster: d.poster_path, imdbId: d.external_ids?.imdb_id || null,
          seasons: d.number_of_seasons || 0, season };
        if (season == null) return JSON.stringify({ ...base, episodes: [] });
        const [s, om] = await Promise.all([
          tmdb(env, `/tv/${id}/season/${season}`, { language: 'fi-FI' }),
          base.imdbId ? omdb(env, { i: base.imdbId, Season: season }) : null,
        ]);
        const imdb = {};
        for (const e of om?.Episodes || []) imdb[+e.Episode] = num(e.imdbRating);
        const episodes = (s.episodes || []).map((e) => ({
          n: e.episode_number, name: e.name, air: e.air_date || null, still: e.still_path || null,
          tmdb: e.vote_count ? { rating: e.vote_average, votes: e.vote_count } : null,
          imdb: imdb[e.episode_number] ?? null, type: e.episode_type || null,
        }));
        return JSON.stringify({ ...base, omdb: !!om, episodes });
      });
      return out(body, 200, 1800);
    }
    if ((m = path.match(/^\/upcoming\/(\d{1,9})$/))) {
      const id = m[1];
      const body = await cachedJson(ctx, `/x/upcoming/${id}?v2&o=${o}`, TTL, async () => {
        const d = await tmdb(env, `/tv/${id}`, { language: 'fi-FI', append_to_response: 'external_ids' });
        const seasons = [...new Set([d.last_episode_to_air?.season_number, d.next_episode_to_air?.season_number]
          .filter((n) => n != null))].slice(0, 2);
        const imdbId = d.external_ids?.imdb_id;
        const [lists, imdbS] = await Promise.all([
          Promise.all(seasons.map((n) => tmdb(env, `/tv/${id}/season/${n}`, { language: 'fi-FI' }).catch(() => null))),
          // TMDB:n päivä on usein kanavan (lineaari-TV) esityspäivä; IMDb:n julkaisupäivä vastaa suoratoistoa paremmin
          Promise.all(seasons.map((n) => (imdbId ? omdb(env, { i: imdbId, Season: n }) : null))),
        ]);
        const rel = (si, n) => { const v = imdbS[si]?.Episodes?.find((e) => +e.Episode === n)?.Released; return /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null; };
        const from = new Date(Date.now() - 21 * 864e5).toISOString().slice(0, 10);
        const episodes = [];
        lists.forEach((sn, i) => (sn?.episodes || []).forEach((e) => {
          const air = rel(i, e.episode_number) || e.air_date;
          if (air && air >= from) episodes.push({ s: seasons[i], n: e.episode_number, name: e.name, air, imdb: !!rel(i, e.episode_number), type: e.episode_type || null });
        }));
        // tuleva jakso ilman päivämäärää kauden listassa (esim. vasta ilmoitettu) – mukaan next_episode_to_airista
        const nx = d.next_episode_to_air;
        if (nx?.air_date && !episodes.some((e) => e.s === nx.season_number && e.n === nx.episode_number))
          episodes.push({ s: nx.season_number, n: nx.episode_number, name: nx.name, air: nx.air_date, type: nx.episode_type || null });
        episodes.sort((a, b) => a.air.localeCompare(b.air) || a.n - b.n);
        return JSON.stringify({ id: +id, name: d.name, poster: d.poster_path, status: d.status,
          networks: (d.networks || []).map((n) => n.id), episodes });
      });
      return out(body, 200, 1800);
    }
  } catch (e) {
    return out(JSON.stringify({ error: e.message.startsWith('TMDB') ? e.message : 'palvelu ei vastaa' }), 502, 0);
  }
  return out('{"error":"not allowed"}', 404, 0);
}
