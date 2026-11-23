import { vi } from "vitest";

const MODULE_IMPORTS = {
  "inject/core/api-prefix.js": () => import("../../inject/core/api-prefix.js"),
  "inject/naming/naming-engine.js": () => import("../../inject/naming/naming-engine.js"),
  "inject/naming/node-create-defaults.js": () => import("../../inject/naming/node-create-defaults.js"),
  "inject/project-map/node-constants.js": () => import("../../inject/project-map/node-constants.js"),
  "inject/project-map/issues.js": () => import("../../inject/project-map/issues.js"),
  "inject/project-map/structured-json.js": () => import("../../inject/project-map/structured-json.js"),
};

/**
 * Load an IIFE browser script through Vite so v8 coverage instruments the source file.
 * @param {string} relativePath
 */
export async function loadIifeModule(relativePath) {
  const loader = MODULE_IMPORTS[relativePath];
  if (!loader) {
    throw new Error(`Unknown IIFE module for coverage import: ${relativePath}`);
  }
  vi.resetModules();
  await loader();
  return window.__CCP__;
}
