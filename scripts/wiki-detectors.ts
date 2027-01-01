// Wikipedia scheduled-fight detectors for update-news.ts
// -------------------------------------------------------
// Self-contained (NO lib/wikipedia.ts import; that lib has drifted between the
// boxing and mma-rankings repos, and update-news.ts MUST stay byte-identical
// across repos — see the sync discipline in AGENTS.md). This module therefore
// only uses: fetch + setTimeout (Node 18+/22), a hardcoded Wikipedia API
// endpoint, and fighter records passed in from buildRoster(). It is byte-copied
// verbatim to the mma rank-rankings repo, so it must never reference
// repo-specific storage/ranking helpers.
//
// All detectors return entries in the EXACT ScheduledEntry shape that
// update-news.ts writes to upcoming-fights.json and emails, so the existing
// fightKey-dedupe/email pipeline treats them identically to Google-News rows.
// News rows are built first (see main()), and fightKey dedupe is first-wins, so
// a booking seen in BOTH news and Wikipedia keeps the news headline. That is
// the user-confirmed "News wins" rule.

const WIKI_API = 'https://en.wikipedia.org/w/api.php'
const WIKI_UA =
  'FightNewsScanner/1.0 (wikipedia-scheduled-fight detector; contact fight-news@winstonmaccabe.dev)'
const WIKI_ATTEMPTS = 3
// Global minimum spacing between Wikipedia requests. update-news.ts runs
// CONCURRENCY=4 workers and the promo scan fans out multiple fetches per
// fighter, so without a module-wide gate en.wikipedia.org responds 429 and the
// scan (and nightly cron) dies. ~3 req/s sustained stays well under MediaWiki's
// anonymous burst limit.
const WIKI_MIN_GAP_MS = 350

const MONTHS_FULL = [
  'january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december',
]
const MONTHS_ABBR = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

function cleanName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => (parseInt(n, 10) >= 0 ? String.fromCharCode(parseInt(n, 10)) : ''))
}

function stripWikiMarkup(s: string): string {
  return s
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/'{2,}/g, '')
    .replace(/\{\{[^{}]*?\}\}/g, ' ')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ')
    .replace(/<ref[^>]*\/>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .trim()
}

// ---------- low-level fetch (mirrors fetchFeed retry pattern) ----------
let wikiLastReq = 0
let wikiChain: Promise<void> = Promise.resolve()
function wikiGate<T>(fn: () => Promise<T>): Promise<T> {
  const p = wikiChain.then(async () => {
    const wait = wikiLastReq + WIKI_MIN_GAP_MS - Date.now()
    if (wait > 0) await new Promise(r => setTimeout(r, wait))
    wikiLastReq = Date.now()
    return fn()
  })
  wikiChain = p.then(() => {}, () => {})
  return p
}

async function requestWikitext(url: string): Promise<string | null> {
  return wikiGate(async () => {
    const res = await fetch(url, {
      headers: { 'user-agent': WIKI_UA, accept: 'application/json' },
    })
    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after')
      await new Promise(r => setTimeout(r, (retryAfter ? parseInt(retryAfter, 10) : 3) * 1000))
      throw new Error('wiki rate limit')
    }
    if (!res.ok) throw new Error(`wiki HTTP ${res.status}`)
    const data = (await res.json()) as {
      query?: { pages?: Record<string, { revisions?: { slots?: { main?: { content?: string } } }[] }> }
    }
    const pages = data?.query?.pages ?? {}
    for (const p of Object.values(pages)) {
      const slot = p?.revisions?.[0]?.slots?.main as { content?: string } | undefined
      // MediaWiki returns the wikitext at slots.main["*"] for rvslots=main
      // (some APIs reply with .content instead); handle both.
      const content =
        slot && typeof (slot as { '*': string })['*'] === 'string'
          ? (slot as { '*': string })['*']
          : slot?.content
      if (typeof content === 'string') return content
    }
    return null
  })
}

// The promotion scan asks for the same list/event pages once per fighter. Cache
// the in-flight promise so concurrent fighters share one fetch, but never keep a
// null result: a transient 429/5xx or an API error body must not hide that page
// for the rest of the run.
const pageCache = new Map<string, Promise<string | null>>()
let pageCacheHits = 0
let pageCacheMisses = 0
let pageCacheFailures = 0

function normalizeWikiTitle(title: string): string {
  return title.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
}

function wikiTitleFromUrl(url: string): string | null {
  const raw = url.split('/wiki/')[1]
  if (!raw) return null
  try {
    return decodeURIComponent(raw).replace(/_/g, ' ')
  } catch {
    return raw.replace(/_/g, ' ')
  }
}

