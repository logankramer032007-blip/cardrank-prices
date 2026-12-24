// CardRank graded prices. Keeps the Pokemon Price Tracker key private and saves each answer for a week.
// Serves one card at a time to CardRank only. The provider does not allow bulk or public feeds, so do not add one.
const FRESH = 7 * 864e5, KEEP = 90 * 86400, NEW_PER_VISITOR = 40
const COMPANY = { psa: 'PSA', bgs: 'BGS', cgc: 'CGC', sgc: 'SGC' }
const num = v => { const n = Number(v); return v !== null && v !== '' && v !== undefined && Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null }

/** Reduces the provider's answer to the averages CardRank shows. */
export function summarize(data) {
  const card = Array.isArray(data?.data) ? data.data[0] : data?.data, e = card?.ebay, grades = {}
  for (const [key, g] of Object.entries(e?.salesByGrade || {})) {
    const m = /^([a-z]+)(\d{1,2})(?:_(\d))?$/.exec(key), count = Math.floor(Number(g?.count) || 0); if (!m || !COMPANY[m[1]] || count < 1) continue
    const s = g.smartMarketPrice, outlier = g.smartPriceOutlier === true || g.smartPriceOutlierByGrade === true || e.smartPriceOutlierByGrade?.[key] === true, smart = num(s?.price), median = num(g.medianPrice)
    const price = outlier ? median ?? smart : smart ?? median; if (!price) continue
    grades[`${COMPANY[m[1]]} ${m[2]}${m[3] ? '.' + m[3] : ''}`] = { price, count, days: price === smart && !outlier ? num(s?.daysUsed) : null, median, low: num(g.minPrice), high: num(g.maxPrice) }
  }
  return { name: typeof card?.name === 'string' ? card.name.slice(0, 120) : '', until: /^\d{4}-\d\d-\d\d/.test(e?.dateRangeEnd || '') ? e.dateRangeEnd.slice(0, 10) : null, grades }
}

const WORN = ['Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged']
/** Latest TCGplayer price for each worn condition, kept separate for every printing. */
export function byCondition(data) {
  const card = Array.isArray(data?.data) ? data.data[0] : data?.data, c = {}
  for (const [printing, conds] of Object.entries(card?.priceHistory?.variants || {})) for (const k of WORN) {
    const h = conds?.[k]?.history, last = Array.isArray(h) ? [...h].filter(x => num(x?.market)).sort((a, b) => String(a.date).localeCompare(String(b.date))).at(-1) : null, price = num(last?.market) ?? num(conds?.[k]?.latestPrice)
    if (price && printing.length < 40) (c[printing] ??= {})[k] = price
  }
  return { c }
}

export default {
  async fetch(req, env, ctx) {
    const origins = String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean), origin = req.headers.get('Origin'), ok = origins.includes(origin)
    const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin', ...(ok ? { 'Access-Control-Allow-Origin': origin } : {}) } })
    const url = new URL(req.url)
    if (url.pathname === '/health') return send({ ok: true, key: !!env.PPT_API_KEY })
    if (!ok) return send({ error: 'origin' }, 403)
    if (req.method !== 'GET') return send({ error: 'method' }, 405)
    const id = url.searchParams.get('id') || ''; const worn = url.pathname === '/conditions'; if ((!worn && url.pathname !== '/graded') || !/^[1-9]\d{0,8}$/.test(id)) return send({ error: 'id' }, 400)
    const slot = (worn ? 'w:' : 'c:') + id, saved = await env.CACHE.get(slot, 'json').catch(() => null), now = Date.now()
    if (saved && now - saved.at < FRESH) return send(saved)
    const fallback = (error, status) => saved ? send({ ...saved, stale: true }) : send({ error }, status)
    if (!env.PPT_API_KEY) return fallback('setup', 503)
    const pause = Number(await env.CACHE.get('pause').catch(() => 0)) || 0; if (pause > now) return fallback('limit', 429)
    const who = 'v:' + new Date(now).toISOString().slice(0, 10) + ':' + (req.headers.get('CF-Connecting-IP') || 'x'), used = Number(await env.CACHE.get(who).catch(() => 0)) || 0
    if (used >= NEW_PER_VISITOR) return fallback('limit', 429)
    const r = await fetch(`https://www.pokemonpricetracker.com/api/v2/cards?tcgPlayerId=${id}&${worn ? 'includeHistory=true&days=3' : 'includeEbay=true'}&limit=1`, { headers: { Authorization: 'Bearer ' + env.PPT_API_KEY }, signal: AbortSignal.timeout(12000) }).catch(() => null)
    const hold = s => env.CACHE.put('pause', String(now + s * 1000), { expirationTtl: Math.max(60, s) }).catch(() => {})
    if (r?.status === 429) { const s = Number(r.headers.get('Retry-After')); await hold(Math.min(86400, s > 0 ? s : 3600)); return fallback('limit', 429) }
    if (r?.status === 401 || r?.status === 403) { await hold(600); return fallback('key', 502) }
    if (!r || (!r.ok && r.status !== 404)) return fallback('provider', 502)
    let body = {}; if (r.ok) { try { body = await r.json() } catch { return fallback('provider', 502) } }
    const out = { id: +id, at: now, ...(worn ? byCondition(body) : summarize(body)) }
    ctx.waitUntil(Promise.all([env.CACHE.put(slot, JSON.stringify(out), { expirationTtl: KEEP }), env.CACHE.put(who, String(used + 1), { expirationTtl: 90000 })]).catch(() => {}))
    return send(out)
  }
}
