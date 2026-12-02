// Deterministic football-only reference. This does not publish live forecasts.
import { createHash } from "node:crypto";
import { accuracy, aucRoc, brier, calibrationBins, logLoss } from "./metrics.js";
import { canonicalGameId, finalScores, scheduleKickoff, timestamp } from "./pointInTime.js";
import { normalizeTeam } from "./teamNormalizer.js";

export const MODEL_SCHEMA = "perdictionnfl.locked-baseline.v1";
export const REPLAY_SCHEMA = "perdictionnfl.replay.v1";
export const FIRST_SEASON = 2016;
export const LAST_SEASON = 2025;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const CHECKPOINTS = Object.freeze({ T24H: 24, T60M: 1 });
const FEATURE_NAMES = ["elo_home_minus_away", "home_field", "rest_days_home_minus_away", "recent_margin_home_minus_away"];
const ELO = Object.freeze({ initial: 1500, retention: 0.67, k: 20, home_bonus: 55 });
const LAMBDAS = [0.001, 0.01, 0.05, 0.2, 1];
const DEV_SEASONS = [2019, 2020, 2021, 2022];
const CAL_SEASONS = [2023, 2024];
const asIso = (ms) => new Date(ms).toISOString();
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
// Canonical serialization so harmless runtime rounding doesn't change record IDs.
const fixed = (x, digits = 8) => {
  const n = Number(x.toFixed(digits));
  return Object.is(n, -0) ? 0 : n;
};
const logit = (p) => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hash = (value) => sha256(JSON.stringify(value));
const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function effectiveResultTime(row, kickoff, options) {
  const raw = row.result_available_at || row.finalized_at || row.completed_at;
  if (!raw) return { time: kickoff + options.resultDelayHours * HOUR, evidence: "inferred" };
  const time = timestamp(raw);
  if (!(time > kickoff)) throw new Error(`Invalid final-availability timestamp for ${row.game_id}`);
  return { time, evidence: "timestamped" };
}

export function normalizeSchedule(rows, throughSeason, options = { resultDelayHours: 24 }) {
  const seenProvider = new Set(), seenCanonical = new Set();
  const games = [];
  for (const row of rows) {
    const season = Number(row.season), week = Number(row.week);
    if (row.game_type !== "REG" || season < FIRST_SEASON || season > throughSeason) continue;
    const home = normalizeTeam(row.home_team), away = normalizeTeam(row.away_team);
    const id = canonicalGameId(season, week, home, away);
    const nflverseId = row.game_id;
    const parsedId = /^(\d{4})_(\d{1,2})_([A-Z0-9]+)_([A-Z0-9]+)$/.exec(nflverseId ?? "");
    const site = String(row.location ?? "").trim().toLowerCase();
    const kickoff = scheduleKickoff(row);
    if (!id || !parsedId || canonicalGameId(parsedId[1], parsedId[2], parsedId[4], parsedId[3]) !== id ||
        !Number.isFinite(kickoff) || !["home", "neutral"].includes(site)) {
      throw new Error(`Invalid canonical schedule row: ${nflverseId}`);
    }
    if (seenProvider.has(nflverseId) || seenCanonical.has(id)) throw new Error(`Duplicate game: ${id}`);
    seenProvider.add(nflverseId);
    seenCanonical.add(id);
    const final = finalScores(row);
    const available = final ? effectiveResultTime(row, kickoff, options) : null;
    games.push({
      id, nflverseId, season, week, home, away, kickoff, neutral: site === "neutral",
      final, resultAt: available?.time ?? Infinity, resultEvidence: available?.evidence ?? null
    });
  }
  return games.sort((a, b) => a.kickoff - b.kickoff || a.id.localeCompare(b.id, "en"));
}

function updateElo(state, g) {
  const a = state.get(g.away) ?? ELO.initial, h = state.get(g.home) ?? ELO.initial;
  const p = 1 / (1 + 10 ** (-(h - a + (g.neutral ? 0 : ELO.home_bonus)) / 400));
  const actual = g.final.hs === g.final.as ? 0.5 : Number(g.final.hs > g.final.as);
  const delta = ELO.k * (actual - p);
  state.set(g.away, a - delta);
  state.set(g.home, h + delta);
}