// Canonical fighter-page URL. `clean` strips disambiguators ("Chihiro Suzuki
// (fighter)" -> "Chihiro Suzuki", a different person), so row URLs must use
// the roster wikipediaUrl title (or the full name), never `clean`.
function fighterPageUrl(fighter: WikiRosterFighter): string {
  const title = wikiTitleFromUrl(fighter.wikipediaUrl ?? '') ?? fighter.name ?? fighter.clean
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`
}

export function getWikiPageCacheStats(): {
  hits: number
  misses: number
  failures: number
  size: number
} {
  return { hits: pageCacheHits, misses: pageCacheMisses, failures: pageCacheFailures, size: pageCache.size }
}

export function clearWikiPageCache(): void {
  pageCache.clear()
  pageCacheHits = 0
  pageCacheMisses = 0
  pageCacheFailures = 0
}

async function fetchPageWikitext(title: string): Promise<string | null> {
  const key = normalizeWikiTitle(title)
  const cached = pageCache.get(key)
  if (cached) {
    pageCacheHits++
    return cached
  }

  pageCacheMisses++
  const params = new URLSearchParams({
    action: 'query',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    format: 'json',
    redirects: '1',
    origin: '*',
    titles: key,
  })
  const url = `${WIKI_API}?${params.toString()}`
  const pending = (async () => {
    for (let attempt = 1; attempt <= WIKI_ATTEMPTS; attempt++) {
      try {
        return await requestWikitext(url)
      } catch {
        // 429/HTTP blips are transient; the gate keeps global request spacing.
      }
      await new Promise(r => setTimeout(r, 1000 * attempt))
    }
    return null
  })().catch(() => null)

  pageCache.set(key, pending)
  const result = await pending
  if (result === null) {
    // Do not memoize failures. A later fighter may succeed on a retry.
    pageCache.delete(key)
    pageCacheFailures++
  }
  return result
}

const eventSearchCache = new Map<string, string[]>()
async function searchWikipediaTitles(query: string): Promise<string[]> {
  const cached = eventSearchCache.get(query)
  if (cached) return cached
  const params = new URLSearchParams({ action: 'query', list: 'search', srnamespace: '0', srlimit: '20', format: 'json', origin: '*', srsearch: query })
  try {
    const data = await wikiGate(async () => {
      const res = await fetch(`${WIKI_API}?${params.toString()}`, { headers: { 'user-agent': WIKI_UA, accept: 'application/json' } })
      if (!res.ok) throw new Error(`wiki HTTP ${res.status}`)
      return await res.json() as { query?: { search?: { title?: string }[] } }
    })
    const titles = (data.query?.search ?? []).map(x => x.title).filter((x): x is string => !!x)
    eventSearchCache.set(query, titles)
    return titles
  } catch { return [] }
}

// Fighter record passed from buildRoster: { name, clean, keyword } (plus sport-grouping via rankings.sports for mma)
export interface WikiRosterFighter {
  name: string
  clean: string
  keyword: string
  wikipediaUrl?: string
}

// Entry mirroring update-news.ts's ScheduledEntry shape for wiki-only rows.
export interface WikiScheduledEntry {
  boxerName: string
  sport: string
  headline: string
  url: string
  source: string
  publishedAt: string
  date: string
  granularity: 'day' | 'month'
  matchup?: string
  opponent?: string
  confidence: 'high' | 'medium' | 'low'
  detectedAt: string
}

// ---------- shared mini-parsers (no lib imports) ----------
function monthIndex(tok: string): number | null {
  const t = tok.toLowerCase().replace(/\.$/, '')
  let i = MONTHS_ABBR.indexOf(t)
  if (i >= 0) return i
  i = MONTHS_FULL.indexOf(t)
  return i >= 0 ? i : null
}

function eventDateFromWikitext(wikitext: string, ref: Date): DateCandidate | null {
  const start = /\{\{\s*start date\s*\|\s*(\d{4})\s*\|\s*(\d{1,2})\s*\|\s*(\d{1,2})/i.exec(wikitext)
  if (start) {
    const year = Number(start[1]), month = Number(start[2]) - 1, day = Number(start[3])
    const ts = new Date(year, month, day)
    if (year >= 2000 && ts > ref) return { ts, granularity: 'day', year, month, day }
  }
  const token = findDateToken(wikitext, ref)
  return token ? extractWikiDate(token, ref) : null
}

function toInteger(s: string | undefined | null): number | null {
  if (s === undefined || s === null) return null
  const n = parseInt(s, 10)
  return isNaN(n) ? null : n
}

interface DateCandidate {
  ts: Date
  granularity: 'day' | 'month'
  year: number
  month: number
  day?: number
}

// Parse "October 24, 2026", "24 October 2026", "2026-10-24",
// "Oct 24, 2026", "October 2026" (month granularity). Returns only FUTURE
// dates (no horizon ceiling — every future fight is kept). Null when
// ambiguous/unparseable.
function extractWikiDate(text: string, ref: Date, pastDays = 0): DateCandidate | null {
  const minTs = new Date(ref)
  minTs.setHours(0, 0, 0, 0)
  minTs.setDate(minTs.getDate() - pastDays)
  const isAllowed = (ts: Date) => ts > ref || (pastDays > 0 && ts >= minTs)
  const t = text.trim()
  let m: RegExpExecArray | null

  // Month-name first: "October 24, 2026" / "Oct 24 2026" / "October 24th, 2026"
  m = /^(?:[A-Za-z]{3,9}\.?) (.+)$/.exec(t)
  if (m) {
    const w = m[1].split(/[ ,]+/).filter(Boolean)
    const mon = monthIndex(/^[A-Za-z]+/.exec(m[1])?.[0] ?? '')
    // Approximate: handled below via re-scan of the whole candidate.
  }
  // day-first: "24 October 2026"
  m = /^(\d{1,2})\s+([A-Za-z]{3,9}\.?)\s+(20\d{2})$/.exec(t)
  if (m) {
    const mi = monthIndex(m[2])
    if (mi !== null) {
      const d = parseInt(m[1], 10)
      if (d >= 1 && d <= 31) {
        const ts = new Date(parseInt(m[3], 10), mi, d)
        if (isAllowed(ts)) {
          return { ts, granularity: 'day', year: ts.getFullYear(), month: mi, day: d }
        }
      }
    }
  }
  // month-first: "October 24, 2026" or "October 2026"
  // Wikipedia often omits the year when the surrounding sentence already
  // establishes it: "announced ... on 11 December".
  m = /^(\d{1,2})\s+([A-Za-z]{3,9}\.?)$/.exec(t)
  if (m) {
    const mi = monthIndex(m[2])
    if (mi !== null) {
      const d = parseInt(m[1], 10)
      if (d >= 1 && d <= 31) {
        const ts = new Date(ref.getFullYear(), mi, d)
        if (isAllowed(ts)) return { ts, granularity: 'day', year: ts.getFullYear(), month: mi, day: d }
      }
    }
  }
  // yearless month-first dates: "December 19". Use the reference year;
  // historical/ambiguous prose is still filtered by the caller's booking
  // language checks and the future-date requirement below.
  m = /^([A-Za-z]{3,9}\.?)\s+(\d{1,2})(?:st|nd|rd|th)?$/.exec(t)
  if (m) {
    const mi = monthIndex(m[1])
    if (mi !== null) {
      const d = parseInt(m[2], 10)
      if (d >= 1 && d <= 31) {
        const ts = new Date(ref.getFullYear(), mi, d)
        if (isAllowed(ts)) return { ts, granularity: 'day', year: ts.getFullYear(), month: mi, day: d }
      }
    }
  }
  // month-first: "October 24, 2026" or "October 2026"
  m = /^([A-Za-z]{3,9}\.?)\s+(\d{1,2}(?:st|nd|rd|th)?)?,?\s*(20\d{2})$/.exec(t)
  if (m) {
    const mi = monthIndex(m[1])
    if (mi !== null) {
      const year = parseInt(m[3], 10)
      if (m[2]) {
        const d = parseInt(m[2], 10)
        if (d >= 1 && d <= 31) {
          const ts = new Date(year, mi, d)
          if (isAllowed(ts)) {
            return { ts, granularity: 'day', year, month: mi, day: d }
          }
        }
      } else {
        const ts = new Date(year, mi, 1)
        if (isAllowed(ts)) {
          return { ts, granularity: 'month', year, month: mi }
        }
      }
    }
  }
  // ISO: "2026-10-24" / "2026-10-24" (day), "2026-10" (month)
  m = /^(20\d{2})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(t)
  if (m) {
    const year = parseInt(m[1], 10)
    const mo = parseInt(m[2], 10)
    if (mo >= 1 && mo <= 12) {
      if (m[3]) {
        const d = parseInt(m[3], 10)
        if (d >= 1 && d <= 31) {
          const ts = new Date(year, mo - 1, d)
          if (isAllowed(ts)) {
            return { ts, granularity: 'day', year, month: mo - 1, day: d }
          }
        }
      } else {
        const ts = new Date(year, mo - 1, 1)
        if (ts > ref) {
          return { ts, granularity: 'month', year, month: mo - 1 }
        }
      }
    }
  }
  return null
}

// extractWikiDate is anchored (it expects a bare date). Callers scan sentences/rows,
// so first pull a date-like token out, then pass it through extractWikiDate.
function findDateToken(text: string, ref = new Date(), pastDays = 0): string | null {
  // {{dts|YYYY|Month|DD}} is common in record tables; stripWikiMarkup removes
  // templates, so detect it from the raw text before stripping.
  const dts = /\{\{\s*dts\s*\|\s*(\d{4})\s*\|\s*([A-Za-z]{3,9}|\d{1,2})\s*(?:\|\s*(\d{1,2})\s*)?\}\}/i.exec(text)
  if (dts) {
    const y = dts[1]!
    const monRaw = dts[2]!
    const day = dts[3]
    const monName = /^\d+$/.test(monRaw) ? ['January','February','March','April','May','June','July','August','September','October','November','December'][parseInt(monRaw, 10) - 1] ?? monRaw : monRaw
    const token = day ? `${monName} ${parseInt(day, 10)}, ${y}` : `${monName} ${y}`
    if (extractWikiDate(token, ref, pastDays)) return token
  }
  const plain = stripWikiMarkup(text).replace(/\s+/g, ' ')
  for (const re of [
    /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/,
    /\b(20\d{2})-(\d{1,2})\b/,
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s+(20\d{2})\b/,
    /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/,
    /\b([A-Za-z]{3,9})\.?\s+(20\d{2})\b/,
  ]) {
    const m = re.exec(plain)
    if (m) {
      const token = m[0]
      if (extractWikiDate(token, ref, pastDays)) return token
    }
  }
  return null
}

// When a short announcement spans multiple sentences, prefer a confirmed
// day-level date over an earlier month-only estimate (for example, "end of
// October" followed by "the date was confirmed as 31 October").
function findMostSpecificDateToken(text: string, ref = new Date(), pastDays = 0): string | null {
  const plain = stripWikiMarkup(text).replace(/\s+/g, ' ')
  const tokens = Array.from(plain.matchAll(/\b(?:20\d{2}-\d{1,2}-\d{1,2}|20\d{2}-\d{1,2}|\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\.?\s+20\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+20\d{2}|[A-Za-z]{3,9}\.?\s+20\d{2})\b/gi)
  )
    .map(m => m[0])
  const yearlessTokens = [
    ...Array.from(plain.matchAll(/\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\.?/gi), m => m[0]),
    ...Array.from(plain.matchAll(/\b[A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/gi), m => m[0]),
  ].filter(token => !new RegExp(`${token.trim()}\\s+20\\d{2}`, 'i').test(plain))
    .filter(token => {
      const i = plain.indexOf(token)
      const window = plain.slice(Math.max(0, i - 80), i + token.length)
      return /\b(face(?:d|s)?(?:\s+off)?|fight|bout|scheduled|announced|confirmed|set|challenge|defend|take on|return)\b[\s\S]{0,80}$/i.test(window)
    })
  // Do not reinterpret a historical yearless recap date as a booking in the
  // current year. Accept it only when this bounded announcement context also
  // states the current year explicitly ("On 24 September 2026 ... on 11 December").
  const explicitYear = plain.match(/\b20\d{2}\b/)?.[0]
  const expandedYearlessTokens = explicitYear
    ? yearlessTokens.map(token => `${token} ${explicitYear}`)
    : []
  // No explicit year in context: never reinterpret a bare yearless date as
  // the reference year. Historical recaps ("was scheduled ... on April 5")
  // otherwise resurrect as future fights every January when the assumed
  // year rolls forward.
  const valid = [...tokens, ...expandedYearlessTokens]
    .filter(token => extractWikiDate(token, ref, pastDays))
  if (explicitYear) {
    const dayMonth = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\b/gi
    for (const match of plain.matchAll(dayMonth)) {
      const candidate = `${match[1]} ${match[2]} ${explicitYear}`
      const parsed = extractWikiDate(candidate, ref, pastDays)
      if (parsed?.granularity === 'day') return candidate
    }
  }
  // When a sentence carries more than one date (e.g. an announcement date and
  // the fight date), prefer the LAST day-level future date: the fight date
  // usually follows the announcement date ("announced on 2 Nov ... take on X
  // on 24 Dec").
  const dayLevel = valid.filter(token => extractWikiDate(token, ref, pastDays)?.granularity === 'day')
  if (dayLevel.length) return dayLevel[dayLevel.length - 1]
  return valid.length ? valid[valid.length - 1] : null
}

function stripToProse(text: string): string {
  // Remove refs, templates, tables, HTML and attributes — but KEEP [[wikilinks]]
  // so the opponent can be read back out of the sentence. Mirrors stripWikiMarkup
  // except link markup is preserved.
  return text
    .replace(/^={2,}[^\n=]+={2,}$/gm, ' ')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ')
    .replace(/<ref[^>]*\/>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/\{\{[^{}]*?\}\}/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\||\|\}|'''|''|&nbsp;/g, (tok: string) => (tok === '&nbsp;' ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim()
}

function opponentFromSentence(sentence: string, clean: string): string | null {
  const plainSentence = stripWikiMarkup(sentence)
  // Opponent name may be preceded by a descriptor ("promotional newcomer",
  // "former champion"): capture the capitalized name run immediately before "on <date>".
  const beforeOn = /(?:face|fight|challenge|meet|take on|against|vs\.?)\s+(?:[a-z]+\s+)*?([A-Z][A-Za-z'-]{2,}(?:\s+[A-Z][A-Za-z'-]+){0,2})\s+on\b/.exec(sentence)
  if (beforeOn?.[1] && looksLikeOpponent(beforeOn[1], clean)) return beforeOn[1].trim()
  // "the unification fight between Benavidez and Cieślak was announced ... on
  // December 5" — the opponent is the other name in the "between X and Y" pair.
  const between = /\b(?:[Ff]ight|[Bb]out|[Mm]atch|[Cc]lash)\s+(?:[Bb]etween|[Oo]f)\s+([A-Z][\p{L}'-]{2,}(?:\s+[A-Z][\p{L}'-]+){0,2})\s+and\s+([A-Z][\p{L}'-]{2,}(?:\s+[A-Z][\p{L}'-]+){0,2})/u.exec(plainSentence)
  if (between?.[1] && between[2]) {
    const isSelf = (n: string) => {
      const norm = normalizeForCompare(n)
      const self = normalizeForCompare(clean)
      return norm === self || self.endsWith(` ${norm}`) || norm.endsWith(` ${self}`)
    }
    const candidate = isSelf(between[1]) ? between[2] : between[1]
    if (looksLikeOpponent(candidate, clean)) return candidate.trim()
  }
  // Prefer a wikilink opponent. Skip title/venue links (Championship, UFC 333…):
  // take the LAST link in the sentence (opponents come right before the date),
  // and reject obvious non-person tokens.
  const links = Array.from(sentence.matchAll(/\[{2}(?:[^\]|]+\|)?([^\]]+)\]{2}/g), m => cleanName(stripTags(m[1])).trim())
  const nonPerson = /(championship|title|ufc|fight night|bellator|one|glory|pfl|rizin|k-1|arena|stadium|tournament|prelim|main event|promotion|\baca\b|absolute championship)/i
  for (let k = links.length - 1; k >= 0; k--) {
    const cand = links[k]
    if (!cand || !looksLikeOpponent(cand, clean)) continue
    // Two-word name runs are the strongest signal; whitespace alone is weak.
    if (/\s/.test(cand) || /^[A-Z][a-z]+ [A-Z][a-z]+/.test(cand) ||
      new RegExp(`\\b(?:against|face|fight|challenge|meet|take on)\\s+\\[\\[[^\\]]*${cand.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}[^\\]]*\\]\\]`, 'i').test(sentence)) return cand
  }
  // Fallback: named verb + capitalized name run, trimming title descriptors
  // ("two-time champion Alexander Volkanovski" → "Alexander Volkanovski").
  const re = /(?:challenge for|face|fight|meet|take on|against|defend against|rematch with)\s+([A-Z][A-Za-z.-]{0,3}(?:\s+[A-Z][A-Za-z'-]+)+)/
  const m = sentence.match(re)
  if (m) {
    const raw = cleanName(stripTags(m[1]))
    const tokens = raw.split(/\s+/).filter(Boolean)
    const drop = /^(two-?time|three-?time|four-?time|former|current|reigning|undefeated|defending|ex-)/i
    while (tokens.length > 1 && drop.test(tokens[0])) tokens.shift()
    const opp = tokens.join(' ')
    if (opp && opp.toLowerCase() !== clean.toLowerCase()) return opp
  }
  const plain = /\b(?:against|face|fight|challenge|meet|take on|rematch with)\s+([A-Z][A-Za-z'-]{2,}(?:\s+[A-Z][A-Za-z'-]+){0,2})/.exec(stripWikiMarkup(sentence))
  if (plain?.[1] && looksLikeOpponent(plain[1], clean)) return plain[1].trim()
  return null
}

function eventFromSentence(sentence: string): string | null {
  const re = /\bat\s+(?:the\s+)?((?:UFC|Bellator|ONE|PFL|RIZIN|K-1|GLORY|BKFC|ACA|Absolute Championship Akhmat|MAX Muay Thai|Bare Knuckle|Fight Night)\s*[A-Za-z0-9 .-]{2,40}?)(?:\s+(?:on|in|and|,)|$)/i
  const m = sentence.match(re)
  return m ? stripTags(m[1]).trim() : null
}

function normalizeForCompare(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

const NON_PERSON_OPPONENT = /(championship|title|ufc|fight night|bellator|one|glory|pfl|rizin|k-1|arena|stadium|\bcenter\b|tournament|prelim|main event|promotion|real american freestyle|\braf\b|world|cup|record|event|university|college|school|team|contender series|road to ufc|ultimate fighter|season\b|\baca\b|absolute championship)/i

// A cell that is only a presentation attribute ("align=left", "style=\"...\""),
// not a value. Record tables carry these mid-row as `|| || align=left | Name`,
// so a positional column read must skip them or it reads the attribute as the
// opponent. Matched against the trimmed cell.
const CELL_ATTRIBUTE_RE = /^(?:style|align|valign|colspan|rowspan|class|scope|bgcolor|width|height)\s*[=:]/i
const LOCATION_OPPONENT = /(bangkok|jakarta|yokohama|tokyo|osaka|pattaya|phnom penh|siem reap|angkor|battambang|cambodia|south africa|antwerp|rotterdam|amsterdam|paris|london|las vegas|los angeles|new york|glendale|salt lake|abu dhabi|dubai|riyadh|singapore|hong kong|beijing|manila|seoul|melbourne|sydney|moscow|chicago|miami|houston|dallas|atlanta|toronto|coliseum|arena|stadium|apex)/i

// An opponent string must look like a person's name: no digits (event numbers
// like "BKFC 94" / "RAF 14"), no commas ("Bangkok, Thailand"), and no obvious
// non-person/location tokens.
function looksLikeOpponent(candidate: string, clean: string): boolean {
  const c = candidate.trim()
  if (!c || c.length < 2 || c.length > 50) return false
  if (normalizeForCompare(c) === normalizeForCompare(clean)) return false
  if (/[0-9,]/.test(c)) return false
  if (NON_PERSON_OPPONENT.test(c)) return false
  if (LOCATION_OPPONENT.test(c)) return false
  // Single-word names (Muay Thai short names like "Buakaw", "Rodtang") are fine;
  // multi-word names just need a capitalized Leading word.
  return /^[A-Z][\p{L}' .-]{1,49}$/u.test(c)
}

function opponentLinkedAfterFighter(wikitext: string, fighter: WikiRosterFighter): string | null {
  const escaped = fighter.clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[ _-]+')
  const matches = [...wikitext.matchAll(new RegExp(`\\[\\[${escaped}(?:\\|[^\\]]+)?\\]\\]([\\s\\S]{0,260})`, 'gi'))]
  const m = matches.find(x => /\band\b|\bversus\b|\bvs\.?\b/i.test(x[1]!)) ?? matches[0]
  if (!m) return null
  const links = [...m[1]!.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)]
  for (const link of links) {
    const candidate = stripWikiMarkup(link[1]!).trim()
    if (looksLikeOpponent(candidate, fighter.clean)) return candidate
  }
  return null
}

export function eventPageOpponent(wikitext: string, fighter: WikiRosterFighter): string | null {
  const clean = fighter.clean.toLowerCase()
  const surname = clean.split(/\s+/).pop() ?? clean
  // Wikipedia's MMA event-card templates keep both competitors in one bout
  // block. Prefer this structured source over surrounding event prose/citation
  // links, which can mention other fighters on the card.
  const boutRe = /\{\{\s*MMAevent\s+bout\b([\s\S]*?)(?=\{\{\s*MMAevent\s+(?:bout|end)\b|$)/gi
  let bout: RegExpExecArray | null
  while ((bout = boutRe.exec(wikitext)) !== null) {
    const block = bout[1]!
    if (!block.toLowerCase().includes(clean) && !block.toLowerCase().includes(surname)) continue
    // Some cards put the tracked fighter on the RIGHT of "vs." and leave the
    // opponent as plain text instead of a wikilink (e.g. PFL Lyon 2026). Read
    // the cell immediately across the vs marker before falling back to links.
    const fields = block
      .split(/\n/)
      .map(line => line.trim())
      .filter(line => /^\|/.test(line))
    const vsIdx = fields.findIndex(line => /^\|\s*(?:vs\.?|versus|def\.?|defeated)\s*$/i.test(line))
    if (vsIdx >= 0) {
      const fighterIdx = fields.findIndex(line => {
        const plain = stripWikiMarkup(line).toLowerCase()
        return plain.includes(clean) || plain.includes(surname)
      })
      if (fighterIdx >= 0 && fighterIdx !== vsIdx) {
        const step = fighterIdx > vsIdx ? -1 : 1
        for (let i = vsIdx + step; i >= 0 && i < fields.length; i += step) {
          const value = stripWikiMarkup(fields[i]!.replace(/^\|\s*/, '')).trim()
          if (!value || CELL_ATTRIBUTE_RE.test(value)) continue
          if (/^(?:win|loss|draw|no contest|nc|def\.?|defeated|knockout|submission|decision)\b/i.test(value)) continue
          if (looksLikeOpponent(value, fighter.clean)) return value
          break
        }
      }
    }
    const escaped = fighter.clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[ _-]+')
    const cardMatch = new RegExp(`\\[\\[${escaped}(?:\\|[^\\]]+)?\\]\\][\\s\\S]{0,100}?\\|\\s*vs\\.?\\s*\\|[\\s\\S]{0,100}?\\[\\[([^\\]|]+)`, 'i').exec(block)
    if (cardMatch && looksLikeOpponent(cardMatch[1]!.trim(), fighter.clean)) return cardMatch[1]!.trim()
    const vsCell = /\|\s*vs\.?\s*(?:\|\s*|\n\|\s*)([\s\S]*?)(?=\n\||$)/i.exec(block)?.[1]
    if (vsCell) {
      const plain = stripWikiMarkup(vsCell).replace(/\{\{[^{}]*\}\}/g, ' ').replace(/\s+/g, ' ').trim()
      const name = /([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){1,3})/u.exec(plain)?.[1]
      if (name && looksLikeOpponent(name, fighter.clean)) return name
    }
    const candidates = [...block.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)]
      .map(m => stripWikiMarkup(m[1]!).trim())
      .filter(candidate => looksLikeOpponent(candidate, fighter.clean))
    if (candidates.length > 0) return candidates[candidates.length - 1]!
  }
  // Generic event cards often use ordinary wikitable rows rather than the
  // MMAevent template. Only accept an opponent from the same row and the side
  // after an explicit `vs` separator. The old paragraph fallback scanned all
  // nearby links and consequently promoted venues, promoters, and other bouts
  // to opponents (e.g. Dana White and American Airlines Center).
  const escaped = fighter.clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[ _-]+')
  const fighterLink = new RegExp(`\\[\\[${escaped}(?:\\|[^\\]]+)?\\]\\]`, 'i')
  const tableRows = wikitext.split(/\n\s*\|-\s*/)
  if (tableRows.length > 1) {
    for (const row of tableRows.filter(Boolean)) {
      if (!fighterLink.test(row) && !new RegExp(`\\b${escaped}\\b`, 'i').test(stripWikiMarkup(row))) continue
      const vs = /\|\s*(?:vs\.?|versus)\s*\|/i.exec(row)
      if (!vs) continue
      const left = row.slice(0, vs.index)
      const right = row.slice(vs.index + vs[0].length)
      const side = fighterLink.test(left) || new RegExp(`\\b${escaped}\\b`, 'i').test(stripWikiMarkup(left)) ? right : left
      const candidates = [...side.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)]
        .map(m => stripWikiMarkup(m[1]!).trim())
        .filter(candidate => looksLikeOpponent(candidate, fighter.clean))
      if (candidates.length > 0) return candidates[0]!
    }
  }
  return null
}

// ---------- Detector 1: fighter-page prose ----------
// Look for sentences like:
//   "Evloev is scheduled to challenge Alexander Volkanovski on October 24, 2026 at UFC 333."
//   "Buakaw is scheduled to face Meng Gaofeng on 3 October 2026 at MAX Muay Thai."
// Working in the raw-fighter wikitext of the fighter's own page. Sentences are
// taken from a prose variant of the RAW text (refs/templates gone, [[wikilinks]]
// intact) so sentence indices line up AND opponentFromSentence can read links.
export function scheduledInProse(
  wikitext: string,
  fighter: WikiRosterFighter,
  ref: Date,
): WikiScheduledEntry[] {
  const clean = fighter.clean.toLowerCase()
  const surnameParts = clean.split(/\s+/).filter(part => !/^(jr\.?|sr\.?|ii|iii|iv)$/i.test(part))
  const surname = surnameParts[surnameParts.length - 1] ?? clean
  const prose = stripToProse(wikitext)
  const sentences = prose.split(/(?<=[.!?])\s+/)
  const entries: WikiScheduledEntry[] = []
  const seenDates = new Set<string>()
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i]
    if (!sentence) continue
    const sLow = sentence.toLowerCase()
    // Accept the full name OR the surname — prose usually uses just the last name.
    // A follow-up sentence may use only a pronoun: "Mayweather announced ... .
    // He would fight Pacquiao on September 19." Carry the immediately preceding
    // named sentence into the bounded context so that this is still detected.
    const pronounContinuation = i > 0 &&
      /\b(?:he|she|they)\b/i.test(sentence) &&
      (sentences[i - 1]!.toLowerCase().includes(clean) ||
        (surname && sentences[i - 1]!.toLowerCase().includes(surname)))
    if (!(sLow.includes(clean) || (surname && sLow.includes(surname)) || pronounContinuation)) continue
    // Announcements are often split across nearby sentences: the first names the
    // fighters and says the bout was announced, while the next sentence supplies
    // a postponed or confirmed future date. Keep the lookahead bounded so prose
    // from a later paragraph cannot be joined accidentally.
    // A page may establish the year in a preceding estimate and give the
    // exact yearless date in the next sentence ("scheduled for December 2026.
    // On ... 12 December"). Keep one sentence of bounded lookbehind so the
    // exact date can inherit that year.
    let context = i > 0 &&
      !/\b20\d{2}\b/.test(sentence) &&
      /\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\b/i.test(sentence)
      ? `${sentences[i - 1]} ${sentence}`
      : sentence
    let contextEnd = i
    while (contextEnd < Math.min(i + 2, sentences.length - 1) &&
      (!/\b(scheduled|planned|set|expected|booked|slated|schedule|announced|confirmed|reported|revealed|agreed)\b/i.test(context) ||
        !findDateToken(context) ||
        extractWikiDate(findDateToken(context)!, ref)?.granularity !== 'day')) {
      contextEnd++
      context += ` ${sentences[contextEnd]}`
    }
    if (!/\b(scheduled|planned|set|expected|booked|slated|schedule|announced|confirmed|reported|revealed|agreed)\b/i.test(context)) continue
    // Debut announcements often say "scheduled to make his debut against"
    // without using "fight", "face", or "challenge".
    if (!/\b(face|fight|challenge|against|vs\.?|versus|take on|defend|rematch|return)\b/i.test(context)) continue
    // Do not turn historical speculation into a scheduled booking. Phrases
    // about negotiations, options, or a completed card can contain a date and
    // fight language but do not announce a bout. Keep them only when the same
    // bounded context contains a firm booking signal.
    if (/\bwon their respective fights\b/i.test(context)) continue
    const speculative = /\b(?:potential fight|negotiations? had begun|looking to fight|option for (?:his|her|their) next fight|considering a fight|it was reported that|return eyed for|could meet)\b/i.test(context)
    const firmBooking = /\b(?:scheduled (?:to|for)|set to|would fight|would defend|officially announced|fight official|against .{0,80}\bon\s+\d|face .{0,80}\bon\s+\d)\b/i.test(context)
    if (speculative && !firmBooking) continue

      // A "sentence" that still contains section/table remnants (==headers==, {|
      // wikitable opener, |- row separators, class=") is structural markup, not
      // a scheduled-fight prose sentence — skip it so the email never shows
      // "==Championships== {|" garbage.
      if (/==|\{\||\|-|class="?wikitable|!scope/.test(context)) continue
      // Extract a date from the whole sentence.
      const dateTok = findMostSpecificDateToken(context, ref)
      if (!dateTok) continue
      const cand = extractWikiDate(dateTok, ref)
      if (!cand) continue

      const dateStr = cand.granularity === 'day'
        ? `${cand.year}-${String(cand.month + 1).padStart(2, '0')}-${String(cand.day).padStart(2, '0')}`
        : `${cand.year}-${String(cand.month + 1).padStart(2, '0')}`
      // The bounded context may begin with a completed-fight recap and only
      // reach the scheduling sentence on the next pass. Keep that context for
      // detection, but use the actual announcement sentence for the headline
      // AND the opponent — otherwise an adjacent quote, promoter or past
      // opponent gets booked ("the fight I've wanted", "working with Al Haymon").
      const contextSentences = sentences.slice(Math.max(0, i - (pronounContinuation ? 1 : 0)), contextEnd + 1)
      const normalizedDate = dateTok.replace(/(?:st|nd|rd|th)\b/gi, '').toLowerCase()
        .replace(/\b20\d{2}\b/g, '').trim()
      const dateSentence = contextSentences.find(s =>
        normalizedDate.split(/\s+/).every(part => s.toLowerCase().includes(part)) &&
        /\b(?:scheduled|planned|set|expected|booked|slated|schedule|announced|confirmed|reported|revealed|agreed|fight|rematch|defend)\b/i.test(s),
      )
      const announcementIndex = contextSentences.findIndex(s =>
        /\b(scheduled|planned|set|expected|booked|slated|schedule|announced|confirmed|reported|revealed|agreed|fight|rematch|defend)\b/i.test(s),
      )
      const announcement = dateSentence ?? (announcementIndex >= 0 ? contextSentences[announcementIndex]! : context)
      if (/\b(?:withdrawn|withdrew|cancelled|canceled|unable to compete|did not compete|could not compete|pulled out)\b/i.test(announcement)) continue
      // "On 29 December, Till's new opponent was announced to be Anthony
      // Taylor" carries the date of the announcement, not the fight. The fight
      // itself may be months earlier or later (there it was Jan 18, 2025 and
      // already past), so never turn the leading date into a future booking.
      // Keep the sentence only when it has a second date the normal date-token
      // selection can use as the actual fight date.
      const leadingAnnouncementDate = /^On\s+(?:\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}|[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?)(?:,?\s+20\d{2})?,?\s+/i.exec(announcement)
      if (
        leadingAnnouncementDate &&
        /\b(?:new\s+)?opponent\s+(?:was|were|is|are)\s+(?:announced|confirmed|revealed|named)\b/i.test(announcement)
      ) {
        const afterDate = announcement.slice(leadingAnnouncementDate[0].length)
        const hasSecondDate = /\b(?:\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}|[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?)(?:\s+20\d{2})?\b/i.test(afterDate)
        if (!hasSecondDate) continue
      }
      const headline = stripWikiMarkup(announcement).replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!headline) continue
      const opponent = opponentFromSentence(announcement, fighter.clean)
      if (!opponent && /\b(?:university|college|school|team)\b/i.test(announcement)) continue
      // Do not turn historical recaps or announcement dates into bookings.
      // These patterns commonly contain a future-looking yearless date but no
      // opponent tied to the actual bout (e.g. "announced the fight on ...").
      if (!opponent && /\b(?:made|completed|finished)\b[^.]{0,80}\b(?:defen[cs]e|fight|bout)\b/i.test(announcement)) continue
      if (!opponent && /\b(?:announced|revealed)\s+(?:the|their|his|her)\s+fight\s+on\b/i.test(announcement)) continue
      if (!opponent && /\bfight\s+was\s+(?:subsequently\s+)?rescheduled\s+for\b/i.test(announcement)) continue
      const matchup = opponent ? `${fighter.clean} vs ${opponent}` : undefined

      const entry: WikiScheduledEntry = {
        boxerName: fighter.name,
        sport: fighter.keyword,
        headline,
      url: fighterPageUrl(fighter),
      source: 'Wikipedia (fighter page prose)',
      publishedAt: new Date().toISOString(),
      date: dateStr,
      granularity: cand.granularity,
      matchup,
      opponent: opponent ?? undefined,
      confidence: opponent && cand.granularity === 'day' ? 'high' : opponent ? 'medium' : 'low',
      detectedAt: new Date().toISOString(),
      }
      const score =
        (cand.granularity === 'day' ? 4 : 0) +
        (opponent ? 3 : 0) +
        (/\b(?:face off|face each other|fight on|fight for|challenge)\b/i.test(context) ? 4 : 0) +
        (new RegExp(`\\b${ref.getFullYear()}\\b`).test(context) ? 2 : 0) +
        (/(?:announced|confirmed|officially|set to|scheduled to)/i.test(context) ? 1 : 0) +
        (/(?:confirmed|officially announced|would defend|fight official)/i.test(context) ? 5 : 0) -
        (/(?:looking to|option for|hoped to|planned to fight in spring|reportedly)/i.test(context) ? 5 : 0)
      if (seenDates.has(dateStr)) continue
      seenDates.add(dateStr)
      entries.push(entry)
  }
  return entries
}

// ---------- Detector 2: record-table future row ----------
// Records tables look like (BoxRec / sport-record template):
//   {{Fight record start|...}}
//   |-
//   | 2026-10-03 || || Meng Gaofeng || MAX Muay Thai || Pattaya
//   |-
//   | 2025-03-08 || {{yes2}}Win || X || Kickboxing || ...
// A FUTURE date with a BLANK result cell = scheduled (not yet fought).
function findRecordTables(wikitext: string): { start: string; endIndex: number }[] {
  const out: { start: string; endIndex: number }[] = []
  const endMarkers = ['{{Fight record end', '{{Boxing record end', '{{MMA record end', '{{Kickboxing record end', '{{Muay Thai record end', '{{end'] 
  for (const marker of ['{{Fight record start', '{{Boxing record start', '{{MMA record start', '{{Kickboxing record start', '{{Muay Thai record start']) {
    let from = 0
    let idx: number
    while ((idx = wikitext.indexOf(marker, from)) !== -1) {
      // Find the FIRST matching end marker that appears in the whole page.
      let end = -1
      for (const em of endMarkers) {
        const cand = wikitext.indexOf(em, idx)
        if (cand !== -1 && (end === -1 || cand < end)) end = cand
      }
      if (end === -1) break
      out.push({ start: wikitext.slice(idx, end), endIndex: end })
      from = idx + marker.length
    }
  }
  return out
}

export function scheduledInRecordTable(
  wikitext: string,
  fighter: WikiRosterFighter,
  ref: Date,
  pastDays = 0,
): WikiScheduledEntry[] {
  const matches: WikiScheduledEntry[] = []
  const tables = findRecordTables(wikitext)
  for (const t of tables) {
    // Rows split by |-. Each chunk after the header starts with the date cell,
    // possibly preceded by a style attribute (e.g. "|- style=\"background:#alarm\"").
    const rows = t.start.split(/\n\|-/)
    for (const row of rows) {
      const rowText = stripWikiMarkup(row).trim()
      if (!rowText || /\b(legend|record start)\b/i.test(rowText)) continue

      // Slack first line: "2026-10-03 || ..." or "| 2026-10-03 || ...".
      const dateTok = findDateToken(row, ref, pastDays)
      if (!dateTok) continue
      const dateCand = extractWikiDate(dateTok, ref, pastDays)
      if (!dateCand || dateCand.granularity !== 'day') continue

      // Future rows must still be blank-result bookings. Recent past rows are
      // retained as completed fights so they remain visible for the calendar's
      // seven-day post-fight window.
      if (dateCand.ts > ref && /\b(win|loss|draw|no contest|nc\b|drawn|won|lost)\b/i.test(rowText)) continue

      const cellsArr = row
        .replace(/\{\{[^{}]*?\}\}/g, ' ')
        .split(/\|{1,2}/)
        .map(c => stripWikiMarkup(c).trim())
        .filter(Boolean)
        .filter(c => c.length > 1 && !/^style=/.test(c))
      const dateStr = `${dateCand.year}-${String(dateCand.month + 1).padStart(2, '0')}-${String(dateCand.day).padStart(2, '0')}`
      // Read the opponent by POSITION rather than by looking for something that
      // looks like a name. Record tables are `date | result | opponent || event
      // || venue`, and a future row is blank in the result cell -- that blank is
      // what distinguishes a booking from a fight already had -- so the opponent
      // is always the cell two after the date.
      //
      // Position stays exact when the opponent is unknown, which is the case the
      // old approach got wrong. It took the first wikilink after the date, so for
      // an announced-but-unmatched fight it picked up the event or the venue:
      // "Yoel Romero - scheduled vs Manchester", "Sofian Laidouni - vs Belgium"
      // and "Petchmorakot - vs Bern" all shipped that way. A hand-typed city list
      // cannot fix that class of bug, because the next venue is somewhere new.
      //
      // Columns must be cut the way cellsArr cuts them, but stricter: every pipe
      // that lives INSIDE a template or a wikilink has to be collapsed before the
      // split, or it masquerades as a column boundary and shifts the row.
      //   {{flagicon|SWI}}                  -> shifts every later cell by one
      //   [[Dani Rodriguez (fighter)|Dani Rodriguez]] -> splits the name in half
      // Both are common in record tables, and both produced garbage opponents
      // ("align=left" landed in the opponent slot).
      //
      // Attribute-only cells ("align=left", a leftover "style=...") are then
      // dropped so they cannot be read as an opponent. Blanks are deliberately
      // KEPT -- a blank result cell is precisely the signal that the row is a
      // booking rather than a fight already had.
      const rawCells = row.split(/\|{1,2}/)
      const cells = row
        .replace(/\[\[[^\]]*\|([^\]]*)\]\]/g, '$1')
        .replace(/\[\[([^\]]*)\]\]/g, '$1')
        .replace(/\{\{\s*dts\s*\|\s*(\d{4})\s*\|\s*([A-Za-z]{3,9}|\d{1,2})\s*(?:\|\s*(\d{1,2})\s*)?\}\}/gi, (_all, y: string, monRaw: string, d?: string) => {
          const monNum = /^\d+$/.test(monRaw)
            ? parseInt(monRaw, 10)
            : (monthIndex(monRaw) ?? 0) + 1
          return `${y}-${String(monNum).padStart(2, '0')}-${String(parseInt(d ?? '1', 10)).padStart(2, '0')}`
        })
        .replace(/\{\{[^{}]*?\}\}/g, ' ')
        .split(/\|{1,2}/)
        .map(c => stripWikiMarkup(c).trim())
        .filter(c => !CELL_ATTRIBUTE_RE.test(c))
      const dateCellIdx = cells.findIndex(c => /\b\d{4}-\d{1,2}-\d{1,2}\b/.test(c))
      let opponent: string | null = null
      let positionKnown = false
      if (dateCellIdx !== -1) {
        // Most record tables put the date first: date | result | opponent.
        // MMArecordbox layouts put it late: result | record | opponent | method
        // | event | date | round | time | venue. In the latter case the cell
        // three before the date is the opponent; the result is four before it.
        const candidateIdx = dateCellIdx + 2 < cells.length && /^(win|loss|draw|no contest|nc|drawn|won|lost)$/i.test(cells[dateCellIdx + 1] ?? '')
          ? dateCellIdx + 2
          : Array.from({ length: 5 }, (_, k) => dateCellIdx - 5 + k).some(idx => idx >= 0 && /^(win|loss|draw|no contest|nc|drawn|won|lost)$/i.test(cells[idx] ?? ''))
            ? dateCellIdx - 3
            : -1
        if (candidateIdx >= 0) {
          positionKnown = true
          const cand = cleanName(cells[candidateIdx] ?? '')
          // Trust the position. NON_PERSON_OPPONENT stays as a cheap guard
          // against a table that puts an event or promotion in this slot; the
          // city list is not consulted, because we are no longer guessing.
          if (cand && !NON_PERSON_OPPONENT.test(cand)) opponent = cand
        }
      }
      if (!positionKnown) {
        // A table shape we could not place. Keep the old heuristics rather than
        // trust a position we failed to establish. These read [[wikilinks]], so
        // they need the UNPROCESSED cells -- templates intact.
        const rawDateIdx = rawCells.findIndex(c => /\b\d{4}-\d{1,2}-\d{1,2}\b/.test(c))
        const searchFrom = rawDateIdx !== -1 ? rawCells.slice(rawDateIdx).join('|') : row
        const linked = Array.from(searchFrom.matchAll(/\[\[([^\]|]*)\]\]/g))
          .map(m => cleanName(stripWikiMarkup(m[1]).trim()))
        opponent = linked.find(c => looksLikeOpponent(c, fighter.clean)) ?? null
        if (!opponent) {
          opponent =
            cellsArr
              .filter(c => c !== dateStr)
              .filter(c => !/^(win|loss|draw|no contest|nc|drawn|won|lost)$/i.test(c))
              .find(c => looksLikeOpponent(c, fighter.clean))
            ?? null
        }
      }
      if (opponent && opponent.toLowerCase() === fighter.clean.toLowerCase()) opponent = null
      matches.push({
        boxerName: fighter.name,
        sport: fighter.keyword,
        headline: `${fighter.name} — scheduled vs ${opponent ?? 'TBD'}`,
        url: fighterPageUrl(fighter),
        source: 'Wikipedia (record table)',
        publishedAt: new Date().toISOString(),
        date: dateStr,
        granularity: 'day',
        matchup: opponent ? `${fighter.clean} vs ${opponent}` : undefined,
        opponent: opponent ?? undefined,
        confidence: opponent ? 'high' : 'medium',
        detectedAt: new Date().toISOString(),
      })
    }
  }
  return matches
}

