/**
 * Dead configuration.
 *
 * A glob-scoped rule whose patterns match nothing is invisible: it loads no
 * context, changes no behaviour, and produces no error. It just quietly does
 * not exist. That happens for ordinary reasons — a directory was renamed, a
 * pattern has a typo, a rule was written for code that never landed — and
 * nothing else in the toolchain will ever mention it.
 *
 * Detection is a set intersection against the file list the scan already
 * produced, so it costs nothing extra and cannot disagree with the resolver: the
 * same matcher decides both.
 */

import { join } from "node:path";
import { type Diagnostic, diagnostic, type Location } from "../diagnostics/index.js";
import { type GitIgnore, readRootGitIgnore } from "../discovery/gitignore.js";
import { DEFAULT_IGNORED_DIRECTORIES } from "../discovery/scan.js";
import { governedDirectory } from "../discovery/shared.js";
import type { FileSystem } from "../fs/index.js";
import type { AgentConfiguration, Applicability, Provenance } from "../ir/index.js";
import { matchesPattern, ROOT_PATH } from "../paths/index.js";

interface Candidate {
  kind: string;
  label: string;
  applies: Applicability;
  provenance: Provenance;
}

function candidates(configuration: AgentConfiguration): Candidate[] {
  const found: Candidate[] = [];

  for (const instruction of configuration.instructions) {
    found.push({
      kind: "instructions",
      label: instruction.title ?? instruction.provenance.file,
      applies: instruction.applies,
      provenance: instruction.provenance,
    });
  }

  for (const skill of configuration.skills) {
    found.push({
      kind: "skill",
      label: skill.name,
      applies: skill.applies,
      provenance: skill.provenance,
    });
  }

  // Derived directives inherit their instruction's applicability, so reporting
  // them too would repeat the same finding once per bullet.
  for (const directive of configuration.directives) {
    if (directive.provenance.origin !== "declared") continue;
    found.push({
      kind: "rule",
      label: directive.text,
      applies: directive.applies,
      provenance: directive.provenance,
    });
  }

  return found;
}

/**
 * The part of a glob before its first wildcard.
 *
 * `proto/**` gives `proto`, `src/api/*.ts` gives `src/api`, and `**\/*.ts`
 * gives nothing. That prefix is a real path, so its existence can be settled
 * with a stat even when the file list cannot settle the glob.
 */
export function literalPrefix(pattern: string): string | undefined {
  const segments: string[] = [];
  for (const segment of pattern.split("/")) {
    if (/[*?[\]{}]/.test(segment)) break;
    segments.push(segment);
  }
  const prefix = segments.join("/");
  return prefix.length ? prefix : undefined;
}

export interface DeadPatternOptions {
  /** Absolute project root and filesystem, used when the file list is incomplete. */
  root?: string;
  fs?: FileSystem;
  /** True when the scan stopped early, so the file list proves nothing absent. */
  truncated?: boolean;
}

/**
 * Patterns in a glob-scoped node that no scanned file matches.
 *
 * A pattern matching nothing in the list is only dead if the list is complete.
 * The scan stops after 20,000 files, and on a repository past that a live
 * pattern looks dead: PostHog's `proto/**` and `tach.toml` were both reported
 * as matching nothing while both were sitting on disk.
 *
 * So when the scan truncated, a pattern is only called dead if its literal
 * prefix is also absent from the disk. A pattern with no literal prefix cannot
 * be settled that way and is left alone rather than guessed at.
 */
