import { readRankings } from '../lib/storage'
import { scanFighterFromWikipedia, isSkippedEventUrl, getWikiPageCacheStats } from './wiki-detectors'
import * as fs from 'fs/promises'
import * as path from 'path'
import { load as loadHtml } from 'cheerio'

const DATA_DIR = path.join(process.cwd(), 'public', 'data')
const OUTFILE = path.join(DATA_DIR, 'upcoming-fights.json')

const SENIOR_AGE = 53
// No horizon: scan every future scheduled fight, no matter how far out.

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = parseInt(raw, 10)
  return isNaN(n) || n <= 0 ? fallback : n
}

// How far back a news article may have been published and still count as a
// booking, and how many of each feed's items to read. The feed returns up to 100
// items in relevance order rather than date order, so a one-off backfill wants
// both of these raised to sweep up older announcements for fights still ahead.
// Nightly runs leave them alone: the only thing new in the last day is new.
const NEWS_WINDOW_DAYS = envInt('NEWS_WINDOW_DAYS', 30)
// Temporarily restrict active scanning to Wikipedia while retaining the
// external-source implementations for a future re-enable.
const WIKIPEDIA_ONLY = true
const MAX_ITEMS_PER_FIGHTER = envInt('MAX_ITEMS_PER_FIGHTER', 25)
const NEWS_WINDOW_MS = NEWS_WINDOW_DAYS * 24 * 60 * 60 * 1000
// How far back a fight stays on the calendar once it has happened. A card is not
// worth showing for long, but dropping it the moment it starts means a fight that
// ran late last night vanishes before anyone could see it.
const PAST_DAYS_KEPT = 7
const CONCURRENCY = 4
const FETCH_ATTEMPTS = 3
const ARTICLE_BODY_TIMEOUT_MS = 8000
// Supplementary feed. Kept short and failure-tolerant: it must never be the reason
// a scan is slower than it needs to be.
const BING_FEED_TIMEOUT_MS = 6000
const WIKI_PAST_DAYS = envInt('WIKI_PAST_DAYS', 7)

const SPORT_KEYWORDS: Record<string, string> = {
  kickboxing: 'kickboxing',
  muayThai: 'muay thai',
  karate: 'karate',
  freestyleWrestling: 'freestyle wrestling',
  folkstyleWrestling: 'folkstyle wrestling',
  ncaaWrestling: 'wrestling',
  brazilianJiuJitsu: 'brazilian jiu jitsu',
  sumo: 'sumo',
  mongolianWrestling: 'mongolian wrestling',
  lethwei: 'lethwei',
  kunKhmer: 'kun khmer',
  sambo: 'sambo',
  grecoRomanWrestling: 'greco roman wrestling',
  sanshou: 'sanshou',
  submissionWrestling: 'submission wrestling',
  bareKnuckle: 'bare knuckle',
}