// ---------- Detector 3: promotion-event scan (MMA/fight-pages with promotions; MMA gated) ----------
// The fighter's page names the promotion(s) they fight under (e.g. "UFC 333",
// "UFC Fight Night 293", "Bellator 302"). We detect those promotion tokens from
// the fighter's own wikitext (prose "at UFC 333" + article categories +
// infobox organization), then fetch the promotion's current/upcoming season
// page (e.g. "2026 in UFC", "List of UFC events") and pull future event rows +
// the fighter's name-link on each upcoming event page.
async function promotionOf(wikitext: string): Promise<string[]> {
  const out = new Set<string>()
  // Prose + category detection of promotion names.
  const re = /(?:UFC|Bellator|ONE Championship|PFL|RIZIN|ACA|Absolute Championship Akhmat|Absolute Championship Berkut|K-1|GLORY|BKFC|Bare Knuckle Fighting Championship|MAX Muay Thai|Real American Freestyle|Sumo)\b/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(wikitext)) !== null) {
    if (/(?:Win|Won|Loss|Lose|Defeated|Beat|Knockout|results)\b/i.test(wikitext.slice(Math.max(0, m.index - 120), m.index))) continue
    out.add(m[0])
  }
  return Array.from(out)
}

const PROMO_LIST_PAGES: Record<string, string> = {
  'Ultimate Fighting Championship': 'List of UFC events',
  'UFC': 'List of UFC events',
  'Bellator': 'List of Bellator MMA events',
  'ONE Championship': 'List of ONE Championship events',
  'PFL': 'List of PFL events',
  'RIZIN': 'List of RIZIN events',
  'ACA': 'List of Absolute Championship Akhmat events',
  'Absolute Championship Akhmat': 'List of Absolute Championship Akhmat events',
  'Absolute Championship Berkut': 'List of Absolute Championship Akhmat events',
  'GLORY': 'List of GLORY events',
  'K-1': 'List of K-1 events',
  'BKFC': 'List of BKFC events',
  'Real American Freestyle': 'List of RAF events',
}

