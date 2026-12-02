// Expanding prefixes over season/week groups. No game from a validation week
// can enter that fold's training set. Rows must already be sorted.
export function forwardFolds(rows, maxFolds = 5) {
  const edges = [0];
  const key = (row) => Number(row.season) * 100 + Number(row.week);
  for (let i = 1; i < rows.length; i++) {
    if (key(rows[i]) < key(rows[i - 1])) throw new Error("Validation rows must be in chronological order");
    if (key(rows[i]) !== key(rows[i - 1])) edges.push(i);
  }
  if (!rows.length) return [];
  edges.push(rows.length);
  const groups = edges.length - 1;
  const count = Math.min(maxFolds, groups - 1);
  if (count < 1) return [];
  const initial = Math.max(1, Math.floor(groups / (count + 1)));
  return Array.from({ length: count }, (_, i) => {
    const start = edges[initial + Math.floor((groups - initial) * i / count)];
    const end = edges[initial + Math.floor((groups - initial) * (i + 1) / count)];
    const cutoff = rows[start].forecast_cutoff_ms ?? Infinity;
    const training = Array.from({ length: start }, (_, j) => j).filter((j) => {
      const available = rows[j].result_available_ms ?? -Infinity;
      return available !== Infinity && available < cutoff;
    });
    return { trainEnd: start, training, validation: Array.from({ length: end - start }, (_, j) => start + j) };
  }).filter((fold) => fold.training.length > 0);
}

export function validationRoles(folds) {
  return {
    weights: folds.slice(0, Math.max(0, folds.length - 2)).flatMap((x) => x.validation),
    calibration: folds.length >= 2 ? folds.at(-2).validation : [],
    evaluation: folds.at(-1)?.validation ?? []
  };
}