export function pregameFeatures(games, target, asOf) {
  if (!Number.isFinite(asOf) || asOf >= target.kickoff) throw new Error("Cutoff is not pregame");
  const ratings = new Map(), recent = new Map(), last = new Map();
  const inputIds = [];
  let season = FIRST_SEASON, inferred = 0;
  for (const g of games) {
    if (g.kickoff >= asOf) break;
    // Exclude the entire current week even for a Monday forecast. This keeps the
    // reference consistent across checkpoints and avoids mixed-slate updates.
    if (g.season > target.season || (g.season === target.season && g.week >= target.week) ||
        !g.final || g.resultAt > asOf) continue;
    while (season < g.season) {
      for (const [team, r] of ratings) ratings.set(team, ELO.initial + ELO.retention * (r - ELO.initial));
      recent.clear();
      last.clear();
      season++;
    }
    updateElo(ratings, g);
    inputIds.push([g.nflverseId, g.kickoff, g.neutral, g.final.hs, g.final.as, g.resultAt, g.resultEvidence]);
    if (g.resultEvidence === "inferred") inferred++;
    for (const [team, diff] of [[g.home, g.final.hs - g.final.as], [g.away, g.final.as - g.final.hs]]) {
      recent.set(team, [...(recent.get(team) ?? []), clamp(diff, -35, 35)].slice(-5));
      last.set(team, g.kickoff);
    }
  }
  while (season < target.season) {
    for (const [team, r] of ratings) ratings.set(team, ELO.initial + ELO.retention * (r - ELO.initial));
    recent.clear();
    last.clear();
    season++;
  }
  const rest = (team) => last.has(team) ? clamp(Math.round((target.kickoff - last.get(team)) / DAY), 3, 21) : 7;
  const recentMargin = (team) => {
    const values = recent.get(team) ?? [];
    return values.reduce((sum, v) => sum + v, 0) / (values.length + 2);
  };
  const eloDiff = (ratings.get(target.home) ?? ELO.initial) - (ratings.get(target.away) ?? ELO.initial);
  const values = [fixed(eloDiff), target.neutral ? 0 : 1, rest(target.home) - rest(target.away),
    fixed(recentMargin(target.home) - recentMargin(target.away))];
  return {
    values, elo: fixed(1 / (1 + 10 ** (-(values[0] + values[1] * ELO.home_bonus) / 400))),
    snapshot_id: hash([target.id, target.nflverseId, target.kickoff, target.neutral, asOf, inputIds]),
    input_result_count: inputIds.length, inferred_result_count: inferred
  };
}

function labelsAndFeatures(games, hours) {
  return games.filter((g) => g.final && g.final.hs !== g.final.as).map((g) => ({
    season: g.season, week: g.week, kickoff: g.kickoff, y: Number(g.final.hs > g.final.as),
    ...pregameFeatures(games, g, g.kickoff - hours * HOUR)
  }));
}

const trainingFingerprint = (games) => hash(games.filter((g) => g.season <= LAST_SEASON).map((g) =>
  [g.id, g.nflverseId, g.kickoff, g.neutral, g.final, Number.isFinite(g.resultAt) ? g.resultAt : null, g.resultEvidence]
));

function fitLogistic(samples, lambda) {
  if (!samples.length || new Set(samples.map((r) => r.y)).size !== 2) throw new Error("Not enough binary outcomes to fit");
  const mean = FEATURE_NAMES.map((_, j) => samples.reduce((s, r) => s + r.values[j], 0) / samples.length);
  const scale = mean.map((m, j) => Math.sqrt(samples.reduce((s, r) => s + (r.values[j] - m) ** 2, 0) / samples.length) || 1);
  const rows = samples.map((r) => [1, ...r.values.map((x, j) => (x - mean[j]) / scale[j])]);
  let weights = Array(FEATURE_NAMES.length + 1).fill(0);
  for (let it = 0; it < 550; it++) {
    const grad = weights.map((w, j) => j ? lambda * w : 0);
    for (const [i, row] of rows.entries()) {
      const err = (sigmoid(dot(weights, row)) - samples[i].y) / samples.length;
      for (let j = 0; j < row.length; j++) grad[j] += err * row[j];
    }
    weights = weights.map((w, j) => w - 0.3 * grad[j]);
    if (Math.max(...grad.map(Math.abs)) < 1e-8) break;
  }
  return { mean: mean.map((x) => fixed(x, 12)), scale: scale.map((x) => fixed(x, 12)),
    weights: weights.map((x) => fixed(x, 12)), lambda };
}

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const predictRaw = (m, x) => fixed(sigmoid(dot(m.weights, [1, ...x.map((v, i) => (v - m.mean[i]) / m.scale[i])])));

function fitCalibration(rows) {
  if (rows.length < 30 || new Set(rows.map((r) => r.y)).size !== 2) {
    throw new Error("Insufficient calibration outcomes");
  }
  let slope = 1, intercept = 0;
  const reg = 0.02;
  for (let i = 0; i < 600; i++) {
    let a = reg * (slope - 1), b = reg * intercept;
    for (const { p, y } of rows) {
      const x = logit(p), e = (sigmoid(slope * x + intercept) - y) / rows.length;
      a += e * x;
      b += e;
    }
    slope = Math.max(0, slope - 0.25 * a);
    intercept -= 0.25 * b;
  }
  return { kind: "monotone_logit", slope: fixed(slope, 12), intercept: fixed(intercept, 12), n: rows.length };
}

