import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSchedule, pregameFeatures, summarize, trainLockedBaseline, verifyBaseline } from "../lockedBaseline.js";

const cutoff = Date.parse("2026-09-24T19:00:00Z");
const game = (week, kickoff_at, home, away, scores = {}) => ({
  season: "2026", week: String(week), game_type: "REG", game_id: `2026_${String(week).padStart(2, "0")}_${away}_${home}`,
  kickoff_at, location: "Home", home_team: home, away_team: away, ...scores
});
const target = game(3, "2026-09-25T20:00:00Z", "PHI", "BUF");
const early = game(1, "2026-09-10T20:00:00Z", "PHI", "DAL", { home_score: 31, away_score: 10 });
const late = game(2, "2026-09-19T20:00:00Z", "BUF", "KC",
  { home_score: 25, away_score: 13, result_available_at: "2026-09-24T21:00:00Z" });
const currentWeek = game(3, "2026-09-23T19:00:00Z", "NE", "DAL",
  { home_score: 36, away_score: 27, result_available_at: "2026-09-24T03:00:00Z" });
const calculate = (rows, t = cutoff) => {
  const games = normalizeSchedule(rows, 2026);
  return pregameFeatures(games, games.find((x) => x.nflverseId === target.game_id), t);
};

test("target finals, late reports and earlier games in the same slate do not change the forecast inputs", () => {
  const base = calculate([target, early]);
  const modified = calculate([{ ...target, home_score: 80, away_score: 0, home_moneyline: -500 }, late, currentWeek, early]);
  assert.deepEqual(modified, base);
  assert.deepEqual(calculate([early, target]), base);
  assert.equal(base.input_result_count, 1);
  assert.equal(base.inferred_result_count, 1);
  assert.equal(calculate([early, late, target], Date.parse("2026-09-25T19:00:00Z")).input_result_count, 2);
});

test("canonical orientation, aliases and duplicate schedules are checked", () => {
  const g = game(1, "2026-09-10T20:00:00Z", "LA", "JAX");
  assert.equal(normalizeSchedule([g], 2026)[0].id, "2026-W01-LAR-JAC");
  assert.equal(normalizeSchedule([game(1, "2026-09-10T20:00:00Z", "ARZ", "PHI")], 2026)[0].id, "2026-W01-ARI-PHI");
  assert.throws(() => normalizeSchedule([g, { ...g, home_team: "LAR", game_id: "2026_01_JAX_LAR" }], 2026), /Duplicate/);
  assert.throws(() => normalizeSchedule([{ ...g, home_team: "JAX", away_team: "LA" }], 2026), /Invalid canonical/);
});

test("neutral sites, partial season inputs, and bad manifests fail or behave explicitly", () => {
  assert.equal(calculate([{ ...target, location: "Neutral" }]).elo, 0.5);
  assert.equal(summarize([], "p").accuracy, null);
  assert.throws(() => trainLockedBaseline([target], { sourceRevision: "fixture", sourceHash: "a".repeat(64) }), /incomplete for 2016/);
  assert.throws(() => trainLockedBaseline([target], { sourceRevision: "fixture", sourceHash: "a".repeat(64), trainedThrough: 2026 }), /2016–2025/);
  assert.throws(() => verifyBaseline({ model_id: "tampered" }), /integrity/);
});
