// Stands in for a separate Pi process in the probe-cache tests: asks for agy's models once and prints the outcome as JSON.
import { probeAgyModels } from "../../extensions/agy/models.ts";
try {
  const result = await probeAgyModels(process.env, { force: process.argv.includes("--force") });
  process.stdout.write(JSON.stringify({ ok: true, models: result.models.length, cached: result.cached }) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, kind: error?.kind, message: String(error?.message ?? error) }) + "\n");
}
