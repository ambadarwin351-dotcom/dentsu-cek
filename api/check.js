/* Fonction Vercel : GET /api/check?number=<chiffres>
 *
 * Vérification du statut d'un numéro WhatsApp (tous pays) — répartition :
 *
 *  1) JUGE PRINCIPAL — Mob-X-Ultra jumelé (via le Pair Bot / site) :
 *     GET <MOBX_URL>/api/check?number=... -> onWhatsApp exact.
 *     Le bot Mob-X demande à WhatsApp si le numéro existe encore.
 *     (défaut MOBX_URL ci-dessous ; variable d'env pour changer)
 *  2) DERNIER RECOURS — page publique https://wa.me/<numéro> :
 *     "profile" (vrai nom), "generic_code" (page générique + code),
 *     "generic_nocode" (page générique sans code = absent de WhatsApp).
 *
 * Le bot dentsu_cek (/reqpair Telegram) ne sert QU'AUX CODES
 * D'INSCRIPTION de l'app (envoi Telegram/WhatsApp), jamais au CHECK.
 *
 * Règles :
 *  - Mob-X jumelé répond    -> verdict Mob-X (source principale)
 *  - generic_nocode         -> banni (un numéro absent de WhatsApp
 *                              ne peut jamais être "actif")
 *  - profile                -> actif
 *  - generic_code           -> indécis : actif sans profil public OU
 *                              banni recyclé donnent le même signal
 *                              public, on ne tranche pas à tort
 *  - wa.me injoignable      -> erreur unreadable
 *
 * Mob-X-Ultra reste donc l'auxiliaire Pair Bot + CHECK de dentsu_cek ;
 * dentsu_cek garde son propre bot uniquement pour les codes.
 *
 * Réponse : { ok: true, number, registered, banned, source, ... }
 *        ou { ok: false, error }
 */

const MOBX = String(process.env.MOBX_URL || 'https://mob-x-ultra-production-e8ee2bb3.up.railway.app')
  .trim()
  .replace(/\/+$/, '');
const TIMEOUT_MS = 20000;

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function checkViaMobX(number) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(MOBX + '/api/check?number=' + encodeURIComponent(number), {
      headers: { accept: 'application/json' },
      signal: ctl.signal,
    });
    const data = await r.json().catch(() => null);
    if (data && data.ok && typeof data.exists === 'boolean') return data.exists;
    return null; // Mob-X pas jumelé (503) ou injoignable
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
    const [viaMobX, wame] = await Promise.all([
      checkViaMobX(number),
      checkViaWaMe(number),
    ]);

    const verdict = (registered, source) => res.status(200).json({
      ok: true, number, registered, banned: !registered,
      source, wame, bot: viaMobX,
    });
    const inconclusive = () => res.status(200).json({
      ok: true, number, registered: null, banned: null, inconclusive: true,
      source: 'wame', wame, bot: viaMobX,
    });

    // 1) Mob-X-Ultra jumelé = juge principal du CHECK.
    if (viaMobX !== null) return verdict(viaMobX, 'bot');

    // 2) Mob-X pas jumelé : page publique wa.me.
    if (wame === 'generic_nocode') return verdict(false, 'wame');
    if (wame === 'profile') return verdict(true, 'wame');
    if (wame === 'generic_code') return inconclusive();

    res.status(502).json({ ok: false, error: 'unreadable' });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream' });
  }
};
