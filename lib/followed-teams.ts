// The roster behind the secret /calendar2 page, and where each team's fixtures
// come from. Kept in one place so the fetch script and the page agree on who is
// being followed.

export type TeamSource =
  | { kind: 'espn-team'; sport: string; league: string; teamId: string; competition: string }
  | { kind: 'espn-core'; sport: string; league: string; teamId: string; competition: string }
  | { kind: 'mlb-stats'; teamId: number; competition: string }
  | { kind: 'army-rugby' }
  | { kind: 'super-league' }
  | { kind: 'ipl' }
  | { kind: 'bbl' }

export interface FollowedTeam {
  key: string
  name: string
  short: string
  label: string
  aliases: string[]
  sources: TeamSource[]
}

export const FOLLOWED_TEAMS: FollowedTeam[] = [
  {
    key: 'patriots',
    name: 'New England Patriots',
    short: 'Patriots',
    label: 'NFL',
    aliases: ['New England Patriots'],
    sources: [{ kind: 'espn-team', sport: 'football', league: 'nfl', teamId: '17', competition: 'NFL' }],
  },
  {
    key: 'rcb',
    name: 'Royal Challengers Bengaluru',
    short: 'RCB',
    label: 'IPL',
    aliases: ['Royal Challengers Bengaluru', 'Royal Challengers Bangalore', 'RCB'],
    sources: [{ kind: 'ipl' }],
  },
  {
    key: 'exeter-chiefs',
    name: 'Exeter Chiefs',
    short: 'Exeter',
    label: 'Premiership Rugby',
    aliases: ['Exeter Chiefs', 'Exeter'],
    sources: [
      { kind: 'espn-core', sport: 'rugby', league: '267979', teamId: '116227', competition: 'Premiership Rugby' },
      { kind: 'espn-core', sport: 'rugby', league: '271937', teamId: '116227', competition: 'Champions Cup' },
    ],
  },
  {
    key: 'ulster',
    name: 'Ulster Rugby',
    short: 'Ulster',
    label: 'United Rugby Championship',
    aliases: ['Ulster Rugby', 'Ulster'],
    sources: [{ kind: 'espn-core', sport: 'rugby', league: '270557', teamId: '25926', competition: 'United Rugby Championship' }],
  },
  {
    key: 'hobart-hurricanes',
    name: 'Hobart Hurricanes',
    short: 'Hurricanes',
    label: 'Big Bash League',
    aliases: ['Hobart Hurricanes', 'Hobart'],
    sources: [{ kind: 'bbl' }],
  },
  {
    key: 'melbourne-fc',
    name: 'Melbourne Football Club',
    short: 'Melbourne',
    label: 'AFL',
    aliases: ['Melbourne Football Club', 'Melbourne Demons', 'Melbourne', 'Demons'],
    sources: [{ kind: 'espn-core', sport: 'australian-football', league: 'afl', teamId: '2', competition: 'AFL' }],
  },
]

export function teamMatches(name: string, team: FollowedTeam): boolean {
  const n = name.trim().toLowerCase()
  return team.aliases.some(alias => {
    const a = alias.trim().toLowerCase()
    if (!a) return false
    return n === a || (a.length >= 6 && n.includes(a))
  })
}
