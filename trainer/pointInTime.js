import { normalizeTeam } from "./teamNormalizer.js";

export function canonicalGameId(season, week, home, away) {
  const s = Number(season);
  const w = Number(week);
  const h = normalizeTeam(home);
  const a = normalizeTeam(away);
  if (!Number.isInteger(s) || s < 1999 || !Number.isInteger(w) || w < 1 || !h || !a || h === a) return null;
  return `${s}-W${String(w).padStart(2, "0")}-${h}-${a}`;
}

export function canonicalizeGameId(id) {
  const match = /^(\d{4})-W?(\d{1,2})-([A-Z0-9]+)-([A-Z0-9]+)$/i.exec(String(id ?? "").trim());
  return match ? canonicalGameId(...match.slice(1)) : null;
}

export function timestamp(value) {
  // A timezone-less observation is not an auditable source timestamp.
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)
    ? Date.parse(value) : NaN;
}

const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", timeZoneName: "longOffset"
});

export function scheduleKickoff(game) {
  for (const value of [game.kickoff_at, game.kickoff_utc, game.start_time, game.game_date]) {
    const ms = timestamp(value);
    if (Number.isFinite(ms)) return ms;
  }
  // nflverse gameday/gametime are Eastern, including international games.
  const day = game.gameday ?? game.game_date;
  const time = game.gametime;
  if (!/^\d{4}-\d\d-\d\d$/.test(day ?? "") || !/^\d\d:\d\d(?::\d\d)?$/.test(time ?? "")) return NaN;
  const ref = Date.parse(`${day}T12:00:00Z`);
  if (!Number.isFinite(ref)) return NaN;
  const offset = eastern.formatToParts(ref).find((x) => x.type === "timeZoneName")?.value.slice(3);
  return offset ? timestamp(`${day}T${time}${offset}`) : NaN;
}

export function weekKickoffs(schedules, season) {
  const weeks = new Map();
  for (const game of schedules ?? []) {
    if (Number(game.season) !== Number(season) || !isRegularSeason(game.season_type ?? game.game_type)) continue;
    const w = Number(game.week);
    if (!Number.isInteger(w) || w < 1) continue;
    const kickoff = scheduleKickoff(game);
    weeks.set(w, weeks.has(w) ? Math.min(weeks.get(w), kickoff) : kickoff);
  }
  return weeks;
}

export function isRegularSeason(value) {
  return value == null || String(value).trim() === "" || /^REG/i.test(String(value).trim());
}

export function finalScores(game) {
  const status = String(game.status ?? game.game_status ?? game.state ?? "").trim().toLowerCase();
  if (status && !/^(final(?:\b|_)|post(?:\b|_)|completed?\b|closed\b|status_final\b)/.test(status)) return null;
  const hs = game.home_score ?? game.home_points ?? game.home_pts;
  const as = game.away_score ?? game.away_points ?? game.away_pts;
  const valid = (x) => (typeof x === "number" || (typeof x === "string" && /^\d+$/.test(x.trim()))) &&
    Number.isInteger(Number(x)) && Number(x) >= 0;
  return valid(hs) && valid(as) ? { hs: Number(hs), as: Number(as) } : null;
}

export function finalAvailability(game) {
  const declared = game.result_available_at ?? game.finalized_at ?? game.completed_at;
  if (declared != null) {
    const time = timestamp(declared);
    return Number.isFinite(time) ? time : Infinity;
  }
  // Historical nflverse schedules lack final-publication timestamps. Enforce
  // a kickoff lower bound in addition to the prior-week boundary.
  const kickoff = scheduleKickoff(game);
  return Number.isFinite(kickoff) ? kickoff + 1 : -Infinity;
}

export function releaseSettled(queue, cutoff) {
  const remaining = [];
  for (const entry of queue) {
    if (entry.at !== Infinity && entry.at <= cutoff) entry.apply();
    else remaining.push(entry);
  }
  return remaining;
}

export function observationTime(row) {
  // Prefer the captured/available-at time to the source's event time.
  return timestamp(row.available_at ?? row.fetched_at ?? row.observed_at ?? row.published_at);
}

export function availableBy(row, cutoff) {
  const available = observationTime(row);
  return Number.isFinite(available) && Number.isFinite(cutoff) && available <= cutoff;
}
