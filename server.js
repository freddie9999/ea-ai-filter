// AI Filter for the Stochastic Basket EA — Gemini as a veto filter only.
// The EA already decided direction, lot and target. Gemini only answers allow=true/false.
// Node 18+. Deploy on Render / Railway / Fly / a VPS.

import express from 'express';
import crypto from 'node:crypto';

const app = express();
app.use(express.json({ limit: '256kb' }));

const PORT         = process.env.PORT || 8080;
const GEMINI_KEY   = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const FILTER_TOKEN = process.env.FILTER_TOKEN || '';
const RATE_LIMIT   = parseInt(process.env.RATE_LIMIT_PER_MIN || '30', 10);
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '8000', 10);

if (!GEMINI_KEY)   console.warn('WARN: GEMINI_API_KEY not set — filter will fail open.');
if (!FILTER_TOKEN) console.warn('WARN: FILTER_TOKEN not set — endpoint rejects all calls.');

const rateMap  = new Map();
const cacheMap = new Map();

function checkRate(key) {
  const now = Date.now();
  let b = rateMap.get(key);
  if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + 60000 }; rateMap.set(key, b); }
  b.count++;
  return b.count <= RATE_LIMIT;
}
function cacheGet(h) {
  const e = cacheMap.get(h); if (!e) return null;
  if (Date.now() > e.exp) { cacheMap.delete(h); return null; }
  return e.result;
}
function cacheSet(h, r) { cacheMap.set(h, { exp: Date.now() + CACHE_TTL_MS, result: r }); }

const SYS_PROMPT = `You are a redundant risk filter for a retail trading bot. The EA already decided the trade: direction (BUY or SELL), lot size and basket target. You cannot change any of those. You only answer allow=true or allow=false.

RULES:
- Default is allow=true. Block is the exception, only for obvious, concrete red flags.
- Block ONLY if at least one of these clear flags is present:
  * Within the last 1-3 candles there is a violent impulse against the trade direction (e.g. the latest candle body is >= 3x the average body of the prior 20 candles and closes against the trade).
  * The spread is more than 3x its typical value in the same window.
  * The latest candle is stale (older than 3x the timeframe).
  * The last 10 candles show a clean, monotone trend directly against the trade with no pullback at all.
- Do NOT block for "uncertainty", "mixed signals", "possible reversal", or any vague reason. Those are NOT red flags.
- Do NOT propose alternate directions, sizes, SL or TP.
- Reply with valid JSON only.

Return ONLY this JSON:
{"allow": true|false, "reason": "one short sentence, ASCII, <=120 chars"}`;

function buildUserPrompt(b) {
  const c = Array.isArray(b.candles) ? b.candles : [];
  const lines = c.map(k => `${k.t}  O:${k.o}  H:${k.h}  L:${k.l}  C:${k.c}`).join('\n');
  const ea = b.ea || {};
  return [
    `Symbol: ${b.symbol}`,
    `Timeframe: ${b.timeframe}`,
    `Server time UTC: ${b.timeUtc}`,
    `Bid: ${b.bid}  Ask: ${b.ask}  Spread: ${b.spreadPoints} points`,
    `EA intent: ${b.direction} basket`,
    `Indicator: ${ea.indicator || 'oscillator'}  K=${ea.score}  D=${ea.d ?? '-'} (lower=${ea.lower}, upper=${ea.upper})`,
    `Ladder: lot=${ea.ladderLot} target=$${ea.ladderTarget} index=${ea.ladderIndex} cycle=${ea.cycle}`,
    '',
    `Last ${c.length} closed candles (oldest first):`,
    lines,
    '',
    'Decide: allow or block. Reply with JSON only.'
  ].join('\n');
}

async function callGemini(payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`;
  const body = {
    systemInstruction: { parts: [{ text: SYS_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: buildUserPrompt(payload) }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' }
  };
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`gemini ${r.status} ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = JSON.parse(text);
  if (typeof parsed.allow !== 'boolean') throw new Error('gemini missing allow');
  return { allow: parsed.allow, reason: String(parsed.reason || '').slice(0, 120) };
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/filter', async (req, res) => {
  try {
    const auth = (req.headers.authorization || '').trim();
    if (!FILTER_TOKEN || auth !== `Bearer ${FILTER_TOKEN}`) {
      return res.status(401).json({ allow: true, reason: 'unauthorized' });
    }
    if (!checkRate(auth)) return res.status(429).json({ allow: true, reason: 'rate_limited' });
    const b = req.body || {};
    if (!b.symbol || !b.direction || !Array.isArray(b.candles) || b.candles.length < 5) {
      return res.status(200).json({ allow: true, reason: 'insufficient_input' });
    }
    const h = crypto.createHash('sha1')
      .update(JSON.stringify({ s: b.symbol, d: b.direction, c: b.candles.slice(-3) }))
      .digest('hex');
    const hit = cacheGet(h);
    if (hit) return res.json(hit);
    const result = await callGemini(b);
    cacheSet(h, result);
    return res.json(result);
  } catch (err) {
    console.error('filter error:', err);
    return res.status(200).json({ allow: true, reason: 'server_error' });
  }
});

app.listen(PORT, () => {
  console.log(`AI filter listening on :${PORT}`);
  console.log(`Model: ${GEMINI_MODEL}`);
  console.log(`Auth: ${FILTER_TOKEN ? 'enabled' : 'disabled'}`);
});