// Event *series* and *venue* pages, not single events.
//
// "UFC Apex" is a franchise page that lists every Apex card ever held, so its
// wikitext names dozens of fighters across many years. The "is this fighter named
// near fight wording on the event page?" check below therefore passes for all of
// them, and each one gets booked on whatever single date the list row carried.
//
// "Sydney SuperDome" is a venue, reached from a table's venue column, and fails
// the same way: the page names past UFC 110 / UFC 193 fighters and contains no
// 2027 event at all, yet four of them were booked on 2027-02-07.
//
// A page that is not one specific event can never prove that one fighter has one
// upcoming bout, so it is rejected before we spend a fetch on it.
const SKIP_EVENT_TITLES = new Set(['ufc apex', 'sydney superdome'])

/** Series/venue pages to reject, compared on a normalised form of the title. */
function isSkippedEventPage(title: string): boolean {
  const raw = stripWikiMarkup(title).replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
  const normalized = raw.toLowerCase()
  if (SKIP_EVENT_TITLES.has(normalized)) return true
  // Year/season overview pages (e.g. "2027 in UFC") list many events/fighters
  // and are not a single bout source. Allow anchored sections (e.g.
  // "2026 in K-1#...Final") which point at a specific card within the page.
  if (/^\d{4} in\b/.test(normalized) && !raw.includes('#')) return true
  return false
}

