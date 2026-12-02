import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  canonicalGameId, canonicalizeGameId, finalAvailability, finalScores, isRegularSeason,
  scheduleKickoff, timestamp, weekKickoffs
} from "./pointInTime.js";

export const FORECAST_PROTOCOL = "pregame-week-v1";
export const PROB_MODELS = Object.freeze({
  logistic: "logistic", decision_tree: "tree", bt: "bt", ann: "ann", blended: "blended"
});
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const probability = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

export function buildFreezeRows({ season, week, rows, schedules, cutoff, generatedAt, modelHash }) {
  const generated = timestamp(generatedAt);
  const asOf = timestamp(cutoff);
  const opener = weekKickoffs(schedules, season).get(week);
  const games = schedules.filter((g) => Number(g.season) === season && Number(g.week) === week &&
    isRegularSeason(g.season_type ?? g.game_type));
  if (!games.length || !rows.length || !modelHash || !(asOf <= generated && generated < opener) ||
      games.some((g) => finalScores(g))) return null;
  const kicks = new Map(games.map((g) => [
    canonicalGameId(season, week, g.home_team, g.away_team), scheduleKickoff(g)
  ]));
  if (kicks.has(null) || kicks.size !== games.length || rows.length !== kicks.size) return null;
  const ids = new Set();
  const frozen = [];
  for (const row of rows) {
    const id = canonicalizeGameId(row.game_id);
    const kickoff = kicks.get(id);
    if (!Number.isFinite(kickoff) || ids.has(id) || row.actual != null ||
        Number(row.season) !== season || Number(row.week) !== week ||
        canonicalGameId(season, week, row.home_team, row.away_team) !== id ||
        !probability(row.probs?.blended) || row.forecast !== row.probs.blended) return null;
    ids.add(id);
    const value = {
      ...row, game_id: id, actual: null, forecast_protocol: FORECAST_PROTOCOL, model_hash: modelHash,
      input_cutoff_at: cutoff, generated_at: generatedAt, kickoff_at: new Date(kickoff).toISOString()
    };
    frozen.push({ ...value, prediction_id: digest(value) });
  }
  return frozen;
}

// Link a fully written file into place. Concurrent runs can't replace the
// first version and readers can never see partially written JSON.
export async function writeOnce(filename, value) {
  const dir = path.dirname(filename);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(filename)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: "wx" });
    try {
      await link(temp, filename);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      return false;
    }
  } finally {
    await unlink(temp).catch((err) => { if (err.code !== "ENOENT") throw err; });
  }
}

export async function saveCandidate(root, stamp, result, reason) {
  const payload = {
    evaluation_eligible: false,
    reason,
    model: result.modelSummary ?? null,
    predictions: result.predictions ?? []
  };
  const filename = path.join(root, "forecast_candidates", stamp, `${digest(payload)}.json`);
  await writeOnce(filename, payload);
  return filename;
}

export function gradeWeek({ season, week, games, rows, evaluatedAt = Infinity }) {
  const outcomes = [];
  const coverage = {
    scheduled_games: games.length, settled_games: 0, ties: 0, evaluated: 0,
    schedule_id_errors: 0, unmatched_forecasts: 0, duplicate_forecasts: 0, missing_forecasts: 0,
    unverified_forecasts: 0, invalid_probabilities: 0
  };
  const schedule = new Map();
  const dupes = new Set();
  const opener = weekKickoffs(games, season).get(week);
  for (const g of games) {
    const id = canonicalGameId(season, week, g.home_team, g.away_team);
    const available = finalAvailability(g);
    const scores = available !== Infinity && available <= evaluatedAt ? finalScores(g) : null;
    if (scores) {
      coverage.settled_games++;
      if (scores.hs === scores.as) coverage.ties++;
    }
    if (!id || schedule.has(id)) {
      if (id) dupes.add(id);
      coverage.schedule_id_errors++;
    } else schedule.set(id, { g, scores });
  }
  const forecasts = new Map();
  for (const row of rows ?? []) {
    const id = canonicalizeGameId(row?.game_id);
    if (!id || !schedule.has(id) || canonicalGameId(row?.season, row?.week, row?.home_team, row?.away_team) !== id) {
      coverage.unmatched_forecasts++;
      continue;
    }
    if (forecasts.has(id)) {
      if (forecasts.get(id) !== null) coverage.duplicate_forecasts++;
      forecasts.set(id, null);
    } else forecasts.set(id, row);
  }
  for (const [id, { g, scores }] of schedule) {
    if (dupes.has(id) || !scores || scores.hs === scores.as) continue;
    if (!forecasts.has(id)) { coverage.missing_forecasts++; continue; }
    const row = forecasts.get(id);
    if (!row) continue;
    const generated = timestamp(row.generated_at);
    const { prediction_id: predictionId, ...payload } = row;
    if (row.forecast_protocol !== FORECAST_PROTOCOL || !row.model_hash || !predictionId ||
        predictionId !== digest(payload) || row.actual != null ||
        !(timestamp(row.input_cutoff_at) <= generated &&
          generated < Math.min(timestamp(row.kickoff_at), scheduleKickoff(g), opener))) {
      coverage.unverified_forecasts++;
      continue;
    }
    if (!probability(row.probs?.blended) || row.forecast !== row.probs.blended) {
      coverage.invalid_probabilities++;
      continue;
    }
    const predicted = {};
    for (const [key, field] of Object.entries(PROB_MODELS)) {
      const p = row.probs?.[field];
      if (probability(p)) predicted[key] = p;
    }
    const [, , home, away] = id.split("-");
    outcomes.push({
      game_id: id, home_team: home, away_team: away, season, week,
      prediction_id: predictionId, forecast_generated_at: row.generated_at,
      actual: { home_points: scores.hs, away_points: scores.as, home_win: Number(scores.hs > scores.as) },
      predicted
    });
  }
  coverage.evaluated = outcomes.length;
  return { outcomes, coverage };
}
