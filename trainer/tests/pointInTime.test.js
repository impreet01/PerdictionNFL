import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildFeatures, FEATS } from "../featureBuild.js";
import { buildBTFeatures } from "../featureBuild_bt.js";
import { resolveCalibration } from "../calibrate.js";
import { buildFreezeRows, gradeWeek, writeOnce } from "../forecastLedger.js";
import { forwardFolds, validationRoles } from "../forwardValidation.js";
import { canonicalGameId, finalScores, scheduleKickoff, weekKickoffs } from "../pointInTime.js";

const season = 2026;
const game = (week, home_team, away_team, scores = {}) => ({
  season, week, home_team, away_team, game_type: "REG",
  gameday: `2026-09-${String(week * 5).padStart(2, "0")}`, gametime: "16:00", ...scores
});
const result = (home_score, away_score, status = "FINAL") => ({ home_score, away_score, status });
const homeRow = (rows, week, team) => rows.find((r) => r.week === week && r.team === team && r.home === 1);
const withTeam = (week, team, fields) => ({ season, week, team, ...fields });
const row = (g, p = 0.6) => ({
  game_id: `${g.season}-W${String(g.week).padStart(2, "0")}-${g.home_team}-${g.away_team}`,
  season: g.season, week: g.week, home_team: g.home_team, away_team: g.away_team,
  forecast: p, probs: { blended: p }, blend_weights: { logistic: 1 }, actual: null
});

test("target final and target game stats cannot change any modeled pregame feature", () => {
  const schedules = [game(1, "PHI", "DAL", result(28, 17)), game(2, "KC", "BUF"), game(3, "PHI", "NYG")];
  const base = { season, schedules, teamWeekly: [withTeam(1, "PHI", { passing_yards: 225, rushing_yards: 74 })] };
  const mutated = {
    ...base,
    schedules: schedules.map((g) => g.week === 3 ? { ...g, ...result(10, 45), elo1_post: 1850 } : g),
    teamWeekly: [...base.teamWeekly, withTeam(3, "PHI", { passing_yards: 500, interceptions: 4 })],
    teamGame: [withTeam(3, "PHI", { third_down_att: 10, third_down_conv: 9 })],
    pbp: [{ season, week: 3, posteam: "PHI", epa: 6 }],
    playerWeekly: [withTeam(3, "PHI", { position: "QB", passing_yards: 500, passing_attempts: 17, qbr: 95 })]
  };
  const old = homeRow(buildFeatures(base), 3, "PHI");
  const changed = homeRow(buildFeatures(mutated), 3, "PHI");
  assert.equal(old.win, null);
  assert.equal(changed.win, 0);
  assert.equal(old.wins_s2d, 1, "bye week must preserve wins");
  assert.equal(old.off_total_yds_s2d, 299, "bye week must preserve prior yards");
  assert.equal(changed.qb_qbr, 0, "no future fallback when a prior QBR is unavailable");
  assert.deepEqual(FEATS.map((key) => old[key]), FEATS.map((key) => changed[key]));
  const bt = (data) => buildBTFeatures(data).find((r) => r.week === 3);
  assert.deepEqual(bt(base).features, bt(mutated).features);
});

test("unfinished results, whitespace scores and future context cannot enter pregame state", () => {
  const schedules = [game(1, "PHI", "DAL", result(28, 17, "in_progress")), game(2, "PHI", "NYG")];
  assert.equal(finalScores(schedules[0]), null);
  assert.equal(finalScores({ home_score: " ", away_score: 7 }), null);
  const base = {
    season, schedules, observedBy: Date.parse("2026-09-10T18:15:00Z"),
    teamWeekly: [withTeam(1, "PHI", { passing_yards: 225, rushing_yards: 74 })]
  };
  const weather = (temperature_f, fetched_at) => ({
    season, week: 2, home_team: "PHI", away_team: "NYG", temperature_f, fetched_at
  });
  const injuries = (status, fetched_at) => withTeam(2, "PHI", {
    player_id: "inj", position: "QB", status, fetched_at
  });
  const data = {
    ...base, weather: [weather(33, "2026-09-10T18:00:00Z"), weather(110, "2026-09-10T20:30:00Z"), weather(97)],
    injuries: [injuries("out", "2026-09-10T18:00:00Z"), injuries("healthy", "2026-09-10T20:30:00Z")]
  };
  const r = homeRow(buildFeatures(data), 2, "PHI");
  assert.equal(r.wins_s2d, 0);
  assert.equal(r.off_total_yds_s2d, 0);
  assert.equal(r.weather_temp_f, 33);
  assert.equal(buildBTFeatures(data).find((x) => x.week === 2).features.diff_inj_out, 1);
  assert.equal(new Date(scheduleKickoff(game(1, "PHI", "DAL"))).toISOString(), "2026-09-05T20:00:00.000Z");
  assert.equal(new Date(scheduleKickoff({ gameday: "2026-12-06", gametime: "16:00" })).toISOString(), "2026-12-06T21:00:00.000Z");
});

