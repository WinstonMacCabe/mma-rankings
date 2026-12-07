import { getAllBoxerPages, getSportPages } from '../lib/categories'
import { fetchBoxerRecords } from '../lib/wikipedia'
import type { BoxerStats } from '../lib/wikipedia'
import { readRankings, writeRankings, writeBoxingRecords } from '../lib/storage'
import type { BoxingRecordEntry, BoxerRecord, Gender, RankingsData, SportKey } from '../lib/types'
import { SPORT_KEYS } from '../lib/types'

const BATCH_SIZE = 50
const BATCH_DELAY = 100
const MIN_LOSSES_FOR_WORST = 10
const MMA_MAX_WINS = 92
const requestedSports = (process.env.RANKING_SPORTS ?? '')
  .split(',')
  .map(s => s.trim())
  .filter((s): s is SportKey => (SPORT_KEYS as readonly string[]).includes(s))
const selectedSports: SportKey[] = requestedSports.length > 0 ? requestedSports : [...SPORT_KEYS]

// Map category sports to related parser sports when the infobox uses generic params.
// Kickboxing is NOT aliased into sanshou/sanda anymore: sanshou/sanda rankings now rely
// on genuine sanda/sanshou records produced by the parser's section-sport attribution, so
// kickboxers who merely appear in sanshou categories (Cung Le, Kathy Long) stay out.
const SPORT_ALIASES: Partial<Record<SportKey, SportKey>> = {
  kunKhmer: 'kickboxing',
  sanda: 'sanshou',
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function computeAge(birthDate: string | undefined, now: Date): number | null {
  if (!birthDate) return null
  const parts = birthDate.split('-')
  const birthYear = parseInt(parts[0], 10)
  if (isNaN(birthYear)) return null
  if (parts.length === 3) {
    const birthMonth = parseInt(parts[1], 10)
    const birthDay = parseInt(parts[2], 10)
    const birthdayThisYear = new Date(now.getFullYear(), birthMonth - 1, birthDay)
    return now >= birthdayThisYear ? now.getFullYear() - birthYear : now.getFullYear() - birthYear - 1
  }
  return now.getFullYear() - birthYear
}

const MAX_WINS: Partial<Record<SportKey, number>> = {
  boxing: 384,
}

// Minimum thirdary score (wins/losses, or wins if undefeated) for inclusion.
const MMA_MIN_SCORE = 6.7
const MIN_SCORE: Partial<Record<SportKey, number>> = {
  kickboxing: 8.5,
  muayThai: 3,
  freestyleWrestling: 2.81,
  brazilianJiuJitsu: 1.26,
  ncaaWrestling: 1.14,
  bareKnuckle: 0.48,
  sumo: 1.6024844720496894,
}

function recordOf(f: { wins: number; losses: number; draws: number }): string {
  return `${f.wins}-${f.losses}-${f.draws}`
}

function persistentRankChange(
  fighter: BoxerRecord,
  currentRank: number,
  previousByName: Map<string, { fighter: BoxerRecord; rank: number }>,
  currentRanked: BoxerRecord[]
): number | undefined {
  const prior = previousByName.get(fighter.name)
  if (!prior) return undefined
  const currentNames = new Set(currentRanked.map(candidate => candidate.name))
  const previousCommon = [...previousByName.values()]
    .filter(entry => currentNames.has(entry.fighter.name))
    .sort((a, b) => a.rank - b.rank)
  const previousCommonRank = previousCommon.findIndex(entry => entry.fighter.name === fighter.name) + 1
  if (previousCommonRank === 0) return prior.fighter.rankChange

  const commonNames = new Set(previousCommon.map(entry => entry.fighter.name))
  const currentCommonRank = currentRanked
    .slice(0, currentRank)
    .filter(candidate => commonNames.has(candidate.name)).length
  const movement = previousCommonRank - currentCommonRank

  // Only record a new movement if the fighter's own record changed.
  // If their record is untouched, they only moved because someone else entered,
  // left, or leapfrogged them, which should not create false move arrows.
  const recordChanged = recordOf(fighter) !== recordOf(prior.fighter)
  return recordChanged && movement !== 0 ? movement : prior.fighter.rankChange
}

function maxWinsFor(key: SportKey): number {
  return MAX_WINS[key] ?? 1_000_000
}

function buildSportRanking(
  key: SportKey,
  pages: Map<string, Gender>,
  records: Map<string, BoxerStats>,
  previous: Awaited<ReturnType<typeof readRankings>>,
  now: Date
): BoxerRecord[] {
  const prevSport = previous.sports?.[key] ?? []
  const prevRank = new Map<string, number>()
  const previousByName = new Map<string, { fighter: BoxerRecord; rank: number }>()
  const prevHistory = new Map<string, { highest: number; lowest: number }>()
  prevSport.forEach((f, i) => {
    prevRank.set(f.name, i + 1)
    previousByName.set(f.name, { fighter: f, rank: i + 1 })
    prevHistory.set(f.name, { highest: f.highestRank ?? i + 1, lowest: f.lowestRank ?? i + 1 })
  })

  const nowIso = now.toISOString()
  const all: BoxerRecord[] = []
  for (const [name, gender] of pages) {
    const record = records.get(name)
    if (!record) continue
    const aliasKey = SPORT_ALIASES[key]
    const sportRec = record.sportRecords?.[key] ?? (aliasKey ? record.sportRecords?.[aliasKey] : undefined)
    if (!sportRec) continue
    const { wins, losses, draws, noContests } = sportRec
    if (wins === 0 || wins > maxWinsFor(key)) continue
    const total = wins + losses + draws + noContests
    const age = computeAge(record.birthDate, now)
    all.push({
      name,
      total,
      wins,
      kos: sportRec.kos ?? 0,
      winsBySubmission: sportRec.winsBySubmission,
      winsByDecision: sportRec.winsByDecision,
      lossesByKnockout: sportRec.lossesByKnockout,
      lossesBySubmission: sportRec.lossesBySubmission,
      lossesByDecision: sportRec.lossesByDecision,
      lossesByDisqualification: sportRec.lossesByDisqualification,
      noContests,
      losses,
      draws,
      nationality: record.nationality,
      weightClass: record.weightClass || undefined,
      imageUrl: record.imageUrl || undefined,
      gender: gender || undefined,
      wikipediaUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(name.replace(/ /g, '_'))}`,
      lastUpdated: nowIso,
      thirdaryScore: losses === 0 ? wins : wins / losses,
      birthDate: record.birthDate || undefined,
      isSenior: age !== null && age >= 50,
    })
  }

  const scored = all
    .filter(f => f.imageUrl && (f.thirdaryScore ?? 0) >= (MIN_SCORE[key] ?? 0))
    .sort((a, b) =>
      (b.thirdaryScore ?? 0) - (a.thirdaryScore ?? 0) ||
      a.losses - b.losses ||
      (b.kos ?? 0) - (a.kos ?? 0) ||
      (b.winsBySubmission ?? 0) - (a.winsBySubmission ?? 0) ||
      (b.winsByDecision ?? 0) - (a.winsByDecision ?? 0)
    )

  const ranked: BoxerRecord[] = []
  let nonSeniorCount = 0
  const hasMinScore = MIN_SCORE[key] !== undefined
  for (let i = 0; i < scored.length; i++) {
    const f = scored[i]
    const rank = i + 1
    const hist = prevHistory.get(f.name)
    ranked.push({
      ...f,
      previousRank: prevRank.get(f.name) || undefined,
      highestRank: hist ? Math.min(hist.highest, rank) : rank,
      lowestRank: hist ? Math.max(hist.lowest, rank) : rank,
    })
    if (!f.isSenior) nonSeniorCount++
    // Only apply the 50-fighter cap for sports without a minimum score —
    // sports with a MIN_SCORE use the score filter as their natural bound.
    if (!hasMinScore && nonSeniorCount >= 50) break
  }
  return ranked.map((fighter, index) => ({
    ...fighter,
    rankChange: persistentRankChange(fighter, index + 1, previousByName, ranked),
  }))
}

async function main() {
  console.log('Starting MMA rankings update...')
  console.log('Step 1: Discovering fighters from Wikipedia categories...')

  const startTime = Date.now()
  const previous = await readRankings()
  const pageMap = await getAllBoxerPages()
  const discoveredPageCount = pageMap.size

  if (pageMap.size === 0) {
    console.log('No fighters found. Exiting.')
    return
  }

  // Keep the core MMA crawl resilient to a transient category-discovery
  // failure. Re-fetch fighters from the last valid snapshot so they can be
  // retained or updated even when Wikipedia returns only a partial category.
  for (const fighter of [
    ...(previous.fighters ?? []),
    ...(previous.worst ?? []),
    ...(previous.thirdary ?? []),
    ...(previous.thirdaryWorst ?? []),
  ]) {
    if (!pageMap.has(fighter.name)) pageMap.set(fighter.name, fighter.gender ?? 'male')
  }
  const pageNames = Array.from(pageMap.keys())
  console.log(`Found ${discoveredPageCount} fighter pages (${pageMap.size} including prior rankings) in ${(Date.now() - startTime) / 1000}s`)

  // Read previous rankings for rank-change tracking
  const prevBestRank = new Map<string, number>()
  const prevWorstRank = new Map<string, number>()
  const prevBestHistory = new Map<string, { highest: number; lowest: number }>()
  const prevWorstHistory = new Map<string, { highest: number; lowest: number }>()
  const prevThirdaryHistory = new Map<string, { highest: number; lowest: number }>()
  const prevBestRanked = new Map((previous.fighters ?? []).map((fighter, index) => [fighter.name, { fighter, rank: index + 1 }]))
  const prevWorstRanked = new Map((previous.worst ?? []).map((fighter, index) => [fighter.name, { fighter, rank: index + 1 }]))
  const prevThirdaryRanked = new Map((previous.thirdary ?? []).map((fighter, index) => [fighter.name, { fighter, rank: index + 1 }]))
  previous.fighters
    .filter(f => f.imageUrl)
    .forEach((f, i) => {
      prevBestRank.set(f.name, i + 1)
      prevBestHistory.set(f.name, { highest: f.highestRank ?? i + 1, lowest: f.lowestRank ?? i + 1 })
    })
  ;(previous.worst ?? [])
    .forEach((f, i) => {
      prevWorstRank.set(f.name, i + 1)
      prevWorstHistory.set(f.name, { highest: f.highestRank ?? i + 1, lowest: f.lowestRank ?? i + 1 })
    })
  ;(previous.thirdary ?? [])
    .forEach((f, i) => {
      prevThirdaryHistory.set(f.name, { highest: f.highestRank ?? i + 1, lowest: f.lowestRank ?? i + 1 })
    })

  console.log(`\nStep 2: Fetching records for all ${pageMap.size} fighters...`)

  const undefeated: BoxerRecord[] = []
  const winless: BoxerRecord[] = []
  const allRecords = new Map<string, BoxerStats>()
  let processed = 0
  const total = pageNames.length

  for (let i = 0; i < pageNames.length; i += BATCH_SIZE) {
    const batch = pageNames.slice(i, i + BATCH_SIZE)
    const results = await fetchBoxerRecords(batch)

    for (const [name, record] of results) {
      processed++
      if (processed % 200 === 0 || processed === total) {
        process.stdout.write(`\r  Progress: ${processed}/${total} (${((processed / total) * 100).toFixed(1)}%)`)
      }

      if (!record) continue
      if (record.total === null || record.wins === null || record.losses === null) continue

      allRecords.set(name, record)

      // Best: undefeated, >= 10 wins
      if (record.losses === 0 && record.wins >= 10) {
        undefeated.push({
          name,
          total: record.total,
          wins: record.wins,
          kos: record.kos ?? 0,
              winsBySubmission: record.winsBySubmission,
              winsByDecision: record.winsByDecision,
              lossesByKnockout: record.lossesByKnockout,
              lossesBySubmission: record.lossesBySubmission,
              lossesByDecision: record.lossesByDecision,
              lossesByDisqualification: record.lossesByDisqualification,
              noContests: record.sportRecords?.boxing?.noContests,
          losses: record.losses,
          draws: record.draws,
          nationality: record.nationality,
          weightClass: record.weightClass || undefined,
          imageUrl: record.imageUrl || undefined,
          gender: pageMap.get(name),
          wikipediaUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(name.replace(/ /g, '_'))}`,
          lastUpdated: new Date().toISOString(),
        })
      }

      // Worst: winless, >= threshold losses
      if (record.wins === 0 && record.losses >= MIN_LOSSES_FOR_WORST) {
        winless.push({
          name,
          total: record.total,
          wins: record.wins,
          kos: record.kos ?? 0,
        winsBySubmission: record.winsBySubmission,
        winsByDecision: record.winsByDecision,
        lossesByKnockout: record.lossesByKnockout,
        lossesBySubmission: record.lossesBySubmission,
        lossesByDecision: record.lossesByDecision,
        lossesByDisqualification: record.lossesByDisqualification,
        noContests: record.sportRecords?.boxing?.noContests,
          losses: record.losses,
          draws: record.draws,
          nationality: record.nationality,
          weightClass: record.weightClass || undefined,
          imageUrl: record.imageUrl || undefined,
          gender: pageMap.get(name),
          wikipediaUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(name.replace(/ /g, '_'))}`,
          lastUpdated: new Date().toISOString(),
        })
      }
    }

    await delay(BATCH_DELAY)
  }

  // Recover previously ranked MMA records when Wikipedia returns an unusually
  // small usable set. Freshly fetched records remain authoritative; only
  // missing names are carried forward for this run.
  const previousThirdaryForRecordRecovery = previous.thirdary ?? []
  if (previousThirdaryForRecordRecovery.length >= 20 && allRecords.size < Math.floor(previousThirdaryForRecordRecovery.length / 2)) {
    let recovered = 0
    for (const fighter of previousThirdaryForRecordRecovery) {
      if (allRecords.has(fighter.name)) continue
      allRecords.set(fighter.name, {
        total: fighter.total,
        wins: fighter.wins,
        kos: fighter.kos,
        losses: fighter.losses,
        draws: fighter.draws,
        nationality: fighter.nationality,
        weightClass: fighter.weightClass ?? '',
        imageUrl: fighter.imageUrl ?? '',
        birthDate: fighter.birthDate ?? '',
        qualityWins: 0,
        sportRecords: {},
        hasMMA: true,
      })
      recovered++
    }
    console.warn(`Recovered ${recovered} MMA records from the previous valid snapshot after a partial fetch.`)
  }

  const rankedCandidates = undefeated
    .filter(f => f.imageUrl)
    .sort((a, b) => b.wins - a.wins || a.draws - b.draws || b.kos - a.kos || (b.winsBySubmission ?? 0) - (a.winsBySubmission ?? 0) || (b.winsByDecision ?? 0) - (a.winsByDecision ?? 0) || a.name.localeCompare(b.name))
  const ranked = rankedCandidates
    .map((f, i) => {
      const rank = i + 1
      const hist = prevBestHistory.get(f.name)
      return {
        ...f,
        previousRank: prevBestRank.get(f.name) || undefined,
        rankChange: persistentRankChange(f, rank, prevBestRanked, rankedCandidates),
        highestRank: hist ? Math.min(hist.highest, rank) : rank,
        lowestRank: hist ? Math.max(hist.lowest, rank) : rank,
      }
    })

  const worstCandidates = winless
    .sort((a, b) => b.losses - a.losses || a.draws - b.draws || a.name.localeCompare(b.name))
  const worstRanked = worstCandidates
    .map((f, i) => {
      const rank = i + 1
      const hist = prevWorstHistory.get(f.name)
      return {
        ...f,
        previousRank: prevWorstRank.get(f.name) || undefined,
        rankChange: persistentRankChange(f, rank, prevWorstRanked, worstCandidates),
        highestRank: hist ? Math.min(hist.highest, rank) : rank,
        lowestRank: hist ? Math.max(hist.lowest, rank) : rank,
      }
    })

  // Step 3: Multi-sport rankings (kickboxing, muay thai, wrestling, etc.).
  // Purely supplementary/cosmetic — failures here must never break MMA/news.
  const sports: RankingsData['sports'] = requestedSports.length > 0 ? { ...(previous.sports ?? {}) } : {}
  const sportRecords = new Map<string, BoxerStats>()
  const sportGenders = new Map<string, Gender>()
  try {
    const sportPages = await getSportPages()
    for (const key of selectedSports) {
      for (const [name, g] of sportPages[key]) sportGenders.set(name, g)
    }

    // Carry over previously ranked fighters so transient category-discovery failures
    // (e.g. a rate-limited nationality subcategory) can't silently drop marquee names
    // between crawls — they stay ranked as long as their record still qualifies.
    for (const key of selectedSports) {
      for (const f of previous.sports?.[key] ?? []) {
        if (!sportPages[key].has(f.name)) {
          sportPages[key].set(f.name, pageMap.get(f.name) ?? f.gender ?? 'male')
        }
      }
    }

    // Inject MMA fighters who have records for these sports but aren't in sport categories.
    // No aliases here — an MMA fighter with a kickboxing record belongs in kickboxing only,
    // not kunKhmer/sanshou. (Aliases only apply to category-discovered fighters in buildSportRanking.)
    for (const [name, record] of allRecords) {
      if (!record?.sportRecords) continue
      for (const key of selectedSports) {
        if (record.sportRecords[key] && !sportPages[key].has(name)) {
          sportPages[key].set(name, pageMap.get(name) ?? 'male')
        }
      }
    }

    const allSportTitles = new Set<string>()
    for (const key of selectedSports) {
      for (const page of sportPages[key].keys()) allSportTitles.add(page)
    }
    console.log(`\nStep 3: Fetching sport records for ${allSportTitles.size} unique fighter pages...`)

    const titles = Array.from(allSportTitles)
    for (let i = 0; i < titles.length; i += BATCH_SIZE) {
      const batch = titles.slice(i, i + BATCH_SIZE)
      const results = await fetchBoxerRecords(batch)
      for (const [name, record] of results) {
        if (record) sportRecords.set(name, record)
      }
      await delay(BATCH_DELAY)
    }
    console.log(`Fetched records for ${sportRecords.size} sport fighter pages.`)

    // Merge MMA fighters' records into sportRecords so buildSportRanking can find them
    for (const [name, record] of allRecords) {
      if (record && !sportRecords.has(name)) sportRecords.set(name, record)
    }

    // Cross-sport pollination: a fighter's parsed records — not the category they
    // happened to be discovered in — decide which sport rankings they belong to.
    // The injection loop above can only see MMA fighters, because sport records
    // aren't fetched until now. Re-run it over every fighter we know about so a
    // Kun Khmer athlete whose record table also declares kickboxing is ranked in
    // kickboxing, and so on for every other sport.
    for (const [name, record] of sportRecords) {
      if (!record?.sportRecords) continue
        for (const key of selectedSports) {
        if (record.sportRecords[key] && !sportPages[key].has(name)) {
          sportPages[key].set(name, sportGenders.get(name) ?? pageMap.get(name) ?? 'male')
        }
      }
    }

    const nowSport = new Date()
    for (const key of selectedSports) {
      const ranked = buildSportRanking(key, sportPages[key], sportRecords, previous, nowSport)
      if (ranked.length > 0) sports[key] = ranked
      if (ranked.length > 0) {
        console.log(`Sport ${key}: ${ranked.length} ranked. Top: ${ranked.slice(0, 5).map(f => `${f.name} (${f.wins}-${f.losses}-${f.draws})`).join(', ')}`)
      } else {
        console.log(`Sport ${key}: no rankings.`)
      }
    }
  } catch (err) {
    console.error('Sport rankings failed (continuing with MMA rankings only):', err)
  }

  // Thirdary ranking: score = wins / max(losses, 1). Undefeated = wins.
  // 92-wins cap applies to MMA; boxing sport uses 384. Tiebreaker: most KOs.
  // 50 non-seniors + all seniors above 50th non-senior
  const now = new Date()

  const mmaRecords = new Map<string, BoxerStats>(allRecords)
  for (const [name, record] of sportRecords) {
    if (allRecords.has(name)) continue
    if (!record?.hasMMA) continue
    if (record.wins !== null && record.losses !== null) mmaRecords.set(name, record)
  }

  const allThirdary: BoxerRecord[] = []
  for (const [name, record] of mmaRecords) {
    if (record.wins === 0 || (record.wins ?? 0) > MMA_MAX_WINS) continue

    const wins = record.wins!
    const losses = record.losses ?? 0
    const total = record.total!
    const thirdaryScore = losses === 0 ? wins : wins / losses

    let age: number | null = null
    if (record.birthDate) {
      const parts = record.birthDate.split('-')
      const birthYear = parseInt(parts[0], 10)
      if (parts.length === 3) {
        const birthMonth = parseInt(parts[1], 10)
        const birthDay = parseInt(parts[2], 10)
        const birthdayThisYear = new Date(now.getFullYear(), birthMonth - 1, birthDay)
        age = now >= birthdayThisYear ? now.getFullYear() - birthYear : now.getFullYear() - birthYear - 1
      } else {
        age = now.getFullYear() - birthYear
      }
    }
    const isSenior = age !== null && age >= 50

    allThirdary.push({
      name,
      total,
      wins,
      kos: record.kos ?? 0,
      losses,
      draws: record.draws,
      nationality: record.nationality,
      weightClass: record.weightClass || undefined,
      imageUrl: record.imageUrl || undefined,
      gender: pageMap.get(name),
      wikipediaUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(name.replace(/ /g, '_'))}`,
      lastUpdated: new Date().toISOString(),
      thirdaryScore,
      birthDate: record.birthDate || undefined,
      isSenior,
    })
  }

  const allThirdaryScored = allThirdary
    .filter(f => f.imageUrl && (f.thirdaryScore ?? 0) >= MMA_MIN_SCORE)
    .sort((a, b) =>
      (b.thirdaryScore ?? 0) - (a.thirdaryScore ?? 0) ||
      a.losses - b.losses ||
      (b.kos ?? 0) - (a.kos ?? 0) ||
      (b.winsBySubmission ?? 0) - (a.winsBySubmission ?? 0) ||
      (b.winsByDecision ?? 0) - (a.winsByDecision ?? 0)
    )
  // No fighter cap — MMA_MIN_SCORE filter determines inclusion
  let thirdaryRanked: BoxerRecord[] = allThirdaryScored.map((f, i) => {
    const thirdRank = i + 1
    const hist = prevThirdaryHistory.get(f.name)
    return {
      ...f,
      previousRank: undefined,
      rankChange: persistentRankChange(f, thirdRank, prevThirdaryRanked, allThirdaryScored),
      highestRank: hist ? Math.min(hist.highest, thirdRank) : thirdRank,
      lowestRank: hist ? Math.max(hist.lowest, thirdRank) : thirdRank,
    }
  })

  // The raw record map may still be large even when most records are not
  // recognized as MMA records. Judge recovery by the final ranking size, not
  // by allRecords.size, and retain the last valid list if it collapses.
  const previousThirdaryForRecovery = previous.thirdary ?? []
  if (previousThirdaryForRecovery.length >= 20 && thirdaryRanked.length < Math.floor(previousThirdaryForRecovery.length / 2)) {
    console.warn(
      `Computed MMA thirdary rankings are incomplete (${thirdaryRanked.length}/${previousThirdaryForRecovery.length}); retaining the previous valid list.`
    )
    thirdaryRanked = previousThirdaryForRecovery
  }

  const thirdEligibleWorst = allThirdary
    .filter(f => f.imageUrl && (f.thirdaryScore ?? 0) > 0 && !f.isSenior)
    .sort((a, b) => (a.thirdaryScore ?? 0) - (b.thirdaryScore ?? 0) || b.losses - a.losses || (a.kos ?? 0) - (b.kos ?? 0))
  const thirdSeniorsWorst = allThirdary
    .filter(f => f.imageUrl && (f.thirdaryScore ?? 0) > 0 && f.isSenior)
    .sort((a, b) => (a.thirdaryScore ?? 0) - (b.thirdaryScore ?? 0) || b.losses - a.losses || (a.kos ?? 0) - (b.kos ?? 0))
  const prevThirdaryWorstRanked = new Map((previous.thirdaryWorst ?? []).map((fighter, index) => [fighter.name, { fighter, rank: index + 1 }]))
  const thirdaryWorstCandidates = [...thirdEligibleWorst.slice(0, 50), ...thirdSeniorsWorst]
  const thirdaryWorstRanked = thirdaryWorstCandidates.map((f, index) => ({
    ...f,
    rankChange: persistentRankChange(f, index + 1, prevThirdaryWorstRanked, thirdaryWorstCandidates),
  }))

  // Wikipedia can return a partial record set after a transient API failure.
  // Never replace a healthy ranking snapshot with a dramatically truncated one.
  const previousThirdaryCount = previous.thirdary?.length ?? 0
  if (previousThirdaryCount >= 20 && thirdaryRanked.length < Math.floor(previousThirdaryCount / 2)) {
    throw new Error(
      `Refusing to write partial MMA rankings: previous thirdary=${previousThirdaryCount}, current=${thirdaryRanked.length}`
    )
  }

  const boxingRecords = new Map<string, BoxingRecordEntry>()
  for (const [name, record] of allRecords) {
    const bx = record.sportRecords?.boxing
    if (!bx) continue
    boxingRecords.set(name, {
      wins: bx.wins,
      kos: bx.kos,
      losses: bx.losses,
      draws: bx.draws,
      noContests: bx.noContests,
      total: bx.wins + bx.losses + bx.draws + bx.noContests,
      nationality: record.nationality || undefined,
      weightClass: record.weightClass || undefined,
      imageUrl: record.imageUrl || undefined,
      birthDate: record.birthDate || undefined,
      gender: pageMap.get(name),
    })
  }
  for (const [name, record] of sportRecords) {
    if (boxingRecords.has(name)) continue
    const bx = record.sportRecords?.boxing
    if (!bx) continue
    boxingRecords.set(name, {
      wins: bx.wins,
      kos: bx.kos,
      losses: bx.losses,
      draws: bx.draws,
      noContests: bx.noContests,
      total: bx.wins + bx.losses + bx.draws + bx.noContests,
      nationality: record.nationality || undefined,
      weightClass: record.weightClass || undefined,
      imageUrl: record.imageUrl || undefined,
      birthDate: record.birthDate || undefined,
      gender: sportGenders.get(name),
    })
  }
  await writeBoxingRecords(Object.fromEntries(boxingRecords))
  console.log(`Wrote ${boxingRecords.size} boxing records for MMA/sport fighters.`)

  // Best + worst are frozen — preserved from previous run
  const archivedBest = previous.fighters
  const archivedWorst = previous.worst ?? []

  await writeRankings(archivedBest, archivedWorst, thirdaryRanked, thirdaryWorstRanked, Object.keys(sports).length > 0 ? sports : undefined)

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
  console.log(`\nDone! ${archivedBest.length} archived best, ${archivedWorst.length} archived worst, ${thirdaryRanked.length} thirdary, ${thirdaryWorstRanked.length} thirdary worst fighters ranked.`)
  console.log(`Sports ranked: ${Object.keys(sports).join(', ') || 'none'}`)
  console.log(`Total time: ${elapsed}s`)
  if (ranked.length > 0) {
    console.log(`Top 10 best: ${ranked.slice(0, 10).map(f => `${f.name} (${f.wins}-${f.losses}-${f.draws})`).join(', ')}`)
  }
  if (worstRanked.length > 0) {
    console.log(`Top 10 worst: ${worstRanked.slice(0, 10).map(f => `${f.name} (${f.wins}-${f.losses}-${f.draws})`).join(', ')}`)
  }
  if (thirdaryRanked.length > 0) {
    console.log(`Top 10 thirdary: ${thirdaryRanked.slice(0, 10).map(f => `${f.name} (${f.wins}-${f.losses}-${f.draws}) [${(f.thirdaryScore ?? 0).toFixed(2)}]`).join(', ')}`)
  }
}

main().catch(err => {
  console.error('Update failed:', err)
  process.exit(1)
})
