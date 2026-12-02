# Misä. – Kyl se jossai näkyy.

Suomalaisten suoratoistopalveluiden katalogi osoitteessa https://hupari.net/tv/ (Simon Cloudflare-tili, ilmainen taso).
Irrotettu reposta SimoKorp/nhl-teksti-tv 2.12.2026 omaksi projektikseen.

## Rakenne ja julkaisu
- Oma Cloudflare Worker `misa` (`wrangler.toml`, `src/index.js`). hupari.net on `nhl`-workerin custom domain; se välittää
  /tv/-polut tälle workerille service bindingillä `MISA_APP` (nhl-teksti-tv/worker/wrangler.toml). Älä lisää Misä.-koodia nhl-repoon.
- Sivu `public/tv/` (index.html, sw.js, manifest, kuvakkeet) palvellaan polussa /tv/; worker ensin (`run_worker_first`).
- Julkaisu: `npm install && npx wrangler deploy` tämän repon juuresta. Testi: `npx wrangler versions upload` → esikatseluosoite
  `https://<versio>-misa.<tili>.workers.dev/tv/`. Paikallisesti `.dev.vars` (gitignore) + `npx wrangler dev`.
- Secretit: `TMDB_KEY`, `OMDB_KEY`, `VAPID_JWK` (`npx wrangler secret put …`). Älä koskaan commitoi avaimia.
- KV `DATA` on sama nimiavaruus kuin nhl-workerilla (ei datan siirtoa). Misän avaimet: `tvsync:<KOODI>`, `tvmatch:<KOODI>`,
  `tvpush:<id>`, `tvpush_index`, `tvstate:<avain>`, `tvcursor`, `status_tv`, `manual_tv`.
- Ajastus `*/15 6-9 * * *` (UTC), ajot `RUNS`-listan vartteina (src/index.js); käsin `GET /tv/update` (kerran 30 min).

## Sivu ja rajapinnat
- `public/tv/index.html` – Streamikatalogi "Misä. – Kyl se jossai näkyy." osoitteessa hupari.net/tv/ (28.11.2026, prototyyppi): mitä Suomen suoratoistopalveluissa (Netflix, HBO Max,
  Prime Video, Viaplay, SkyShowtime, Disney+) on, haku, palvelusuodatin, suositukset ja virheilmoitukset (toistaiseksi selaimen muistiin).
  Ei teksti-tv-ydintä. Data TMDB:stä (saatavuus JustWatchilta) workerin kautta: `src/tv.js`, `GET /tv/api/<TMDB-polku>`
  (vain sallitut polut ja parametrit, Cloudflaren välimuistissa 6 h), avain secretinä `TMDB_KEY` (`npx wrangler secret put TMDB_KEY`).
  TMDB:n palvelutunnukset FI: Netflix 8, Prime 119, Disney+ 337, SkyShowtime 1773 (+2801 Amazon-kanava), Viaplay 76, HBO Max 1899.
  Huom: /discover with_watch_providers=76 ei noudata monetization-suodatinta (tuo Viaplayn vuokraelokuvat), joten sivu
  tarkistaa jokaisen tuloksen omasta watch/providers-tiedosta. Sama tiedosto toimii myös paikallisena (file://), jolloin avain kysytään.
  Näkymät: "Puhutuimmat ja hyvin arvostellut" (TMDB trending/week, arvio ≥ 7, valituissa palveluissa), Suosituimmat, Parhaiten
  arvostellut; suodattimet lajityyppi (`GENRES`, elokuva- ja sarjagenret eri tunnuksin) ja aikakausi (`ERAS`); "Miekka ja magia", "Lohikäärmeet" ja sarjojen "Fantasia" (TMDB:n sarjagenre 10765 = Sci-Fi & Fantasy) rajataan TMDB-avainsanoilla (`KW`, discover `with_keywords`, trendeille ja haulle `/keywords` nimikkeittäin). Näkymä "Huippujaksot" (oma välilehti). Ulkoasu "elokuvalehti": Instrument Serif + IBM Plex Mono (Google Fonts), lämmin musta / paperi, yksi punainen korostus:
  trendaavien sarjojen viime 30 pv:n jaksot, joiden arvio ≥ 8,3 tai ≥ kauden ka. + 0,5 (yksi per sarja). Arviot workerin
  `/tv/api/x/ratings/<movie|tv>/<id>` (IMDb, RT, Metacritic OMDb:stä, secret `OMDB_KEY`; ilman sitä vain TMDB) ja jaksot
  `/tv/api/x/episodes/<id>[?season=n]` (TMDB + IMDb-jaksoarviot OMDb:stä). Paikallinen testaus: `.dev.vars` (gitignore) + `npx wrangler dev`.
  Oma lista (♡, localStorage `list`), Kalenteri (`/tv/api/x/upcoming/<id>`; Suomen päivä = USA:n kanavilla +1 pv, Netflix/Disney+/Apple/Prime
  sama päivä), Tilausvahti (ahne joukkopeite palveluista), Osta & vuokraa -tila (kaupat `STORES`). `src/tvpush.js`: Web Push
  (VAPID, salaisuus `VAPID_JWK`, julkinen avain koodissa ja sivulla; sw.js + manifest.webmanifest), Uutta Suomessa -syöte ja ajastettu
  työ `tv` (RUNS useita vartteja 6–9 UTC, kursori `tvcursor`, tila `tvstate:<avain>`, max ~38 TMDB-hakua per ajo; käsin
  `/tv/update`). Katsottu-seuranta (localStorage `watched`, sarjoista viimeisin katsottu K/J) ja Jatka katsomista; Mitä katsotaan tänään (`openTonight`);
  synkkakoodi `POST /tv/api/sync` (tvpush.js `syncApi`, KV `tvsync:<KOODI>`, lista + poistot + katsotut yhdistetään). Kalenterin päivät
  ensisijaisesti IMDb:n julkaisupäivistä (OMDb). Palvelut myös Yle Areena (ilmainen, ei tilausvahdin kierrossa), Ruutu, MTV Katsomo.
  `src/tvmatch.js`: Mätsäys-huoneet (`tvmatch:<KOODI>`, äänet jäsenittäin, vanhenee 2 vrk).