const adjust = (cal, raw) => fixed(sigmoid(cal.intercept + cal.slope * logit(raw)));
export function summarize(rows, field) {
  const labels = rows.map((r) => r.y), probs = rows.map((r) => r[field]);
  const n = labels.length;
  if (!n) return { n: 0, correct: 0, accuracy: null, brier: null, log_loss: null, auc: null };
  return { n, correct: labels.filter((y, i) => Number(probs[i] >= 0.5) === y).length,
    accuracy: fixed(accuracy(labels, probs), 12), brier: fixed(brier(labels, probs), 12),
    log_loss: fixed(logLoss(labels, probs), 12),
    auc: aucRoc(labels, probs), calibration: calibrationBins(labels, probs, 5) };
}

export function trainLockedBaseline(rows, { sourceRevision, sourceHash, trainedThrough = LAST_SEASON }) {
  if (trainedThrough !== LAST_SEASON || !sourceRevision || !isSha256(sourceHash)) throw new Error("Require 2016–2025 and pinned source provenance");
  // Strictly separate the fitting dataset from 2026 rows before feature building.
  const input = rows.filter((r) => r.game_type === "REG" && Number(r.season) >= FIRST_SEASON && Number(r.season) <= LAST_SEASON);
  const games = normalizeSchedule(input, LAST_SEASON);
  const counts = [];
  for (let season = FIRST_SEASON; season <= LAST_SEASON; season++) {
    const slate = games.filter((g) => g.season === season);
    // The canceled BUF–CIN game in 2022 is not present in the official final slate.
    const expected = season < 2021 ? 256 : season === 2022 ? 271 : 272;
    if (slate.length !== expected || slate.some((g) => !g.final || g.resultAt >= Date.UTC(2026, 2))) {
      throw new Error(`Training coverage incomplete for ${season}: expected ${expected} settled regular-season games`);
    }
    counts.push({ season, settled: slate.length, ties: slate.filter((g) => g.final.hs === g.final.as).length,
      timestamped_results: slate.filter((g) => g.resultEvidence === "timestamped").length });
  }
  const checkpoints = {};
  for (const [checkpoint, hours] of Object.entries(CHECKPOINTS)) {
    const examples = labelsAndFeatures(games, hours);
    const walk = (seasons, lambda) => seasons.flatMap((season) => {
      const fit = fitLogistic(examples.filter((r) => r.season < season), lambda);
      return examples.filter((r) => r.season === season).map((r) => ({ ...r, p: predictRaw(fit, r.values) }));
    });
    const candidates = LAMBDAS.map((lambda) => {
      const results = walk(DEV_SEASONS, lambda);
      return { lambda, n: results.length, log_loss: summarize(results, "p").log_loss };
    }).sort((a, b) => a.log_loss - b.log_loss || a.lambda - b.lambda);
    const { lambda } = candidates[0];
    const calibration = fitCalibration(walk(CAL_SEASONS, lambda));
    const development = walk([LAST_SEASON], lambda).map((r) => ({ ...r, calibrated: adjust(calibration, r.p) }));
    checkpoints[checkpoint] = { hours_before_kickoff: hours, n_training: examples.length,
      model: fitLogistic(examples, lambda), calibration,
      selection: { expanding_years: DEV_SEASONS, calibration_years: CAL_SEASONS, candidate_log_loss: candidates,
        development_check: { season: LAST_SEASON, elo: summarize(development, "elo"),
          logistic_raw: summarize(development, "p"), logistic_calibrated: summarize(development, "calibrated") } } };
  }
  const artifact = {
    schema: MODEL_SCHEMA, training: { first_season: FIRST_SEASON, last_season: LAST_SEASON,
      game_type: "REG", source_revision: sourceRevision, source_sha256: sourceHash,
      input_fingerprint: trainingFingerprint(games), seasons: counts },
    feature_names: FEATURE_NAMES, elo: ELO, result_delay_hours: 24, strictly_earlier_week: true, checkpoints
  };
  return { ...artifact, model_id: hash(artifact) };
}

