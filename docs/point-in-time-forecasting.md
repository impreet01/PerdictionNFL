# Point-in-time forecasting

This change hardens the legacy trainer and grader. It does not train a locked 2016–2025 model or change the deployed dashboard.

## Run the checks

```sh
npm ci
npm run test:point-in-time
npm test
```

The focused tests use isolated directories and synthetic source rows. They exercise late results, future weather and injury updates, a bye week, label and feature isolation, chronological validation, calibration, alias matching, concurrent writes, forced regeneration, and grading.

## Forecast contract

- The weekly opener is the cutoff ceiling. Publish at most one complete slate, with no final result known, and require generation before the opener. Each forecast records the input cutoff, generation time, kickoff, model hash, and a content-derived prediction ID. The referenced model summary is saved by hash in `model_versions/`.
- Official `predictions_YYYY_WNN.json` files are write-once even if a companion file is missing. Force runs can create an unscored file under `forecast_candidates/`. Hybrid v2 and the old single-model CLI only write experimental files and never rewrite the official forecast.
- Prior game stats enter features after the prior game has settled. Weather and injuries need timestamped pregame observations. Untimestamped same-week PFR enrichment, postgame Elo fallbacks, and old warm-start weights are excluded from the model.
- The grader requires the new forecast protocol, content hash, and a pre-opener time. Legacy forecasts remain available as archives. `coverage_YYYY.json` distinguishes unverified, missing, duplicate, and unmatched forecasts and reports ties separately. A missing probability is not converted into a model prediction.
- Weekly and bootstrap automation share a writer concurrency group. Keep separate historical datasets, results, replay runs, and live forecasts. A local file hash protects against accidental mutation, but is not independent proof of publication time. The dashboard should record its own trusted publication receipt.

## Next phase for NFLDashboarding

Export the existing providers through a versioned adapter. Each record should carry its source, stable event or game ID, and when the record was first available to the forecasting job. Preserve corrections as distinct versions. When a provider has no pregame record, mark it missing instead of reading a current endpoint into a replay.

Fit and serialize a model and calibrator for exactly 2016–2025 and use them unchanged for the primary 2026 evaluation. The legacy weekly trainer in this branch still refits. It is not the locked 2026 pipeline. Reconstruct past 2026 weeks only where pregame snapshots exist. Keep live and replay results separate. Compare the basic and enriched models, plus timestamped no-vig odds, on the same games and at the same cutoff.

Historical nflverse schedule rows often do not contain when a final score was first published or when a statistic was revised. For those rows the legacy trainer can enforce the previous-week boundary and the kickoff lower bound, but cannot certify availability of a later revision. That provenance limitation must stay visible in any replay.
