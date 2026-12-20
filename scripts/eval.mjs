// Runs the synthetic suite and writes docs/eval-results.md. No network, no keys, no model calls.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = join(tmpdir(), `pcrm-eval-${process.pid}.json`);
try {
  execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--reporter=json", `--outputFile=${out}`], { stdio: "ignore" });
} catch {
  /* a failing suite still writes the report; it is recorded below */
}
const r = JSON.parse(readFileSync(out, "utf8"));
rmSync(out, { force: true });

const rows = r.testResults
  .map((f) => {
    const name = f.name.split(String.fromCharCode(92)).join("/").replace(/^.*\/(src|tests)\//, "$1/");
    const t = f.assertionResults;
    const c = (s) => t.filter((x) => x.status === s).length;
    return { name, passed: c("passed"), failed: c("failed"), skipped: c("pending") + c("skipped") + c("todo") };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

const md = [
  "# Example eval results (synthetic suite)",
  "",
  "Provenance: **MOCKED**. Every connector, the model, and the clock are in-memory fakes with synthetic people.",
  "Nothing here proves behavior against Sendblue, Attio, Airtable, Google Calendar, or OpenAI.",
  "",
  `Totals: ${r.numPassedTests} passed, ${r.numFailedTests} failed, ${r.numPendingTests} skipped, of ${r.numTotalTests} tests.`,
  "",
  "Model tokens actually used: **0**. No live model request was made. Scenario \"model calls\" are scripted stand-ins,",
  "and `docs/extract.md` lists the offline token-estimate eval (estimates only, not measured usage).",
  "",
  "| Test file | Passed | Failed | Skipped |",
  "|---|---:|---:|---:|",
  ...rows.map((x) => `| \`${x.name}\` | ${x.passed} | ${x.failed} | ${x.skipped} |`),
  "",
  "Regenerate with `npm run eval`.",
  "",
].join("\n");
writeFileSync("docs/eval-results.md", md);
console.log(`wrote docs/eval-results.md (${r.numPassedTests} passed, ${r.numFailedTests} failed, ${r.numPendingTests} skipped)`);
process.exit(r.numFailedTests > 0 ? 1 : 0);
