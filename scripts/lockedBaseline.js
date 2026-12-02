import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parse } from "csv-parse/sync";
import { replay2026, sha256, trainLockedBaseline } from "../trainer/lockedBaseline.js";
import { writeOnce } from "../trainer/forecastLedger.js";
import { timestamp } from "../trainer/pointInTime.js";

const { positionals: [command], values: args } = parseArgs({
  allowPositionals: true,
  options: {
    schedule: { type: "string" },
    "source-revision": { type: "string" },
    "source-sha256": { type: "string" },
    output: { type: "string" },
    model: { type: "string" },
    "as-of": { type: "string" }
  }
});
if (!["train", "replay"].includes(command) || !args.schedule || !args["source-revision"] || !args.output ||
    !args["source-sha256"] || (command === "replay" && (!args.model || !Number.isFinite(timestamp(args["as-of"]))))) {
  throw new Error("Use train|replay --schedule PATH --source-revision ID --source-sha256 SHA256 --output PATH (replay also needs --model PATH --as-of ISO_UTC)");
}
const bytes = await readFile(args.schedule);
const sourceHash = sha256(bytes);
if (sourceHash !== args["source-sha256"]) throw new Error("Schedule SHA-256 does not match");
const rows = parse(bytes, { columns: true, bom: true, skip_empty_lines: true });
const provenance = { sourceRevision: args["source-revision"], sourceHash };
const payload = command === "train" ? trainLockedBaseline(rows, provenance) : replay2026(
  rows, JSON.parse(await readFile(args.model, "utf8")), { ...provenance, asOf: timestamp(args["as-of"]) }
);
if (!(await writeOnce(args.output, payload))) throw new Error(`Refusing to overwrite ${args.output}`);
console.log(`[${command}] ${payload.model_id} -> ${args.output}`);
