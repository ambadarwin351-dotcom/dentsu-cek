/* Fonction Vercel : GET /api/check?number=<chiffres>
 *
 * Vérification du statut d'un numéro WhatsApp (tous pays) en temps réel.
 *
 * Deux signaux interrogés en parallèle :
 *  1) API externe temps réel : POST /api/check { "number": "..." }
 *     -> { "banned": true|false, "reason"?: "..." }
 *     (adresse par variable CHECK_API_BASE, défaut dans le code)
 *  2) Page publique officielle https://wa.me/<numéro> (agent mobile) :
 *     - "profile"       : vrai nom de profil affiché (og:title réel)
 *     - "generic_code"  : page générique MAIS code d'inscription présent
 *     - "generic_nocode": page générique, aucun code -> numéro absent
 *                         de WhatsApp (faux, supprimé ou banni de longue date)
 *
 * Règles (l'API externe seule répond souvent "banned:false" même pour un
 * numéro inexistant : elle ne peut donc jamais suffire à déclarer "actif") :
 *  - generic_nocode            -> banni / non enregistré (quel que soit l'API)
 *  - profile + API banni       -> indécis (signaux contradictoires)
 *  - profile                   -> actif
 *  - generic_code + API banni  -> banni
 *  - generic_code + API "fail" -> indécis : actif sans profil public OU
 *                                 banni recyclé donnent le même signal
 *                                 public, on ne tranche pas à tort
 *  - generic_code + API ok     -> actif
 *  - wa.me injoignable         -> verdict de l'API seul
 *
 * Réponse : { ok: true, number, registered, banned, source, wame }
 *        ou { ok: false, error }
 */

const API_BASE = String(process.env.CHECK_API_BASE || 'https://checkban-jet.vercel.app')
  .trim()
  .replace(/\/+$/, '');
const TIMEOUT_MS = 20000;

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function checkViaApi(number) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(API_BASE + '/api/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ number }),
      signal: ctl.signal,
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || typeof data.banned !== 'boolean') return null;
    return { banned: data.banned, failed: data.reason === 'fail' };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseWaPage(html) {
  const ogM = /property="og:title" content="([^"]*)"/.exec(html);
  const og = ogM ? ogM[1].replace(/&#x([0-9a-fA-F]+);/g, (s, h) => {
    try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return s; }
  }).replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim() : '';
  const generic = !og || og === 'Share on WhatsApp' || /^chat on whatsapp/i.test(og);
  const chatFallback = /Chat on WhatsApp with/.test(html);
  if (!generic && !chatFallback) return 'profile';
  return /wame_code=/.test(html) ? 'generic_code' : 'generic_nocode';
}

async function checkViaWaMe(number) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch('https://wa.me/' + number, {
      redirect: 'follow',
      headers: {
        'User-Agent': MOBILE_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: ctl.signal,
    });
    return parseWaPage(await r.text());
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'GET') { res.status(405).json({ ok: false, error: 'method' }); return; }

  const raw = req.query && req.query.number ? String(req.query.number) : '';
  const number = raw.replace(/\D/g, '');
  if (number.length < 6 || number.length > 15) {
    res.status(400).json({ ok: false, error: 'invalid_number' });
    return;
  }

  try {
    const [api, wame] = await Promise.all([
      checkViaApi(number),
      checkViaWaMe(number),
    ]);

    const inconclusive = (extra) => res.status(200).json(Object.assign({
      ok: true, number, registered: null, banned: null, inconclusive: true,
      source: 'api+wame', wame,
    }, extra || {}));
    const verdict = (registered) => res.status(200).json({
      ok: true, number, registered, banned: !registered,
      source: 'api+wame', wame, apiBanned: api ? api.banned : null,
    });

    if (wame === 'generic_nocode') return verdict(false);
    if (wame === 'profile') {
      if (api && api.banned) return inconclusive();
      return verdict(true);
    }
    if (wame === 'generic_code') {
      if (api && api.banned) return verdict(false);
      if (!api) return inconclusive();
      if (api.failed) return inconclusive();
      return verdict(true);
    }

    // wa.me injoignable : l'API seule décide.
    if (!api) {
      res.status(502).json({ ok: false, error: 'unreadable' });
      return;
    }
    return verdict(!api.banned);
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream' });
  }
};
