/* Fonction Vercel : GET /api/check?number=<chiffres>
 *
 * Vérification du statut d'un numéro WhatsApp en DEUX sources, dans cet ordre :
 *
 *  1) Le bot dentsu_cek lui-même (Railway, dossier bot/, jumelé via
 *     Telegram /reqpair) — via `onWhatsApp` (Baileys) : le bot,
 *     connecté à WhatsApp avec UN appareil lié, demande à WhatsApp si le
 *     numéro existe sur le réseau. `exists: true` = actif, `exists: false`
 *     = banni / non enregistré. Le numéro vérifié n'a PAS besoin d'être lié
 *     au bot : seul l'appareil du bot doit être connecté.
 *     Mob-X-Ultra n'est PAS utilisé ici : il ne sert que d'auxiliaire au
 *     Pair Bot (mêmes intérêts que @mob_x_ultra_bot / lien public).
 *     → C'est la source la plus fiable : un vrai numéro banni qui garde un
 *       profil wa.me public est correctement vu comme banni, parce que
 *       WhatsApp répond lui-même « n'existe plus ».
 *
 *  2) Repli automatique : lecture de la page officielle https://wa.me/<numéro>
 *     avec un agent mobile Android (marqueur "wame_code=..." présent =
 *     enregistré). Marche même si le bot est éteint ou déconnecté.
 *
 * Réponse : { ok: true, number, registered: true|false, banned, source }
 *        ou { ok: false, error }
 */

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

const BOT_URL = String(process.env.BOT_URL || '').trim().replace(/\/+$/, '');
const BOT_SECRET = String(process.env.BOT_SHARED_SECRET || '').trim();

function parseWaPage(html) {
  // DÉCOUVERTE (test +92 323 6034708, numéro banni confirmé) :
  // - Numéro ACTIF : og:title = le vrai nom du profil (ex "𓅂⃝𝐃𝐄𝐕 𝐍𝐀𝐓𝐒𝐔⃝⃘̉̉⃝⃪"),
  //   description "Business Account" si compte pro, aucun "Chat on WhatsApp with".
  // - Numéro BANNI (JID encore connu de WhatsApp, mais compte fermé) :
  //   og:title = "Share on WhatsApp" (générique), description générique,
  //   le titre affiché retombe sur "Chat on WhatsApp with +92 ..." et
  //   l'ancien code wame_code=... est ENCORE présent. L'ancien test
  //   "wame_code présent = actif" disait donc « actif » à tort sur un banni.
  // - Numéro jamais enregistré : même page générique, mais SANS wame_code.
  // Signal fiable = le TITRE DU PROFIL (og:title), pas le wame_code.
  const ogM = /property="og:title" content="([^"]*)"/.exec(html);
  const og = ogM ? ogM[1].replace(/&#x([0-9a-fA-F]+);/g, (s, h) => {
    try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return s; }
  }).replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim() : '';
  const generic = !og || og === 'Share on WhatsApp' || /^chat on whatsapp/i.test(og);
  const chatFallback = /Chat on WhatsApp with/.test(html);
  if (!generic && !chatFallback) return true;        // vrai profil → actif
  // Page générique (profil effacé ou inexistant) → banni / non enregistré.
  // On ne demande plus le wame_code : il reste présent sur un banni.
  if (generic || chatFallback) return false;
  return null;
}

async function checkViaBot(number) {
  if (!BOT_URL || !BOT_SECRET) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(BOT_URL + '/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-secret': BOT_SECRET, accept: 'application/json' },
      body: JSON.stringify({ phone: number }),
      signal: ctl.signal,
    });
    const data = await r.json().catch(() => null);
    if (data && data.ok && typeof data.exists === 'boolean') return data.exists;
    return null; // bot joint mais WhatsApp pas connecté, ou réponse inexploitable
  } catch (e) {
    return null; // bot injoignable : on retombe sur wa.me
  } finally {
    clearTimeout(timer);
  }
}

async function checkViaWaMe(number) {
  const r = await fetch('https://wa.me/' + number, {
    redirect: 'follow',
    headers: {
      'User-Agent': MOBILE_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  const html = await r.text();
  return parseWaPage(html);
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
    // V20.10.21 — vérification temps réel RENFORCÉE (deux sources en parallèle).
    // Avant : la réponse du bot suffisait seule → un numéro banni pouvait
    // s'afficher « actif » si onWhatsApp retrouvait encore son identifiant.
    // Maintenant : « actif » SEULEMENT si le bot ET wa.me confirment tous les
    // deux que le numéro existe. Si une source dit « n'existe pas », le numéro
    // est affiché banni (mieux vaut un prudent « banni » qu'un faux « actif »).
    const [viaBot, viaWame] = await Promise.all([
      checkViaBot(number),
      checkViaWaMe(number).catch(() => null),
    ]);
    if (viaBot === null && viaWame === null) {
      res.status(502).json({ ok: false, error: 'unreadable' });
      return;
    }
    let registered;
    let source;
    if (viaBot !== null && viaWame !== null) {
      if (viaBot && viaWame) {
        registered = true;
      } else if (!viaBot && !viaWame) {
        registered = false;
      } else {
        // Les signaux se contredisent : cas réel prouvé par test en direct —
        // +254704320190 (ACTIF) et +923236034708 (BANNI) donnent TOUS LES DEUX
        // bot=true + page wa.me générique (aucun nom de profil public).
        // Dire « banni » mettait l'actif en banni à tort ; dire « actif »
        // mettait le banni en actif à tort. La réponse honnête = inconnu :
        // on ne tranche pas, l'app affichera « vérification impossible »
        // plutôt qu'un faux verdict. Dès que le bot renvoie le détail brut
        // (raw onWhatsApp), on pourra trancher sur ce signal supplémentaire.
        res.status(200).json({
          ok: true, number, registered: null, banned: null, inconclusive: true,
          source: 'bot+wame', bot: viaBot, wame: viaWame,
        });
        return;
      }
      source = 'bot+wame'; // les deux sources interrogées en parallèle
    } else if (viaBot !== null) {
      registered = viaBot;
      source = 'bot';
    } else {
      registered = viaWame;
      source = 'wame';
    }
    res.status(200).json({
      ok: true, number, registered, banned: !registered, source,
      bot: viaBot, wame: viaWame,
    });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream' });
  }
};