test("forward folds never train on a validation week and weight, calibration and evaluation rows are disjoint", () => {
  const rows = [2024, 2025].flatMap((season) =>
    [1, 2, 3, 4].flatMap((week) => [{ season, week }, { season, week }])
  );
  const key = (r) => r.season * 100 + r.week;
  const folds = forwardFolds(rows);
  for (const fold of folds) {
    assert.ok(fold.trainEnd > 0);
    assert.ok(key(rows[fold.trainEnd - 1]) < key(rows[fold.validation[0]]));
    assert.equal(fold.validation.length % 2, 0);
  }
  const { weights, calibration, evaluation } = validationRoles(folds);
  assert.ok(weights.at(-1) < calibration[0]);
  assert.ok(calibration.at(-1) < evaluation[0]);
  assert.equal(new Set([...weights, ...calibration, ...evaluation]).size,
    weights.length + calibration.length + evaluation.length);
  rows[0].result_available_ms = 10000;
  for (const r of rows.slice(2)) r.forecast_cutoff_ms = 9000;
  assert.ok(forwardFolds(rows).every((f) => !f.training.includes(0)));
});

test("a postponed game's result appears only after its actual final-availability time", () => {
  const delayed = { ...game(1, "PHI", "DAL", result(27, 20)), result_available_at: "2026-09-11T10:00:00Z" };
  const data = { season, schedules: [delayed, game(2, "PHI", "NYG"), game(3, "PHI", "BUF")],
    teamWeekly: [withTeam(1, "PHI", { passing_yards: 321 })] };
  const rows = buildFeatures(data);
  assert.equal(homeRow(rows, 2, "PHI").wins_s2d, 0);
  assert.equal(homeRow(rows, 3, "PHI").wins_s2d, 1);
  const bt = buildBTFeatures(data);
  assert.equal(bt.find((row) => row.week === 2).features.diff_total_yards, 0);
  assert.ok(bt.find((row) => row.week === 3).features.diff_total_yards > 0);
});

test("forward calibration is monotone, finite, and falls back to identity on a tiny sample", async () => {
  const small = await resolveCalibration({ probs: [0.3, 0.7], labels: [0, 1], allowPrior: false });
  assert.equal(small.apply(0.3), 0.3);
  const probs = Array.from({ length: 100 }, (_, i) => i % 2 === 0 ? 0.02 : 0.98);
  const labels = probs.map((_, i) => (i % 10) < (i % 2 ? 6 : 4) ? 1 : 0);
  const calibration = await resolveCalibration({ probs, labels, allowPrior: false });
  assert.equal(calibration.meta.source, "forward_calibration");
  assert.ok(calibration.apply(0.02) > 0.02);
  assert.ok(calibration.apply(0.98) < 0.98);
  assert.ok(calibration.apply(0.02) <= calibration.apply(0.98));
});

