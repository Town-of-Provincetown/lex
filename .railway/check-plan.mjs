import { isDeepStrictEqual } from "node:util";
import { partial, targets } from "./railway.ts";

// Check the actual patch, including both sides of each update. A "safe"
// Railway change may still create resources or alter another service.
export function checkPlan(plan, stage, service) {
  const target = targets.find(t => t.name === stage && t.app === service);
  const address = "service." + service;
  const resources = stage === "production" ? [address, "volume.lex-volume"] : [address];
  const set = plan.changeSet;
  if (!target || plan.environmentId !== target.id || plan.destructive !== false ||
      set.partial !== partial || !isDeepStrictEqual([...set.declared].sort(), resources)) {
    throw new Error("Unexpected Railway environment, ownership or destructive plan");
  }

  // Railway omits platform defaults on one side of the comparison.
  function otherSettings(field, settings) {
    if (field === "build") {
      const { builder, ...rest } = settings;
      return rest;
    }
    const { healthcheckPath, healthcheckTimeout, restartPolicyType, restartPolicyMaxRetries, ...rest } = settings;
    return { runtime: "V2", ipv6EgressEnabled: false, useLegacyStacker: false, ...rest };
  }

  for (const change of set.changes) {
    const { field, before, after } = change;
    if (change.kind !== "resource.update" || change.severity !== "safe" ||
        change.address !== address || !["build", "deploy"].includes(field) ||
        !isDeepStrictEqual(otherSettings(field, before), otherSettings(field, after))) {
      throw new Error("Railway plan exceeds the Lex builder, health check and restart settings");
    }
  }
}
