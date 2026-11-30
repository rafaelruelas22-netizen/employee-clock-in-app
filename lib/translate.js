'use strict';
// Free, no-key machine translation with graceful failure.
// Primary: Google Translate's public gtx endpoint (no API key).
// Fallback: MyMemory — used only when TRANSLATE_BASE_URL is NOT
// explicitly configured, so tests/self-hosters pointing the primary at
// their own endpoint get predictable behavior.
// Returns the translated string, or null on ANY failure (network,
// timeout, bad response). Callers must treat null as "keep the
// original text, mark translationPending, retry later" — a worker is
// never blocked from submitting by a translation outage.
const PRIMARY_BASE = (process.env.TRANSLATE_BASE_URL || 'https://translate.googleapis.com').replace(/\/$/, '');
const CUSTOM_BASE = !!process.env.TRANSLATE_BASE_URL;
const FALLBACK_BASE = (process.env.TRANSLATE_FALLBACK_BASE_URL || 'https://api.mymemory.translated.net').replace(/\/$/, '');
const TIMEOUT_MS = 4000;

const memCache = new Map(); // "from|to|text" -> translation (process-lifetime)

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'clockin-app/1.0' } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(timer); }
}

async function viaGtx(text, from, to) {
  const u = `${PRIMARY_BASE}/translate_a/single?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
  const data = await fetchJson(u);
  if (!data || !Array.isArray(data[0])) return null;
  const out = data[0].map((seg) => (seg && seg[0]) || '').join('');
  return out || null;
}

async function viaMyMemory(text, from, to) {
  const u = `${FALLBACK_BASE}/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from + '|' + to)}`;
  const data = await fetchJson(u);
  const out = data && data.responseData && data.responseData.translatedText;
  return typeof out === 'string' && out ? out : null;
}

async function translateText(text, from, to) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (from === to) return clean;
  const key = `${from}|${to}|${clean}`;
  if (memCache.has(key)) return memCache.get(key);
  let out = await viaGtx(clean, from, to);
  if (!out && !CUSTOM_BASE) out = await viaMyMemory(clean, from, to);
  if (out) {
    if (memCache.size > 500) memCache.clear();
    memCache.set(key, out);
  }
  return out;
}

module.exports = { translateText };