export function deadPatterns(
  patterns: readonly string[],
  files: readonly string[],
  options: DeadPatternOptions = {},
): string[] {
  const { fs, root } = options;
  let gitignore: GitIgnore | undefined;
  let directories: string[] | undefined;

  return patterns.filter((pattern) => {
    if (files.some((file) => matchesPattern(file, pattern))) return false;
    const prefix = literalPrefix(pattern);

    if (fs && root !== undefined) {
      gitignore ??= readRootGitIgnore(root, fs);
      directories ??= directoriesOf(files);
      if (aimsAtIgnoredFiles(pattern, directories, gitignore)) return false;
    }

    if (fs && root !== undefined && prefix !== undefined) {
      // The scan never enters `build/`, `dist/`, `vendor/` and the rest, so the
      // file list cannot see what is there. ccxt's `.claude/rules/ai-docs.md`
      // names `build/check-ai-docs.ts`, a committed 10 KB file, and was told it
      // matches nothing. Settle such a pattern on disk, as for a truncated scan.
      if (prefix.split("/").some((segment) => SKIPPED_DIRECTORIES.has(segment))) {
        return !fs.exists(join(root, prefix));
      }
    }

    if (!options.truncated || !fs || root === undefined) return true;
    if (prefix === undefined) return false; // nothing checkable; do not accuse
    return !fs.exists(join(root, prefix));
  });
}

const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(DEFAULT_IGNORED_DIRECTORIES);

// True when the files a pattern names are ones the repository's .gitignore
// keeps out of git: generated or compiled code, which exists only after a build.
//
// OpenMetadata scopes a rule to `ingestion/src/metadata/generated/**`, a
// directory its .gitignore excludes. cypress's generated-files.md names
// `packages/*/src/generated/**`, where `/packages/app/src/generated` and two
// siblings are ignored, and `packages/data-context/src/gen/**`, which holds
// `*.gen.ts` files that `*.gen.ts` ignores; the rule itself says "most codegen
// output is gitignored". cypress's runtime-floor rule names `cli/**/*.js`, the
// compiled output of a TypeScript CLI, which `cli/.gitignore` excludes as
// `lib/**/*.js`. Each pattern is right, and matches nothing only because the
// checkout has not been built.
//
// Every probe stays inside the pattern's own directories, so a root entry such
// as `*.log` cannot excuse a pattern for `docs/*`.
function aimsAtIgnoredFiles(pattern: string, directories: readonly string[], gitignore: GitIgnore): boolean {
  if (!GLOB.test(pattern)) return gitignore.ignores(pattern);

  const extension = pattern.match(/(?:^|\/)\*(\.[A-Za-z0-9]+)$/)?.[1];
  for (const directory of patternDirectories(pattern, directories)) {
    if (gitignore.ignores(directory, { directory: true })) return true;

    // A `*.gen.ts` entry only speaks for a directory named for generated code.
    const suffixes = directory.split("/").some((segment) => GENERATED_DIRECTORY.test(segment))
      ? [...gitignore.generatedFileSuffixes]
      : [];
    if (extension) suffixes.push(extension);
    if (!suffixes.length) continue;

    for (const inside of directoriesUnder(directory, pattern, directories)) {
      for (const suffix of suffixes) {
        const probe = `${inside}/agentfile-probe${suffix}`;
        if (matchesPattern(probe, pattern) && gitignore.ignores(probe)) return true;
      }
    }
  }
  return false;
}

const GLOB = /[*?[\]{}]/;
const GENERATED_DIRECTORY = /^_*(?:gen|generated|codegen|autogen|auto-generated)_*$/i;

/** Every directory holding a scanned file, with its ancestors. */
function directoriesOf(files: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      found.add(file.slice(0, slash));
    }
  }
  return [...found];
}

// The directories a pattern's leading part names, with a wildcard in it filled
// in from directories the scan saw: `packages/*/src/generated/**` gives
// `packages/app/src/generated`, `packages/server/src/generated` and so on.
function patternDirectories(pattern: string, directories: readonly string[]): string[] {
  const segments = pattern.split("/");
  let cut = segments.findIndex((segment) => segment.includes("**"));
  if (cut === -1) cut = segments.length - 1; // the last segment names files
  const leading = segments.slice(0, cut);
  if (!leading.length) return [];

  let wild = -1;
  leading.forEach((segment, index) => {
    if (GLOB.test(segment)) wild = index;
  });
  if (wild === -1) return [leading.join("/")];

  const head = leading.slice(0, wild + 1).join("/");
  const tail = leading.slice(wild + 1).join("/");
  return directories
    .filter((directory) => directory.split("/").length === wild + 1 && matchesPattern(directory, head))
    .slice(0, 200)
    .map((directory) => (tail ? `${directory}/${tail}` : directory));
}

