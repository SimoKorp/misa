// Misä. (hupari.net/tv/): mätsäys kaksin tai porukalla. Jokainen pyyhkii saman julistepakan läpi; nimikkeet,
// joista useampi tykkää, ovat mätsejä. Huone vanhenee kahdessa vuorokaudessa.
//
//   POST /tv/api/match/create {deck, name}       -> {code, member}
//   POST /tv/api/match/join   {code, name}       -> {member}
//   POST /tv/api/match/vote   {code, member, votes: {"tv:1": 1|0, ...}}
//   GET  /tv/api/match/<CODE>                    -> {deck, members, matches}
//
// KV (DATA): tvmatch:<CODE> {deck, members:[{id,name}], created}; tvmatchv:<CODE>:<member> {avain: 1|0}
// Äänet ovat jäsenkohtaisissa avaimissa, jotta samanaikaiset pyyhkäisyt eivät kirjoita toistensa yli.

const TTL = 2 * 86400;
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rnd = (n, ch) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => ch[b % ch.length]).join('');
const name = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 20) || 'Kaveri';
const getJ = async (env, k) => { const v = await env.DATA.get(k); return v ? JSON.parse(v) : null; };
const putJ = (env, k, v) => env.DATA.put(k, JSON.stringify(v), { expirationTtl: TTL });

function cleanDeck(deck) {
  const out = [], seen = new Set();
  for (const d of Array.isArray(deck) ? deck : []) {
    if (!/^(tv|movie):\d{1,9}$/.test(d?.k) || seen.has(d.k)) continue;
    seen.add(d.k);
    out.push({ k: d.k, t: String(d.t || '').slice(0, 120), p: /^\/[\w.-]{1,80}$/.test(d.p || '') ? d.p : null,
      y: String(d.y || '').slice(0, 4), r: Number(d.r) ? Math.round(Number(d.r) * 10) / 10 : null,
      s: (Array.isArray(d.s) ? d.s : []).filter((x) => Number.isInteger(x)).slice(0, 8) });
    if (out.length >= 60) break;
  }
  return out;
}

export async function matchApi(req, env, url) {
  const path = url.pathname.slice('/tv/api/match'.length);
  let m;
  if (req.method === 'GET' && (m = path.match(/^\/([A-Z2-9]{5})$/))) {
    const room = await getJ(env, 'tvmatch:' + m[1]);
    if (!room) return json({ error: 'Huonetta ei löytynyt tai se on vanhentunut.' }, 404);
    const votes = await Promise.all(room.members.map((x) => getJ(env, `tvmatchv:${m[1]}:${x.id}`).then((v) => v || {})));
    const likes = {};
    votes.forEach((v, i) => Object.entries(v).forEach(([k, val]) => { if (val === 1) (likes[k] = likes[k] || []).push(room.members[i].name); }));
    const matches = Object.entries(likes).filter(([, who]) => who.length >= 2)
      .map(([k, who]) => ({ k, who })).sort((a, b) => b.who.length - a.who.length);
    return json({ code: m[1], deck: room.deck, members: room.members.map((x, i) => ({ name: x.name, done: Object.keys(votes[i]).length })),
      matches });
  }
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  if (path === '/create') {
    const deck = cleanDeck(b.deck);
    if (deck.length < 5) return json({ error: 'Liian vähän nimikkeitä – väljennä suodattimia.' }, 400);
    let code;
    for (let i = 0; i < 5; i++) { code = rnd(5, CODE_CH); if (!(await env.DATA.get('tvmatch:' + code))) break; }
    const member = rnd(12, CODE_CH);
    await putJ(env, 'tvmatch:' + code, { deck, members: [{ id: member, name: name(b.name) }], created: Date.now() });
    return json({ code, member });
  }
  const code = String(b.code || '').toUpperCase();
  if (!/^[A-Z2-9]{5}$/.test(code)) return json({ error: 'Koodi on viisi merkkiä.' }, 400);
  const room = await getJ(env, 'tvmatch:' + code);
  if (!room) return json({ error: 'Huonetta ei löytynyt tai se on vanhentunut.' }, 404);
  if (path === '/join') {
    if (room.members.length >= 8) return json({ error: 'Huone on täynnä (8).' }, 400);
    const member = rnd(12, CODE_CH);
    room.members.push({ id: member, name: name(b.name) });
    await putJ(env, 'tvmatch:' + code, room);
    return json({ member });
  }
  if (path === '/vote') {
    const me = room.members.find((x) => x.id === b.member);
    if (!me) return json({ error: 'Et ole tässä huoneessa.' }, 403);
    const keys = new Set(room.deck.map((d) => d.k));
    const cur = (await getJ(env, `tvmatchv:${code}:${me.id}`)) || {};
    for (const [k, v] of Object.entries(b.votes || {})) if (keys.has(k) && (v === 1 || v === 0)) cur[k] = v;
    await putJ(env, `tvmatchv:${code}:${me.id}`, cur);
    return json({ ok: true, n: Object.keys(cur).length });
  }
  return json({ error: 'not found' }, 404);
}