export function verifyBaseline(artifact) {
  const { model_id, ...payload } = artifact ?? {};
  if (!isSha256(model_id) || payload.schema !== MODEL_SCHEMA || model_id !== hash(payload) ||
      payload.training?.first_season !== FIRST_SEASON || payload.training?.last_season !== LAST_SEASON ||
      !isSha256(payload.training?.input_fingerprint) ||
      JSON.stringify(payload.feature_names) !== JSON.stringify(FEATURE_NAMES) ||
      payload.result_delay_hours !== 24 || payload.strictly_earlier_week !== true) throw new Error("Model integrity check failed");
  for (const [key, hours] of Object.entries(CHECKPOINTS)) {
    const spec = payload.checkpoints?.[key], m = spec?.model, cal = spec?.calibration;
    if (spec?.hours_before_kickoff !== hours || m?.weights?.length !== FEATURE_NAMES.length + 1 ||
        m?.mean?.length !== FEATURE_NAMES.length || m?.scale?.length !== FEATURE_NAMES.length ||
        ![...m.weights, ...m.mean, ...m.scale, cal?.slope, cal?.intercept].every(Number.isFinite) ||
        m.scale.some((x) => x <= 0) || cal.slope < 0) throw new Error("Invalid checkpoint model");
  }
}

export function replay2026(rows, artifact, { asOf, sourceRevision, sourceHash }) {
  verifyBaseline(artifact);
  if (!Number.isFinite(asOf) || !sourceRevision || !isSha256(sourceHash)) throw new Error("Require replay cutoff and dataset provenance");
  const games = normalizeSchedule(rows, LAST_SEASON + 1);
  if (games.filter((g) => g.season === LAST_SEASON + 1).length !== 272) throw new Error("2026 schedule is incomplete");
  if (trainingFingerprint(games) !== artifact.training.input_fingerprint) {
    throw new Error("Replay historical rows differ from the model training snapshot");
  }
  const modelSnapshot = { revision: sourceRevision, sha256: sourceHash };
  const forecasts = [], outcomes = [], scoreRows = [];
  const coverage = {};
  for (const game of games.filter((g) => g.season === LAST_SEASON + 1)) {
    const count = coverage[game.week] ??= { scheduled: 0, scheduled_not_started: 0, result_unavailable: 0, ties: 0, scored: 0 };
    count.scheduled++;
    if (game.kickoff >= asOf) { count.scheduled_not_started++; continue; }
    const known = game.final && game.resultAt <= asOf;
    const tie = known && game.final.hs === game.final.as;
    if (!known) count.result_unavailable++;
    else if (tie) count.ties++;
    else count.scored++;
    if (known) outcomes.push({
      nflverse_game_id: game.nflverseId, legacy_game_id: game.id, week: game.week,
      home_points: game.final.hs, away_points: game.final.as,
      home_win: tie ? null : Number(game.final.hs > game.final.as),
      result_available_at: asIso(game.resultAt), result_time_basis: game.resultEvidence
    });
    for (const [checkpoint, spec] of Object.entries(artifact.checkpoints)) {
      const cutoff = game.kickoff - spec.hours_before_kickoff * HOUR;
      const f = pregameFeatures(games, game, cutoff);
      const raw = predictRaw(spec.model, f.values);
      const value = {
        forecast_kind: "core_data_replay", model_id: artifact.model_id, checkpoint,
        nflverse_game_id: game.nflverseId, legacy_game_id: game.id,
        season: game.season, week: game.week, home_team: game.home, away_team: game.away,
        kickoff_at: asIso(game.kickoff), input_cutoff_at: asIso(cutoff), publication_at: null,
        snapshot_id: f.snapshot_id, input_result_count: f.input_result_count,
        inferred_result_count: f.inferred_result_count, features: Object.fromEntries(FEATURE_NAMES.map((k, i) => [k, f.values[i]])),
        probabilities: { elo: f.elo, logistic_raw: raw, logistic_calibrated: adjust(spec.calibration, raw), coin_flip: 0.5 }
      };
      forecasts.push({ forecast_id: hash(value), ...value });
      if (known && !tie) scoreRows.push({ checkpoint, week: game.week, y: Number(game.final.hs > game.final.as), ...value.probabilities });
    }
  }
  const score = (s) => Object.fromEntries(["elo", "logistic_raw", "logistic_calibrated", "coin_flip"].map((key) => [key, summarize(s, key)]));
  const scores = Object.fromEntries(Object.keys(CHECKPOINTS).map((c) => {
    const data = scoreRows.filter((r) => r.checkpoint === c);
    return [c, { cumulative: score(data), weeks: Object.keys(coverage).map(Number).map((week) => ({
      week, coverage: coverage[week], metrics: score(data.filter((r) => r.week === week))
    })) }];
  }));
  return { schema: REPLAY_SCHEMA, forecast_kind: "core_data_replay", live_publication: false,
    season: 2026, evaluated_as_of: asIso(asOf), dataset: modelSnapshot, model_id: artifact.model_id,
    caveats: ["Retrospective schedule and scores, not archived provider payloads.",
      "Rows without a source result timestamp assume availability 24 hours after kickoff and only in a later week.",
      "No live forecast, market, injury, weather or expert claims. Binary scoring excludes ties."],
    coverage, scores, forecasts, outcomes };
}
