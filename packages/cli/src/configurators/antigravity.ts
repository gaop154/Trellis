import fs from "node:fs";
import path from "node:path";
import { AI_TOOLS } from "../types/ai-tools.js";
import {
  getAllAgents,
  getHooksConfig,
  getNativeHookScript,
} from "../templates/antigravity/index.js";
import { computeHash } from "../utils/template-hash.js";
import {
  applyPullBasedPreludeMarkdown,
  collectBothTemplates,
  collectSkillTemplates,
  renderTemplateMap,
  resolveAllAsSkillsNeutral,
  resolveBundledSkills,
  resolvePlaceholders,
  resolveSkillsNeutral,
  writeTemplateMap,
} from "./shared.js";

export const ANTIGRAVITY_HOOKS_PATH = ".agents/hooks.json";
export const ANTIGRAVITY_NATIVE_HOOK_PATH =
  ".agents/hooks/trellis-antigravity.py";
export const ANTIGRAVITY_HOOK_GROUP_NAME = "trellis";
export const ANTIGRAVITY_HOOK_GROUP_NAMES = [
  ANTIGRAVITY_HOOK_GROUP_NAME,
] as const;

const COMMAND_SKILL_ALIASES: Record<string, string> = {
  "trellis-continue": "trellis-antigravity-continue",
  "trellis-finish-work": "trellis-antigravity-finish-work",
};

/**
 * Rename a command-as-skill frontmatter `name:` field so Antigravity's
 * host-specific command entrypoints live beside (never clobbering) Codex's
 * shared `.agents/skills/trellis-continue/SKILL.md` / `trellis-finish-work`.
 */
function renameSkillFrontmatter(content: string, newName: string): string {
  return content.replace(/^(---\r?\nname:\s*)([^\r\n]+)/, `$1${newName}`);
}

/**
 * The Antigravity CLI file set — written at init and diffed by `trellis update`.
 * - .agents/skills/ — shared workflow + bundled skills rendered via the neutral
 *   resolver (byte-identical with Codex/Gemini/Pi), plus Antigravity-namespaced
 *   command skills (`trellis-antigravity-continue`, `trellis-antigravity-finish-work`).
 * - .agents/agents/ — native Antigravity CLI custom agent definitions with real
 *   tool names (`read_file`/`write_file`/`edit_file`/`run_command`), `model: inherit`,
 *   and pull-based fallback prelude on implement/check.
 * - .agents/hooks/trellis-antigravity.py — native Python hook (`SessionStart`,
 *   `PreInvocation`, `PreToolUse`).
 * - .agents/hooks.json — Trellis-owned named group (`"trellis"`), merged on
 *   write/update so user hooks and unknown top-level JSON keys stay intact.
 */
