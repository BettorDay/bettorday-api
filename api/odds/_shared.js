// api/odds/_shared.js — helpers for the odds proxy (not a route: Vercel skips
// files that start with "_").
//
// The six tool pages (odds, nfl, ncaaf, mlb, web-nfl-hq, web-cfb-hq) used to
// call the odds upstream from the browser with the key inlined.  They call
// these functions instead; the key lives only in process.env.ODDS_API_KEY on
// the server (rotation plan, HANDOFF.md, 2026-10-26).
//
// Books and markets are fixed here, never taken from the request, and any
// unknown query parameter is a 400: a caller can't widen what we pull or
// bust the edge cache to run down the quota.  Cost is then capped per
// endpoint by the cache window, however many members are viewing.

import { gzipSync, gunzipSync } from 'node:zlib';
import { getCache } from '@vercel/functions';

const BASE = 'https://api.the-odds-api.com/v4';

export const SPORTS = new Set([
  'americanfootball_nfl', 'americanfootball_ncaaf',
  'basketball_nba', 'basketball_wnba', 'basketball_ncaab',
  'icehockey_nhl', 'baseball_mlb',
]);

// `std` is the union of the odds page's 8 books and the hubs'/HQs' 8: exactly
// 10, so a call costs one region.  `mlb` is the MLB page's own 9 (Pinnacle,
// Bovada, LowVig); folding it into std would make 14 books and two regions.
// Pages filter the response down to their own list, so a page never averages
// a book it didn't show before.
export const BOOK_SETS = {
  std: ['draftkings', 'fanduel', 'betmgm', 'williamhill_us', 'betrivers',
        'hardrockbet', 'prophetx', 'novig', 'espnbet', 'fanatics'],
  mlb: ['draftkings', 'fanduel', 'betmgm', 'williamhill_us', 'betrivers',
        'pinnacle', 'prophetx', 'bovada', 'lowvig'],
};

const BANNED = ['the-odds-api', 'odds-api', 'apikey'];

export class NotConfigured extends Error {}
export class BadRequest extends Error {}
export class NotFound extends Error {}
export class Paused extends Error {}
class CreditFloor extends Error {}

// ---- Odds API plan tier ----------------------------------------------------
// To change plans, change TIER and push; nothing else here moves.  What each
// tier buys and why: bettorday-line-archive HANDOFF, "ODDS API PLAN TIERS".
//   floor      stop every pull below this many credits left
//   board      seconds one board pull is served, NFL / every other sport
//   scores     seconds one scores pull is served
//   event      per-game markets: which sports and groups, seconds one pull is
//              served, credits a day (null = no cap) and its own, higher floor.
//              share: one pull per game covers all the enabled groups.
const TIER = '100k';
const NFL = 'americanfootball_nfl';
const TIERS = {
  '20k': { floor: 1000, board: { nfl: 1800, other: 1800 }, scores: 3600,
    event: { sports: [NFL], groups: ['detail'], share: true, ttl: 7200, perDay: 330, floor: 5000 } },
  '100k': { floor: 3000, board: { nfl: 900, other: 1800 }, scores: 7200,
    event: { sports: [NFL], groups: ['detail', 'hub', 'hqprops'], share: true, ttl: 3600, perDay: 390, floor: 15000 } },
  '5m': { floor: 100000, board: { nfl: 110, other: 110 }, scores: 110,
    event: { sports: null, groups: null, share: false, ttl: 290, perDay: null, floor: 100000 } },
};
export const PLAN = TIERS[process.env.ODDS_TIER_TEST || TIER];
export const boardTtl = s => (s === NFL ? PLAN.board.nfl : PLAN.board.other);

// Credits left, from the last upstream response this instance saw.  Below the
// floor we stop calling and 503; the edge keeps serving what it has cached.
let remaining = null;
const FLOOR = Number(process.env.ODDS_CREDIT_FLOOR) || PLAN.floor;

// Allows exactly the named parameters, each at most once.
export function params(req, allowed) {
  const q = req.query || {};
  const out = {};
  for (const [k, v] of Object.entries(q)) {
    if (!allowed.includes(k)) throw new BadRequest(`unknown parameter: ${k}`);
    if (Array.isArray(v)) throw new BadRequest(`repeated parameter: ${k}`);
    out[k] = String(v);
  }
  return out;
}

export function sport(p) {
  if (!SPORTS.has(p.sport)) throw new BadRequest('sport');
  return p.sport;
}

export function books(p) {
  const set = p.set || 'std';
  if (!BOOK_SETS[set]) throw new BadRequest('set');
  return BOOK_SETS[set];
}