/** The directory itself, and when the pattern spans `**`, every scanned directory below it. */
function directoriesUnder(directory: string, pattern: string, directories: readonly string[]): string[] {
  if (!pattern.includes("**")) return [directory];
  const prefix = `${directory}/`;
  return [directory, ...directories.filter((candidate) => candidate.startsWith(prefix)).slice(0, 500)];
}

/**
 * Note appended to every AGF303 explanation.
 *
 * The scan skips generated and vendored directories, so a pattern aimed at
 * `dist/` looks dead here. Saying so is cheaper than a developer wondering
 * whether the tool is wrong.
 */
const SCAN_CAVEAT =
  "Reachability is measured against the files in this repository right now, and the scan skips generated and vendored directories. A pattern for code that does not exist yet will show up here.";

export interface ReachabilityOptions {
  /** Project-relative paths of every file the scan found. */
  files: readonly string[];
  /** Absolute project root, so an incomplete scan can be checked against disk. */
  root?: string;
  fs?: FileSystem;
  /** True when the scan stopped early. */
  truncated?: boolean;
}

/**
 * Every way a pattern might be read, where the platforms leave it open.
 *
 * A rule in a nested configuration directory can count its globs from that
 * directory or from the repository root, and which one each tool does has not
 * been measured. mastra's `packages/playground-ui/.cursor/rules/frontend.mdc`
 * and ray's `python/ray/data/.claude/rules/*.md` write root-relative globs;
 * vscode's `extensions/copilot/.github/instructions/*.md` writes them relative
 * to `extensions/copilot`. A glob with no slash, such as label-studio's
 * `tailwind.config.js`, may match at the root only or at any depth. A pattern
 * is reported only when it matches nothing under every reading.
 */
function readingsOf(pattern: string, provenance: Provenance): string[] {
  // agentfile's own contract defines its glob base; only other tools' files are open to reading.
  if (provenance.platform === "agentfile") return [pattern];
  const readings = [pattern];
  const governed = governedDirectory(provenance.file);
  if (governed !== ROOT_PATH) {
    const prefix = `${governed}/`;
    readings.push(pattern.startsWith(prefix) ? pattern.slice(prefix.length) : `${prefix}${pattern}`);
  }
  for (const reading of [...readings]) {
    const local =
      governed !== ROOT_PATH && reading.startsWith(`${governed}/`) ? reading.slice(governed.length + 1) : reading;
    if (!local.includes("/") && !local.startsWith("**")) {
      readings.push(local === reading ? `**/${reading}` : `${governed}/**/${local}`);
    }
  }
  return [...new Set(readings)];
}

/** AGF303 findings for glob-scoped configuration that matches nothing. */
export function unreachableDiagnostics(configuration: AgentConfiguration, options: ReachabilityOptions): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const candidate of candidates(configuration)) {
    if (candidate.applies.kind !== "paths") continue;
    const { patterns } = candidate.applies;
    if (!patterns.length) continue;

    const readings = new Map(patterns.map((pattern) => [pattern, readingsOf(pattern, candidate.provenance)]));
    const deadReadings = new Set(
      deadPatterns([...new Set([...readings.values()].flat())], options.files, {
        root: options.root,
        fs: options.fs,
        truncated: options.truncated,
      }),
    );
    const dead = patterns.filter((pattern) =>
      (readings.get(pattern) ?? [pattern]).every((reading) => deadReadings.has(reading)),
    );
    if (!dead.length) continue;

    const location: Location = { file: candidate.provenance.file, line: candidate.provenance.line };
    const allDead = dead.length === patterns.length;

    diagnostics.push(
      diagnostic({
        code: "AGF303",
        message: allDead
          ? `${candidate.kind} "${candidate.label}" never applies: no file matches ${dead.join(", ")}`
          : `${candidate.kind} "${candidate.label}" has ${
              dead.length === 1 ? "a pattern that matches" : `${dead.length} patterns that match`
            } no file: ${dead.join(", ")}`,
        explanation: allDead
          ? `Nothing in the repository matches any of this configuration's patterns, so it is never loaded and never has any effect.\n\n${SCAN_CAVEAT}`
          : `The remaining patterns still match, so this configuration does load — but the dead patterns cover nothing, which usually means a rename or a typo.\n\n${SCAN_CAVEAT}`,
        suggestion: allDead
          ? "Correct the patterns to match the code this is meant to govern, or remove the configuration."
          : `Correct or remove ${dead.length === 1 ? "the dead pattern" : "the dead patterns"}.`,
        location,
        data: {
          kind: candidate.kind,
          label: candidate.label,
          deadPatterns: dead.join(","),
          patterns: patterns.join(","),
        },
      }),
    );
  }

  return diagnostics;
}

