/* Fonction Vercel : GET /api/check?number=<chiffres>
 *
 * Vérification du statut d'un numéro WhatsApp (tous pays), branchement propre :
 *
 *  1) JUGE PRINCIPAL — le bot dentsu_cek lui-même (Railway, /reqpair jumelé) :
 *     POST <BOT_URL>/check { phone } + x-bot-secret -> onWhatsApp exact.
 *     WhatsApp répond lui-même si le numéro existe encore sur le réseau.
 *     Mob-X-Ultra n'est PAS utilisé ici (Pair Bot auxiliaire seulement).
 *  2) DERNIER RECOURS — page publique https://wa.me/<numéro> :
 *     "profile" (vrai nom), "generic_code" (page générique + code),
 *     "generic_nocode" (page générique sans code = absent de WhatsApp).
 *
 * Règles :
 *  - bot jumelé répond      -> verdict du bot (source principale)
 *  - generic_nocode         -> banni (un numéro absent de WhatsApp
 *                              ne peut jamais être "actif")
 *  - profile                -> actif
 *  - generic_code           -> indécis : actif sans profil public OU
 *                              banni recyclé donnent le même signal
 *                              public, on ne tranche pas à tort
 *  - wa.me injoignable      -> erreur unreadable
 *
 * Réponse : { ok: true, number, registered, banned, source, ... }
 *        ou { ok: false, error }
 */

const BOT_URL = String(process.env.BOT_URL || '').trim().replace(/\/+$/, '');
const BOT_SECRET = String(process.env.BOT_SHARED_SECRET || '').trim();
const TIMEOUT_MS = 20000;

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function checkViaBot(number) {
  if (!BOT_URL || !BOT_SECRET) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(BOT_URL + '/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-secret': BOT_SECRET, accept: 'application/json' },
      body: JSON.stringify({ phone: number }),
      signal: ctl.signal,
    });
    const data = await r.json().catch(() => null);
    if (data && data.ok && typeof data.exists === 'boolean') return data.exists;
    return null; // bot non jumelé (wa_offline) ou injoignable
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
    const [viaBot, wame] = await Promise.all([
      checkViaBot(number),
      checkViaWaMe(number),
    ]);

    const verdict = (registered, source) => res.status(200).json({
      ok: true, number, registered, banned: !registered,
      source, wame, bot: viaBot,
    });
    const inconclusive = () => res.status(200).json({
      ok: true, number, registered: null, banned: null, inconclusive: true,
      source: 'wame', wame, bot: viaBot,
    });

    // 1) Bot dentsu_cek jumelé = juge principal (WhatsApp répond lui-même).
    if (viaBot !== null) return verdict(viaBot, 'bot');

    // 2) Bot pas jumelé : page publique wa.me.
    if (wame === 'generic_nocode') return verdict(false, 'wame');
    if (wame === 'profile') return verdict(true, 'wame');
    if (wame === 'generic_code') return inconclusive();

    res.status(502).json({ ok: false, error: 'unreadable' });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream' });
  }
};
