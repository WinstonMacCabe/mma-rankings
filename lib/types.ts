export type Gender = 'male' | 'female'

export type SportKey =
  | 'boxing'
  | 'kickboxing'
  | 'muayThai'
  | 'karate'
  | 'taekwondo'
  | 'savate'
  | 'sanda'
  | 'sambo'
  | 'judo'
  | 'freestyleWrestling'
  | 'folkstyleWrestling'
  | 'ncaaWrestling'
  | 'brazilianJiuJitsu'
  | 'sumo'
  | 'mongolianWrestling'
  | 'lethwei'
  | 'kunKhmer'
  | 'bareKnuckle'
  | 'capoeira'
  | 'grecoRomanWrestling'
  | 'catchWrestling'
  | 'lutaLivre'
  | 'sanshou'
  | 'submissionWrestling'

export interface SportRecord {
  wins: number
  kos: number
  winsBySubmission?: number
  winsByDecision?: number
  winsByKnockout?: number
  losses: number
  lossesByKnockout?: number
  lossesBySubmission?: number
  lossesByDecision?: number
  lossesByDisqualification?: number
  draws: number
  noContests: number
}

export const SPORT_KEYS: SportKey[] = [
  'kickboxing',
  'muayThai',
  'karate',
  'freestyleWrestling',
  'folkstyleWrestling',
  'ncaaWrestling',
  'brazilianJiuJitsu',
  'sumo',
  'mongolianWrestling',
  'lethwei',
  'kunKhmer',
  'taekwondo',
  'savate',
  'sambo',
  'judo',
  'capoeira',
  'grecoRomanWrestling',
  'catchWrestling',
  'lutaLivre',
  'sanshou',
  'submissionWrestling',
  'bareKnuckle',
]

export interface BoxerRecord {
  name: string
  total: number
  wins: number
  kos: number
  winsBySubmission?: number
  winsByDecision?: number
  lossesByKnockout?: number
  lossesBySubmission?: number
  lossesByDecision?: number
  lossesByDisqualification?: number
  noContests?: number
  losses: number
  draws: number
  nationality: string
  wikipediaUrl: string
  lastUpdated: string
  gender?: Gender
  weightClass?: string
  imageUrl?: string
  previousRank?: number
  /** Latest rank movement, retained until the fighter moves again. */
  rankChange?: number
  highestRank?: number
  lowestRank?: number
  thirdaryScore?: number
  birthDate?: string
  isSenior?: boolean
}

export interface RankingsData {
  lastUpdated: string
  fighters: BoxerRecord[]
  worst?: BoxerRecord[]
  thirdary?: BoxerRecord[]
  thirdaryWorst?: BoxerRecord[]
  sports?: Partial<Record<SportKey, BoxerRecord[]>>
}

export interface WikipediaInfobox {
  total: number | null
  wins: number | null
  kos: number | null
  losses: number | null
  draws: number | null
  nationality: string
}

export interface UpcomingFightEntry {
  boxerName: string
  headline: string
  url: string
  source: string
  publishedAt: string
}

export interface UpcomingFightsData {
  lastUpdated: string
  fights: UpcomingFightEntry[]
}

export interface BoxingRecordEntry {
  wins: number
  kos: number
  losses: number
  draws: number
  noContests: number
  total: number
  nationality?: string
  weightClass?: string
  imageUrl?: string
  birthDate?: string
  gender?: Gender
}

export interface BoxingRecordsData {
  lastUpdated: string
  records: Record<string, BoxingRecordEntry>
}