interface ScheduledEntry {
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

interface UpcomingFightsData {
  lastUpdated: string
  fights: ScheduledEntry[]
}

const MONTHS: [string, number][] = [
  ['jan', 0], ['feb', 1], ['mar', 2], ['apr', 3], ['may', 4], ['jun', 5],
  ['jul', 6], ['aug', 7], ['sep', 8], ['oct', 9], ['nov', 10], ['dec', 11],
]
const MONTH_FULL = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const MONTH_ABBR_RE = MONTHS.map(([a]) => a).join('|')
const MONTH_FULL_RE = MONTH_FULL.join('|')
// Full names before abbreviations, and a boundary is required after the month.
// Without the boundary "mar" matches the start of "march", the optional year
// group then fails against the leftover "ch 2026", and a stated year silently
// drops out and gets inferred as next year instead.
const MONTH_ANY_RE = `(?:${MONTH_FULL_RE}|${MONTH_ABBR_RE})\\b`

// Day capture must not run into a 4-digit year ("September 2026" is a month,
// not September 20 — "20" followed by "26" would otherwise parse as a day).
//
// It must also skip the leading number of a range. In "September 1-5, 2026" the
// "1" clears the (?!\d) guard because the next character is "-", the year group
// cannot match "-5, 2026", and the day is then booked on 1 September of the
// following year. A span of days is not one fight on its first day, so the
// headline falls through to the month matcher instead, which is the honest
// reading of a "schedule for September 1-5" roundup.
//
// The "to" form is only rejected when a month name follows, because headlines
// legitimately continue with "to" ("... on October 3 to headline the card").
const DAY_CAP = `(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?!\\s*(?:[-–—]\\s*\\d|\\bto\\b\\s*${MONTH_ANY_RE}))`
// The other end of a "to" range: in "November 7 to November 9" the closing date
// is as arbitrary as the opening one, so it is dropped too and the headline
// falls back to month granularity.
const NOT_RANGE_END = '(?<!\\bto\\s)'

const FIGHT_WORD_RE = /(?:vs\.?|v\.|fight(?:s|ing)?|bout|return|defend(?:s|ing|er)?|showdown|rematch|title|match(?:up)?|scheduled|announced|unification|preview|faces?|titles?|card|battle|official)/i

const RESULT_WORD_RE = /(?:results?|recap|wins?\b|beats?\b|defeats?\b|loses?\b|knockout|knocked|ko\b|tko\b|scorecard|highlights?|reactions?|breaks?\s+down|upset|finish(?:es|ed)?|dominates?|cruises?|stops?\b|drops?\b|rankings?\b)/i

// A booking claims a fight happens on a date, so the publisher's own headline
// has to say when. Google News descriptions are an <a href> wrapper that
// repeats the headline and carries no date of its own, which means a date
// present nowhere in the title was supplied by a Bing snippet or a scraped
// body -- text the filters deliberately never see. That is precisely how
// opinion pieces became bookings: "UFC Champion Carlos Ulberg Provides Updated
// Return Fight Timeline" and "Terence Crawford wants to see Gervonta Davis face
// one man on his return" state no date, were handed one by a snippet, and
// landed on the calendar months out. Snippets may still refine a date the
// publisher did state ("at UFC Qatar in November" refined to Nov. 21); they may
// never invent one.
//
// Deliberately lexical, and deliberately applied to the title rather than to
// title+description, so the ingest gate and the merge-time purge in
// `isUnsupportedNewsRow` test the exact same string. If they disagreed, a row
// admitted at ingest could be silently dropped minutes later by the purge.
const OWN_DATE_RE = new RegExp(
  [
    // "Nov 7", "Nov. 7, 2026", "October 17th"
    `(?:${MONTH_FULL_RE}|${MONTH_ABBR_RE})\\.?\\s+${DAY_CAP}`,
    // "7 November 2026"
    `\\b${DAY_CAP}\\s+${MONTH_FULL_RE}\\.?(?:\\s*,\\s*20\\d{2})?`,
    // "in November", "for December", "on Nov. 14"
    `\\b(?:in|during|this|for|around|by|on|through)\\s+${MONTH_ANY_RE}`,
    // "2026-10-17"
    `\\b20\\d{2}-\\d{1,2}-\\d{1,2}`,
  ].join('|'),
  'i'
)

// The other half of the same failure: a headline can carry a real date and
// still not be about a fight. A hall of fame induction in October, a challenge
// ("Brendan Allen calls out Dricus Du Plessis for October fight"), an offer, a
// fight that was turned down, a retirement musing -- each states a date, so
// OWN_DATE_RE admits it, and each was then booked on that date alone. Requiring
// a named opponent or an explicit booking stops a date from standing in for a
// fight that was never announced.
//
// Every term has to mean "a fight is on", never merely "this sounds official",
// for the reason given on NOT_A_BOOKING_RE. "faces" and "in frame for" are
// deliberately absent -- both appear in speculation more often than in bookings
// -- and matchups phrased with "faces" are recovered by extractMatchup instead.
const BOOKING_RE = new RegExp(
  [
    '\\bbooks?\\b',
    '\\bbooked\\b',
    '\\bset for\\b',
    '\\bset to\\b',
    // "Canelo vs. Mbilli fight is set with the ... title on the line". Narrow on
    // purpose: this is the passive of "set the fight", not "set to", which
    // COMMENTARY_RE's note already covers as a confirmed booking.
    '\\bis set\\b',
    '\\bscheduled\\b',
    '\\bannounced\\b',
    '\\bconfirmed\\b',
    '\\bfinali[sz]ed\\b',
    '\\bheadlines?\\b',
    '\\btakes? on\\b',
    '\\bdefends?\\b',
    '\\bdraws?\\b',
    '\\bsign(?:ed|s)?\\b',
  ].join('|'),
  'i'
)

// Headlines that are not a fight booking. Every pattern here has to mean "this
// is not an announced fight", never merely "this article is low quality" — the
// cost of a wrong pattern is a real fight silently missing from the calendar.
//
// Betting and prediction wording (odds, picks, markets) is deliberately NOT in
// this list. Those articles routinely name a real card on a real date, and they
// are sometimes the only outlet covering it; filtering them cost real bookings
// such as Rodolfo Vieira vs Robert Brychek on 27 September 2026.
//
// "set to" is deliberately not treated as hedging either: "Cain Velasquez and
// Frank Mir set to battle" is a confirmed booking, not speculation.
const NOT_A_BOOKING_RE = new RegExp(
  [
    // Speculation rather than a confirmed matchup.
    '\\b(?:could|might|targeted|targeting|reportedly|rumou?red|eyeing|being lined up|linked with)\\b',
    // Negotiations, not a signed or announced fight.
    '\\b(?:in|advanced) talks\\b',
    // Sport entertainment with no fight in it.
    'movie|picture|film|EP.d|co-starring|celebrity|documentary|trailer',
    // A recap of a fight that already happened, not an upcoming one.
    '\\b(?:records|stellar performance|replay)\\b',
    // Medical events dated as if they were fights. Kept to terms that cannot
    // plausibly headline a booking: "injury", "medical", "concussion" and
    // "rehab" all appear in real announcements ("... after Fighter Z injury
    // forces a change"), so including them vetoes genuine fights.
    '\\b(?:surgery|weigh-in)\\b',
    // A story whose SUBJECT is that nothing is set yet. These are the mirror
    // image of a booking and are never bookable, however firmly they name a
    // month: "There is still no confirmed date or venue" is an explicit denial
    // that contains "December", and that month used to become the fight date.
    // Anchored on the negation so they cannot match a real announcement, which
    // states a date rather than disavowing one.
    '\\bno confirmed (?:date|venue|opponent|bout|fight)',
    '\\b(?:still|remain|remains)\\s+no\\b',
    '\\bno (?:date|venue|opponent) (?:has been |have been )?(?:confirmed|set|announced|agreed)',
    // Spelled out rather than contracted: an apostrophe inside a single-quoted
    // regex literal terminates the string, so "n't" cannot appear here.
    '\\bdate[s]? (?:has|have|is|are) not (?:yet )?been (?:confirmed|set|announced|agreed|finali[sz]ed)\\b',
    '\\bnot been (?:confirmed|set|announced|agreed|finali[sz]ed)\\b',
    '\\bwithout a confirmed\\b',
  ].join('|'),
  'i'
)

// Commentary and opinion: a fighter or pundit reacting to, explaining, or ruling
// on something, rather than an announced fight. These only became bookable once a
// publisher snippet supplied a date to an article that never announced a bout --
// "David Haye gives his verdict on whether Usyk belongs among boxing's all-time
// greats" carries no date in its Google title+description, so it was only ever
// datable from the snippet, and it was then booked seven months out. The same
// mechanism is what recovers a real date for a genuine report, so the gap is a
// missing filter rather than a bad one.
//
// Same rule as above: every pattern must mean "this is not an announced fight",
// never merely "this is low quality". Deliberately excluded, because each can
// legitimately headline a real booking:
//   - prediction and betting wording, for the reason given on NOT_A_BOOKING_RE
//   - "calls out" and "names" (a challenge, or an announced opponent)
//   - "says" / "thinks" (a fighter stating his own intentions)
//   - "faces" / "set to" / "clears up" (a confirmed or clarified matchup)
const COMMENTARY_RE = new RegExp(
  [
    // A verdict, whether an opinion piece or a result. Never a booking.
    '\\bverdicts?\\b',
    '\\bsums? up\\b',
    '\\bopinion\\s*:',
    // Camp and training news. Names a fighter and a date, announces no opponent.
    '\\bchanges? camp\\b',
    '\\bback in (?:the )?(?:gym|training)\\b',
    // The matchup itself is still unsettled.
    '\\bto be decided\\b',
    '\\bweighing (?:his |her |their )?options\\b',
    '\\bconsidering (?:his |her |their )?options\\b',
    '\\bexplains? why\\b',
    // Assorted opinion framing.
    '\\bplaudits?\\b',
    '\\bwelcomes? \\S+ trilogy\\b',
    '\\b(?:takes? aim at|aims? at)\\b',
    '\\bstrong words\\b',
    '\\b(?:goes|going|went) off on\\b',
    '\\brebuts?\\b',
    '\\bmakes? a (?:stunning )?revelation\\b',
    '\\bprime test\\b',
    '\\ball-time greats?\\b',
    '\\bbiggest threats?\\b',
    // A governing-body ruling, and a bout talked apart rather than made.
    '\\bfaces? (?:a )?ban\\b',
    '\\btalk\\s+\\w+\\s+out of\\b',
    // Punditry: "Roy Jones Jr names the fighter 'much more dangerous' ...". Kept
    // this narrow on purpose -- "names Y as next opponent" is a real booking.
    '\\bnames? the fighter\\b',
  ].join('|'),
  'i'
)

// Final tokens that are not surnames. In sumo the closing "I" / "II" is a
// generation marker and "Jr." is a generational suffix, so several ranked
// fighters end in the same token. Matching on one of these would tie a headline
// to whoever else happens to share it.
const SURNAME_ORDINAL_RE = /^(?:i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii|jr\.?|sr\.?)$/i

// Surnames that are ordinary words or common given names, and so cannot identify
// a fighter on their own: "Ryan Garcia previews fight" is not about Tommy Ryan.
// This is a stop-list, not a length rule. A previous version blocked the surname
// path for any surname under 8 characters, which kept Dmitry Bivol ("Bivol", 5)
// out of a headline that misspelled only his first name -- while every surname it
// was actually written to catch here was already caught by the roster test in
// buildDistinctiveSurnames. Extend this list when a new fighter's surname turns
// out to be a common word.
//
// Anchored deliberately: the entries are whole surnames, and a bare alternation
// would reject every surname that merely *contains* one of them -- "Benavidez"
// contains "ben", "Sandoval" contains "sand", "Winters" contains "winter".
const COMMON_SURNAME_RE = new RegExp(
  '^(?:' +
    [
      // Given names that are also surnames.
      'alex|anderson|bailey|baker|bell|ben|bennett|boyd|brooks|brown|campbell|chavez|clark|cole|coleman|collins|cook|cox|dan|david|dean|dixon|dunn|edwards|evans|ferguson|fisher|ford|fox|gardner|garza|green|griffin|hall|harris|harry|henderson|henry|hicks|hill|holmes|howard|hunter|hughes|jack|james|jenkins|jim|joe|john|johnson|jones|jordan|kennedy|kim|king|knight|lee|lewis|long|mark|marsh|martin|mason|matthew|mcdonald|miller|mitchell|moore|morris|nash|nelson|nguyen|nichols|owen|page|palmer|parker|patel|patterson|payne|perry|peterson|phillips|porter|price|reed|reyes|reynolds|rice|richardson|roberts|robertson|robinson|rodriguez|rogers|ross|rowan|ryan|scott|shah|shaw|simmons|simpson|smith|stewart|stone|sullivan|taylor|thomas|thompson|todd|turner|walker|wallace|ward|warren|washington|watson|webb|webster|west|white|williams|willis|wilson|wood|wright|young',
      // Ordinary words and names that turn up in fight headlines.
      'ace|angel|black|blue|bold|boss|camp|champ|champion|city|classic|coach|college|crown|dawn|day|diamond|dog|dream|duke|eagle|east|earth|edge|elder|end|engine|even|ever|falls|father|field|final|first|flash|flower|forest|fortune|game|garden|gate|gem|gold|golden|good|grace|grand|ground|hand|happy|hard|head|heart|heaven|hero|high|home|hope|horse|hot|house|iron|joy|lady|lake|land|late|lead|light|lion|love|luck|main|master|midnight|mile|money|moon|morning|mother|mountain|night|north|ocean|palace|peace|peak|perfect|phone|place|plain|plane|point|power|press|prince|rain|red|rich|right|ring|river|road|robin|rock|rose|round|royal|saint|sand|school|sea|season|second|silver|sky|snow|song|sound|south|space|spirit|spring|stage|star|state|storm|strike|sugar|summer|sun|super|sword|tiger|time|title|today|tonight|train|treasure|truth|valley|victory|voice|water|wave|wheat|wild|will|wind|window|winter|wise|witch|wolf|wonder|world|year|yellow',
    ].join('|') +
    ')$',
  'i'
)

const NAME_STOP_WORDS = new Set([
  'live', 'stream', 'fight', 'fights', 'official', 'preview', 'watch', 'title',
  'world', 'scheduled', 'announced', 'set', 'boxing', 'results', 'analysis',
  'returns', 'next', 'defends', 'defend', 'showdown', 'rematch', 'card', 'battle',
  'night', 'card', 'news', 'report', 'signs', 'fac', 'bir', 'super', 'new',
])

interface DateCandidate {
  ts: Date
  granularity: 'day' | 'month'
  year: number
  month: number
  day?: number
}

function now(): Date {
  return new Date()
}

function computeAge(birthDate: string | undefined, ref: Date): number | null {
  if (!birthDate) return null
  const parts = birthDate.split('-')
  const birthYear = parseInt(parts[0], 10)
  if (isNaN(birthYear)) return null
  if (parts.length === 3) {
    const birthMonth = parseInt(parts[1], 10)
    const birthDay = parseInt(parts[2], 10)
    const birthdayThisYear = new Date(ref.getFullYear(), birthMonth - 1, birthDay)
    return ref >= birthdayThisYear ? ref.getFullYear() - birthYear : ref.getFullYear() - birthYear - 1
  }
  return ref.getFullYear() - birthYear
}

function cleanName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

function normalizeNameText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019'`-]/g, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function surnameOf(clean: string): string {
  return clean.split(/\s+/).pop() ?? ''
}

