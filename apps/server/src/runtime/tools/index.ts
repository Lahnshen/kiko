import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { transientRetries } from "../resilience.js";
import { createAutomationTools } from "./automation.js";
import { createBackendTools } from "./backend.js";
import { createComputerTools } from "./computer.js";
import { createConnectTools } from "./connect.js";
import { createCoreTools } from "./core.js";
import { createFileTools } from "./files.js";
import { OwnerAnswer, type HistoryExcerpt, type OwnerAsk, type KikoToolsDeps } from "./helpers.js";
import { createPromptSections, createRuntimeHooks } from "./prompts.js";
import { createScriptTools } from "./scripts.js";
import { createUiTools } from "./ui.js";

export { OwnerAnswer, type HistoryExcerpt, type OwnerAsk, type KikoToolsDeps };

export function createKikoExtension(deps: KikoToolsDeps, selfhost?: Fetcher): Extension {
  return defineExtension({
    name: "kiko.core",
    tools: [
      ...createCoreTools(deps),
      ...createFileTools(deps),
      ...(selfhost ? createComputerTools(deps, selfhost) : []),
      ...createUiTools(deps),
      ...createAutomationTools(deps),
    ],
    sections: createPromptSections(deps, selfhost),
    hooks: [...createRuntimeHooks(deps), transientRetries],
  });
}

export function createScriptsExtension(deps: KikoToolsDeps): Extension {
  return defineExtension({
    name: "kiko.scripts",
    tools: createScriptTools(deps),
  });
}

export function createBackendAccessExtension(deps: KikoToolsDeps): Extension {
  return defineExtension({
    name: "kiko.backend",
    tools: [
      ...createBackendTools(deps),
      ...createConnectTools(deps),
    ],
  });
}