test("freeze and grading reject invalid, late, duplicate, incomplete and unsigned rows", async () => {
  const games = [game(1, "LA", "JAX"), game(1, "BUF", "NE"), game(1, "NYG", "DAL")];
  const options = {
    season, week: 1, schedules: games,
    rows: [row(game(1, "LAR", "JAC")), row(games[1]), row(games[2])],
    cutoff: "2026-09-04T18:00:00Z", generatedAt: "2026-09-04T19:00:00Z", modelHash: "fixture"
  };
  assert.equal(buildFreezeRows({ ...options, generatedAt: "2026-09-05T20:00:00Z" }), null);
  assert.equal(buildFreezeRows({ ...options, rows: options.rows.slice(1) }), null);
  assert.equal(buildFreezeRows({ ...options, rows: [row(games[0], NaN), ...options.rows.slice(1)] }), null);
  assert.equal(buildFreezeRows({ ...options, schedules: [games[0], { ...games[1], gametime: null }, games[2]] }), null);
  const frozen = buildFreezeRows(options);
  assert.equal(frozen[0].game_id, canonicalGameId(season, 1, "LA", "JAX"));
  const actuals = [result(21, 3), result(20, 20), result(14, 28)].map((s, i) => ({ ...games[i], ...s }));
  const full = gradeWeek({ season, week: 1, games: actuals, rows: frozen });
  assert.equal(full.coverage.evaluated, 2);
  assert.equal(full.coverage.ties, 1);
  assert.deepEqual(Object.keys(full.outcomes[0].predicted), ["blended"], "no synthetic component probabilities");
  const archived = gradeWeek({ season, week: 1, games: actuals, rows: options.rows });
  assert.equal(archived.coverage.unverified_forecasts, 2);
  assert.equal(archived.coverage.evaluated, 0);
  const duplicated = gradeWeek({ season, week: 1, games: actuals,
    rows: [frozen[0], frozen[0], { ...frozen[2], forecast: 0.99 }, row(game(1, "KC", "DEN"))] });
  assert.equal(duplicated.coverage.duplicate_forecasts, 1);
  assert.equal(duplicated.coverage.unverified_forecasts, 1);
  assert.equal(duplicated.coverage.unmatched_forecasts, 1);
  assert.equal(duplicated.coverage.evaluated, 0);
  assert.equal(gradeWeek({ season, week: 1, games: actuals, rows: [] }).coverage.missing_forecasts, 2);
  const dir = mkdtempSync(path.join(tmpdir(), "nfl-write-once-"));
  try {
    const target = path.join(dir, "predictions.json");
    const writes = await Promise.all([writeOnce(target, frozen), writeOnce(target, [])]);
    assert.equal(writes.filter(Boolean).length, 1);
    const published = readFileSync(target, "utf8");
    assert.equal(await writeOnce(target, options.rows), false);
    assert.equal(readFileSync(target, "utf8"), published);
    assert.deepEqual(readdirSync(dir), ["predictions.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trainer pipeline preserves probabilities under a future feed mutation, and writers cannot replace an official file", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nfl-pipeline-"));
  process.env.ARTIFACTS_DIR = dir;
  process.env.ROTOWIRE_ARTIFACTS_DIR = dir;
  process.env.CI_FAST = "1";
  try {
    const { runTraining, writeArtifacts, updateHistoricalArtifacts } = await import("../train_multi.js");
    const { runHybridV2 } = await import("../hybrid_v2.js");
    const schedules = [
      ...[1, 2, 3, 4, 5].flatMap((w) => [
        game(w, "PHI", "DAL", w % 2 ? result(27, 14) : result(17, 24)),
        game(w, "NE", "BUF", w % 2 ? result(13, 28) : result(24, 17))
      ]),
      ...[game(6, "PHI", "BUF"), game(6, "NE", "DAL")].map((g) => ({ ...g, kickoff_at: "2090-12-01T21:00:00Z" }))
    ];
    const data = { schedules, prevTeamWeekly: [], teamWeekly: [], teamGame: [], pbp: [], playerWeekly: [], weather: [], injuries: [] };
    const options = { observedBy: Date.now() - 5000, annMaxEpochs: 3, annCvMaxEpochs: 2, btBootstrapSamples: 8 };
    const predict = (data) => runTraining({ season, week: 6, data, options });
    const forecast = await predict(data);
    const completed = schedules.map((g) => g.week === 6 ? { ...g, ...result(31, 14) } : g);
    const rewritten = await predict({ ...data, schedules: completed, teamWeekly: [withTeam(6, "PHI", { passing_yards: 800 })] });
    assert.equal(forecast.featureHash, rewritten.featureHash);
    assert.deepEqual(forecast.predictions.map((r) => r.probs), rewritten.predictions.map((r) => r.probs));
    assert.ok(forecast.diagnostics.validation.evaluation_rows > 0);
    assert.equal(forecast.diagnostics.validation.evaluation_rows % 2, 0);
    forecast.context = [];
    const file = path.join(dir, "predictions_2026_W06.json");
    await writeArtifacts(forecast, { publish: true });
    assert.ok(existsSync(file));
    const original = readFileSync(file, "utf8");
    const hash = JSON.parse(original)[0].model_hash;
    assert.ok(existsSync(path.join(dir, "model_versions", `${hash}.json`)));
    const modelFile = path.join(dir, "model_2026_W06.json");
    const originalModel = readFileSync(modelFile, "utf8");
    await writeArtifacts(rewritten, { publish: true, force: true });
    runHybridV2(2026, 6, { updateState: false, forceRecalibrate: true });
    await updateHistoricalArtifacts({ season, schedules: completed, evaluatedAt: Date.parse("2090-12-02T00:30:00Z") });
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal(readFileSync(modelFile, "utf8"), originalModel);
    assert.equal(readdirSync(path.join(dir, "forecast_candidates", "2026_W06")).length, 1);
    const metrics = JSON.parse(readFileSync(path.join(dir, "metrics_2026_W06.json"), "utf8"));
    assert.equal(metrics.per_model.blended.n, 2);
    assert.equal(metrics.coverage.evaluated, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
