// Misä. (hupari.net/tv/): ilmoitukset puhelimeen (Web Push) ja "Uutta Suomessa" -syöte.
//
//   POST /tv/api/push/subscribe  {sub, list}  tallentaa selaimen push-tilauksen ja oman listan -> {id}
//   POST /tv/api/push/list       {id, list}   päivittää listan (avaimet "tv:123", "movie:456")
//   POST /tv/api/push/test       {id}         lähettää testi-ilmoituksen
//   POST /tv/api/push/unsubscribe {id}
//   GET  /tv/api/push/inbox?id=             viimeisimmät ilmoitukset (service worker, jos push tuli ilman sisältöä)
//   GET  /tv/api/feed                       Uutta Suomessa: viimeisimmät saapumiset ja poistumiset palveluista
//
// Ajastettu työ tvJob (index.js SCHEDULE, useita kertoja aamussa): käy läpi seurattavat nimikkeet (tilaajien listat +
// suosituimmat palveluissamme) kursorilla, enintään BUDGET TMDB-hakua per ajo (Workersin ilmaisversiossa 50 alipyyntöä).
// Jokaisesta nimikkeestä tallennetaan KV:hen tila (palvelut Suomessa, viimeisin jakso); muutoksista syntyy tapahtumia
// syötteeseen ja listan omistajien ilmoituksiin. Ensimmäinen havainto vain tallennetaan (ei ilmoitusta).
//
// KV (DATA): tvpush_index (tilaustunnukset), tvpush:<id> {sub,list,created}, tvinbox:<id> [viestit],
//            tvstate:<avain> {svc,ep,epAir}, tvfeed [tapahtumat], tvcursor {day,i,keys}
// Salaisuus VAPID_JWK (yksityinen avain JWK-muodossa); julkinen avain alla ja sivulla (tv/index.html VAPID_PUBLIC).

const TMDB = 'https://api.themoviedb.org/3';
export const VAPID_PUBLIC = 'BKyO1lElFPZ1umnu5jhV5h1LV7Zoje563RbIh2FrIr5cjm7xZJnX9tMHHnOjzsYVpyQTi0_ElSX9RYxAcAGvBYA';
const BUDGET = 38;
// TMDB:n palvelutunnukset -> sivun palvelut (sama kuin tv/index.html SERVICES)
const SVC = { 8: 'Netflix', 1899: 'HBO Max', 119: 'Prime Video', 76: 'Viaplay', 1773: 'SkyShowtime', 2801: 'SkyShowtime', 337: 'Disney+', 350: 'Apple TV+', 323: 'Yle Areena', 338: 'Ruutu', 2029: 'MTV Katsomo' };
const SVC_ID = { 2801: 1773 };
const PROVIDERS = '8|1899|119|76|1773|337|350|323|338|2029';

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const enc = new TextEncoder();
const today = () => new Date().toISOString().slice(0, 10);

async function subId(endpoint) {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode(endpoint))).slice(0, 32);
}
const validKey = (k) => typeof k === 'string' && /^(tv|movie):\d{1,9}$/.test(k);
const cleanList = (l) => [...new Set((Array.isArray(l) ? l : []).filter(validKey))].slice(0, 300);

async function getJ(env, key, def) { const v = await env.DATA.get(key); return v ? JSON.parse(v) : def; }
const putJ = (env, key, v, opts) => env.DATA.put(key, JSON.stringify(v), opts);

// ---- Web Push (RFC 8291 aes128gcm + VAPID RFC 8292) ----
export async function vapidAuth(env, endpoint) {
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const data = part({ typ: 'JWT', alg: 'ES256' }) + '.' +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://hupari.net/tv/' });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(data));
  return `vapid t=${data}.${b64u(sig)}, k=${VAPID_PUBLIC}`;
}
async function hkdf(salt, ikm, info, bits) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bits));
}
export async function encrypt(sub, payload) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...ua, ...asPub]);
  const ikm = await hkdf(auth, secret, keyInfo, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 96);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, new Uint8Array([...enc.encode(payload), 2])));
  const header = new Uint8Array(21 + asPub.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPub.length;
  header.set(asPub, 21);
  const body = new Uint8Array(header.length + ct.length);
  body.set(header, 0); body.set(ct, header.length);
  return body;
}
// Palauttaa HTTP-tilan; 404/410 = tilaus on poistunut
async function sendPush(env, sub, msg) {
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(env, sub.endpoint), TTL: '86400', Urgency: 'normal',
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
    body: await encrypt(sub, JSON.stringify(msg)),
  });
  return r.status;
}