// A surname may stand in for a full name in a headline only when it identifies
// one fighter on its own. That is a question about the roster, so it is answered
// from the roster rather than from the length of the word: a surname qualifies
// when exactly one ranked fighter ends in it, it is not a generation marker, and
// it is not an ordinary word (see COMMON_SURNAME_RE).
function buildDistinctiveSurnames(names: string[]): Set<string> {
  const counts = new Map<string, number>()
  for (const name of names) {
    const surname = surnameOf(name)
    if (!surname || SURNAME_ORDINAL_RE.test(surname)) continue
    const key = normalizeNameText(surname)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const distinctive = new Set<string>()
  for (const [key, n] of counts) {
    if (n === 1 && !COMMON_SURNAME_RE.test(key)) distinctive.add(key)
  }
  return distinctive
}

// `distinctiveSurnames` comes from the full ranked roster, never from the roster
// subset a given run happens to scan.
function nameInTitle(title: string, clean: string, distinctiveSurnames: Set<string>): boolean {
  const t = normalizeNameText(title)
  if (t.includes(normalizeNameText(clean))) return true
  const surname = surnameOf(clean)
  if (!surname || SURNAME_ORDINAL_RE.test(surname)) return false
  const normalizedSurname = normalizeNameText(surname)
  if (!distinctiveSurnames.has(normalizedSurname)) return false
  if (!new RegExp(`(?:^| )${escapeRegExp(normalizedSurname)}(?: |$)`).test(t)) return false
  return FIGHT_WORD_RE.test(title)
}

function monthIndex(token: string): number | null {
  const t = token.toLowerCase().replace(/\.$/, '')
  if (MONTH_FULL.includes(t)) return MONTH_FULL.indexOf(t)
  const abbr = MONTHS.find(([a]) => a === t)
  return abbr ? abbr[1] : null
}

function toInteger(s: string | undefined | null): number | null {
  if (s === undefined || s === null) return null
  const n = parseInt(s, 10)
  return isNaN(n) ? null : n
}

function extractDate(title: string, ref: Date): DateCandidate | null {
  const text = title.toLowerCase()

  const dayMatches: { month: number; day: number; year?: number }[] = []
  const pushDay = (m: RegExpExecArray, month: number, day: number, year?: number | null) => {
    if (day >= 1 && day <= 31) dayMatches.push({ month, day, year: year ?? undefined })
  }

  // Full month + day: "October 17, 2026", "October 17th"
  // The leading lookbehind drops the closing end of a "to" range, so that
  // "November 7 to November 9" yields neither end as a fight date.
  let re = new RegExp(`${NOT_RANGE_END}(${MONTH_FULL_RE})\\s+${DAY_CAP}(?:\\s*,?\\s*(20\\d{2}))?`, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const month = monthIndex(m[1])
    if (month !== null) pushDay(m, month, parseInt(m[2], 10), toInteger(m[3]))
  }

  // Abbreviated month + day: "Oct 17", "Oct. 17, 2026"
  re = new RegExp(`${NOT_RANGE_END}(${MONTH_ABBR_RE})\\.?\\s+${DAY_CAP}(?:\\s*,?\\s*(20\\d{2}))?`, 'g')
  while ((m = re.exec(text)) !== null) {
    const month = monthIndex(m[1])
    if (month !== null) pushDay(m, month, parseInt(m[2], 10), toInteger(m[3]))
  }

  // Day before month name: "17 October 2026"
  re = new RegExp(`\\b${DAY_CAP}\\s+(${MONTH_FULL_RE})\\.?(?:\\s*,?\\s*(20\\d{2}))?`, 'g')
  while ((m = re.exec(text)) !== null) {
    const month = monthIndex(m[2])
    if (month !== null) pushDay(m, month, parseInt(m[1], 10), toInteger(m[3]))
  }

  // Numeric US requires a year: "10/17/2026". Bare "9/18" style dates are
  // anniversary/recap noise and never treated as a booking.
  //
  // `month` is 1-based here (that is what the range check below is testing), but
  // every consumer of a candidate's month is 0-based: monthIndex returns
  // MONTH_FULL.indexOf, tryDay builds `new Date(y, cand.month, d)`, and the stored
  // string adds 1 back on. So the digit has to be shifted down before it is
  // pushed. Passing it through raw dates every numeric headline one month late
  // ("10/17/2026" -> 17 November) and nothing catches it: the getMonth() check in
  // tryDay compares the shifted month against itself, so it always agrees.
  re = /\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g
  while ((m = re.exec(text)) !== null) {
    const month = parseInt(m[1], 10)
    const day = parseInt(m[2], 10)
    if (month >= 1 && month <= 12) pushDay(m, month - 1, day, toInteger(m[3]))
  }

  // ISO: "2026-10-17"
  re = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g
  while ((m = re.exec(text)) !== null) {
    const month = parseInt(m[2], 10)
    const day = parseInt(m[3], 10)
    if (month >= 1 && month <= 12) pushDay(m, month - 1, day, parseInt(m[1], 10))
  }

  // Month-level: "in October", "for October", "by October 2026"
  const monthYear: { month: number; year?: number }[] = []
  re = new RegExp(`\\b(?:in|during|this|for|around|by|on|through)\\s+(${MONTH_ANY_RE})\\.?(?:\\s*(20\\d{2}))?`, 'g')
  while ((m = re.exec(text)) !== null) {
    const month = monthIndex(m[1])
    if (month !== null) monthYear.push({ month, year: toInteger(m[2]) ?? undefined })
  }

  const tryDay = (cand: { month: number; day: number; year?: number }): DateCandidate | null => {
    // Explicit year: authoritative — if it's past, the article is about a past fight.
    const refDay = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate())
    if (cand.year !== undefined) {
      const d = new Date(cand.year, cand.month, cand.day)
      if (d.getMonth() !== cand.month || d.getDate() !== cand.day) return null
      return d >= refDay ? { ts: d, granularity: 'day', year: cand.year, month: cand.month, day: cand.day } : null
    }

    // No year in text. Try current year first (using midnight comparison so that
    // preview articles published on fight day itself are not rolled forward).
    const d0 = new Date(ref.getFullYear(), cand.month, cand.day)
    if (d0.getMonth() === cand.month && d0.getDate() === cand.day && d0 >= refDay) {
      return { ts: d0, granularity: 'day', year: ref.getFullYear(), month: cand.month, day: cand.day }
    }

    // Current year is past. Only roll to next year if the date is within the last
    // 14 days — a prediction/preview published just before or after a fight can
    // still be relevant. A date 2+ months in the past almost certainly refers to a
    // fight that has already happened ("Jul 25" mentioned Sep 26 = past fight, not
    // a future booking 11 months away).
    const daysPast = Math.round((refDay.getTime() - d0.getTime()) / 86400000)
    if (daysPast <= 14) {
      const d1 = new Date(ref.getFullYear() + 1, cand.month, cand.day)
      if (d1.getMonth() === cand.month && d1.getDate() === cand.day) {
        return { ts: d1, granularity: 'day', year: ref.getFullYear() + 1, month: cand.month, day: cand.day }
      }
    }

    return null
  }

  // Months where the text gave a day *and* an explicit year that has already
  // passed. Such a month is settled: the writer said which year they meant, so
  // there is nothing left to guess. Without this the month-level fallback reads
  // the same month out of the same words, fails to find a year after it, and
  // rolls the whole thing forward twelve months.
  const settledMonths = new Set<number>()

  for (const cand of dayMatches) {
    const r = tryDay(cand)
    if (r) return r
    // A stale yearless day is still more specific than a month-only phrase in
    // the same headline. Do not reinterpret "May 23" as a fresh "May 2027"
    // booking after the actual May 23 occurrence has already passed.
    settledMonths.add(cand.month)
  }

  for (const cand of monthYear) {
    // A month already settled by an explicit, past year stays settled.
    if (cand.year === undefined && settledMonths.has(cand.month)) continue
    const year = cand.year ?? (cand.month < ref.getMonth() ? ref.getFullYear() + 1 : ref.getFullYear())
    const d = new Date(year, cand.month, 1)
    const monthFuture = year > ref.getFullYear() || (year === ref.getFullYear() && cand.month >= ref.getMonth())
    if (monthFuture) {
      return { ts: d, granularity: 'month', year, month: cand.month }
    }
  }

  return null
}

