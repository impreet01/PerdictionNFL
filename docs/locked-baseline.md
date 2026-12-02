# Locked 2016–2025 baseline

This is the football-only reference for the existing VPS dashboard. It is a local command, separate from the legacy weekly Actions runner. It does not publish live forecasts or replace any archived prediction or metric.

## Reproduce

```sh
npm ci
npm run test:locked-baseline
REV=4d5dd26723819322d87eb872da70f055a7ea5ece
HASH=17756e71beedd19a9ace6f58180d27fc237f6cd886e825297f363026122d2656
curl -fsSL "https://raw.githubusercontent.com/nflverse/nfldata/$REV/data/games.csv" -o /tmp/nflverse-baseline-games.csv
npm run baseline:train -- --schedule /tmp/nflverse-baseline-games.csv --source-revision "$REV" --source-sha256 "$HASH" --output /tmp/locked-nfl-model.json
npm run baseline:replay -- --schedule /tmp/nflverse-baseline-games.csv --source-revision "$REV" --source-sha256 "$HASH" --model /tmp/locked-nfl-model.json --as-of 2026-12-02T19:30:53Z --output /tmp/locked-nfl-replay-2026.json
```

Choose unused output paths. The commands refuse overwrites and authenticate the input bytes against the supplied SHA-256. Replay has no train step and rejects altered model content or a changed 2016–2025 schedule/results fingerprint. On future schedule revisions, preserve the exact training rows used to build the locked model and record the actual assembled input hash. The artifact includes preprocessing, model coefficients, calibration parameters, and hashes. It uses no random seeds.

## Evaluation and data limits

- The reference uses the Elo rating gap, venue, rest, and recent score margin. It excludes target and same-week results. nflverse finals without a source availability timestamp enter state at kickoff plus 24 hours, and only in a later week. This is a historical proxy, not proof that the score or schedule revision was known at that time.
- Use expanding, earlier-season-only fits for selecting regularization in 2019–2022 and fitting calibration from out-of-fold 2023–2024 probabilities. Run a 2025 development check before fitting the final model on all 2,629 non-tied results in 2016–2025. The 2026 labels do not influence the fitted model or calibrator.
- In replay, T−24h and T−60m serialize separately. There is no independent evidence from archived provider snapshots in this baseline and the two cutoffs produce identical probabilities on the reference 2026 cohort. Treat this as a retrospective core-data benchmark, not a late-news test or a record of bets or picks originally published.
- The output separates forecast rows and outcomes, excludes ties from binary scores, and includes weekly coverage. The replay split is explicit via `forecast_kind: "core_data_replay"`, `live_publication: false`, and per-record `publication_at: null`.

## Connect the existing VPS

1. Inspect the server-side clients and snapshot store on the VPS. Keep secrets with the VPS. Use the canonical nflverse ID for forecast/outcome joins and `legacy_game_id` only as a compatibility key.
2. Agree on an append-only provider snapshot contract carrying source, canonical game/player ID, availability and ingestion times, provider record ID or hash, and raw snapshot version. Explicitly report unavailable, stale, duplicate or unjoinable rows. Join prices with side and sportsbook identity. Do not substitute retroactive or closing prices for matching timestamped odds.
3. In dry run, import the replay bundle into the existing evaluator as a separate cohort and verify the exact displayed probability. Do not convert the reconstructed cutoff to a publication receipt. For new live forecasts the dashboard must record a trusted publication time before kickoff.
4. Compare the corrected ensemble and enrichment candidates on matched games against this reference and same-cutoff no-vig prices. Leave the official forecast and paper workflow unchanged while those candidates run in shadow.
