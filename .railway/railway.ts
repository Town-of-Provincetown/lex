import { defineRailway, project, service, volume } from "railway/iac";

// Only the app and its existing backup mount belong to Lex. PostgreSQL stays separate.
export const partial = "lex";

export const targets = [
  { name: "development", id: "9d385b53-e12c-4436-a50e-f3d7a65f3cc3", app: "lex-development" },
  { name: "staging", id: "10bb5baf-d520-42c9-8c5d-4ec301bc46bd", app: "lex-staging" },
  { name: "production", id: "7fef1070-6d65-413d-b894-49f68875d969", app: "lex" },
];

export default defineRailway((ctx) => {
  const target = targets.find(({ name, id }) => name === ctx.environment && id === ctx.environmentId);
  if (!target) throw new Error("Unknown Lex environment");

  // Omitting an existing mount would detach it, even in a named partial.
  const backups = target.name === "production"
    ? volume("lex-volume", { region: "us-east4-eqdc4a", sizeMB: 50000 })
    : undefined;
  const app = service(target.app, {
    // Railway detects the root Dockerfile. CI checks the deployment manifest
    // because the stored service builder stays RAILPACK.
    build: { buildEnvironment: "V3" },
    replicas: { "us-east4-eqdc4a": 1 },
    volumeMounts: backups ? { "/data": backups } : undefined,
    deploy: {
      healthcheckPath: "/readyz",
      healthcheckTimeout: 60,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
    },
  });

  return project("lex", {
    id: "337a26cc-8d53-40f7-ac12-e93bf1c53d0f",
    variables: { managed: false },
    resources: backups ? [app, backups] : [app],
  });
});