/**
 * Rule files Cursor never loads.
 *
 * Cursor's rules system reads `.mdc` files from `.cursor/rules` and skips a
 * `.md` file there, with or without frontmatter. Nothing reports it, so a rule
 * saved under the wrong extension looks configured and does nothing.
 *
 * Measured on Cursor CLI 2026.11.22 with a codeword in an always-apply rule,
 * twice per arm, and no tool call in any run, so a codeword could only come
 * from loaded context: followed both times as `.mdc`, never as `.md` with the
 * same frontmatter, never as plain Markdown. Cursor's rules documentation says
 * the same.
 *
 * `README.md` and `AGENTS.md` are left alone. A README in the rules folder is
 * documentation nobody expects to load, and an `AGENTS.md` is a different kind
 * of file whose loading from that folder was not measured.
 */
const CURSOR_RULES_DIRECTORY = ".cursor/rules";
const NOT_A_RULE = new Set(["readme.md", "agents.md"]);

// A rule kept as a folder: `.cursor/rules/<name>/RULE.md`. Arize's phoenix
// uses that layout in nine places. Only loose `.md` files were measured (not
// loaded); the folder form was not, so it is not reported until it is.
function isRuleFolder(file: string): boolean {
  if (!file.endsWith("/RULE.md")) return false;
  const parent = file.slice(0, file.lastIndexOf("/"));
  const grandparent = parent.slice(0, parent.lastIndexOf("/"));
  return grandparent === CURSOR_RULES_DIRECTORY || grandparent.endsWith(`/${CURSOR_RULES_DIRECTORY}`);
}

/** AGF303 findings for `.md` files in a `.cursor/rules` directory. */
export function ignoredRuleFileDiagnostics(files: readonly string[]): Diagnostic[] {
  return files
    .filter(
      (file) =>
        file.endsWith(".md") &&
        (file.startsWith(`${CURSOR_RULES_DIRECTORY}/`) || file.includes(`/${CURSOR_RULES_DIRECTORY}/`)) &&
        !NOT_A_RULE.has(file.slice(file.lastIndexOf("/") + 1).toLowerCase()) &&
        !isRuleFolder(file),
    )
    .map((file) => {
      const renamed = `${file.slice(0, -".md".length)}.mdc`;
      return diagnostic({
        code: "AGF303",
        message: `Cursor rule "${file}" never applies: Cursor loads only .mdc files from .cursor/rules`,
        explanation:
          "Cursor's rules system reads `.mdc` files in `.cursor/rules` and skips a `.md` file there, " +
          "frontmatter or not, so this rule never reaches the agent and nothing says so. Measured on " +
          "Cursor CLI 2026.11.22: an always-apply rule was followed every time as `.mdc` and never as `.md`.",
        suggestion:
          `Rename it to ${renamed}. Cursor then reads its frontmatter, and without alwaysApply, globs ` +
          "or description the rule is manual-only. For plain Markdown guidance, use AGENTS.md instead.",
        location: { file, line: 1 },
        data: { kind: "Cursor rule", label: file, reason: "extension" },
      });
    });
}