export function collectAntigravityTemplates(): Map<string, string> {
  const files = new Map<string, string>();
  const ctx = AI_TOOLS.antigravity.templateContext;

  // 1. Shared workflow + bundled skills (neutral rendering = byte-identical with Pi/Codex/Gemini)
  for (const [filePath, content] of collectSkillTemplates(
    ".agents/skills",
    resolveSkillsNeutral(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }

  // 2. Command skills under Antigravity-specific directory names to avoid
  //    clobbering Codex's `.agents/skills/trellis-continue/SKILL.md`.
  const allSkills = resolveAllAsSkillsNeutral(ctx);
  for (const skill of allSkills) {
    const alias = COMMAND_SKILL_ALIASES[skill.name];
    if (!alias) continue;
    files.set(
      `.agents/skills/${alias}/SKILL.md`,
      renameSkillFrontmatter(skill.content, alias),
    );
  }

  // 3. Native custom agents (pull-based prelude on implement/check; research untouched)
  for (const agent of applyPullBasedPreludeMarkdown(getAllAgents())) {
    files.set(`.agents/agents/${agent.name}.md`, agent.content);
  }

  // 4. Native Antigravity Python hook + merged hooks.json group
  files.set(ANTIGRAVITY_NATIVE_HOOK_PATH, getNativeHookScript());
  files.set(ANTIGRAVITY_HOOKS_PATH, resolvePlaceholders(getHooksConfig()));

  return files;
}

/**
 * Merge only the Trellis-owned named groups (`"trellis"` and `"trellis-herdr"`)
 * into an existing `.agents/hooks.json`, preserving all user hook groups and
 * unknown JSON keys. Mutates `files` in place. Shared by both
 * `configureAntigravity` (init/reinit) and `commands/update.ts:collectTemplateFiles`
 * so repeated updates stay byte-stable.
 */
export function mergeAntigravityHooksJson(
  cwd: string,
  files: Map<string, string>,
): void {
  const freshRaw = files.get(ANTIGRAVITY_HOOKS_PATH);
  if (!freshRaw) return;

  const hooksFilePath = path.join(cwd, ...ANTIGRAVITY_HOOKS_PATH.split("/"));
  if (!fs.existsSync(hooksFilePath)) return;

  try {
    const existingParsed: unknown = JSON.parse(
      fs.readFileSync(hooksFilePath, "utf-8"),
    );
    if (
      !existingParsed ||
      typeof existingParsed !== "object" ||
      Array.isArray(existingParsed)
    ) {
      return;
    }

    const freshParsed: unknown = JSON.parse(freshRaw);
    if (
      !freshParsed ||
      typeof freshParsed !== "object" ||
      Array.isArray(freshParsed)
    ) {
      return;
    }

    const existingObj = existingParsed as Record<string, unknown>;
    const freshObj = freshParsed as Record<string, unknown>;
    const hadDeprecated = Object.prototype.hasOwnProperty.call(
      existingObj,
      "trellis-herdr",
    );
    const { "trellis-herdr": _deprecatedHerdr, ...restExisting } = existingObj;
    void _deprecatedHerdr;
    const merged: Record<string, unknown> = { ...restExisting };
    let updated = hadDeprecated;
    for (const group of ANTIGRAVITY_HOOK_GROUP_NAMES) {
      if (Object.prototype.hasOwnProperty.call(freshObj, group)) {
        merged[group] = freshObj[group];
        updated = true;
      }
    }
    if (!updated) return;

    files.set(ANTIGRAVITY_HOOKS_PATH, `${JSON.stringify(merged, null, 2)}\n`);
  } catch {
    // Invalid local JSON is left for the normal conflict path rather than
    // silently overwritten.
  }
}

/**
 * Configure Antigravity CLI by rendering `collectAntigravityTemplates`,
 * merging `.agents/hooks.json` in place, and writing through `writeTemplateMap`.
 */
export async function configureAntigravity(cwd: string): Promise<void> {
  const files = renderTemplateMap(collectAntigravityTemplates());
  mergeAntigravityHooksJson(cwd, files);
  await writeTemplateMap(cwd, files);
}

// =============================================================================
// Legacy `.agent/` classification & upgrade detection (read-only)
// =============================================================================

export interface LegacyAntigravityReport {
  exists: boolean;
  /** Legacy `.agent/` files matching recorded template hash or legacy template bytes */
  official: string[];
  /** Legacy `.agent/` Trellis-managed paths edited by the user */
  modified: string[];
  /** Unrecognized files under `.agent/` owned by the user or another tool */
  unknown: string[];
  /** True when user-modified or unknown `.agent/` files require review */
  hasConflicts: boolean;
}

function collectLegacyAntigravityReferenceTemplates(): Map<string, string> {
  return renderTemplateMap(
    collectBothTemplates(
      {
        cmdRefPrefix: "/",
        executorAI: "Bash scripts or file reads",
        userActionLabel: "Workflows",
        agentCapable: false,
        hasHooks: false,
        cliFlag: "antigravity",
      },
      (n) => `.agent/workflows/${n}.md`,
      ".agent/skills",
    ),
  );
}

function walkLegacyDir(root: string, relBase: string): string[] {
  const absDir = path.join(root, ...relBase.split("/"));
  if (!fs.existsSync(absDir)) return [];
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = `${relBase}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...walkLegacyDir(root, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

/**
 * Classify files under legacy `.agent/` without deleting or modifying anything.
 * Distinguishes official Trellis legacy files, user-modified legacy files, and
 * unknown user files so migration surfaces reviewable conflicts instead of
 * silently double-installing or deleting user customizations.
 */
export function classifyLegacyAntigravityDir(
  cwd: string,
  hashes: Record<string, string>,
): LegacyAntigravityReport {
  const legacyFiles = walkLegacyDir(cwd, ".agent");
  if (legacyFiles.length === 0) {
    return {
      exists: false,
      official: [],
      modified: [],
      unknown: [],
      hasConflicts: false,
    };
  }

  const referenceTemplates = collectLegacyAntigravityReferenceTemplates();
  const official: string[] = [];
  const modified: string[] = [];
  const unknown: string[] = [];

  for (const relPath of legacyFiles) {
    let content = "";
    try {
      content = fs.readFileSync(path.join(cwd, ...relPath.split("/")), "utf-8");
    } catch {
      unknown.push(relPath);
      continue;
    }

    const diskHash = computeHash(content);
    const trackedHash = hashes[relPath];
    const refContent = referenceTemplates.get(relPath);

    if (
      (trackedHash !== undefined && trackedHash === diskHash) ||
      (refContent !== undefined && refContent === content)
    ) {
      official.push(relPath);
    } else if (trackedHash !== undefined || refContent !== undefined) {
      modified.push(relPath);
    } else {
      unknown.push(relPath);
    }
  }

  return {
    exists: true,
    official,
    modified,
    unknown,
    hasConflicts: modified.length > 0 || unknown.length > 0,
  };
}

/**
 * Detect whether a project has a legacy `.agent/` Antigravity Trellis install
 * that has not yet been upgraded to `.agents/hooks/trellis-antigravity.py`.
 */
export function hasLegacyAntigravityInstall(
  cwd: string,
  hashes: Record<string, string>,
): boolean {
  if (
    fs.existsSync(path.join(cwd, ...ANTIGRAVITY_NATIVE_HOOK_PATH.split("/")))
  ) {
    return false;
  }
  const hasTrackedLegacy = Object.keys(hashes).some(
    (key) =>
      key.startsWith(".agent/workflows/") || key.startsWith(".agent/skills/"),
  );
  if (hasTrackedLegacy) return true;

  const report = classifyLegacyAntigravityDir(cwd, hashes);
  return report.official.length > 0 || report.modified.length > 0;
}