async function addInbox(env, id, msgs) {
  const box = await getJ(env, 'tvinbox:' + id, []);
  box.unshift(...msgs.map((m) => ({ ...m, at: new Date().toISOString() })));
  await putJ(env, 'tvinbox:' + id, box.slice(0, 30), { expirationTtl: 30 * 86400 });
}
// Useampi uutinen yhdeksi ilmoitukseksi
const summary = (msgs) => msgs.length === 1 ? msgs[0]
  : { title: `Misä.: ${msgs.length} uutta listaltasi`, body: msgs.map((m) => m.body).join('\n').slice(0, 300), url: '/tv/?view=calendar', tag: 'misa-many' };

export async function pushApi(req, env, url) {
  const path = url.pathname.slice('/tv/api'.length);
  if (!env.VAPID_JWK) return json({ error: 'VAPID_JWK puuttuu' }, 500);
  if (path === '/feed' && req.method === 'GET') {
    const feed = await getJ(env, 'tvfeed', []);
    const cur = await getJ(env, 'tvcursor', null);
    return new Response(JSON.stringify({ since: cur?.since || null, events: feed }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
  }
  if (path === '/push/inbox' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!/^[\w-]{32}$/.test(id)) return json({ error: 'bad id' }, 400);
    return json(await getJ(env, 'tvinbox:' + id, []));
  }
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  if (path === '/push/subscribe') {
    const sub = b.sub;
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return json({ error: 'bad sub' }, 400);
    const id = await subId(sub.endpoint);
    const prev = await getJ(env, 'tvpush:' + id, null);
    await putJ(env, 'tvpush:' + id, { sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
      list: cleanList(b.list), created: prev?.created || Date.now() });
    const idx = await getJ(env, 'tvpush_index', []);
    if (!idx.includes(id)) { idx.push(id); await putJ(env, 'tvpush_index', idx.slice(-200)); }
    return json({ id });
  }
  const id = String(b.id || '');
  if (!/^[\w-]{32}$/.test(id)) return json({ error: 'bad id' }, 400);
  const rec = await getJ(env, 'tvpush:' + id, null);
  if (!rec) return json({ error: 'unknown' }, 404);
  if (path === '/push/list') {
    rec.list = cleanList(b.list);
    await putJ(env, 'tvpush:' + id, rec);
    return json({ ok: true, n: rec.list.length });
  }
  if (path === '/push/test') {
    const msg = { title: 'Misä.', body: 'Ilmoitukset toimivat. Kerron, kun listasi sarjoihin tulee uusi jakso tai elokuva saapuu palveluun.', url: '/tv/', tag: 'misa-test' };
    await addInbox(env, id, [msg]);
    const st = await sendPush(env, rec.sub, msg);
    return json({ ok: st < 300, status: st });
  }
  if (path === '/push/unsubscribe') {
    await env.DATA.delete('tvpush:' + id);
    const idx = (await getJ(env, 'tvpush_index', [])).filter((x) => x !== id);
    await putJ(env, 'tvpush_index', idx);
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

// ---- Ajastettu seuranta ----
export async function tvJob(env) {
  if (!env.TMDB_KEY) return 'TMDB_KEY puuttuu';
  let used = 0;
  const tmdb = async (path, params = {}) => {
    used++;
    const q = new URLSearchParams({ ...params, api_key: env.TMDB_KEY });
    const r = await fetch(`${TMDB}${path}?${q}`);
    if (!r.ok) throw new Error('TMDB ' + r.status);
    return r.json();
  };
  const idx = await getJ(env, 'tvpush_index', []);
  const subs = (await Promise.all(idx.map((id) => getJ(env, 'tvpush:' + id, null).then((r) => r && { id, ...r })))).filter(Boolean);
  let cur = await getJ(env, 'tvcursor', null);
  if (!cur || cur.day !== today()) {
    // päivän seurattavat: tilaajien listat ensin, sitten suosituimmat palveluissamme ja viikon trendit
    const keys = new Set(subs.flatMap((s) => s.list));
    const lists = await Promise.all([
      ...[1, 2].map((page) => tmdb('/discover/movie', { watch_region: 'FI', with_watch_providers: PROVIDERS, with_watch_monetization_types: 'flatrate', sort_by: 'popularity.desc', page })),
      ...[1, 2].map((page) => tmdb('/discover/tv', { watch_region: 'FI', with_watch_providers: PROVIDERS, with_watch_monetization_types: 'flatrate', sort_by: 'popularity.desc', page })),
      tmdb('/trending/all/week'),
    ].map((p) => p.catch(() => ({ results: [] }))));
    lists.forEach((l, i) => (l.results || []).forEach((r) => {
      const t = r.media_type || (i < 2 ? 'movie' : 'tv');
      if (t === 'movie' || t === 'tv') keys.add(t + ':' + r.id);
    }));
    cur = { day: today(), i: 0, keys: [...keys].slice(0, 400), since: cur?.since || today() };
  } else {
    // päivän aikana tilatut listat mukaan loppuun
    const extra = subs.flatMap((s) => s.list).filter((k) => !cur.keys.includes(k));
    cur.keys.push(...new Set(extra));
  }
  const reserve = Math.min(subs.length, 8); // push-lähetyksille
  const events = [];
  while (cur.i < cur.keys.length && used < BUDGET - reserve) {
    const key = cur.keys[cur.i++];
    const [type, id] = key.split(':');
    let d;
    try { d = await tmdb(`/${type}/${id}`, { language: 'fi-FI', append_to_response: 'watch/providers' }); } catch (e) { continue; }
    const fi = d['watch/providers']?.results?.FI || {};
    const svc = [...new Set([...(fi.flatrate || []), ...(fi.free || []), ...(fi.ads || [])]
      .map((p) => SVC_ID[p.provider_id] || p.provider_id).filter((p) => SVC[p]))].sort((a, b) => a - b);
    const le = d.last_episode_to_air;
    const ep = le ? `${le.season_number}x${le.episode_number}` : null;
    const title = d.title || d.name, poster = d.poster_path || null;
    const prev = await getJ(env, 'tvstate:' + key, null);
    const state = { svc, ep, epAir: le?.air_date || null, title };
    if (prev) {
      for (const p of svc.filter((x) => !prev.svc.includes(x))) events.push({ key, kind: 'arrive', svc: SVC[p], title, poster, date: today() });
      for (const p of prev.svc.filter((x) => !svc.includes(x))) events.push({ key, kind: 'leave', svc: SVC[p], title, poster, date: today() });
      if (ep && prev.ep && ep !== prev.ep) events.push({ key, kind: 'episode', title, poster, date: today(), s: le.season_number, e: le.episode_number,
        name: le.name && !/^Jakso \d+$/.test(le.name) ? le.name : '', svc: svc.map((p) => SVC[p]).join(', ') });
    }
    if (!prev || prev.ep !== ep || prev.svc.join() !== svc.join()) await putJ(env, 'tvstate:' + key, state);
  }
  await putJ(env, 'tvcursor', cur);
  if (!events.length) return `seuranta ${cur.i}/${cur.keys.length}, ei muutoksia (${used} hakua)`;
  const feedEv = events.filter((e) => e.kind !== 'episode');
  if (feedEv.length) {
    const feed = await getJ(env, 'tvfeed', []);
    await putJ(env, 'tvfeed', [...feedEv.reverse(), ...feed].slice(0, 300));
  }
  // ilmoitukset listan omistajille
  let sent = 0;
  for (const s of subs) {
    const mine = events.filter((e) => s.list.includes(e.key));
    if (!mine.length) continue;
    const msgs = mine.map((e) => e.kind === 'episode'
      ? { title: e.title, body: `Uusi jakso: kausi ${e.s}, jakso ${e.e}${e.name ? ' – ' + e.name : ''}${e.svc ? ' · ' + e.svc : ''}`, url: '/tv/?view=calendar', tag: e.key }
      : { title: e.title, body: e.kind === 'arrive' ? `Saapui palveluun ${e.svc}` : `Poistuu palvelusta ${e.svc}`, url: '/tv/?view=list', tag: e.key });
    await addInbox(env, s.id, msgs);
    if (used >= BUDGET + 10) continue; // ilmoitus jää postilaatikkoon
    used++;
    try {
      const st = await sendPush(env, s.sub, summary(msgs));
      if (st === 404 || st === 410) { await env.DATA.delete('tvpush:' + s.id); await putJ(env, 'tvpush_index', idx.filter((x) => x !== s.id)); }
      else sent++;
    } catch (e) { /* seuraavalla kerralla */ }
  }
  return `seuranta ${cur.i}/${cur.keys.length}, ${events.length} muutosta, ${sent} ilmoitusta (${used} hakua)`;
}

// ---- Synkka: oma lista ja katsotut laitteiden välillä synkkakoodilla (POST /tv/api/sync {code?, list, removed, watched}) ----
// Yhdistäminen: lista = molempien unioni, paitsi jos nimike on poistettu (removed) lisäyksen jälkeen; katsotut = uusin merkintä.
const SYNC_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const num0 = (v) => (Number.isFinite(+v) ? +v : 0);
function cleanItem(x) {
  return { type: x.type === 'tv' ? 'tv' : 'movie', id: num0(x.id), title: String(x.title || '').slice(0, 120), orig: String(x.orig || '').slice(0, 120),
    poster: /^\/[\w.-]{1,80}$/.test(x.poster || '') ? x.poster : null, date: String(x.date || '').slice(0, 10),
    genre_ids: (Array.isArray(x.genre_ids) ? x.genre_ids : []).filter(Number.isInteger).slice(0, 10),
    vote_average: num0(x.vote_average), vote_count: num0(x.vote_count), added: num0(x.added) };
}
export async function syncApi(req, env) {
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  let code = b.code ? String(b.code).toUpperCase() : null, rec;
  if (code) {
    if (!/^[A-Z2-9]{8}$/.test(code)) return json({ error: 'Synkkakoodi on kahdeksan merkkiä.' }, 400);
    rec = await getJ(env, 'tvsync:' + code, null);
    if (!rec) return json({ error: 'Koodia ei löytynyt.' }, 404);
  } else {
    code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => SYNC_CH[x % SYNC_CH.length]).join('');
    rec = { list: {}, removed: {}, watched: {} };
  }
  const removed = { ...rec.removed };
  for (const [k, t] of Object.entries(b.removed || {})) if (validKey(k)) removed[k] = Math.max(removed[k] || 0, num0(t));
  const list = { ...rec.list };
  for (const [k, x] of Object.entries(b.list || {})) {
    if (!validKey(k) || !x) continue;
    const it = cleanItem(x);
    if (!list[k] || it.added > list[k].added) list[k] = it;
  }
  for (const k of Object.keys(list)) if (removed[k] && removed[k] >= list[k].added) delete list[k];
  const watched = { ...rec.watched };
  for (const [k, w] of Object.entries(b.watched || {})) {
    if (!validKey(k) || !w) continue;
    const v = w.del ? { del: true, at: num0(w.at) } : { s: num0(w.s), e: num0(w.e), at: num0(w.at) };
    if (!watched[k] || v.at > watched[k].at) watched[k] = v;
  }
  const out = { list: Object.fromEntries(Object.entries(list).slice(-500)), removed: Object.fromEntries(Object.entries(removed).slice(-1000)),
    watched: Object.fromEntries(Object.entries(watched).slice(-1000)) };
  await putJ(env, 'tvsync:' + code, out, { expirationTtl: 400 * 86400 });
  return json({ code, ...out });
}
