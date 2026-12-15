import assert from "node:assert/strict";
import test from "node:test";
import { createRailwayContext, project } from "railway/iac";
import configure, { partial, targets } from "./railway.ts";
import { checkPlan } from "./check-plan.mjs";

const projectId = "337a26cc-8d53-40f7-ac12-e93bf1c53d0f";
const apps = { development: "lex-development", staging: "lex-staging", production: "lex" };

for (const [environment, name] of Object.entries(apps)) {
  test(environment + " keeps the release settings and resource boundary", async () => {
    const { id: environmentId } = targets.find(t => t.name === environment);
    const config = await configure(createRailwayContext({ projectId, environment, environmentId }), project);
    assert.equal(config.id, projectId);
    assert.equal(partial, "lex");
    assert.deepEqual(config.variables, { managed: false });
    const [app, volume] = config.resources;
    const addresses = ["service." + name];
    if (environment === "production") {
      addresses.push("volume.lex-volume");
      assert.equal(app.volumeAttachments["lex-volume"].mountPath, "/data");
      assert.deepEqual(volume.config, { region: "us-east4-eqdc4a", sizeMB: 50000 });
    } else {
      assert.equal(app.volumeAttachments, undefined);
    }
    assert.deepEqual(config.resources.map(r => r.address), addresses);
    assert.equal(app.source, undefined);
    assert.equal(app.variables, undefined);
    assert.deepEqual(app.build, { buildEnvironment: "V3" });
    assert.deepEqual(app.deploy, {
      healthcheckPath: "/readyz", healthcheckTimeout: 60,
      restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 5,
      multiRegionConfig: { "us-east4-eqdc4a": { numReplicas: 1 } },
    });
    const plan = { environmentId, destructive: false, changeSet: { partial, declared: addresses, changes: [] } };
    checkPlan(plan, environment, name);
    const update = { kind: "resource.update", severity: "safe", address: app.address, field: "deploy",
      before: { runtime: "V2", multiRegionConfig: app.deploy.multiRegionConfig }, after: app.deploy };
    plan.changeSet.changes = [update];
    checkPlan(plan, environment, name);
    for (const override of [
      { address: "service.Postgres" }, { field: "build" }, { field: "variables" }, { field: "volumeAttachments" },
      { kind: "resource.create" }, { severity: "destructive" },
      { after: { ...app.deploy, startCommand: "unexpected" } },
      { after: { ...app.deploy, multiRegionConfig: {} } },
    ]) {
      plan.changeSet.changes = [{ ...update, ...override }];
      assert.throws(() => checkPlan(plan, environment, name), /exceeds/);
    }
    plan.changeSet.changes = [];
    assert.throws(() => checkPlan({ ...plan, destructive: true }, environment, name));
    assert.throws(() => checkPlan({ ...plan, environmentId: "other" }, environment, name));
  });
}

test("unrecognized environments cannot select the production service", () => {
  assert.throws(() => configure(createRailwayContext({ environment: "preview" }), project), /Unknown Lex/);
  assert.throws(() => configure(createRailwayContext({ environment: "production", environmentId: "other" }), project), /Unknown Lex/);
});