export async function upstream(path, qs, onCost) {
  const key = process.env.ODDS_API_KEY;
  if (!key) throw new NotConfigured();
  if (remaining !== null && remaining < FLOOR) throw new CreditFloor();
  const r = await fetch(BASE + path + '?' + new URLSearchParams({ ...qs, apiKey: key }));
  const left = Number(r.headers.get('x-requests-remaining'));
  if (Number.isFinite(left) && r.headers.get('x-requests-remaining') !== null) remaining = left;
  if (onCost) onCost(Number(r.headers.get('x-requests-last')) || 0);
  if (r.status === 404) throw new NotFound();
  if (!r.ok) throw new Error(`upstream ${r.status}`);
  return r.json();
}

// Serve one pull for `seconds`, whatever the deploy count.  The edge cache
// starts empty on every deploy and the feeds deploy hundreds of times a day,
// so s-maxage can't cap spend; the Runtime Cache outlives deploys.  `mem` backs
// it up within an instance, so a cache fault can't turn into a pull per miss.
// Values are gzipped to stay far below the cache's item size limit.
// Returns {as_of, data} with as_of = when the lines were actually pulled.
const mem = new Map();
export async function pulled(name, seconds, load) {
  const key = `oddsplan:${name}`;
  const fresh = hit => hit && Date.now() - Date.parse(hit.as_of) < seconds * 1000;
  if (fresh(mem.get(key))) return mem.get(key);
  const store = getCache();
  try {
    const z = await store.get(key);
    const hit = z ? JSON.parse(gunzipSync(Buffer.from(z, 'base64')).toString()) : null;
    if (fresh(hit)) { mem.set(key, hit); return hit; }
  } catch (err) { console.error('odds cache read', err.message); }
  const hit = { as_of: new Date().toISOString(), data: trim(await load()) };
  mem.set(key, hit);
  try {
    await store.set(key, gzipSync(JSON.stringify(hit)).toString('base64'), { ttl: seconds, name: key });
  } catch (err) { console.error('odds cache write', err.message); }
  return hit;
}

// The guard on per-game pulls.  Before paying: ask the upstream's free /sports
// call what is really left, then book the worst case against today's budget;
// afterwards the booking is corrected to what the pull cost.  If the count
// can't be read or written we don't pull: this fails closed.  Two instances
// racing can overshoot by a pull or so; the floor is what protects the plan.
export async function guardedPull(worst, pull) {
  const { perDay, floor } = PLAN.event;
  await upstream('/sports/', {});
  if (remaining === null || remaining - worst < floor) throw new Paused();
  if (perDay === null) return pull(() => {});
  const store = getCache();
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const key = `oddsplan:event-spend:${day}`;
  const book = async delta => {
    const spent = Number(await store.get(key)) || 0;
    if (delta > 0 && spent + delta > perDay) throw new Paused();
    await store.set(key, spent + delta, { ttl: 93600, name: key });
  };
  try { await book(worst); } catch (err) {
    if (!(err instanceof Paused)) console.error('odds budget', err.message);
    throw new Paused();
  }
  let cost = 0;
  try { return await pull(c => { cost = c; }); } finally {
    if (cost !== worst) await book(cost - worst).catch(err => console.error('odds budget', err.message));
  }
}

// The upstream's own shape, minus deep links (`link`, `sid`).  The book set
// is already applied upstream by the `bookmakers` parameter.
export function trim(x) {
  if (Array.isArray(x)) return x.map(trim);
  if (!x || typeof x !== 'object') return x;
  const o = {};
  for (const [k, v] of Object.entries(x)) {
    if (k === 'link' || k === 'links' || k === 'sid') continue;
    o[k] = trim(v);
  }
  return o;
}

export function cache(res, seconds) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', `public, s-maxage=${seconds}, stale-while-revalidate=60`);
}

// Last check before anything leaves: no key, no vendor name.  `as_of` is when
// this response was pulled; with the edge cache it can trail "now" by up to
// the cache window, and the pages print it.
export function send(res, { as_of, data }) {
  const text = JSON.stringify({ as_of, data });
  const key = process.env.ODDS_API_KEY;
  const lower = text.toLowerCase();
  if (BANNED.some(w => lower.includes(w)) || (key && text.includes(key))) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ error: 'guard' });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(200).send(text);
}

// Errors are never cached, so a bad minute upstream (or the regenerate gap
// on swap day) doesn't stick at the edge; pages keep the last lines they had.
export function fail(res, err) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (err instanceof BadRequest) return res.status(400).json({ error: 'bad_request', detail: err.message });
  if (err instanceof NotConfigured) return res.status(503).json({ error: 'not_configured' });
  if (err instanceof CreditFloor) return res.status(503).json({ error: 'credit_floor' });
  if (err instanceof Paused) return res.status(503).json({ error: 'paused' });
  if (err instanceof NotFound) return res.status(404).json({ error: 'not_found' });
  return res.status(502).json({ error: 'upstream_unavailable' });
}

export function getOnly(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET');
    res.status(204).end();
    return false;
  }
  if (req.method !== 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    res.status(405).json({ error: 'method' });
    return false;
  }
  return true;
}
