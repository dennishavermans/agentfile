/// <reference types="node" />

/**
 * `agentfile doctor` — analyse whatever agent configuration a repository
 * already has.
 *
 * This runs on repositories that have never used agentfile, which is the point:
 * it has to be useful before anyone adopts anything. It reads, it reports, and
 * it changes nothing on disk. No network, no model calls, and no executing
 * anything it finds.
 */

import {
  alwaysLoadedContext,
  analyzeSkillRouting,
  configuredDirectories,
  type DiscoveryResult,
  formatHuman,
  formatJson,
  hasErrors,
  IMPLEMENTED_LAYERS,
  resolveForPath,
  runValidation,
  summarize,
} from "@agentfile/core";
import chalk from "chalk";
import { logger } from "../logger.js";
import { EXIT_USAGE } from "../report.js";

export interface DoctorOptions {
  /** Directory to analyse. Defaults to the current working directory. */
  root?: string;
  /** `human` (default) or `json`. */
  format?: string;
  /** List every configuration file found, not just a per-platform summary. */
  verbose?: boolean;
}

/** Human-readable byte size. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function reportInventory(result: DiscoveryResult, verbose: boolean, hasFindings: boolean): void {
  const { sources } = result.configuration;

  // A file can look like configuration without being any: a Cursor rule saved
  // as `.md` is never loaded, so it is not a source, yet AGF303 reports it.
  // Saying "No agent configuration found" and stopping there hid that finding
  // in exactly the repository it was written for.
  if (!sources.length && hasFindings) {
    logger.warn("No configuration that an agent loads, but something here looks like it.");
    console.log();
    return;
  }

  if (!sources.length) {
    logger.warn("No agent configuration found.");
    console.log();
    logger.info("Nothing to analyse yet. agentfile looks for files such as:");
    logger.info("  AGENTS.md, CLAUDE.md, .claude/rules/, .claude/skills/, .claude/commands/,");
    logger.info("  .cursor/rules/, .cursor/commands/, .github/copilot-instructions.md, .mcp.json");
    console.log();
    logger.info("Run `agentfile init` to start from a contract instead.");
    return;
  }

  logger.title("Configuration found");

  if (verbose) {
    const width = Math.max(...sources.map((source) => source.path.length));
    for (const source of sources) {
      const size = source.bytes === undefined ? "" : formatBytes(source.bytes);
      console.log(
        `  ${chalk.gray(source.platform.padEnd(10))} ${source.path.padEnd(width)}  ${chalk.gray(
          source.kind.padEnd(18),
        )} ${chalk.gray(size)}`,
      );
    }
    console.log();
    return;
  }

  // Grouped by platform, so a monorepo with fifty rule files stays readable.
  const byPlatform = new Map<string, { files: number; bytes: number; kinds: Set<string> }>();
  for (const source of sources) {
    const entry = byPlatform.get(source.platform) ?? { files: 0, bytes: 0, kinds: new Set<string>() };
    entry.files++;
    entry.bytes += source.bytes ?? 0;
    entry.kinds.add(source.kind);
    byPlatform.set(source.platform, entry);
  }

  for (const [platform, entry] of [...byPlatform].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(
      `  ${chalk.cyan(platform.padEnd(12))} ${formatCount(entry.files, "file").padEnd(10)} ${formatBytes(
        entry.bytes,
      ).padEnd(10)} ${chalk.gray([...entry.kinds].sort().join(", "))}`,
    );
  }
  console.log();
}

function reportContextBudget(result: DiscoveryResult): void {
  const always = alwaysLoadedContext(result.configuration);
  if (!always.instructions.length && !always.alwaysLoadedDirectives) return;

  logger.title("Always-loaded context");

  const { estimate } = always;
  logger.info(
    `${formatCount(always.files.length, "file")}, ${formatBytes(estimate.characters)}, ` +
      `${formatCount(estimate.lines, "line")}`,
  );
  logger.info(`roughly ${estimate.estimatedTokens.toLocaleString("en-US")} tokens ${chalk.gray("(estimated)")}`);

  if (always.alwaysLoadedDirectives) {
    // The verb has to agree too: formatCount pluralises the noun, so without
    // this a repository with one always-loaded rule reads "1 rule apply
    // everywhere" in the first screen of output anyone ever sees.
    const applies = always.alwaysLoadedDirectives === 1 ? "applies" : "apply";
    logger.info(`${formatCount(always.alwaysLoadedDirectives, "rule")} ${applies} everywhere`);
  }

  console.log();
  logger.info(
    chalk.gray(
      "Token counts are estimated from character length, not measured with a\n" +
        "  target tokenizer. Treat them as a relative signal, not an exact figure.",
    ),
  );
  console.log();
}

function reportScopes(result: DiscoveryResult): void {
  const directories = configuredDirectories(result.configuration);
  if (!directories.length) return;

  logger.title("Directory-scoped configuration");

  for (const directory of directories) {
    const effective = resolveForPath(result.configuration, `${directory}/probe`);
    logger.info(
      `${chalk.cyan(directory)} — ${formatCount(effective.instructions.length, "instruction")}, ` +
        `${formatCount(effective.directives.length, "rule")}, ` +
        `${formatCount(effective.skills.length, "skill")} available`,
    );
  }

  console.log();
}

function reportSkillRouting(result: DiscoveryResult): void {
  const signals = analyzeSkillRouting(result.configuration).filter((signal) => signal.problems.length);
  if (!signals.length) return;

  logger.title("Skill routing metadata");

  for (const signal of signals) {
    logger.warn(`${signal.name} ${chalk.gray(`(${signal.file})`)}`);
    for (const problem of signal.problems) {
      logger.info(`  ${problem.message}`);
    }
  }

  console.log();
  logger.info(
    chalk.gray(
      "This measures description quality, not model behaviour. A good description\n" +
        "  makes correct routing likely; it does not guarantee it.",
    ),
  );
  console.log();
}

export async function doctorCommand(options: DoctorOptions = {}): Promise<void> {
  const root = options.root ?? process.cwd();
  const format = options.format ?? "human";

  if (format !== "human" && format !== "json") {
    logger.error(`Unknown format "${format}". Supported formats: human, json.`);
    process.exit(EXIT_USAGE);
    return;
  }

  // Every implemented layer, not a hand-picked subset.
  //
  // `doctor` is the command the README leads with and the one the empty-state
  // message recommends, so it is the full analysis and the narrower verbs are
  // the subsets: `check` for the fast structural pass, `lint` for quality,
  // `audit` for security. That is the shape the comparable tools settled on.
  // Biome, which this repository already uses, runs its security rules at
  // error severity inside the default `biome check` and keeps `lint` and
  // `format` beside it as focused commands.
  //
  // Selecting the layers by hand is how `doctor` came to print "No problems
  // found" over a broken reference and two permission rules that grant
  // arbitrary command execution, each of which a sibling command reported.
  // Going through `runValidation` also means suppressions and configured
  // severity apply here exactly as they do everywhere else.
  const validation = runValidation({ root, layers: IMPLEMENTED_LAYERS });
  const result = validation.discovery;
  const diagnostics = validation.diagnostics;

  if (format === "json") {
    const always = alwaysLoadedContext(result.configuration);
    process.stdout.write(
      `${JSON.stringify(
        {
          root,
          hasContract: result.hasContract,
          platforms: result.platforms,
          sources: result.configuration.sources,
          scan: {
            files: result.scan.files.length,
            ignored: result.scan.ignored,
            truncated: result.scan.truncated,
            // The human output says why; a machine consumer deciding whether to
            // trust an incomplete report needs the same sentence.
            truncationReason: result.scan.truncationReason,
          },
          alwaysLoadedContext: {
            files: always.files,
            characters: always.estimate.characters,
            lines: always.estimate.lines,
            estimatedTokens: always.estimate.estimatedTokens,
            estimateMethod: always.estimate.method,
            alwaysLoadedDirectives: always.alwaysLoadedDirectives,
          },
          skillRouting: analyzeSkillRouting(result.configuration),
          report: JSON.parse(formatJson(diagnostics)),
        },
        null,
        2,
      )}\n`,
    );

    if (hasErrors(diagnostics)) process.exit(1);
    return;
  }

  logger.title("agentfile doctor");
  logger.info(`${root}`);
  logger.info(
    chalk.gray(
      `scanned ${formatCount(result.scan.files.length, "file")}` +
        (result.scan.ignored.length
          ? `, skipped ${formatCount(result.scan.ignored.length, "directory", "directories")}`
          : ""),
    ),
  );
  console.log();

  reportInventory(result, options.verbose ?? false, diagnostics.length > 0);

  if (!result.configuration.sources.length && !diagnostics.length) {
    return;
  }

  reportContextBudget(result);
  reportScopes(result);
  reportSkillRouting(result);

  if (diagnostics.length) {
    logger.title("Problems");
    console.log(formatHuman(diagnostics, { showSummary: false }));
    console.log();
  }

  const counts = summarize(diagnostics);
  if (counts.total === 0) {
    logger.success("No problems found.");
  } else {
    const parts = [
      counts.errors ? `${formatCount(counts.errors, "error")}` : "",
      counts.warnings ? `${formatCount(counts.warnings, "warning")}` : "",
      counts.infos ? `${counts.infos} info` : "",
    ].filter(Boolean);
    logger.warn(parts.join(", "));
  }

  console.log();

  if (hasErrors(diagnostics)) {
    process.exit(1);
  }
}