function extractMatchup(title: string, fighterClean: string): { matchup: string; opponent: string } | null {
  const tokens = title.split(/\s+/)
  let vsIdx = -1
  // "A to face B" puts a preposition between the subject and the verb, so the
  // subject starts one token further left than the separator itself.
  let skipLeft = 0
  let dashForm = false
  for (let i = 0; i < tokens.length; i++) {
    if (/^vs\.?$/i.test(tokens[i]) || /^v\.$/i.test(tokens[i])) { vsIdx = i; break }
    if (/^faces?$/i.test(tokens[i])) {
      vsIdx = i
      if (i > 0 && /^to$/i.test(tokens[i - 1])) skipLeft = 1
      break
    }
    // "Rodolfo Vieira - Robert Brychek: betting tip". Fight records are routinely
    // written name-dash-name, and NOT_A_BOOKING_RE deliberately keeps betting
    // tips because they are sometimes the only outlet covering a real card. Only
    // a standalone dash counts, so a hyphen inside a word cannot split it.
    if (/^[-–—]$/.test(tokens[i])) { vsIdx = i; dashForm = true; break }
  }
  if (vsIdx === -1) return null

  const isNameToken = (t: string): boolean => {
    if (!t) return false
    if (NAME_STOP_WORDS.has(t.toLowerCase().replace(/[^a-z]/g, ''))) return false
    return /^[A-ZÀ-ÿ]/.test(t)
  }

  // "Brychek:" and "Covington." are name tokens with sentence punctuation stuck
  // on; keep the punctuation out of the stored matchup.
  const nameToken = (t: string): string => t.replace(/[:;,.!?]+$/, '')

  const leftTokens: string[] = []
  for (let i = vsIdx - 1 - skipLeft; i >= 0 && leftTokens.length < 3; i--) {
    if (isNameToken(tokens[i])) leftTokens.unshift(nameToken(tokens[i]))
    else break
  }
  const rightTokens: string[] = []
  for (let i = vsIdx + 1; i < tokens.length && rightTokens.length < 3; i++) {
    if (isNameToken(tokens[i])) rightTokens.push(nameToken(tokens[i]))
    else break
  }

  if (leftTokens.length === 0 || rightTokens.length === 0) return null
  // The dash form is the loosest separator, so it has to earn its pairing: a
  // name-dash-name record gives a full name on the right, whereas a bare
  // capitalised word is a section label ("Ciryl Gane - Photos from UFC 300").
  if (dashForm && rightTokens.length < 2) return null
  const left = leftTokens.join(' ')
  const right = rightTokens.join(' ')
  const fighterLower = fighterClean.toLowerCase()
  const matches = (side: string): boolean => {
    const s = side.toLowerCase()
    return s === fighterLower || s.includes(fighterLower) || fighterLower.includes(s)
  }
  if (matches(left) && matches(right)) return null
  if (matches(left)) {
    return { matchup: `${left} vs ${right}`, opponent: right }
  }
  if (matches(right)) {
    return { matchup: `${left} vs ${right}`, opponent: left }
  }
  return null
}

