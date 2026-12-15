import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkPlan } from "./check-plan.mjs";

const [stage, service] = process.argv.slice(2);
if (!process.env.RAILWAY_TOKEN) throw new Error("Missing environment-scoped Railway token");
const dir = mkdtempSync(join(tmpdir(), "lex-plan-"));
const file = join(dir, "plan.json");
// The SDK runs "$_ --version" during evaluation. execFileSync inherits
// the shell's last executable (node), unlike a direct Railway invocation.
const cliEnv = { ...process.env, _: "railway" };

function railway(...args) {
  execFileSync("railway", args, { env: cliEnv, stdio: "inherit" });
}

// Keep raw CLI responses (including deployment metadata) out of job logs.
function query(...args) {
  try {
    return JSON.parse(execFileSync("railway", args, { env: cliEnv, stdio: ["ignore", "pipe", "inherit"] }));
  } catch {
    throw new Error("Railway " + args[0] + " did not return a successful JSON response");
  }
}

function latest() {
  return query("deployment", "list", "--service", service, "--environment", stage, "--limit", "1", "--json")[0];
}

async function apply() {
  // The environment-scoped project token selects the target. Check its ID
  // against the release job before allowing even a no-change ownership claim.
  railway("config", "plan", "--out", file);
  const plan = JSON.parse(readFileSync(file, "utf8"));
  checkPlan(plan, stage, service);
  if (!plan.claim && !plan.changeSet.changes.length) return;

  const pending = query("api", 'query($id: String!) { environmentStagedChanges(environmentId: $id) { patch(decryptVariables: false) } }',
    "--raw-var", "id=" + plan.environmentId);
  if (Object.keys(pending.data.environmentStagedChanges.patch).length) {
    throw new Error("Resolve pending Railway edits before applying Lex configuration");
  }

  const previous = latest();
  const result = query("config", "apply", "--plan", file, "--yes", "--json");
  if (result.status !== "applied" || result.changes.some(c => c.status === "failed")) {
    throw new Error("Railway did not apply the complete Lex plan");
  }
  // Applying service settings can redeploy the previous image. Let that
  // deployment finish before uploading the tested revision with railway up.
  if (result.deploymentId) {
    console.log("Waiting for the Railway configuration deployment");
    for (let attempt = 0; attempt < 60; attempt++) {
      const current = latest();
      if (current.id !== previous.id) {
        if (current.status === "SUCCESS") break;
        if (["FAILED", "CRASHED", "REMOVED", "CANCELED"].includes(current.status)) {
          throw new Error("Railway configuration deployment failed");
        }
      }
      if (attempt === 59) throw new Error("Timed out verifying Railway configuration deployment");
      await sleep(5000);
    }
  }
  railway("config", "plan", "--detailed-exit-code");
}

try {
  await apply();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