/**
 * The same test applied to a stored row's source URL.
 *
 * The merge in update-news.ts is additive -- it carries every previously stored
 * row forward and only ever adds to it -- so a page that is rejected today does
 * not remove the rows it produced yesterday. Those rows would otherwise sit on
 * the calendar indefinitely. Checking the URL here lets the next run retire them.
 */
export function isSkippedEventUrl(url: string | undefined): boolean {
  if (!url) return false
  const m = /wikipedia\.org\/wiki\/([^?#]+)/i.exec(url)
  if (!m) return false
  return isSkippedEventPage(decodeURIComponent(m[1]))
}

/**
 * For anchored event titles (e.g. "2026 in Absolute Championship Akhmat#ACA 211: ..."),
 * fetching the title returns the whole year page. Scope down to that event's
 * section so opponent/date extraction cannot latch onto another card on the
 * same page (e.g. a fighter's earlier bout in an earlier section).
 */
function scopedToAnchorSection(wikitext: string, titleWithAnchor: string): string {
  const anchor = (() => {
    try { return decodeURIComponent(titleWithAnchor.split('#')[1] ?? '') } catch { return titleWithAnchor.split('#')[1] ?? '' }
  })().replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
  if (!anchor) return wikitext
  const anchorPattern = anchor.split(' ').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ _]+')
  const heading = new RegExp(`(^|\\n)(={2,})\\s*${anchorPattern}\\s*\\2[^=\\n]*\\n`).exec(wikitext)
  if (!heading || heading.index === undefined) return wikitext
  const start = heading.index + heading[1]!.length
  const level = heading[2]!.length
  const afterHeading = start + heading[0].length
  let end = wikitext.length
  for (const h of wikitext.slice(afterHeading).matchAll(/\n(={2,6})[^\n=]+?\1[^\n]*\n/g)) {
    if (h[1]!.length <= level && h.index !== undefined) {
      end = afterHeading + h.index + 1
      break
    }
  }
  return wikitext.slice(start, end)
}

function promoListsFor(tokens: string[], locales: Record<string, string>, mmaOnly: boolean): string[] {
  const out: string[] = []
  const lowerMap = mmaOnly ? Object.fromEntries(Object.entries(PROMO_LIST_PAGES).map(([k, v]) => [k.toLowerCase(), v])) : {}
  for (const t of tokens) {
    const title = lowerMap[t.toLowerCase()]
    if (title) out.push(title)
    if (/^sumo$/i.test(t)) {
      const year = new Date().getFullYear()
      out.push(`${year} in sumo`, `${year + 1} in sumo`)
    }
    if (/^(?:aca|absolute championship akhmat|absolute championship berkut)$/i.test(t)) {
      const year = new Date().getFullYear()
      out.push(`${year} in Absolute Championship Akhmat`, `${year + 1} in Absolute Championship Akhmat`)
    }
  }
  return Array.from(new Set(out))
}

export interface PromotionScanResult {
  entries: WikiScheduledEntry[]
  promotionsSeen: string[]
}

export async function scheduledInPromotionEvents(
  wikitext: string,
  fighter: WikiRosterFighter,
  ref: Date,
  { mmaOnly }: { mmaOnly: boolean },
): Promise<PromotionScanResult> {
  const res: PromotionScanResult = { entries: [], promotionsSeen: [] }
  if (!mmaOnly) return res

  // Keep the fallback promotion searches active even when the fighter's page
  // does not mention the promotion by name. This is necessary for standalone
  // event cards such as RAF 16, whose fighters may only be linked from the
  // event page itself.
  const tokens = Array.from(new Set([...(await promotionOf(wikitext)), 'Real American Freestyle']))
  res.promotionsSeen = tokens
  const listTitles = promoListsFor(tokens, {}, true)
  for (const listTitle of listTitles) {
    const listWiki = await fetchPageWikitext(listTitle)
    // Some promotions have no event index page (for example, RAF's list page
    // is a red link). Search for concrete event pages as a fallback.
    const searchBase = listTitle.replace(/^List of /i, '')
    const searchTerms = /real american freestyle/i.test(searchBase)
      ? [`RAF ${ref.getFullYear()}`, `RAF ${ref.getFullYear() + 1}`, 'RAF']
      : [`${searchBase} ${ref.getFullYear()}`, `${searchBase} ${ref.getFullYear() + 1}`, searchBase]
    const searchedEvents = listWiki ? [] : (await Promise.all(searchTerms.map(q => searchWikipediaTitles(q))))
      .flat().filter((t, i, all) => all.indexOf(t) === i)
      .filter(t => /\b(?:RAF|UFC|Bellator|ONE|PFL|RIZIN|ACA|GLORY|K-1|BKFC)\b/i.test(t))
    if (!listWiki && searchedEvents.length === 0) continue
    const clean = fighter.clean.toLowerCase()
    const candidateRows = listWiki
      ? listWiki.split(/\n\|-/).map(row => ({ row, eventTitle: '' }))
      : searchedEvents.map(eventTitle => ({ row: '', eventTitle }))
    for (const candidate of candidateRows) {
      const row = candidate.row
      // Event row = a [[event-pipe|event display]] link + a date. Date appears as
      //   | {{dts|2026|Oct|24}} |  (after the event link)   OR
      //   | 2026-10-24 || [[Event Name]]  (before the event link)
      const link = /\[{2}([^\]|]+)(?:\|([^\]|]*?))?\]{2}/.exec(row)
      let eventTitleRaw = candidate.eventTitle || (link ? stripWikiMarkup(link[1]).trim() : '')
      if (!eventTitleRaw) continue
      // Same-page anchors (e.g. [[#ACA 211: ...]]) need the list page as base.
      if (eventTitleRaw.startsWith('#')) eventTitleRaw = `${listTitle}${eventTitleRaw}`
      const display = candidate.eventTitle || ((link?.[2] ? stripWikiMarkup(link[2]).trim() : eventTitleRaw) || eventTitleRaw)
      // Reject series pages before spending a fetch on them.
      if (isSkippedEventPage(eventTitleRaw)) continue
      const dts = /\{\{\s*dts\s*\|\s*(\d{4})\s*\|\s*([A-Za-z]{3,9})\s*\|\s*(\d{1,2})\s*\}\}/i.exec(row)
      const dateCand = dts
        ? (() => {
            const mi = monthIndex(dts[2]!)
            const y = parseInt(dts[1]!, 10)
            const d = parseInt(dts[3]!, 10)
            if (mi === null || y < 2000 || d < 1 || d > 31) return null
            const ts = new Date(y, mi, d)
            if (ts <= ref) return null
            return { ts, granularity: 'day', year: y, month: mi, day: d }
          })()
        : findDateToken(row) && extractWikiDate(findDateToken(row)!, ref)
      if (listWiki && (!dateCand || dateCand.granularity !== 'day')) continue
      // The last row of a table glues the following page sections onto its
      // chunk (split on "|-"), so past-fight words ("winner", results, ...)
      // from later content must not disqualify this row. Judge only the row's
      // own cells: up to the table close or the next section heading.
      const rowOnly = row.split(/\n\|}/)[0]!.split(/\n==/)[0]!
      if (/\b(?:win|wins|won|lost|defeated|knockout|finished)\b/i.test(rowOnly)) continue
      // Always verify the linked event page. A venue/event-list row can contain a
      // fighter name without proving that the fighter has a scheduled bout.
      const fetchedEventWiki = await fetchPageWikitext(eventTitleRaw)
      if (!fetchedEventWiki) continue
      const eventWiki = eventTitleRaw.includes('#') ? scopedToAnchorSection(fetchedEventWiki, eventTitleRaw) : fetchedEventWiki
      const effectiveDate = listWiki ? dateCand : eventDateFromWikitext(eventWiki, ref)
      if (!effectiveDate || effectiveDate.granularity !== 'day') continue
      const eventText = stripTags(eventWiki).toLowerCase()
      const fighterAt = eventText.indexOf(clean)
      if (fighterAt < 0) continue
      const nearby = eventText.slice(Math.max(0, fighterAt - 300), fighterAt + clean.length + 300)
      if (!/\b(?:vs\.?|versus|opponent|bout|fight|challenger|champion)\b/i.test(nearby)) continue
      const eventOpponent = eventPageOpponent(eventWiki, fighter)
      const announced = scheduledInProse(eventWiki, fighter, ref)[0]
      if (announced) {
        const linkedOpponent = eventOpponent ?? opponentLinkedAfterFighter(eventWiki, fighter)
        if (linkedOpponent) {
          // Event-page infobox/list date is authoritative; don't let a noisy month-only
          // prose match (e.g. a category/footer date) downgrade a precise event date.
          if (effectiveDate.granularity === 'day' && announced.granularity !== 'day') {
            announced.date = `${effectiveDate.year}-${String(effectiveDate.month + 1).padStart(2, '0')}-${String(effectiveDate.day).padStart(2, '0')}`
            announced.granularity = 'day'
          }
          announced.opponent = linkedOpponent
          announced.matchup = `${fighter.name} vs ${linkedOpponent}`
          announced.headline = `${fighter.name} vs ${linkedOpponent} on ${display} (${announced.date})`
          announced.confidence = announced.granularity === 'day' ? 'high' : 'medium'
        }
        if (announced.matchup) {
          announced.url = `https://en.wikipedia.org/wiki/${encodeURIComponent(eventTitleRaw.replace(/ /g, '_'))}`
          announced.source = `Wikipedia (event page: ${eventTitleRaw})`
          res.entries.push(announced)
          break
        }
        // Date-only prose on an event page: prefer structured event opponent over
        // the loose card-row fallback below (which can pick page-level links).
        if (!linkedOpponent) continue
      }
      // Only scan actual wikitable rows. MMAevent-template pages have no "|-"
      // separators, so splitting would return the whole page and pick unrelated links.
      const tableRows = eventWiki.split(/\n\|-/)
      const cardRow = tableRows.length > 1
        ? tableRows.find(r => r.toLowerCase().includes(clean) && /\bvs\.?\b|\|\s*versus\s*\|/i.test(r)) ?? ''
        : ''
      const linkRe = /\[{2}([^\]|]+)(?:\|[^\]]+)?\]{2}/g
      const opponents: string[] = []
      let om: RegExpExecArray | null
      while ((om = linkRe.exec(cardRow)) !== null) {
        const candidateOpponent = stripWikiMarkup(om[1]!).trim()
        if (candidateOpponent.split(/\s+/).length >= 2 && looksLikeOpponent(candidateOpponent, fighter.clean) && !opponents.includes(candidateOpponent)) opponents.push(candidateOpponent)
      }
      const opponent = opponents[0] ?? eventOpponent ?? undefined
      if (!opponent) continue
      const dateStr = `${effectiveDate.year}-${String(effectiveDate.month + 1).padStart(2, '0')}-${String(effectiveDate.day).padStart(2, '0')}`
      res.entries.push({
        boxerName: fighter.name,
        sport: fighter.keyword,
        headline: `${fighter.name} vs ${opponent} on ${display} (${dateStr})`,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(eventTitleRaw.replace(/ /g, '_'))}`,
        source: `Wikipedia (event page: ${eventTitleRaw})`,
        publishedAt: new Date().toISOString(),
        date: dateStr,
        granularity: 'day',
        matchup: `${fighter.name} vs ${opponent}`,
        opponent,
        confidence: 'high',
        detectedAt: new Date().toISOString(),
      })
      break
    }
  }
  return res
}

/**
 * Event cards are authoritative for the date as well as the opponent. Fighter
 * pages often keep a stale "was scheduled to face X on [old date]" sentence
 * after the bout moves; if an event page names the same opponent, drop the
 * prose row so the old date cannot reappear on the calendar.
 */
function dropStaleProseRows(entries: WikiScheduledEntry[]): WikiScheduledEntry[] {
  const eventOpponents = new Set(
    entries
      .filter(e => e.source.startsWith('Wikipedia (event page:'))
      .map(e => normalizeForCompare(e.opponent ?? ''))
      .filter(Boolean),
  )
  if (!eventOpponents.size) return entries
  return entries.filter(e => {
    if (e.source !== 'Wikipedia (fighter page prose)') return true
    const opponent = normalizeForCompare(e.opponent ?? '')
    return !opponent || !eventOpponents.has(opponent)
  })
}

// ---------- orchestrator: one fetch of the fighter's own page, run all three ----------
/**
 * Fetches the fighter's Wikipedia page ONCE and runs every detector that keys off
 * the fighter's own page wikitext: prose ("scheduled to challenge..."), record-table
 * future rows, and (MMA promotions only) the promotion-events scan.
 *
 * update-news.ts calls this exactly once per fighter, AFTER its Google-News rows for
 * that fighter are already in the entries array, so the existing first-wins fightKey
 * dedupe keeps news on top ("News wins", user-confirmed).
 */
export async function scanFighterFromWikipedia(
  fighter: WikiRosterFighter,
  ref: Date,
  { mmaOnly, pastDays = 0 }: { mmaOnly: boolean; pastDays?: number },
): Promise<WikiScheduledEntry[]> {
  const title = wikiTitleFromUrl(fighter.wikipediaUrl ?? '')
    ?? (fighter.name || fighter.clean).replace(/ /g, '_')
  const wikitext = await fetchPageWikitext(title)
  if (!wikitext) return []

  const out: WikiScheduledEntry[] = []

  out.push(...scheduledInProse(wikitext, fighter, ref))

  out.push(...scheduledInRecordTable(wikitext, fighter, ref, pastDays))

  if (mmaOnly) {
    const promo = await scheduledInPromotionEvents(wikitext, fighter, ref, { mmaOnly: true })
    out.push(...promo.entries)
  }

  // Event cards are the authoritative source for the opponent. Revalidate
  // those rows once more before the date merge so an earlier fighter-page
  // prose result cannot win with a stale/other-card opponent.
  for (const entry of out.filter(e => e.source.startsWith('Wikipedia (event page:'))) {
    // entry.url is percent-encoded; decode it so the page cache sees the same
    // title the promotion scan used.
    const eventTitle = wikiTitleFromUrl(entry.url)
    if (!eventTitle) continue
    const fetchedEventWiki = await fetchPageWikitext(eventTitle)
    const eventWiki = fetchedEventWiki && eventTitle.includes('#') ? scopedToAnchorSection(fetchedEventWiki, eventTitle) : fetchedEventWiki
    const opponent = eventWiki ? eventPageOpponent(eventWiki, fighter) : null
    if (opponent) {
      entry.opponent = opponent
      entry.matchup = `${fighter.name} vs ${opponent}`
      entry.headline = `${fighter.name} vs ${opponent} on ${eventTitle} (${entry.date})`
    }
  }

  // A fighter page can keep a stale "was scheduled to face X on [old date]"
  // sentence after the bout moves. For MMA, let the event card's date win over
  // that prose row so the old date cannot reappear on the calendar. Scoped to
  // MMA so the shared boxing detector keeps its existing behaviour.
  const rowsForDateMerge = mmaOnly ? dropStaleProseRows(out) : out

  // Dedupe wiki rows within a single fighter by date (prose/record win over the
  // promo event-list row for the same date). Keeps the email clean when the same
  // booking is detected both in the fighter prose and on the promotion event page.
  const seenDates = new Map<string, WikiScheduledEntry>()
  for (const e of rowsForDateMerge) {
    const existing = seenDates.get(e.date)
    if (!existing || e.source.startsWith('Wikipedia (event page:')) seenDates.set(e.date, e)
  }
  return Array.from(seenDates.values())
}
