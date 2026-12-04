/**
 * Antigravity CLI templates
 *
 * Directory structure:
 *   antigravity/
 *   ├── agents/                 # Sub-agent & plan-review definitions (native Antigravity schema)
 *   ├── hooks/                  # Native Antigravity Python hook script
 *   ├── hooks.json              # Trellis-owned hook groups merged into .agents/hooks.json
 *   └── trellis-herdr.cjs.txt   # Native Herdr fork Q&A / cross-model plan-review hook & CLI
 */

import { createTemplateReader, type AgentTemplate } from "../template-utils.js";
export type { AgentTemplate };

const { listMdAgents, readTemplate, getConfig } = createTemplateReader(
  import.meta.url,
);

export const getAllAgents = (): AgentTemplate[] => listMdAgents();
export const getHooksConfig = (): string => getConfig("hooks.json");
export const getNativeHookScript = (): string =>
  readTemplate("hooks/trellis-antigravity.py");
export const getHerdrHookScript = (): string =>
  readTemplate("trellis-herdr.cjs.txt");
