// Kantljus admin-API (Cloudflare Pages Functions)
//
// Kräver två inställningar i Cloudflare (Pages-projektet → Settings):
//   • Binding:  D1-databas med variabelnamnet  DB
//   • Secret:   ADMIN_KOD  = koden man loggar in med (minst 8 tecken)
//
// Ingen kunddata ligger i GitHub – allt sparas i D1-databasen.

const COOKIE = 'kl_admin';
const TTL = 60 * 60 * 12;            // inloggad i 12 timmar
const MAX_FEL = 8;                   // felaktiga försök per IP …
const FEL_FONSTER = 15 * 60 * 1000;  // … under 15 minuter
const enc = new TextEncoder();
let tabellerKlara = false;

const svar = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      ...extra,
    },
  });

async function hmac(nyckel, text) {
  const k = await crypto.subtle.importKey('raw', enc.encode(nyckel), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(text)));
  let s = '';
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function lika(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const hemlighet = (env) => 'kantljus-session:' + (env.SESSION_SECRET || env.ADMIN_KOD);

async function nyttToken(env) {
  const exp = Math.floor(Date.now() / 1000) + TTL;
  return exp + '.' + (await hmac(hemlighet(env), 'admin.' + exp));
}

async function inloggad(request, env) {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return lika(sig, await hmac(hemlighet(env), 'admin.' + exp));
}

// ---------- personkod (t.ex. Max) ----------
// Alla kräver en egen kod: secret KOD_<NAMN>, t.ex. KOD_MAX, KOD_WILLIAM, KOD_JOHNJOHN.
// Saknas koden kan ingen välja det namnet. (kl_person2: gamla kakor utan kod gäller inte längre.)
const PCOOKIE = 'kl_person2';
const kodNyckel = (namn) => 'KOD_' + String(namn).toUpperCase().replace(/[ÅÄ]/g, 'A').replace(/Ö/g, 'O').replace(/[^A-Z]/g, '');
const giltigtNamn = (n) => typeof n === 'string' && /^[A-Za-zÅÄÖåäö-]{2,30}$/.test(n);

// Inloggningen är kopplad till personens nuvarande kod: byts KOD_<NAMN> blir alla gamla inloggningar ogiltiga.
const kodAvtryck = async (env, namn) => (await hmac(hemlighet(env), 'kodavtryck:' + (env[kodNyckel(namn)] || ''))).slice(0, 16);
async function verifieradPerson(request, env) {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + PCOOKIE + '=([^;]+)'));
  if (!m) return null;
  const [namn, exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!namn || !exp || !sig || Number(exp) < Date.now() / 1000) return null;
  if (!env[kodNyckel(namn)]) return null;
  return lika(sig, await hmac(hemlighet(env), 'person3.' + namn + '.' + exp + '.' + (await kodAvtryck(env, namn)))) ? namn : null;
}
async function personCookie(env, namn) {
  const exp = Math.floor(Date.now() / 1000) + TTL;
  const v = encodeURIComponent(namn + '.' + exp + '.' + (await hmac(hemlighet(env), 'person3.' + namn + '.' + exp + '.' + (await kodAvtryck(env, namn)))));
  return `${PCOOKIE}=${v}; Path=/api; Max-Age=${TTL}; HttpOnly; Secure; SameSite=Strict`;
}