/**
 * Markdown files sitting loose in a Claude Code skills directory.
 *
 * Claude Code loads a skill from a folder: `.claude/skills/<name>/SKILL.md`. A
 * Markdown file placed directly in `.claude/skills/` is not a skill, with or
 * without frontmatter, and nothing says so. glances keeps seventeen skills that
 * way, and its settings.json lists eight of them under a `skills` key Claude
 * Code does not read; none of the seventeen ever loads.
 *
 * Measured on Claude Code 2.1.345, from the skill list in the session's init
 * event: a control `ctlskill/SKILL.md` loaded; `flatfm.md` with name and
 * description frontmatter, a plain `flatplain.md`, and a bare
 * `.claude/skills/SKILL.md` did not. Loose files in `.claude/commands/` did
 * load, as slash commands, with or without frontmatter.
 *
 * Left alone: README-style files, `AGENTS.md` and `CLAUDE.md` (documentation of
 * the folder, as in 16 of the 29 repositories found with loose files there), and
 * any file a loaded skill, instruction, command or subagent mentions by name,
 * which makes it a shared page rather than a skill that failed to load.
 */
const CLAUDE_SKILLS_DIRECTORY = ".claude/skills";
const NOT_A_SKILL = new Set(["agents.md", "claude.md"]);

/** AGF303 findings for `.md` files placed directly in a `.claude/skills` directory. */
export function unloadedSkillFileDiagnostics(
  files: readonly string[],
  configuration: AgentConfiguration,
): Diagnostic[] {
  const loose = files.filter((file) => {
    const slash = file.lastIndexOf("/");
    const directory = slash === -1 ? "" : file.slice(0, slash);
    const name = file.slice(slash + 1).toLowerCase();
    if (directory !== CLAUDE_SKILLS_DIRECTORY && !directory.endsWith(`/${CLAUDE_SKILLS_DIRECTORY}`)) return false;
    if (!name.endsWith(".md")) return false;
    return !name.includes("readme") && !NOT_A_SKILL.has(name);
  });
  if (!loose.length) return [];

  const loaded = [
    ...configuration.instructions.map((entry) => entry.body),
    ...configuration.skills.map((entry) => entry.body),
    ...configuration.commands.map((entry) => entry.body),
    ...configuration.subagents.map((entry) => entry.body),
  ].join("\n");

  return loose
    .filter((file) => !loaded.includes(file.slice(file.lastIndexOf("/") + 1)))
    .map((file) => {
      const slash = file.lastIndexOf("/");
      const directory = file.slice(0, slash);
      const stem = file.slice(slash + 1, -".md".length);
      const slug =
        stem
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .replace(/^skill-(?=.)/, "") || "name";
      const asSkill = stem.toUpperCase() === "SKILL" ? `${directory}/<name>/SKILL.md` : `${directory}/${slug}/SKILL.md`;
      const commands = `${directory.slice(0, -"skills".length)}commands/${slug}.md`;

      return diagnostic({
        code: "AGF303",
        message: `Skill file "${file}" is never loaded: Claude Code reads a skill only from ${CLAUDE_SKILLS_DIRECTORY}/<name>/SKILL.md`,
        explanation:
          "Claude Code looks for one folder per skill, each holding a SKILL.md. A Markdown file placed directly " +
          "in the skills directory is skipped, with frontmatter or without, and no warning is shown, so the " +
          "skill looks configured and is never offered. Measured on Claude Code 2.1.345: a SKILL.md in its own " +
          "folder loaded, while a loose .md file with name and description frontmatter, a plain one, and a " +
          "SKILL.md placed directly in the skills directory did not.",
        suggestion:
          `Move it to ${asSkill} and give it name and description frontmatter. ` +
          `To keep it as a command you type yourself instead, move it to ${commands}: loose files there load as slash commands.`,
        location: { file, line: 1 },
        data: { kind: "Claude Code skill", label: file, reason: "layout" },
      });
    });
}