function confidenceFor(granularity: 'day' | 'month', hasMatchup: boolean): ScheduledEntry['confidence'] {
  if (granularity === 'month') return 'low'
  return hasMatchup ? 'high' : 'medium'
}

function decodeEntities(s: string): string {
  return s
    .split('<![CDATA[').join('')
    .split(']]>').join('')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

interface RssItem {
  title: string
  description: string
  link: string
  source: string
  publishedAt: string
  /**
   * Publisher snippet for a story, from the supplementary Bing feed. Deliberately
   * kept out of `description` so it never reaches the noise filters below: the
   * snippet is article body text, and the accept/reject gates are defined against
   * the Google feed's own title+description. It is date-bearing, so it joins the
   * text handed to extractDate/extractMatchup the same way a fetched body does.
   */
  snippet?: string
  /** A URL we can actually fetch, when the feed only offers a redirect wrapper. */
  bodyUrl?: string
}

function parseFeed(xml: string): RssItem[] {
  const items: RssItem[] = []
  const re = /<item>([\s\S]*?)<\/item>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const block = m[1]
    const titleMatch = /<title>([\s\S]*?)<\/title>/.exec(block)
    const linkMatch = /<link>([\s\S]*?)<\/link>/.exec(block)
    const guidMatch = /<guid[^>]*>([\s\S]*?)<\/guid>/.exec(block)
    const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/.exec(block)
    const pubMatch = /<pubDate>([\s\S]*?)<\/pubDate>/.exec(block)
    const descriptionMatch = /<description>([\s\S]*?)<\/description>/.exec(block)
    const title = titleMatch ? stripTags(decodeEntities(titleMatch[1])).trim() : ''
    const description = descriptionMatch ? stripTags(decodeEntities(descriptionMatch[1])).trim() : ''
    const url = (linkMatch ? stripTags(linkMatch[1]).trim() : (guidMatch ? stripTags(guidMatch[1]).trim() : ''))
    if (!title || !url) continue
    items.push({
      title,
      description,
      link: url,
      source: sourceMatch ? stripTags(decodeEntities(sourceMatch[1])).trim() : 'Google News',
      publishedAt: pubMatch ? new Date(pubMatch[1]).toISOString() : new Date().toISOString(),
    })
  }
  return items
}

/**
 * Unwrap a redirect wrapper down to the publisher URL.
 *
 * Google News article links are `news.google.com/rss/articles/<opaque id>`: they
 * answer every request with a ~580KB JavaScript shell that contains no article
 * text, under every User-Agent tried, so the body fetch silently yields nothing and
 * any precise date in the article is invisible to us. Bing's RSS wraps the real
 * destination in a `url=` query parameter instead, which is readable.
 */
function unwrapFeedLink(link: string): string {
  // The wrapper arrives with its query separators still HTML-escaped
  // ("?ref=..&amp;url=.."), so it has to be entity-decoded before the parameter
  // can be found — otherwise `&url=` never matches and the redirect is returned
  // unchanged, which is the unreadable case this function exists to fix.
  const trimmed = decodeEntities(link.trim())
  const m = /[?&]url=([^&]+)/.exec(trimmed)
  if (!m) return trimmed
  try {
    const decoded = decodeURIComponent(m[1]!)
    return /^https?:\/\//i.test(decoded) ? decoded : trimmed
  } catch {
    return trimmed
  }
}

/** Lowercase, punctuation-free key for matching one story across two feeds. */
function storyKey(title: string): string {
  return stripTags(decodeEntities(title))
    .replace(/\s+-\s+[^-]+$/, '') // drop the trailing " - Publisher" suffix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Supplementary Bing News RSS query for one fighter.
 *
 * Two things Google cannot give us: the publisher's own snippet, which usually
 * carries the exact fight date ("... on Nov. 21 from ABHA Arena in Doha"), and a
 * link that resolves to the publisher. Best-effort — any failure returns an empty
 * list and the run behaves exactly as it did before.
 *
 * Queried on the name alone, deliberately without the sport keyword the Google
 * query uses. Bing ranks `"Name" mma` towards aggregator rewrites of the story
 * whose snippets are truncated before the date, while `"Name"` returns the
 * publisher copy that actually names the day. Broader results cost nothing here:
 * unmatched Bing items are discarded by the merge, so this cannot introduce a
 * story the Google feed did not already have.
 */
async function fetchBingFeed(fighterClean: string): Promise<RssItem[]> {
  const q = encodeURIComponent(`"${fighterClean}"`)
  const url = `https://www.bing.com/news/search?q=${q}&format=RSS`
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
        accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.timeout(BING_FEED_TIMEOUT_MS),
    })
    if (!res.ok) return []
    const xml = await res.text()
    if (!xml.includes('<item>')) return []
    return parseFeed(xml).map(item => ({
      ...item,
      link: unwrapFeedLink(item.link),
      source: item.source || 'Bing News',
    }))
  } catch {
    return []
  }
}

/**
 * Fold Bing's findings onto the Google items they describe.
 *
 * Merge-only, never additive: a Bing story that matches no Google item is dropped,
 * so the set of stories considered — and therefore which rows are accepted or
 * rejected by the noise filters — is unchanged. A matched item gains the snippet
 * and, when the Google link is an unreadable redirect, a fetchable publisher URL.
 */