// ---------- Chatt + mobilnotiser (Web Push utan innehåll: telefonen hämtar själv texten) ----------
const KANALER = { alla: null, karna: ['Max', 'John-John', 'William', 'Douglas'] };
// Hela teamet (för notiser i "Alla"). Ledningen ser ekonomin; webbkonsulterna gör det inte.
const TEAMET = ['Max', 'William', 'John-John', 'Douglas', 'Benjamin', 'Jakob', 'Philip'];
const LEDNING = ['Max', 'William', 'John-John', 'Douglas'];
const farKanal = (kanal, person) => kanal in KANALER && !!person && (KANALER[kanal] === null || KANALER[kanal].includes(person));
const PUSH_VARDAR = /^(fcm\.googleapis\.com|android\.googleapis\.com|[a-z0-9.-]*\.push\.services\.mozilla\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]*\.push\.apple\.com|web\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com)$/i;
const b64u = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
async function vapidNycklar(env) {
  const las = async () => { const r = await env.DB.prepare("SELECT varde FROM installningar WHERE nyckel = 'vapid'").first(); return r ? JSON.parse(r.varde) : null; };
  let v = await las();
  if (v) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  await env.DB.prepare("INSERT OR IGNORE INTO installningar (nyckel, varde) VALUES ('vapid', ?)").bind(JSON.stringify({ priv, pub })).run();
  return las();
}
async function skickaPush(env, personer) {
  if (!personer.length) return;
  const { results } = await env.DB.prepare(`SELECT id, data FROM push WHERE person IN (${personer.map(() => '?').join(',')})`).bind(...personer).all();
  if (!results.length) return;
  const v = await vapidNycklar(env);
  const nyckel = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const jwt = {};
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  await Promise.all(results.slice(0, 40).map(async (r) => {
    let sub;
    try { sub = JSON.parse(r.data); } catch { return; }
    let u;
    try { u = new URL(sub.endpoint); } catch { return; }
    if (u.protocol !== 'https:' || !PUSH_VARDAR.test(u.hostname)) return;
    if (!jwt[u.origin]) {
      const h = enc({ typ: 'JWT', alg: 'ES256' }), c = enc({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:teamet@kantljus.se' });
      jwt[u.origin] = h + '.' + c + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, nyckel, new TextEncoder().encode(h + '.' + c)));
    }
    try {
      const svar = await fetch(u.href, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${jwt[u.origin]}, k=${v.pub}`, 'Content-Length': '0' } });
      if (svar.status === 404 || svar.status === 410) await env.DB.prepare('DELETE FROM push WHERE id = ?').bind(r.id).run();
    } catch {}
  }));
}

async function skapaTabeller(env) {
  if (tabellerKlara) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS foretag (id TEXT PRIMARY KEY, data TEXT NOT NULL, uppdaterad INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS inloggning_fel (ip TEXT NOT NULL, tid INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS poster (id TEXT PRIMARY KEY, data TEXT NOT NULL, datum TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS nycklar (hash TEXT PRIMARY KEY, person TEXT NOT NULL, skapad TEXT NOT NULL, senast TEXT, aktiv INTEGER NOT NULL DEFAULT 1)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS jobbar (person TEXT PRIMARY KEY, data TEXT NOT NULL, tid INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS exempel (id TEXT PRIMARY KEY, meta TEXT NOT NULL, skapad INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sidor (id TEXT PRIMARY KEY, meta TEXT NOT NULL, skapad INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS exempel_delar (id TEXT NOT NULL, nr INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, nr))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS betyg (id TEXT PRIMARY KEY, data TEXT NOT NULL, tid INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS ai_kvot (dag TEXT PRIMARY KEY, neuroner REAL NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS chatt (id TEXT PRIMARY KEY, kanal TEXT NOT NULL, av TEXT NOT NULL, text TEXT NOT NULL, tid INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS chatt_kanal_tid ON chatt (kanal, tid)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS push (id TEXT PRIMARY KEY, person TEXT NOT NULL, data TEXT NOT NULL, tid INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS installningar (nyckel TEXT PRIMARY KEY, varde TEXT NOT NULL)'),
  ]);
  tabellerKlara = true;
}

const giltigtId = (id) => typeof id === 'string' && /^[a-z0-9-]{6,48}$/.test(id);

function rensa(rec, id) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('Ogiltig post');
  if (typeof rec.namn !== 'string' || !rec.namn.trim()) throw new Error('Företaget saknar namn');
  const json = JSON.stringify({ ...rec, id });
  if (json.length > 200_000) throw new Error('Posten är för stor');
  return JSON.parse(json);
}

// Ekonomi: en post är pengar in (intäkt) eller pengar ut (uttag)
const BETALSATT = ['Swish', 'Faktura', 'Annat'];
function rensaPost(p, id) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Ogiltig post');
  const typ = p.typ;
  if (typ !== 'in' && typ !== 'ut') throw new Error('Typ måste vara in eller ut');
  const belopp = Number(p.belopp);
  if (!Number.isInteger(belopp) || belopp < 1 || belopp > 10_000_000) throw new Error('Beloppet måste vara ett heltal i kronor');
  if (typeof p.datum !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.datum)) throw new Error('Ogiltigt datum');
  const txt = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const ut = {
    id, typ, belopp, datum: p.datum,
    kund_id: typ === 'in' && giltigtId(p.kund_id) ? p.kund_id : '',
    kund_namn: typ === 'in' ? txt(p.kund_namn, 200) : '',
    person: typ === 'ut' ? txt(p.person, 40) : '',
    betalsatt: typ === 'in' ? (BETALSATT.includes(p.betalsatt) ? p.betalsatt : 'Swish') : '',
    kommentar: txt(p.kommentar, 500),
    skapad_av: txt(p.skapad_av, 40),
    skapad_tid: typeof p.skapad_tid === 'string' && p.skapad_tid ? p.skapad_tid.slice(0, 40) : new Date().toISOString(),
  };
  if (typ === 'ut' && !ut.person) throw new Error('Välj vem som tar ut');
  return ut;
}

// ---------- personliga nycklar (skillen Connect till kantljus.se) ----------
// Nyckeln visas bara en gång, när den skapas. I databasen sparas bara en hash.
async function sha256(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function nyNyckel() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return 'kl_' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function nyckelPerson(request, env) {
  const m = (request.headers.get('authorization') || '').match(/^Bearer\s+(kl_[0-9a-f]{64})$/);
  if (!m) return null;
  const hash = await sha256(m[1]);
  const rad = await env.DB.prepare('SELECT person FROM nycklar WHERE hash = ? AND aktiv = 1').bind(hash).first();
  if (!rad) return null;
  await env.DB.prepare('UPDATE nycklar SET senast = ? WHERE hash = ?').bind(new Date().toISOString(), hash).run();
  return rad.person;
}
// Valvet: företag som bara Max och John-John ser. Servern döljer dem för alla andra.
const VALV = ['Max', 'John-John'];
// Vilka företag som ligger i valvet (id → telefon). Fylls på av GET /api/foretag, som ändå läser allt.
let valvCache = { ids: new Map(), tid: 0 };
async function valvIds(env) {
  if (Date.now() - valvCache.tid < 120_000) return valvCache.ids;
  const { results } = await env.DB.prepare(`SELECT data FROM foretag WHERE instr(data, '"valv":true') > 0`).all();
  const ids = new Map();
  for (const r of results) { const d = JSON.parse(r.data); if (d.valv) ids.set(d.id, String(d.telefon || '').replace(/\D/g, '')); }
  valvCache = { ids, tid: Date.now() };
  return ids;
}
const JOBBAR_TTL = 4 * 60 * 60 * 1000; // "jobbar just nu" försvinner efter 4 timmar utan nytt

// ---------- exempel (PDF:er och bilder) ----------
// Filerna sparas i D1 som base64 i bitar om 1,4 MB (en rad får vara högst 2 MB).
const EX_TYPER = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const EX_MAX = 25 * 1024 * 1024;
const EX_BIT = 1_400_000;
function tillB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function franB64(t) {
  const s = atob(t), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function rensaExMeta(m, gammal = {}) {
  const txt = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const lank = txt(m.lank, 300);
  return {
    ...gammal,
    titel: txt(m.titel, 120) || gammal.titel || 'Exempel',
    tagg: txt(m.tagg, 40),
    beskrivning: txt(m.beskrivning, 600),
    lank: /^https?:\/\//i.test(lank) ? lank : lank ? 'https://' + lank.replace(/^\/+/, '') : '',
    thumb: typeof m.thumb === 'string' && /^data:image\/(jpeg|webp|png);base64,/.test(m.thumb) && m.thumb.length < 120_000 ? m.thumb : gammal.thumb || '',
  };
}

// ---------- kundsidor (som Netlify Drop, men bara inne i admin) ----------
// En hel sajt (HTML + CSS, JS, bilder) sparas fil för fil i exempel_delar med id "<sida>/<nr>".
// Den visas via /api/sida/<id>/<exp>.<sig>/<sökväg>, en tillfällig signerad länk utan kaka,
// så att sajtens egna länkar till css/js/bilder fungerar. HTML visas i sandlåda (CSP sandbox).
const SIDA_MAX = 50 * 1024 * 1024;
const SIDA_TTL = 24 * 60 * 60;
const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', txt: 'text/plain; charset=utf-8', xml: 'application/xml', pdf: 'application/pdf', webmanifest: 'application/manifest+json',
};
const mimeFor = (namn) => MIME[(namn.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
async function sidaSig(env, id, exp) { return (await hmac(hemlighet(env), 'sida.' + id + '.' + exp)).slice(0, 32); }
async function sidaUrl(env, id, start) {
  const exp = Math.floor(Date.now() / 1000) + SIDA_TTL;
  return `/api/sida/${id}/${exp}.${await sidaSig(env, id, exp)}/${start.split('/').map(encodeURIComponent).join('/')}`;
}
// Sajter byggda för en egen domän länkar ofta med "/assets/x.css". Här pekar vi om sådana
// sökvägar in i sajtens egen mapp: /api/sida/<id>/<sign>/assets/x.css
const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function skrivOm(text, typ, prefix, filer) {
  const kanda = filer.map((f) => f.namn).filter((n) => !n.includes('..')).sort((a, b) => b.length - a.length);
  if (typ.startsWith('text/html') || typ === 'image/svg+xml') {
    text = text.replace(/(\s(?:href|src|action|poster|data-src|data-href|xlink:href)\s*=\s*)(["']?)\/(?!\/)/gi, `$1$2${prefix}/`);
    text = text.replace(/(\s(?:srcset|imagesrcset|data-srcset)\s*=\s*)(["'])([^"']*)\2/gi, (_, a, q, v) => a + q + v.replace(/(^|,\s*)\/(?!\/)/g, `$1${prefix}/`) + q);
    text = text.replace(/(<meta[^>]+http-equiv=["']?refresh["']?[^>]+url=)\/(?!\/)/gi, `$1${prefix}/`);
  }
  if (typ.startsWith('text/html') || typ.startsWith('text/css') || typ === 'image/svg+xml') {
    text = text.replace(/url\(\s*(["']?)\/(?!\/)/gi, `url($1${prefix}/`);
    text = text.replace(/@import\s+(["'])\/(?!\/)/gi, `@import $1${prefix}/`);
  }
  if (/javascript|json|manifest|text\/html/.test(typ) && kanda.length) {
    // Bara strängar som pekar på filer som faktiskt finns i sajten, t.ex. "/assets/site.js"
    const re = new RegExp(`(["'\`])\\/(${kanda.slice(0, 600).map(escRe).join('|')})(?=[?#"'\`])`, 'g');
    text = text.replace(re, `$1${prefix}/$2`);
  }
  return text;
}
const rensaSokvag = (p) => String(p || '').replace(/\\/g, '/').split('/').filter((d) => d && d !== '.' && d !== '..').join('/').slice(0, 300);

// Vad vi söker på för att hitta företaget på kartan: adressen, plus Stockholm om ingen ort står med
function platsFraga(rec) {
  const a = typeof rec.ort === 'string' ? rec.ort.trim().slice(0, 160) : '';
  if (!a) return '';
  return /\d{3}\s?\d{2}|stockholm|solna|sundbyberg|nacka|lidingö|danderyd|täby|sollentuna|huddinge|bromma|sverige/i.test(a) ? a : a + ', Stockholm';
}

async function hamta(env, id) {
  const rad = await env.DB.prepare('SELECT data FROM foretag WHERE id = ?').bind(id).first();
  return rad ? JSON.parse(rad.data) : null;
}

async function spara(env, rec) {
  rec.uppdaterad = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO foretag (id, data, uppdaterad) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, uppdaterad = excluded.uppdaterad'
  ).bind(rec.id, JSON.stringify(rec), Date.now()).run();
  return rec;
}

export async function onRequest({ request, env, params }) {
  const saknas = [];
  if (!env.DB) saknas.push('DB');
  if (!env.ADMIN_KOD) saknas.push('ADMIN_KOD');
  if (saknas.length) return svar({ fel: 'ej_konfigurerad', saknas }, 503);

  const url = new URL(request.url);
  const delar = [].concat(params.path || []).filter(Boolean);
  const metod = request.method;

  // Skydd mot att andra sajter skickar anrop i ditt namn
  if (metod !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return svar({ fel: 'Fel ursprung' }, 403);
  }

  try {
    await skapaTabeller(env);

    // ---------- inloggning ----------
    if (delar[0] === 'login' && metod === 'POST') {
      const ip = request.headers.get('cf-connecting-ip') || 'okand';
      const sedan = Date.now() - FEL_FONSTER;
      await env.DB.prepare('DELETE FROM inloggning_fel WHERE tid < ?').bind(sedan).run();
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM inloggning_fel WHERE ip = ? AND tid >= ?').bind(ip, sedan).first();
      if (n >= MAX_FEL) return svar({ fel: 'For manga forsok' }, 429);

      const { kod } = await request.json().catch(() => ({}));
      const ratt = typeof kod === 'string' &&
        lika(await hmac(hemlighet(env), 'kod:' + kod), await hmac(hemlighet(env), 'kod:' + env.ADMIN_KOD));
      if (!ratt) {
        await env.DB.prepare('INSERT INTO inloggning_fel (ip, tid) VALUES (?, ?)').bind(ip, Date.now()).run();
        await new Promise((r) => setTimeout(r, 600));
        return svar({ fel: 'Fel kod', kvar: Math.max(0, MAX_FEL - n - 1) }, 401);
      }
      await env.DB.prepare('DELETE FROM inloggning_fel WHERE ip = ?').bind(ip).run();
      const token = await nyttToken(env);
      return svar({ ok: true }, 200, {
        'set-cookie': `${COOKIE}=${token}; Path=/api; Max-Age=${TTL}; HttpOnly; Secure; SameSite=Strict`,
      });
    }

    if (delar[0] === 'logout' && metod === 'POST') {
      const h = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      h.append('set-cookie', `${COOKIE}=; Path=/api; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
      h.append('set-cookie', `${PCOOKIE}=; Path=/api; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h });
    }

    // ---------- kundsida via signerad länk (ingen kaka behövs) ----------
    if (delar[0] === 'sida' && metod === 'GET') {
      const [, sid, tok] = delar;
      const [exp, sig] = String(tok || '').split('.');
      if (!/^sd[a-z0-9]{6,30}$/.test(sid || '') || !/^\d+$/.test(exp || '') || +exp < Date.now() / 1000 || !lika(sig || '', await sidaSig(env, sid, exp))) {
        return new Response('Länken har gått ut. Öppna hemsidan igen från admin.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      const rad = await env.DB.prepare('SELECT meta FROM sidor WHERE id = ?').bind(sid).first();
      if (!rad) return new Response('Finns inte', { status: 404 });
      const meta = JSON.parse(rad.meta);
      const prefix = `/api/sida/${sid}/${tok}/`;
      let vag = rensaSokvag(decodeURIComponent(url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''));
      let i = meta.filer.findIndex((f) => f.namn === vag);
      if (i < 0) i = meta.filer.findIndex((f) => f.namn === (vag ? vag + '/' : '') + 'index.html');
      if (i < 0 && vag) i = meta.filer.findIndex((f) => f.namn === vag + '.html');
      if (i < 0 && !/\.[a-z0-9]{1,8}$/i.test(vag)) i = meta.filer.findIndex((f) => f.namn === meta.start);
      if (i < 0) return new Response('Filen finns inte i sajten: ' + vag, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' } });
      const fil = meta.filer[i];
      const typ = mimeFor(fil.namn);
      const h = { 'content-type': typ, 'cache-control': 'private, max-age=3600', 'x-robots-tag': 'noindex, nofollow', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
      if (typ.startsWith('text/html') || typ === 'image/svg+xml') h['content-security-policy'] = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-popups-to-escape-sandbox';
      if (/^text\/(html|css|javascript)|json|manifest|svg/.test(typ) && fil.storlek < 8_000_000) {
        const bitar = [];
        for (let j = 0; j < fil.delar; j++) {
          const d = await env.DB.prepare('SELECT data FROM exempel_delar WHERE id = ? AND nr = ?').bind(sid + '/' + i, j).first();
          if (d) bitar.push(franB64(d.data));
        }
        const hela = new Uint8Array(bitar.reduce((a, x) => a + x.length, 0));
        let o = 0; for (const x of bitar) { hela.set(x, o); o += x.length; }
        return new Response(skrivOm(new TextDecoder().decode(hela), typ, `/api/sida/${sid}/${tok}`, meta.filer), { headers: h });
      }
      h['content-length'] = String(fil.storlek);
      let bit = 0;
      const strom = new ReadableStream({
        async pull(c) {
          if (bit >= fil.delar) return c.close();
          const d = await env.DB.prepare('SELECT data FROM exempel_delar WHERE id = ? AND nr = ?').bind(sid + '/' + i, bit++).first();
          if (!d) return c.close();
          c.enqueue(franB64(d.data));
        },
      });
      return new Response(strom, { headers: h });
    }

    // ---------- allt nedanför kräver inloggning ----------
    const harBearer = /^Bearer\s/i.test(request.headers.get('authorization') || '');
    const viaNyckel = harBearer ? await nyckelPerson(request, env) : null;
    if (harBearer && !viaNyckel) return svar({ fel: 'Nyckeln fungerar inte längre. Ladda ner en ny under Skills i admin.' }, 401);
    if (!viaNyckel && !(await inloggad(request, env))) return svar({ fel: 'Inte inloggad' }, 401);

    const person = viaNyckel || (await verifieradPerson(request, env));
    // Den som loggar något i ett kodskyddat namn måste ha låst upp det namnet
    const far = (namn) => !namn || person === namn;
    const nekad = (namn) => svar({ fel: `Välj ${namn} igen och skriv koden för ${namn}` }, 403);
    const iValv = VALV.includes(person);
    const syns = (rec) => !!rec && (!rec.valv || iValv);

    if (delar[0] === 'session' && metod === 'GET') return svar({ ok: true, person });

    // POST /api/person – välj vem man är (med kod om det krävs)
    if (delar[0] === 'person' && metod === 'POST') {
      const { namn, kod } = await request.json().catch(() => ({}));
      if (!giltigtNamn(namn)) return svar({ fel: 'Ogiltigt namn' }, 400);
      const nyckel = kodNyckel(namn);
      if (!env[nyckel]) return svar({ fel: 'saknar_kod', saknas: [nyckel] }, 503);
      if (typeof kod !== 'string' || !kod) return svar({ krav: true }, 401);
      const ip = 'p:' + (request.headers.get('cf-connecting-ip') || 'okand');
      const sedan = Date.now() - FEL_FONSTER;
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM inloggning_fel WHERE ip = ? AND tid >= ?').bind(ip, sedan).first();
      if (n >= MAX_FEL) return svar({ fel: 'For manga forsok' }, 429);
      // Mellanslag eller radbrytning före/efter koden (lätt hänt när den klistras in) räknas inte.
      const ratt = lika(await hmac(hemlighet(env), 'pkod:' + kod.trim()), await hmac(hemlighet(env), 'pkod:' + String(env[nyckel]).trim()));
      if (!ratt) {
        await env.DB.prepare('INSERT INTO inloggning_fel (ip, tid) VALUES (?, ?)').bind(ip, Date.now()).run();
        await new Promise((r) => setTimeout(r, 600));
        return svar({ krav: true, fel: 'Fel kod', kvar: Math.max(0, MAX_FEL - n - 1) }, 401);
      }
      await env.DB.prepare('DELETE FROM inloggning_fel WHERE ip = ?').bind(ip).run();
      return svar({ ok: true, person: namn }, 200, { 'set-cookie': await personCookie(env, namn) });
    }

    // ---------- nycklar ----------
    if (delar[0] === 'nycklar') {
      if (viaNyckel) return svar({ fel: 'Nycklar hanteras bara inne i admin' }, 403);
      if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
      if (delar.length === 1 && metod === 'POST') {
        const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM nycklar WHERE person = ? AND aktiv = 1').bind(person).first();
        if (n >= 10) return svar({ fel: 'Du har redan 10 aktiva nycklar. Stäng av några först.' }, 400);
        const nyckel = nyNyckel();
        const hash = await sha256(nyckel);
        await env.DB.prepare('INSERT INTO nycklar (hash, person, skapad, aktiv) VALUES (?, ?, ?, 1)').bind(hash, person, new Date().toISOString()).run();
        return svar({ nyckel, id: hash.slice(0, 10), person });
      }
      if (delar.length === 1 && metod === 'GET') {
        const q = person === 'Max'
          ? env.DB.prepare('SELECT hash, person, skapad, senast FROM nycklar WHERE aktiv = 1 ORDER BY skapad DESC')
          : env.DB.prepare('SELECT hash, person, skapad, senast FROM nycklar WHERE aktiv = 1 AND person = ? ORDER BY skapad DESC').bind(person);
        const { results } = await q.all();
        return svar(results.map((r) => ({ id: r.hash.slice(0, 10), person: r.person, skapad: r.skapad, senast: r.senast || '' })));
      }
      if (delar.length === 2 && metod === 'DELETE' && /^[0-9a-f]{10}$/.test(delar[1])) {
        const rad = await env.DB.prepare('SELECT hash, person FROM nycklar WHERE substr(hash, 1, 10) = ? AND aktiv = 1').bind(delar[1]).first();
        if (!rad) return svar({ fel: 'Nyckeln finns inte' }, 404);
        if (rad.person !== person && person !== 'Max') return svar({ fel: 'Bara Max kan stänga av andras nycklar' }, 403);
        await env.DB.prepare('UPDATE nycklar SET aktiv = 0 WHERE hash = ?').bind(rad.hash).run();
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- Chatt ----------
    if (delar[0] === 'chatt' || delar[0] === 'push') {
      if (viaNyckel) return svar({ fel: 'Chatten finns bara inne i admin' }, 403);
      if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
      if (delar[0] === 'push') {
        if (delar[1] === 'nyckel' && metod === 'GET') return svar({ nyckel: (await vapidNycklar(env)).pub });
        const b = await request.json().catch(() => ({}));
        const ep = typeof b?.sub?.endpoint === 'string' ? b.sub.endpoint : typeof b?.endpoint === 'string' ? b.endpoint : '';
        let u;
        try { u = new URL(ep); } catch { return svar({ fel: 'Ogiltig prenumeration' }, 400); }
        if (u.protocol !== 'https:' || !PUSH_VARDAR.test(u.hostname)) return svar({ fel: 'Okänd notistjänst' }, 400);
        const id = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ep))).slice(0, 40);
        if (metod === 'POST') {
          const data = JSON.stringify({ endpoint: ep, keys: b.sub?.keys || {} });
          if (data.length > 2000) return svar({ fel: 'För stort' }, 413);
          await env.DB.prepare('INSERT INTO push (id, person, data, tid) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET person = excluded.person, data = excluded.data, tid = excluded.tid').bind(id, person, data, Date.now()).run();
          return svar({ ok: true });
        }
        if (metod === 'DELETE') { await env.DB.prepare('DELETE FROM push WHERE id = ?').bind(id).run(); return svar({ ok: true }); }
        return svar({ fel: 'Finns inte' }, 404);
      }
      // GET /api/chatt/notis – telefonen frågar vad notisen ska säga
      if (delar[1] === 'notis' && metod === 'GET') {
        const mina = Object.keys(KANALER).filter((k) => farKanal(k, person));
        const r = await env.DB.prepare(`SELECT kanal, av, text, tid FROM chatt WHERE kanal IN (${mina.map(() => '?').join(',')}) AND tid > ? AND av != ? ORDER BY tid DESC LIMIT 1`).bind(...mina, Date.now() - 15 * 60000, person).first();
        if (!r) return svar({ tom: true });
        return svar({ kanal: r.kanal, titel: r.kanal === 'karna' ? 'Kantljus · Max, JJ, William & Douglas' : 'Kantljus · Alla', text: `${r.av}: ${r.text}`.slice(0, 180) });
      }
      const kanal = url.searchParams.get('kanal') || (await request.clone().json().catch(() => ({})))?.kanal || 'alla';
      if (!farKanal(kanal, person)) return svar({ fel: 'Du är inte med i den chatten' }, 403);
      if (delar.length === 1 && metod === 'GET') {
        const sedan = Number(url.searchParams.get('sedan')) || 0;
        const { results } = sedan
          ? await env.DB.prepare('SELECT id, av, text, tid FROM chatt WHERE kanal = ? AND tid > ? ORDER BY tid LIMIT 200').bind(kanal, sedan).all()
          : await env.DB.prepare('SELECT id, av, text, tid FROM chatt WHERE kanal = ? ORDER BY tid DESC LIMIT 80').bind(kanal).all();
        return svar(sedan ? results : results.reverse());
      }
      if (delar.length === 1 && metod === 'POST') {
        const b = await request.json().catch(() => ({}));
        const text = typeof b.text === 'string' ? b.text.trim().slice(0, 2000) : '';
        if (!text) return svar({ fel: 'Skriv något' }, 400);
        const tid = Date.now();
        const rad = { id: 'c' + tid.toString(36) + Math.random().toString(36).slice(2, 7), av: person, text, tid };
        await env.DB.prepare('INSERT INTO chatt (id, kanal, av, text, tid) VALUES (?, ?, ?, ?, ?)').bind(rad.id, kanal, person, text, tid).run();
        if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM chatt WHERE tid < ?').bind(tid - 90 * 864e5).run();
        const mottagare = (KANALER[kanal] || TEAMET).filter((n) => n !== person);
        await skickaPush(env, mottagare).catch(() => {});
        return svar(rad);
      }
      if (delar.length === 2 && metod === 'DELETE' && /^c[a-z0-9]{6,20}$/.test(delar[1])) {
        const r = await env.DB.prepare('SELECT av FROM chatt WHERE id = ? AND kanal = ?').bind(delar[1], kanal).first();
        if (!r) return svar({ ok: true });
        if (r.av !== person && person !== 'Max') return svar({ fel: 'Bara den som skrev meddelandet (eller Max) kan ta bort det' }, 403);
        await env.DB.prepare('DELETE FROM chatt WHERE id = ?').bind(delar[1]).run();
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- Kantljus AI ----------
    // Chattar sparas ALDRIG. Servern skickar frågan vidare till Cloudflares AI och sparar bara ett tal per dag:
    // hur mycket av gratiskvoten (10 000 neurons/dag, nollställs 00:00 UTC) som använts.
    if (delar[0] === 'ai') {
      if (viaNyckel) return svar({ fel: 'Kantljus AI finns bara inne i admin' }, 403);
      if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
      if (!LEDNING.includes(person)) return svar({ fel: 'Kantljus AI är bara för ledningen' }, 403);
      const dag = new Date().toISOString().slice(0, 10);
      const TAK = 10000;
      const anvant = async () => (await env.DB.prepare('SELECT neuroner FROM ai_kvot WHERE dag = ?').bind(dag).first())?.neuroner || 0;
      if (delar[1] === 'kvot' && delar.length === 2 && metod === 'GET') return svar({ anvant: await anvant(), tak: TAK, pa: !!env.AI });
      if (delar.length === 1 && metod === 'POST') {
        if (!env.AI) return svar({ fel: 'AI-kopplingen är inte påslagen i Cloudflare än.', typ: 'av' }, 503);
        if ((await anvant()) >= TAK) return svar({ fel: 'Dagens AI-kvot är slut. Den fylls på kl. 01 i natt.', typ: 'kvot' }, 429);
        const text = await request.text();
        if (text.length > 90000) return svar({ fel: 'Frågan blev för lång' }, 413);
        let b;
        try { b = JSON.parse(text); } catch { return svar({ fel: 'Ogiltig data' }, 400); }
        const system = String(b?.system || '').slice(0, 60000);
        const msgs = (Array.isArray(b?.meddelanden) ? b.meddelanden : [])
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
          .slice(-14).map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
        if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return svar({ fel: 'Ingen fråga' }, 400);
        const plocka = (r) => {
          if (!r) return '';
          if (typeof r === 'string') return r;
          if (typeof r.response === 'string') return r.response;
          const c = r.choices?.[0]?.message?.content;
          if (typeof c === 'string') return c;
          if (Array.isArray(c)) return c.map((x) => x?.text || '').join('');
          if (typeof r.output_text === 'string') return r.output_text;
          if (Array.isArray(r.output)) return r.output.filter((o) => o?.type === 'message').flatMap((o) => o.content || []).map((x) => x?.text || '').join('');
          return '';
        };
        // [modell, neurons per miljon tokens in, ut] – den smarta först, en billigare som reserv
        const MODELLER = [['@cf/openai/gpt-oss-120b', 31818, 68182], ['@cf/qwen/qwen3-30b-a3b-fp8', 4625, 30475]];
        const ungefar = Math.ceil((system.length + msgs.reduce((a, m) => a + m.content.length, 0)) / 3.5);
        let fel = null;
        for (const [modell, pin, put] of MODELLER) {
          try {
            const r = await env.AI.run(modell, { messages: [{ role: 'system', content: system }, ...msgs], max_tokens: 3000, temperature: 0.4 });
            const svarText = plocka(r).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
            const u = r?.usage || {};
            const tin = u.prompt_tokens ?? u.input_tokens ?? ungefar;
            const tut = u.completion_tokens ?? u.output_tokens ?? Math.ceil(svarText.length / 3.5);
            const neur = (tin * pin + tut * put) / 1e6;
            await env.DB.prepare('INSERT INTO ai_kvot (dag, neuroner) VALUES (?, ?) ON CONFLICT(dag) DO UPDATE SET neuroner = neuroner + excluded.neuroner').bind(dag, neur).run();
            if (svarText) return svar({ text: svarText, modell, anvant: await anvant(), tak: TAK });
          } catch (e) {
            fel = e;
            if (/neuron|quota|limit|4006|exceed/i.test(String(e?.message || e))) return svar({ fel: 'Dagens AI-kvot är slut. Den fylls på kl. 01 i natt.', typ: 'kvot' }, 429);
          }
        }
        return svar({ fel: 'AI:n svarade inte just nu. Försök igen om en stund.', detalj: String(fel?.message || '').slice(0, 200) }, 502);
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- Page Rater ----------
    // Servern hämtar bara sidan och skickar den vidare. Själva granskningen görs i webbläsaren,
    // så att varje anrop håller sig långt under gratisplanens 10 ms CPU-tid.
    if (delar[0] === 'rater') {
      if (viaNyckel) return svar({ fel: 'Page Rater finns bara inne i admin' }, 403);
      const UA = 'Mozilla/5.0 (compatible; KantljusPageRater/1.0; +https://kantljus.se)';
      const hamta = (u, ms, extra = {}) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), ms);
        return fetch(u, { redirect: 'follow', ...extra, signal: ac.signal, headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'accept-language': 'sv-SE,sv;q=0.9,en;q=0.5' } }).finally(() => clearTimeout(t));
      };
      // GET /api/rater/hitta?namn=&ort= – gissar företagets hemsida (gratis: provar adresser utifrån namnet + OpenStreetMap).
      // Vilken av dem som är rätt avgörs i webbläsaren genom att leta efter företagets telefonnummer på sidan.
      if (delar[1] === 'hitta' && delar.length === 2 && metod === 'GET') {
        const namn = (url.searchParams.get('namn') || '').slice(0, 120);
        const ort = (url.searchParams.get('ort') || '').slice(0, 160);
        const ren = (x) => x.toLowerCase().replace(/[åäà]/g, 'a').replace(/[öø]/g, 'o').replace(/[éèë]/g, 'e').replace(/ü/g, 'u').replace(/&/g, ' och ').replace(/[^a-z0-9]+/g, ' ').trim();
        const BORT = new Set(['ab', 'hb', 'kb', 'aktiebolag', 'handelsbolag', 'ek', 'ekonomisk', 'forening', 'i', 'sverige', 'sweden']);
        const ord = ren(namn).split(' ').filter((w) => w && !BORT.has(w)).slice(0, 4);
        if (!ord.length) return svar({ kandidater: [] });
        const stad = ren(ort).split(' ').filter((w) => /^[a-z]{3,}$/.test(w)).pop() || '';
        const bas = [ord.join('')];
        if (ord.length > 1) bas.push(ord.join('-'));
        if (ord.includes('och')) bas.push(ord.filter((w) => w !== 'och').join(''));
        if (stad && !ord.includes(stad)) bas.push(ord.join('') + stad);
        const ok = (x) => x.length >= 3 && x.length <= 40;
        const domaner = [...new Set([...bas.filter(ok).map((x) => x + '.se'), ...bas.slice(0, 2).filter(ok).flatMap((x) => [x + '.com', x + '.nu'])])].slice(0, 8);
        const prova = async (d) => {
          for (const proto of ['https://', 'http://']) {
            try {
              const r = await hamta(proto + d + '/', 6000);
              r.body?.cancel();
              if (r.status === 530) return null;
              if (r.ok && /html/i.test(r.headers.get('content-type') || 'html')) return r.url || proto + d + '/';
            } catch {}
          }
          return null;
        };
        const osmAc = new AbortController();
        const osmT = setTimeout(() => osmAc.abort(), 5000);
        const osm = fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&extratags=1&limit=3&countrycodes=se&q=' + encodeURIComponent(namn + (stad ? ', ' + stad : '')),
          { signal: osmAc.signal, headers: { 'User-Agent': 'kantljus-admin/1 (https://kantljus.se)', Referer: 'https://kantljus.se/' } })
          .then((r) => (r.ok ? r.json() : [])).then((l) => l.map((x) => x?.extratags?.website || x?.extratags?.['contact:website']).filter((w) => typeof w === 'string' && /^https?:\/\//i.test(w))).catch(() => []).finally(() => clearTimeout(osmT));
        const [fran, hittade] = await Promise.all([osm, Promise.all(domaner.map(prova))]);
        const sett = new Set(), kandidater = [];
        for (const u of [...fran, ...hittade.filter(Boolean)]) {
          let h; try { h = new URL(u).hostname.replace(/^www\./, ''); } catch { continue; }
          if (!sett.has(h)) { sett.add(h); kandidater.push(u); }
        }
        return svar({ kandidater: kandidater.slice(0, 6), provade: domaner });
      }
      if (delar[1] === 'hamta' && delar.length === 2 && metod === 'GET') {
        let mal;
        try { mal = new URL((url.searchParams.get('url') || '').trim()); } catch { return svar({ fel: 'Det där ser inte ut som en hemsideadress' }, 400); }
        const vard = mal.hostname.toLowerCase();
        if (!/^https?:$/.test(mal.protocol) || mal.username || mal.password || !vard.includes('.') || /^[\d.]+$/.test(vard) || vard.includes(':') || /(^|\.)(localhost|local|internal|lan|home)$/.test(vard)) {
          return svar({ fel: 'Det där ser inte ut som en hemsideadress' }, 400);
        }
        const t0 = Date.now();
        let r;
        try { r = await hamta(mal.href, 12000); }
        catch (e) { return svar({ fel: e?.name === 'AbortError' ? 'Sidan svarade inte på 12 sekunder.' : 'Hittade ingen sida på den adressen.', typ: e?.name === 'AbortError' ? 'seg' : 'ingen' }, 502); }
        const ms = Date.now() - t0;
        // 530 = Cloudflare hittade ingen server bakom adressen (domänen pekar ingenstans)
        if (r.status === 530) { r.body?.cancel(); return svar({ fel: 'Hittade ingen sida på den adressen.', typ: 'ingen' }, 502); }
        const typ = r.headers.get('content-type') || '';
        if (typ && !/html|xml|text\/plain/i.test(typ)) { r.body?.cancel(); return svar({ fel: 'Länken går till en fil, inte en hemsida.', typ: 'fil' }, 415); }
        const langd = +(r.headers.get('content-length') || 0);
        if (langd > 4e6) { r.body?.cancel(); return svar({ fel: 'Sidan är för stor för att betygsättas (över 4 MB).', typ: 'stor' }, 413); }
        let slut;
        try { slut = new URL(r.url || mal.href); } catch { slut = mal; }
        const [tillHttps, robots, sitemap] = await Promise.all([
          slut.protocol === 'https:'
            ? hamta('http://' + slut.host + '/', 6000, { redirect: 'manual' }).then((x) => { x.body?.cancel(); return /^https:/i.test(x.headers.get('location') || ''); }).catch(() => null)
            : Promise.resolve(false),
          hamta(slut.origin + '/robots.txt', 5000).then(async (x) => { if (!x.ok) { x.body?.cancel(); return ''; } const t = (await x.text()).slice(0, 20000); return /<html/i.test(t) ? '' : t; }).catch(() => ''),
          hamta(slut.origin + '/sitemap.xml', 5000).then((x) => { const ok = x.ok && /xml/i.test(x.headers.get('content-type') || ''); x.body?.cancel(); return ok; }).catch(() => false),
        ]);
        const H = (n) => (r.headers.get(n) || '').slice(0, 200);
        const meta = {
          url: mal.href, slut: slut.href, status: r.status, ms, typ, https: slut.protocol === 'https:', tillHttps,
          robots: !!robots, sitemap: sitemap || /^\s*sitemap\s*:/im.test(robots),
          h: { server: H('server'), driven: H('x-powered-by'), robots: H('x-robots-tag'), hsts: !!H('strict-transport-security'), andrad: H('last-modified') },
        };
        // Skicka vidare sidan som den är (max 4 MB), utan att servern läser igenom den.
        let n = 0;
        const tak = new TransformStream({ transform(bit, c) { n += bit.byteLength; if (n > 4e6) { c.terminate(); return; } c.enqueue(bit); } });
        r.body ? r.body.pipeTo(tak.writable).catch(() => {}) : tak.writable.close();
        return new Response(tak.readable, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'x-rater': encodeURIComponent(JSON.stringify(meta)) } });
      }
      if (delar.length === 1 && metod === 'GET') {
        const { results } = await env.DB.prepare('SELECT data FROM betyg ORDER BY tid DESC LIMIT 40').all();
        return svar(results.map((x) => JSON.parse(x.data)));
      }
      if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
      if (delar.length === 1 && metod === 'POST') {
        const text = await request.text();
        if (text.length > 30000) return svar({ fel: 'För stort' }, 413);
        let b;
        try { b = JSON.parse(text); } catch { return svar({ fel: 'Ogiltig data' }, 400); }
        if (!b || typeof b !== 'object' || typeof b.url !== 'string' || !Number.isFinite(b.poang)) return svar({ fel: 'Ogiltig data' }, 400);
        const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        const tid = Date.now();
        const rad = { ...b, id, av: person, tid: new Date(tid).toISOString(), poang: Math.max(0, Math.min(100, Math.round(b.poang))) };
        await env.DB.prepare('INSERT INTO betyg (id, data, tid) VALUES (?, ?, ?)').bind(id, JSON.stringify(rad), tid).run();
        await env.DB.prepare('DELETE FROM betyg WHERE id NOT IN (SELECT id FROM betyg ORDER BY tid DESC LIMIT 300)').run();
        return svar(rad);
      }
      if (delar.length === 2 && metod === 'DELETE' && /^b[a-z0-9]{6,20}$/.test(delar[1])) {
        const rad = await env.DB.prepare('SELECT data FROM betyg WHERE id = ?').bind(delar[1]).first();
        if (!rad) return svar({ ok: true });
        const d = JSON.parse(rad.data);
        if (d.av !== person && person !== 'Max') return svar({ fel: 'Bara den som gjorde betyget (eller Max) kan ta bort det' }, 403);
        await env.DB.prepare('DELETE FROM betyg WHERE id = ?').bind(delar[1]).run();
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- jobbar just nu ----------
    if (delar[0] === 'jobbar') {
      if (delar.length === 1 && metod === 'GET') {
        await env.DB.prepare('DELETE FROM jobbar WHERE tid < ?').bind(Date.now() - JOBBAR_TTL).run();
        const { results } = await env.DB.prepare('SELECT data FROM jobbar ORDER BY tid DESC').all();
        const lista = results.map((r) => JSON.parse(r.data));
        const dolda = iValv ? new Map() : await valvIds(env);
        const extra = {};
        if (person) {
          const olast = {};
          for (const k of Object.keys(KANALER)) {
            if (!farKanal(k, person)) continue;
            const sedan = Math.max(0, Number(url.searchParams.get('c_' + k)) || 0);
            const r = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(tid) AS sist FROM chatt WHERE kanal = ? AND tid > ? AND av != ?').bind(k, sedan, person).first();
            olast[k] = { n: r?.n || 0, sist: r?.sist || 0 };
          }
          extra['x-chatt'] = JSON.stringify(olast);
        }
        return svar(lista.filter((j) => !dolda.has(j.foretag_id)), 200, extra);
      }
      if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
      const kropp = await request.json().catch(() => ({}));
      const txt = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      const nu = new Date().toISOString();
      const gammal = await env.DB.prepare('SELECT data FROM jobbar WHERE person = ?').bind(person).first();
      const forra = gammal ? JSON.parse(gammal.data) : null;
      const logga = async (fid, rad) => {
        if (!giltigtId(fid)) return null;
        const rec = await hamta(env, fid);
        if (!syns(rec)) return null;
        rec.arbete = [...(rec.arbete || []), rad].slice(-40);
        await spara(env, rec);
        return rec;
      };
      if (delar.length === 1 && metod === 'POST') {
        const vad = txt(kropp.vad, 200);
        if (!vad) return svar({ fel: 'Skriv vad du jobbar med' }, 400);
        const fid = giltigtId(kropp.foretag_id) ? kropp.foretag_id : '';
        const samma = forra && forra.foretag_id === fid && forra.vad === vad;
        const rec = fid ? (samma ? await hamta(env, fid) : await logga(fid, { tid: nu, av: person, typ: 'start', vad })) : null;
        if (fid && !rec) return svar({ fel: 'Företaget finns inte' }, 404);
        const data = { person, vad, foretag_id: fid, foretag_namn: rec?.namn || txt(kropp.foretag_namn, 120), start: samma ? forra.start : nu, uppdaterad: nu, kalla: viaNyckel ? 'claude' : 'admin' };
        await env.DB.prepare('INSERT INTO jobbar (person, data, tid) VALUES (?, ?, ?) ON CONFLICT(person) DO UPDATE SET data = excluded.data, tid = excluded.tid').bind(person, JSON.stringify(data), Date.now()).run();
        return svar(data);
      }
      if (delar[1] === 'klar' && metod === 'POST') {
        if (forra?.foretag_id) await logga(forra.foretag_id, { tid: nu, av: person, typ: 'klar', vad: txt(kropp.notis, 500) || forra.vad });
        await env.DB.prepare('DELETE FROM jobbar WHERE person = ?').bind(person).run();
        return svar({ ok: true, var: forra });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- kundsidor ----------
    if (delar[0] === 'sidor') {
      const dolda = iValv ? new Map() : await valvIds(env);
      const medUrl = async (m) => ({ ...m, url: await sidaUrl(env, m.id, m.start) });
      if (delar.length === 1 && metod === 'GET') {
        const { results } = await env.DB.prepare('SELECT meta FROM sidor ORDER BY skapad DESC').all();
        return svar(await Promise.all(results.map((r) => JSON.parse(r.meta)).filter((m) => !dolda.has(m.kund_id)).map(medUrl)));
      }
      if (delar.length === 1 && metod === 'POST') {
        if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
        const u8 = new Uint8Array(await request.arrayBuffer());
        if (u8.length < 8 || u8.length > SIDA_MAX + 200_000) return svar({ fel: 'Sajten är för stor (max 50 MB)' }, 413);
        const mlen = new DataView(u8.buffer, u8.byteOffset).getUint32(0, true);
        let man;
        try { man = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + mlen))); } catch { return svar({ fel: 'Ogiltig uppladdning' }, 400); }
        const kund = giltigtId(man.kund_id) ? await hamta(env, man.kund_id) : null;
        if (!syns(kund)) return svar({ fel: 'Kunden finns inte' }, 404);
        const lista = Array.isArray(man.filer) ? man.filer.slice(0, 800) : [];
        if (!lista.length) return svar({ fel: 'Inga filer' }, 400);
        const sid = 'sd' + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
        const filer = [];
        let pos = 4 + mlen;
        for (const [i, f] of lista.entries()) {
          const n = Math.max(0, Math.min(+f.storlek || 0, u8.length - pos));
          const data = u8.subarray(pos, pos + n); pos += n;
          const delar2 = Math.max(1, Math.ceil(data.length / EX_BIT));
          for (let j = 0; j < delar2; j++) {
            await env.DB.prepare('INSERT INTO exempel_delar (id, nr, data) VALUES (?, ?, ?)').bind(sid + '/' + i, j, tillB64(data.subarray(j * EX_BIT, (j + 1) * EX_BIT))).run();
          }
          filer.push({ namn: rensaSokvag(f.namn) || 'fil' + i, storlek: n, delar: delar2 });
        }
        const html = filer.filter((f) => /\.html?$/i.test(f.namn));
        if (!html.length) return svar({ fel: 'Ingen HTML-fil hittades' }, 400);
        const start = (html.find((f) => f.namn.toLowerCase() === 'index.html') || html.sort((a, b) => a.namn.split('/').length - b.namn.split('/').length)[0]).namn;
        const meta = { id: sid, kund_id: kund.id, titel: String(man.titel || kund.namn).slice(0, 120), start, filer, storlek: filer.reduce((a, f) => a + f.storlek, 0), av: person, tid: new Date().toISOString() };
        await env.DB.prepare('INSERT INTO sidor (id, meta, skapad) VALUES (?, ?, ?)').bind(sid, JSON.stringify(meta), Date.now()).run();
        return svar(await medUrl(meta));
      }
      if (delar.length === 2 && metod === 'DELETE' && /^sd[a-z0-9]{6,30}$/.test(delar[1])) {
        const rad = await env.DB.prepare('SELECT meta FROM sidor WHERE id = ?').bind(delar[1]).first();
        if (!rad) return svar({ fel: 'Finns inte' }, 404);
        const meta = JSON.parse(rad.meta);
        if (dolda.has(meta.kund_id)) return svar({ fel: 'Finns inte' }, 404);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM exempel_delar WHERE id LIKE ?").bind(delar[1] + '/%'),
          env.DB.prepare('DELETE FROM sidor WHERE id = ?').bind(delar[1]),
        ]);
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- exempel ----------
    if (delar[0] === 'exempel') {
      if (delar.length === 1 && metod === 'GET') {
        const { results } = await env.DB.prepare('SELECT meta FROM exempel ORDER BY skapad DESC').all();
        return svar(results.map((r) => JSON.parse(r.meta)));
      }
      if (delar.length === 1 && metod === 'POST') {
        if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
        let m = {};
        try { m = JSON.parse(decodeURIComponent(request.headers.get('x-meta') || '{}')); } catch { return svar({ fel: 'Ogiltig fil' }, 400); }
        const typ = String(m.typ || '');
        if (!EX_TYPER[typ]) return svar({ fel: 'Bara PDF och bilder (PNG, JPG, WEBP, GIF) går att ladda upp' }, 400);
        const u8 = new Uint8Array(await request.arrayBuffer());
        if (!u8.length) return svar({ fel: 'Filen är tom' }, 400);
        if (u8.length > EX_MAX) return svar({ fel: 'Filen är för stor (max 25 MB)' }, 413);
        const id = 'ex' + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
        let nr = 0;
        for (let i = 0; i < u8.length; i += EX_BIT, nr++) {
          await env.DB.prepare('INSERT INTO exempel_delar (id, nr, data) VALUES (?, ?, ?)').bind(id, nr, tillB64(u8.subarray(i, i + EX_BIT))).run();
        }
        const filnamn = String(m.filnamn || 'fil').replace(/[\\/:*?"<>|\r\n]/g, '').slice(0, 120) || 'fil';
        const meta = { id, ...rensaExMeta(m, { titel: filnamn.replace(/\.[a-z0-9]+$/i, '') }), filnamn, typ, storlek: u8.length, delar: nr, av: person, tid: new Date().toISOString() };
        await env.DB.prepare('INSERT INTO exempel (id, meta, skapad) VALUES (?, ?, ?)').bind(id, JSON.stringify(meta), Date.now()).run();
        return svar(meta);
      }
      const exId = delar[1];
      if (!/^ex[a-z0-9]{6,30}$/.test(exId || '')) return svar({ fel: 'Ogiltigt id' }, 400);
      const rad = await env.DB.prepare('SELECT meta FROM exempel WHERE id = ?').bind(exId).first();
      if (!rad) return svar({ fel: 'Exemplet finns inte' }, 404);
      const meta = JSON.parse(rad.meta);
      if (delar[2] === 'fil' && metod === 'GET') {
        let bit = 0;
        const strom = new ReadableStream({
          async pull(c) {
            if (bit >= meta.delar) return c.close();
            const d = await env.DB.prepare('SELECT data FROM exempel_delar WHERE id = ? AND nr = ?').bind(exId, bit++).first();
            if (!d) return c.close();
            c.enqueue(franB64(d.data));
          },
        });
        const ned = new URL(request.url).searchParams.has('ladda');
        return new Response(strom, { headers: {
          'content-type': meta.typ, 'content-length': String(meta.storlek),
          'content-disposition': `${ned ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(meta.filnamn)}`,
          'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex',
        } });
      }
      if (delar.length === 2 && metod === 'POST') {
        if (!person) return svar({ fel: 'Välj vem du är först' }, 403);
        const ny = { ...rensaExMeta(await request.json().catch(() => ({})), meta), id: exId };
        await env.DB.prepare('UPDATE exempel SET meta = ? WHERE id = ?').bind(JSON.stringify(ny), exId).run();
        return svar(ny);
      }
      if (delar.length === 2 && metod === 'DELETE') {
        if (meta.av !== person && person !== 'Max') return svar({ fel: 'Bara den som laddade upp eller Max kan ta bort' }, 403);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM exempel_delar WHERE id = ?').bind(exId),
          env.DB.prepare('DELETE FROM exempel WHERE id = ?').bind(exId),
        ]);
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    // ---------- ekonomi ----------
    if (delar[0] === 'poster') {
      // Webbkonsulterna ser inte ekonomin: tom lista vid läsning, nej vid ändring.
      if (!LEDNING.includes(person)) return metod === 'GET' && delar.length === 1 ? svar([]) : svar({ fel: 'Ekonomin är bara för ledningen' }, 403);
      if (delar.length === 1 && metod === 'GET') {
        const { results } = await env.DB.prepare('SELECT data FROM poster ORDER BY datum DESC').all();
        const dolda = iValv ? new Map() : await valvIds(env);
        return svar(results.map((r) => JSON.parse(r.data)).map((p) => (dolda.has(p.kund_id) ? { ...p, kund_id: '', kund_namn: 'Intäkt' } : p)));
      }
      const pid = delar[1];
      if (delar.length !== 2 || !giltigtId(pid)) return svar({ fel: 'Ogiltigt id' }, 400);
      if (metod === 'PUT') {
        const post = rensaPost(await request.json(), pid);
        if (!far(post.skapad_av)) return nekad(post.skapad_av);
        await env.DB.prepare(
          'INSERT INTO poster (id, data, datum) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, datum = excluded.datum'
        ).bind(pid, JSON.stringify(post), post.datum).run();
        return svar(post);
      }
      if (metod === 'DELETE') {
        await env.DB.prepare('DELETE FROM poster WHERE id = ?').bind(pid).run();
        return svar({ ok: true });
      }
      return svar({ fel: 'Finns inte' }, 404);
    }

    if (delar[0] !== 'foretag') return svar({ fel: 'Finns inte' }, 404);

    // GET /api/foretag – alla företag
    if (delar.length === 1 && metod === 'GET') {
      const { results } = await env.DB.prepare('SELECT data FROM foretag ORDER BY uppdaterad DESC').all();
      const alla = results.map((r) => JSON.parse(r.data));
      valvCache = { ids: new Map(alla.filter((f) => f.valv).map((f) => [f.id, String(f.telefon || '').replace(/\D/g, '')])), tid: Date.now() };
      return svar(alla.filter(syns));
    }

    // POST /api/foretag/import – många på en gång
    if (delar[1] === 'import' && metod === 'POST') {
      const lista = await request.json();
      if (!Array.isArray(lista) || lista.length > 500) return svar({ fel: 'Max 500 rader per import' }, 400);
      const nu = new Date().toISOString();
      const valvTel = new Set([...(await valvIds(env)).values()].filter((t) => t.length >= 6));
      const poster = lista.map((r) => {
        if (!giltigtId(r.id)) throw new Error('Ogiltigt id');
        return { ...rensa(r, r.id), valv: false, uppdaterad: nu };
      }).filter((p) => !valvTel.has(String(p.telefon || '').replace(/\D/g, '')));
      if (poster.length) {
        await env.DB.batch(poster.map((p) =>
          env.DB.prepare('INSERT OR IGNORE INTO foretag (id, data, uppdaterad) VALUES (?, ?, ?)').bind(p.id, JSON.stringify(p), Date.now())
        ));
      }
      return svar({ ok: true, antal: poster.length });
    }

    const id = delar[1];
    if (!giltigtId(id)) return svar({ fel: 'Ogiltigt id' }, 400);
    const iDb = await hamta(env, id);
    if (iDb && !syns(iDb)) return svar({ fel: 'Företaget finns inte' }, 404);

    // POST /api/foretag/:id/valv – flytta in i eller ut ur valvet (bara Max och John-John)
    if (delar[2] === 'valv' && metod === 'POST') {
      if (!iValv) return svar({ fel: 'Finns inte' }, 404);
      if (!iDb) return svar({ fel: 'Företaget finns inte' }, 404);
      const { in: inValv } = await request.json().catch(() => ({}));
      iDb.valv = !!inValv;
      iDb.ringer = null;
      iDb.valvLogg = [...(iDb.valvLogg || []), { tid: new Date().toISOString(), av: person, in: !!inValv }].slice(-20);
      const sparad = await spara(env, iDb);
      if (inValv) valvCache.ids.set(id, String(iDb.telefon || '').replace(/\D/g, '')); else valvCache.ids.delete(id);
      // Ta bort "jobbar just nu" som pekar på företaget, så det inte syns på Översikt eller i Live
      if (inValv) {
        const { results } = await env.DB.prepare('SELECT person, data FROM jobbar').all();
        for (const r of results) if (JSON.parse(r.data).foretag_id === id) await env.DB.prepare('DELETE FROM jobbar WHERE person = ?').bind(r.person).run();
      }
      return svar(sparad);
    }

    // POST /api/foretag/:id/plats – hitta företaget på kartan (OpenStreetMap / Nominatim)
    // Med { lat, lng } i kroppen flyttas pricken för hand. Annars slås adressen upp en gång och sparas.
    if (delar[2] === 'plats' && metod === 'POST') {
      const rec = await hamta(env, id);
      if (!rec) return svar({ fel: 'Företaget finns inte' }, 404);
      const kropp = await request.json().catch(() => ({}));
      const q = platsFraga(rec);
      if (Number.isFinite(kropp.lat) && Number.isFinite(kropp.lng)) {
        if (Math.abs(kropp.lat - 59.33) > 3 || Math.abs(kropp.lng - 18.07) > 6) return svar({ fel: 'Pricken hamnade för långt bort' }, 400);
        rec.plats = { lat: +kropp.lat.toFixed(6), lng: +kropp.lng.toFixed(6), q, manuell: true, av: person || '', tid: new Date().toISOString() };
        return svar(await spara(env, rec));
      }
      if (!q) return svar({ fel: 'Företaget saknar adress' }, 400);
      if (rec.plats && rec.plats.q === q && !kropp.igen) return svar(rec);
      const u = new URL('https://nominatim.openstreetmap.org/search');
      u.search = new URLSearchParams({ q, format: 'jsonv2', limit: '1', countrycodes: 'se', viewbox: '17.75,59.45,18.35,59.2', bounded: '0', 'accept-language': 'sv' });
      const r = await fetch(u, { headers: { 'User-Agent': 'kantljus-admin/1 (https://kantljus.se)', Referer: 'https://kantljus.se/' } }).catch(() => null);
      if (!r || !r.ok) return svar({ fel: 'Kartsöket svarar inte just nu. Försök igen om en stund.' }, 502);
      const [hit] = await r.json();
      rec.plats = hit
        ? { lat: +(+hit.lat).toFixed(6), lng: +(+hit.lon).toFixed(6), q, namn: String(hit.display_name || '').slice(0, 160), tid: new Date().toISOString() }
        : { fel: true, q, tid: new Date().toISOString() };
      return svar(await spara(env, rec));
    }

    // POST /api/foretag/:id/avsluta – bara Max får avsluta ett pågående samtal
    if (delar[2] === 'avsluta' && metod === 'POST') {
      if (person !== 'Max') return svar({ fel: 'Bara Max kan avsluta samtal' }, 403);
      const rec = await hamta(env, id);
      if (!rec) return svar({ fel: 'Företaget finns inte' }, 404);
      const vem = rec.ringer?.av || '';
      rec.ringer = null;
      rec.avslutade = [...(rec.avslutade || []), { tid: new Date().toISOString(), av: 'Max', ringare: vem }].slice(-20);
      return svar(await spara(env, rec));
    }

    // POST /api/foretag/:id/status – bara Max får ändra status från Live-listorna
    if (delar[2] === 'status' && metod === 'POST') {
      if (person !== 'Max') return svar({ fel: 'Bara Max kan ändra status här' }, 403);
      const { status, nasta } = await request.json().catch(() => ({}));
      const TILLATNA = ['att_ringa', 'inget_svar', 'aterkom', 'intresserad', 'mote', 'offert', 'kund', 'nej'];
      if (!TILLATNA.includes(status)) return svar({ fel: 'Ogiltig status' }, 400);
      const rec = await hamta(env, id);
      if (!rec) return svar({ fel: 'Företaget finns inte' }, 404);
      const fran = rec.status;
      rec.status = status;
      rec.ringer = null;
      if (status === 'aterkom') { rec.nasta = /^\d{4}-\d{2}-\d{2}$/.test(nasta || '') ? nasta : ''; rec.nastaNotis = 'Max flyttade till Ring tillbaka'; }
      else if (['att_ringa', 'inget_svar', 'nej'].includes(status)) { rec.nasta = ''; rec.nastaNotis = ''; }
      if (status === 'kund' && !rec.kund?.sedan) rec.kund = { ...(rec.kund || {}), sedan: new Date().toISOString().slice(0, 10) };
      rec.andringar = [...(rec.andringar || []), { tid: new Date().toISOString(), av: 'Max', fran, till: status }].slice(-30);
      return svar(await spara(env, rec));
    }

    // PUT /api/foretag/:id – skapa eller uppdatera
    if (delar.length === 2 && metod === 'PUT') {
      const rec = rensa(await request.json(), id);
      const gammal = await hamta(env, id);
      const nyRingare = rec.ringer && rec.ringer.av;
      if (nyRingare && (rec.ringer.av !== gammal?.ringer?.av || rec.ringer.tid !== gammal?.ringer?.tid) && !far(nyRingare)) return nekad(nyRingare);
      // Samtal sparas bara via /samtal, så två som ringer samtidigt inte skriver över varandra
      rec.samtal = gammal ? gammal.samtal || [] : Array.isArray(rec.samtal) ? rec.samtal : [];
      rec.arbete = gammal ? gammal.arbete || [] : [];
      rec.valv = gammal ? !!gammal.valv : false;
      rec.valvLogg = gammal ? gammal.valvLogg || [] : [];
      return svar(await spara(env, rec));
    }

    // POST /api/foretag/:id/samtal – logga ett samtal
    if (delar[2] === 'samtal' && metod === 'POST') {
      const rec = await hamta(env, id);
      if (!rec) return svar({ fel: 'Företaget finns inte' }, 404);
      const { samtal, status, nasta, nastaNotis } = await request.json();
      if (!samtal || typeof samtal.sa !== 'string') return svar({ fel: 'Samtalet saknar text' }, 400);
      if (!far(samtal.av)) return nekad(samtal.av);
      rec.samtal = [...(rec.samtal || []), {
        id: String(samtal.id || Date.now().toString(36)).slice(0, 40),
        tid: samtal.tid || new Date().toISOString(),
        av: String(samtal.av || '').slice(0, 40),
        utfall: String(samtal.utfall || '').slice(0, 40),
        sa: samtal.sa.slice(0, 5000),
      }];
      if (status) rec.status = status;
      if (nasta !== undefined) rec.nasta = nasta;
      if (nastaNotis !== undefined) rec.nastaNotis = nastaNotis;
      return svar(await spara(env, rec));
    }

    // DELETE /api/foretag/:id
    if (delar.length === 2 && metod === 'DELETE') {
      await env.DB.prepare('DELETE FROM foretag WHERE id = ?').bind(id).run();
      return svar({ ok: true });
    }

    return svar({ fel: 'Finns inte' }, 404);
  } catch (e) {
    return svar({ fel: e.message || 'Serverfel' }, 400);
  }
}
