// api/odds/board.js — one sport's full-game board: moneyline, spread, total.
// Endpoint: https://bettorday-api.vercel.app/api/odds/board?sport=<key>[&set=std|mlb]
//
// Returns {as_of, data}, where data is the upstream's event array (deep links
// dropped).  One pull per sport is held in the Runtime Cache for the
// plan tier's window (TIERS in _shared.js).  Cost: 3 credits per pull.

import { params, sport, books, upstream, pulled, boardTtl, cache, send, fail, getOnly } from './_shared.js';

export default async function handler(req, res) {
  if (!getOnly(req, res)) return;
  try {
    const p = params(req, ['sport', 'set']);
    const s = sport(p);
    const set = books(p);
    const hit = await pulled(`board:${s}:${p.set || 'std'}`, boardTtl(s), () => upstream(`/sports/${s}/odds/`, {
      markets: 'h2h,spreads,totals',
      oddsFormat: 'american',
      bookmakers: set.join(','),
    }));
    cache(res, 120);
    return send(res, hit);
  } catch (err) {
    return fail(res, err);
  }
}