function mergeBingIntoGoogle(google: RssItem[], bing: RssItem[], fighterName: string): RssItem[] {
  if (bing.length === 0) return google
  const byKey = new Map<string, RssItem>()
  for (const b of bing) {
    const k = storyKey(b.title)
    if (!k) continue
    // One story, several copies. The same fight is often syndicated across
    // outlets and the copies are truncated at different points, so keep the one
    // with the most text — that is the copy most likely to still contain the
    // sentence naming the date.
    const prev = byKey.get(k)
    if (!prev || b.description.length > prev.description.length) byKey.set(k, b)
  }
  let enriched = 0
  const out = google.map(g => {
    const match = byKey.get(storyKey(g.title))
    if (!match) return g
    const next: RssItem = { ...g }
    const snippet = match.description && match.description.length > 40 ? match.description : ''
    if (snippet) next.snippet = snippet
    if (match.link && /^https?:\/\//i.test(match.link)) next.bodyUrl = match.link
    if (next.snippet || next.bodyUrl) enriched++
    return next
  })
  if (enriched > 0) {
    console.log(`[schedule-scan] bing enriched ${enriched}/${google.length} google items for "${fighterName}"`)
  }
  return out
}

async function fetchFeed(fighterClean: string, keyword: string): Promise<RssItem[]> {
  const q = encodeURIComponent(`"${fighterClean}" ${keyword}`)
  const url = `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`
  let lastErr: unknown
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
          'accept': 'application/rss+xml, application/xml, text/xml, */*',
        },
      })
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`)
      } else {
        const xml = await res.text()
        if (!xml.includes('<item>')) {
          lastErr = new Error('no items in feed')
          continue
        }
        const google = parseFeed(xml)
        // Google gave us the story; Bing may still be able to give us its date and
        // a readable link. Strictly additive, and best-effort: if Bing is down the
        // run is byte-for-byte what it was before.
        return mergeBingIntoGoogle(google, await fetchBingFeed(fighterClean), fighterClean)
      }
    } catch (err) {
      lastErr = err
    }
    await new Promise(r => setTimeout(r, 1000 * attempt))
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

async function fetchArticleBody(url: string): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), ARTICLE_BODY_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; fight-schedule-scanner/1.0)',
        accept: 'text/html,application/xhtml+xml',
      },
    })
    if (!res.ok) return ''
    const html = await res.text()
    const $ = loadHtml(html)
    $('script, style, noscript, nav, header, footer, aside, form, [aria-hidden="true"]').remove()
    const root = $('article').first().length
      ? $('article').first()
      : $('[itemprop="articleBody"], .article-body, .article-content, .entry-content, main').first()
    if (!root.length) return ''
    return root.text().replace(/\s+/g, ' ').trim()
  } catch {
    return ''
  } finally {
    clearTimeout(timeout)
  }
}

// A feed headline often gives only the month while the publisher's article
// states the exact day in a booking sentence. Keep this deliberately narrow:
// ignore bylines and only inspect sentences that both contain a date and look
// like an actual fight announcement.
function bookingBodyDateText(body: string): string {
  return body
    .split(/(?<=[.!?])\s+/)
    .filter(sentence => {
      if (/\b(?:by|published|updated)\b[^.]{0,80}\b20\d{2}\b/i.test(sentence)) return false
      return OWN_DATE_RE.test(sentence) &&
        (BOOKING_RE.test(sentence) || /\b(?:vs\.?|v\.?|faces?|fight|bout|defend|challenge|opponent)\b/i.test(sentence)) &&
        !NOT_A_BOOKING_RE.test(sentence)
    })
    .join(' ')
}

async function mapPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let idx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = idx++
      if (i >= items.length) return
      results[i] = await worker(items[i])
    }
  })
  await Promise.all(runners)
  return results
}

function buildRoster(rankings: { thirdary?: unknown; sports?: Record<string, unknown> }, ref: Date): { name: string; clean: string; keyword: string; wikipediaUrl?: string }[] {
  const seen = new Map<string, { name: string; clean: string; keyword: string; wikipediaUrl?: string }>()
  const site: 'mma' | 'boxing' = rankings.sports ? 'mma' : 'boxing'

  const add = (f: unknown, keyword: string) => {
    const rec = f as { name?: string; birthDate?: string; wikipediaUrl?: string }
    if (!rec || typeof rec.name !== 'string') return
    const clean = cleanName(rec.name)
    if (seen.has(clean)) return
    const age = computeAge(rec.birthDate, ref)
    if (age === null || age >= SENIOR_AGE) return
    seen.set(clean, { name: rec.name, clean, keyword, wikipediaUrl: typeof rec.wikipediaUrl === 'string' ? rec.wikipediaUrl : undefined })
  }

  if (Array.isArray(rankings.thirdary)) {
    for (const f of rankings.thirdary as unknown[]) add(f, site === 'mma' ? 'mma' : 'boxing')
  }

  if (rankings.sports && typeof rankings.sports === 'object') {
    for (const [sportKey, list] of Object.entries(rankings.sports)) {
      const keyword = SPORT_KEYWORDS[sportKey] || sportKey
      if (Array.isArray(list)) {
        for (const f of list as unknown[]) add(f, keyword)
      } else if (list && typeof list === 'object') {
        const rec = list as Record<string, unknown>
        for (const k of ['fighters', 'thirdary', 'worst']) {
          const arr = rec[k]
          if (Array.isArray(arr)) {
            for (const f of arr as unknown[]) add(f, keyword)
          }
        }
      }
    }
  }

  return Array.from(seen.values())
}

// The feed arrives in relevance order, not date order, so slicing before
// filtering spends the per-fighter budget on stale articles that the window
// check then throws away: a handful of old write-ups can push every current one
// past the cut. Filtering first means the budget buys only current articles.
function selectInWindowItems(items: RssItem[], cutoff: string, cap: number): RssItem[] {
  return items.filter((i) => i.publishedAt >= cutoff).slice(0, cap)
}

function fightKey(f: ScheduledEntry): string {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  if (f.matchup && f.opponent) {
    const names = [f.boxerName, f.opponent]
      .map(normalize)
      .sort()
    return `${f.sport}|${f.date}|${names.join('|')}`
  }
  return `${f.sport}|${normalize(f.boxerName)}|${f.date}`
}

// Older scans could roll a yearless date into the following year after the
// fight had already happened. Treat a next-year date whose same month/day was
// only recently past at publication time as that stale rollover, not a real
// far-future booking.
function isStaleYearRollover(f: ScheduledEntry): boolean {
  if (f.granularity !== 'day' || !f.publishedAt) return false
  const scheduled = new Date(`${f.date}T00:00:00`)
  const published = new Date(f.publishedAt)
  if (isNaN(scheduled.getTime()) || isNaN(published.getTime())) return false
  if (scheduled.getFullYear() !== published.getFullYear() + 1) return false

  const priorOccurrence = new Date(scheduled)
  priorOccurrence.setFullYear(published.getFullYear())
  const daysPast = (new Date(published.getFullYear(), published.getMonth(), published.getDate()).getTime() - priorOccurrence.getTime()) / 86400000
  return daysPast >= 0 && daysPast <= 90
}

// The two gates, factored out so ingest and the merge pass cannot drift apart.
function assertsOwnDate(headline: string): boolean {
  return OWN_DATE_RE.test(headline)
}

// A headline asserts a scheduled fight by stating when, and by either naming
// the opponent or using an explicit booking word:
//
//   dated && (paired || booked)
//
// Requiring only `dated` is what let the calendar fill up -- OWN_DATE_RE admits
// "Takeru Segawa To Be Inducted Into Hall Of Fame ... In October" and "Terence
// Crawford wants to see Gervonta Davis face one man ... this December", neither
// of which is a fight.
//
// There used to be a second arm, `paired && booked`, for headlines that name a
// pairing but no date -- "A.J. McKee vs. Razhabali Shaydullaev set for PFL and
// RIZIN titles". It was a mistake. A headline that states no date can only be
// dated from a snippet, which is precisely the mechanism this gate exists to
// shut, and that row duly landed on 2026-11-14 while Cageside Press and Fightmag
// both reported the fight for 10 September. The row that motivated the escape
// hatch is the row that disproved it. It now requires a stated date like
// everything else, and costs two rows across both sites, both of which are
// covered elsewhere or already past.
function isUnsupportedBooking(dated: boolean, paired: boolean, booked: boolean): boolean {
  if (dated && (paired || booked)) return false
  return true
}

// News rows already on disk were admitted by an earlier version of this script
// and are never re-read from their source, so a row that no longer clears the
// ingest gates has to be retired here or it is carried forward forever. This is
// the same self-healing guard as isSkippedEventUrl, and it is the only thing
// that clears the rows the current data file already holds.
//
// Wikipedia rows are exempt on purpose: their dates come from a series or venue
// page's own structure, not from a headline, so requiring a headline to assert
// a date would delete legitimate scheduled fights.
function isUnsupportedNewsRow(f: ScheduledEntry): boolean {
  if (/wikipedia\.org/.test(f.url)) return false
  return isUnsupportedBooking(assertsOwnDate(f.headline), Boolean(f.matchup), BOOKING_RE.test(f.headline))
}

// Event-page rows are exempt from the news headline gate, but malformed rows
// from older event scans still need to be retired when the nightly merge runs.
// These are the exact failure modes the structured event-card parser now
// prevents: a venue/promoter used as an opponent, or a fighter matched with
// themself.
function isMalformedEventPageRow(f: ScheduledEntry): boolean {
  if (!/wikipedia\.org/.test(f.url) || !/^Wikipedia \(event page:/i.test(f.source)) return false
  if (!f.opponent || !f.matchup) return false
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  if (normalize(f.boxerName) === normalize(f.opponent)) return true
  return /\b(?:arena|stadium|center|centre|airlines|championship|promotion|promoter|president|owner|venue)\b/i.test(f.opponent)
}

async function main() {
  const ref = now()
  const rankings = await readRankings()
  const roster = buildRoster(rankings, ref)
  // Computed from the whole ranked roster, before any FIGHTER_LIMIT /
  // FIGHTER_NAMES narrowing -- a partial run must not judge a surname against a
  // partial list and conclude it is unique.
  const distinctiveSurnames = buildDistinctiveSurnames(roster.map((f) => f.clean))

  const limitEnv = process.env.FIGHTER_LIMIT
  const fightLimit = limitEnv ? parseInt(limitEnv, 10) : NaN
  let scanList = isNaN(fightLimit) || fightLimit <= 0 ? roster : roster.slice(0, fightLimit)
  const namesEnv = process.env.FIGHTER_NAMES
  if (namesEnv) {
    const wanted = namesEnv.split(',').map(s => s.trim().toLowerCase())
    scanList = scanList.filter(f => wanted.some(w => f.clean.toLowerCase().includes(w)))
  }

  console.log(`[schedule-scan] article window ${NEWS_WINDOW_DAYS}d, up to ${MAX_ITEMS_PER_FIGHTER} in-window items per fighter`)
  console.log(`[schedule-scan] scanning ${scanList.length} fighters (${namesEnv ? 'filtered by FIGHTER_NAMES' : isNaN(fightLimit) ? 'full roster' : `limited to ${fightLimit}`})`)
  const cutoff = new Date(ref.getTime() - NEWS_WINDOW_MS).toISOString()

  let fetched = 0
  let totalItems = 0
  const entries: ScheduledEntry[] = []
  const failures: string[] = []

  await mapPool(scanList, CONCURRENCY, async (fighter) => {
    let items: RssItem[] = []
    if (!WIKIPEDIA_ONLY) {
      try {
        items = await fetchFeed(fighter.clean, fighter.keyword)
        fetched++
        totalItems += items.length
      } catch {
        failures.push(fighter.clean)
        return
      }
    }
    const seenUrl = new Set<string>()
    for (const item of selectInWindowItems(items, cutoff, MAX_ITEMS_PER_FIGHTER)) {
      const feedText = `${item.title} ${item.description}`.trim()
      if (RESULT_WORD_RE.test(feedText)) continue
      if (NOT_A_BOOKING_RE.test(feedText)) continue
      if (COMMENTARY_RE.test(feedText)) continue
      if (seenUrl.has(item.link)) continue
      seenUrl.add(item.link)
      if (!nameInTitle(feedText, fighter.clean, distinctiveSurnames)) continue

      // RSS often omits the sentence containing the exact date. Fetch the
      // article only after the cheap metadata filters pass, then let the same
      // detector inspect title, description, and body together.
      // `bodyUrl` is the publisher link recovered from the supplementary feed; a
      // Google redirect wrapper serves no article text under any User-Agent, so
      // when we have the real URL this actually returns the body.
      const body = await fetchArticleBody(item.bodyUrl ?? item.link)
      // The snippet joins the date/matchup text but NOT `feedText`, so the noise
      // filters above keep seeing exactly the Google metadata they always saw.
      const articleText = `${feedText} ${item.snippet ?? ''} ${body}`.trim()

      // Dates are sourced from the publisher's metadata ONLY -- never the article
      // body. The body carries two things that are not fight dates:
      //
      //   1. a byline date. "By Boxing News 24 Desk - 10/01/2026" was read as
      //      October 1 and became the fight date for "Jaron Ennis vs Josh Kelly
      //      Targets" -- the run date, one day out. It is also ambiguous
      //      (10 January in most of the world, October 1 in the US), so which day
      //      it resolved to was an accident of locale.
      //   2. explicit denials that still name a month. The same article said
      //      "in December or very early January" and then "There is still no
      //      confirmed date or venue". December became the booking.
      //
      // OWN_DATE_RE is applied to `item.title` alone so ingest and the merge-time
      // purge test one identical string; letting the DATE come from a different
      // string than the gate reads is what let those two rules disagree.
      const dateSource = `${feedText} ${item.snippet ?? ''}`.trim()

      // Year inference has to be anchored on when the article was written, not on
      // today. "on July 4" in a piece published 26 June 2026 means 4 July 2026 --
      // eight days later. Anchored on today that date reads as already past, the
      // year-less candidate rolls forward a year, and a fight that has already
      // happened gets resurrected as a booking twelve months out. Anchored on the
      // publication date it resolves to the day the writer meant, and the
      // "still upcoming" gate further down then drops it on its own merits.
      const published = new Date(item.publishedAt)
      
      // Strip metadata suffixes often appended by news sites (e.g. FightNews "» September 23, 2026")
      // which confuse the date extractor into picking the publication date.
      const searchTitle = dateSource.split(' » ')[0]
      let dateCand = extractDate(searchTitle, isNaN(published.getTime()) ? ref : published)

      // Refine a month-only feed date, or recover a date omitted from the
      // headline, from a focused announcement sentence in the article body.
      // The publication date/byline and speculative prose are excluded by
      // bookingBodyDateText, so body scanning cannot turn a recap into a bout.
      const bodyDateText = bookingBodyDateText(body)
      if (bodyDateText) {
        const bodyCand = extractDate(bodyDateText, isNaN(published.getTime()) ? ref : published)
        if (bodyCand && (!dateCand || dateCand.granularity === 'month')) dateCand = bodyCand
      }
      
      if (!dateCand) continue

      const matchup = extractMatchup(articleText, fighter.clean)
      // A date is not a fight, and a pairing is not a date. Require the
      // publisher to have done one of the two things that actually assert a
      // scheduled bout -- see isUnsupportedBooking.
      const bodyBooks = BOOKING_RE.test(bodyDateText)
      if (isUnsupportedBooking(assertsOwnDate(item.title) || Boolean(bodyDateText), matchup !== null, BOOKING_RE.test(item.title) || bodyBooks)) continue
      const confidence = confidenceFor(dateCand.granularity, matchup !== null)
      const dateStr = dateCand.granularity === 'day'
        ? `${dateCand.year}-${String(dateCand.month + 1).padStart(2, '0')}-${String(dateCand.day).padStart(2, '0')}`
        : `${dateCand.year}-${String(dateCand.month + 1).padStart(2, '0')}`

      entries.push({
        boxerName: fighter.name,
        sport: fighter.keyword,
        headline: item.title,
        url: item.link,
        source: item.source,
        publishedAt: item.publishedAt,
        date: dateStr,
        granularity: dateCand.granularity,
        matchup: matchup?.matchup,
        opponent: matchup?.opponent,
        confidence,
        detectedAt: new Date().toISOString(),
      })
    }

    // Promotion/event pages are useful for every sport roster, not only the
    // main MMA list. The detector still uses its explicit source allowlist and
    // verifies the fighter on the individual event page before emitting a row.
    const enablePromotionScan = true
    try {
      const wikiRows = await scanFighterFromWikipedia(fighter, ref, { mmaOnly: enablePromotionScan, pastDays: WIKI_PAST_DAYS })
      entries.push(...wikiRows)
    } catch (err) {
      // A Wikipedia outage/rate limit must never sink the whole update; news
      // rows for this fighter (and all others) still flow.
      console.error(`[schedule-scan] wiki scan failed for ${fighter.clean}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  const wikiCache = getWikiPageCacheStats()
  console.log(`[schedule-scan] wiki page cache: ${wikiCache.hits} hits, ${wikiCache.misses} misses, ${wikiCache.failures} failed, ${wikiCache.size} cached`)

  if (!WIKIPEDIA_ONLY && fetched === 0) {
    console.error(`[schedule-scan] all ${scanList.length} feeds failed. Leaving existing data untouched.`)
    process.exit(1)
  }

  let existing: ScheduledEntry[] = []
  try {
    const old = JSON.parse(await fs.readFile(OUTFILE, 'utf8')) as UpcomingFightsData
    existing = Array.isArray(old.fights) ? old.fights : []
  } catch {
    existing = []
  }

  // The retention window is measured in whole days, from midnight PAST_DAYS_KEPT
  // ago. The stored value is already the midnight of the fight day, so it is
  // compared against another midnight rather than the current clock -- otherwise
  // a fight booked for today is always "in the past" by the time the scan runs,
  // since midnight has been and gone. Month-level rows resolve to the first of
  // their month, which sits before the window for all but the last few days of a
  // month, so a vague "sometime in September" is still hidden.
  const keepFrom = new Date(ref)
  keepFrom.setHours(0, 0, 0, 0)
  keepFrom.setDate(keepFrom.getDate() - PAST_DAYS_KEPT)

  // The row's own `sport` is the fighter's roster category, which can be
  // misleading: Adesanya is ranked in kickboxing but his UFC event page is MMA.
  // Identify MMA event pages by promotion instead, so the guard stays scoped to
  // MMA and does not affect the boxing data.
  const isMmaEventPageSource = (source: string) =>
    /^Wikipedia \(event page: (?:(?:UFC|Bellator|PFL|RIZIN|ACA|Absolute Championship Akhmat)\b|\d{4} in (?:UFC|Bellator|PFL|RIZIN|Absolute Championship Akhmat)\b)/i.test(source)

  // Event pages are authoritative for the date. A fighter page can keep a stale
  // "was scheduled to face X on [old date]" sentence after the bout moves, and
  // the event-page scan may not re-detect the card on the day of the event. Use
  // every event-page row in this merge (fresh + already stored) to retire
  // matching MMA prose rows before the first-wins dedupe, not just rows found in
  // this run.
  const eventPageFights = new Set(
    [...entries, ...existing]
      .filter(f => isMmaEventPageSource(f.source) && f.opponent)
      .map(f => `${normalizeNameText(f.boxerName)}|${normalizeNameText(f.opponent ?? '')}`),
  )

  // A fighter can only fight once on a card, so an event-page row for the same
  // date also retires a prose row that names a different opponent (e.g. a late
  // replacement). Match full names to avoid surname collisions.
  const eventPageParticipants = new Map<string, Set<string>>()
  for (const f of [...entries, ...existing]) {
    if (!isMmaEventPageSource(f.source)) continue
    const names = [f.boxerName, f.opponent]
      .map(n => normalizeNameText(n ?? ''))
      .filter(Boolean)
    if (!names.length) continue
    const set = eventPageParticipants.get(f.date) ?? new Set<string>()
    for (const name of names) set.add(name)
    eventPageParticipants.set(f.date, set)
  }

  const seen = new Set<string>()
  const merged: ScheduledEntry[] = []
  for (const f of [...entries, ...existing]) {
    // A UFC/Bellator/PFL/RIZIN event card is MMA even when the fighter's
    // roster category is another sport (e.g. Adesanya is also ranked in
    // kickboxing). Normalise before the dedupe key so the same card does not
    // survive once as kickboxing and once as MMA.
    if (isMmaEventPageSource(f.source)) f.sport = 'mma'
    if (seen.has(fightKey(f))) continue
    // A stored row is never re-validated against its source, so rows booked
    // from a page that has since joined the event denylist would be carried
    // forward forever. Retire them here instead.
    if (isSkippedEventUrl(f.url)) continue
    if (isUnsupportedNewsRow(f)) continue
    if (isMalformedEventPageRow(f)) continue
    if (isStaleYearRollover(f)) continue
    // Event card dates outrank fighter-page prose. This second pass also uses
    // event-page rows kept from earlier scans, so a prose row cannot slip back
    // in on a run where the card itself was not re-detected (e.g. fight day).
    if (f.source === 'Wikipedia (fighter page prose)') {
      const opponent = normalizeNameText(f.opponent ?? '')
      if (opponent && eventPageFights.has(`${normalizeNameText(f.boxerName)}|${opponent}`)) continue
      const eventParticipants = eventPageParticipants.get(f.date)
      if (eventParticipants) {
        const participants = [f.boxerName, f.opponent]
          .map(n => normalizeNameText(n ?? ''))
          .filter(Boolean)
        if (participants.some(n => eventParticipants.has(n))) continue
      }
    }
    const ts = new Date(f.granularity === 'day' ? f.date : `${f.date}-01`)
    if (isNaN(ts.getTime()) || ts < keepFrom) continue
    seen.add(fightKey(f))
    merged.push(f)
  }

  // Keep existing far-future bookings even if they exceed the fresh horizon.
  merged.sort((a, b) => a.date.localeCompare(b.date))

  await fs.mkdir(DATA_DIR, { recursive: true })
  const out: UpcomingFightsData = {
    lastUpdated: ref.toISOString(),
    fights: merged,
  }
  await fs.writeFile(OUTFILE, JSON.stringify(out, null, 2))

  const dayCount = merged.filter(f => f.granularity === 'day').length
  const monthCount = merged.filter(f => f.granularity === 'month').length
  console.log(`[schedule-scan] fetched ${fetched}/${scanList.length} fighters, ${totalItems} items, ${failures.length} failures`)
  console.log(`[schedule-scan] entries: ${entries.length} new, kept ${merged.length} total (${dayCount} day-level, ${monthCount} month-level)`)
  if (failures.length > 0) {
    console.log(`[schedule-scan] failed (${failures.length}): ${failures.slice(0, 15).join(', ')}${failures.length > 15 ? ', ...' : ''}`)
  }
  for (const f of entries.slice(0, 15)) {
    console.log(`  [${f.granularity}/${f.confidence}] ${f.boxerName} (${f.sport}) -> ${f.date}${f.matchup ? ' | ' + f.matchup : ''} | ${f.headline.slice(0, 90)}`)
  }
  if (entries.length > 15) console.log(`  ... and ${entries.length - 15} more`)
}

main().catch(err => {
  console.error('News update failed:', err)
  process.exit(1)
})
