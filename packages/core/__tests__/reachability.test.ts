import { describe, expect, it } from "vitest";
import { memoryFileSystem } from "../src/fs/index.ts";
import { ALWAYS, appliesToPaths, emptyConfiguration, nodeId } from "../src/ir/index.ts";
import {
  deadPatterns,
  ignoredRuleFileDiagnostics,
  unloadedSkillFileDiagnostics,
  unreachableDiagnostics,
} from "../src/resolver/index.ts";

function configurationWith(patterns: string[], file = ".claude/rules/api.md") {
  const configuration = emptyConfiguration("/repo");
  const provenance = { file, line: 2, platform: "claude", scope: "project" as const, origin: "declared" as const };

  configuration.instructions.push({
    id: nodeId("instruction", provenance),
    title: file,
    body: "Validate every input.",
    applies: patterns.length ? appliesToPaths(patterns) : ALWAYS,
    provenance,
  });

  return configuration;
}

describe("deadPatterns", () => {
  it("returns the patterns nothing matches", () => {
    expect(deadPatterns(["src/**", "packages/legacy/**"], ["src/index.ts"])).toEqual(["packages/legacy/**"]);
  });

  it("returns nothing when every pattern matches", () => {
    expect(deadPatterns(["src/**"], ["src/index.ts"])).toEqual([]);
  });

  it("uses the same matcher as the resolver, including its dot-directory rule", () => {
    // A leading * does not match a leading dot, which is documented behaviour
    // pinned by the path tests. Reachability must agree with it.
    expect(deadPatterns(["**/*.md"], [".claude/rules/api.md"])).toEqual(["**/*.md"]);
  });
});

describe("unreachableDiagnostics", () => {
  it("reports configuration whose every pattern is dead", () => {
    const [found] = unreachableDiagnostics(configurationWith(["packages/legacy/**"]), {
      files: ["src/index.ts", ".claude/rules/api.md"],
    });

    expect(found.code).toBe("AGF303");
    expect(found.severity).toBe("warning");
    expect(found.message).toContain("never applies");
    expect(found.location).toEqual({ file: ".claude/rules/api.md", line: 2 });
    expect(found.data?.deadPatterns).toBe("packages/legacy/**");
  });

  it("distinguishes a partly dead pattern list from one that never applies", () => {
    const [found] = unreachableDiagnostics(configurationWith(["src/**", "packages/legacy/**"]), {
      files: ["src/index.ts"],
    });

    expect(found.message).toContain("a pattern that matches no file");
    expect(found.message).not.toContain("never applies");
    expect(found.explanation).toContain("still match");
  });

  it("says that the scan skips generated directories, so the reader is not left guessing", () => {
    const [found] = unreachableDiagnostics(configurationWith(["dist/**"]), { files: ["src/index.ts"] });
    expect(found.explanation).toContain("skips generated and vendored directories");
  });

  it("reports nothing for configuration that is not glob-scoped", () => {
    expect(unreachableDiagnostics(configurationWith([]), { files: ["src/index.ts"] })).toEqual([]);
  });

  it("reports nothing when the patterns match", () => {
    expect(unreachableDiagnostics(configurationWith(["src/**"]), { files: ["src/index.ts"] })).toEqual([]);
  });

  it("reports a skill whose path scope matches nothing", () => {
    const configuration = emptyConfiguration("/repo");
    const provenance = {
      file: "apps/legacy/ai/contract.yaml",
      platform: "agentfile",
      scope: "directory" as const,
      origin: "declared" as const,
    };
    configuration.skills.push({
      id: nodeId("skill", provenance, "migrate-legacy"),
      name: "migrate-legacy",
      description: "Migrate a legacy screen",
      body: "",
      resources: [],
      applies: appliesToPaths(["apps/legacy/**"]),
      provenance,
    });

    const [found] = unreachableDiagnostics(configuration, { files: ["apps/web/index.ts"] });
    expect(found.code).toBe("AGF303");
    expect(found.message).toContain('skill "migrate-legacy"');
  });

  it("does not repeat a finding once per derived bullet", () => {
    const configuration = configurationWith(["packages/legacy/**"]);
    const provenance = {
      file: ".claude/rules/api.md",
      line: 4,
      platform: "claude",
      scope: "project" as const,
      origin: "derived" as const,
    };
    configuration.directives.push({
      id: nodeId("directive", provenance, "derived-0"),
      text: "Validate every input",
      applies: appliesToPaths(["packages/legacy/**"]),
      provenance,
    });

    expect(unreachableDiagnostics(configuration, { files: ["src/index.ts"] })).toHaveLength(1);
  });
});

describe("ignoredRuleFileDiagnostics", () => {
  it("reports a .md file in .cursor/rules and names the .mdc it should be", () => {
    const [found] = ignoredRuleFileDiagnostics([".cursor/rules/align.md", "src/index.ts"]);

    expect(found.code).toBe("AGF303");
    expect(found.severity).toBe("warning");
    expect(found.message).toBe(
      'Cursor rule ".cursor/rules/align.md" never applies: Cursor loads only .mdc files from .cursor/rules',
    );
    expect(found.location).toEqual({ file: ".cursor/rules/align.md", line: 1 });
    expect(found.suggestion).toContain("Rename it to .cursor/rules/align.mdc");
  });

  it("looks wherever discovery reads Cursor rules: nested rule directories and subfolders", () => {
    const found = ignoredRuleFileDiagnostics([
      "packages/api/.cursor/rules/style.md",
      ".cursor/rules/frontend/react.md",
    ]);

    expect(found.map((item) => item.location?.file)).toEqual([
      "packages/api/.cursor/rules/style.md",
      ".cursor/rules/frontend/react.md",
    ]);
  });

  it("leaves .mdc rules, README.md, AGENTS.md and Markdown elsewhere alone", () => {
    expect(
      ignoredRuleFileDiagnostics([
        ".cursor/rules/align.mdc",
        ".cursor/rules/README.md",
        ".cursor/rules/AGENTS.md",
        ".cursor/notes.md",
        ".claude/rules/api.md",
        "docs/cursor/rules/guide.md",
      ]),
    ).toEqual([]);
  });
});

// ─── Precision fixes from the December 2026 repository hunt ────────────────

describe("deadPatterns: paths the scan does not enter", () => {
  it("settles a pattern inside a skipped directory against the disk", () => {
    // ccxt .claude/rules/ai-docs.md names this committed 10 KB file.
    const fs = memoryFileSystem({ "/repo/build/check-ai-docs.ts": "export {};\n" });
    expect(deadPatterns(["build/check-ai-docs.ts"], ["src/index.ts"], { root: "/repo", fs })).toEqual([]);
  });

  it("still reports a pattern inside a skipped directory when nothing is there", () => {
    const fs = memoryFileSystem({ "/repo/src/index.ts": "" });
    expect(deadPatterns(["build/check-ai-docs.ts"], ["src/index.ts"], { root: "/repo", fs })).toEqual([
      "build/check-ai-docs.ts",
    ]);
  });

  it("does not report a pattern for generated code the .gitignore excludes", () => {
    // OpenMetadata .claude/rules/schema-first.md, with its .gitignore line 121.
    const fs = memoryFileSystem({ "/repo/.gitignore": "ingestion/src/metadata/generated/**\n" });
    expect(deadPatterns(["ingestion/src/metadata/generated/**"], ["src/index.ts"], { root: "/repo", fs })).toEqual([]);
  });
});

describe("deadPatterns: generated code behind a wildcard or a naming convention", () => {
  // cypress .claude/rules/generated-files.md, with cypress's root .gitignore lines 95 and 386.
  const fs = memoryFileSystem({
    "/repo/.gitignore": "/packages/app/src/generated\n*.gen.ts\n*.log\n",
  });
  const files = ["packages/app/src/index.ts", "packages/data-context/src/index.ts", "docs/index.md"];

  it("does not report a wildcard pattern whose directory is ignored once filled in", () => {
    expect(deadPatterns(["packages/*/src/generated/**"], files, { root: "/repo", fs })).toEqual([]);
  });

  it("does not report a directory filled by files a generated-name entry ignores", () => {
    expect(deadPatterns(["packages/data-context/src/gen/**"], files, { root: "/repo", fs })).toEqual([]);
  });

  it("does not report compiled output a nested .gitignore excludes", () => {
    // cypress .claude/rules/runtime-floor-user-node.md, with cypress's cli/.gitignore line 25.
    const compiled = memoryFileSystem({ "/repo/cli/.gitignore": "lib/**/*.js\nindex.js\n" });
    const tree = ["cli/lib/cli.ts", "cli/lib/bin/cypress.ts", "cli/package.json"];
    expect(deadPatterns(["cli/**/*.js"], tree, { root: "/repo", fs: compiled })).toEqual([]);
    // fleet's `test/**/*.go`: nothing ignores Go files there, so it stays reported.
    expect(deadPatterns(["test/**/*.go"], ["test/data/x.json"], { root: "/repo", fs: compiled })).toEqual([
      "test/**/*.go",
    ]);
  });

  it("does not let a plain extension entry such as *.log excuse a dead pattern", () => {
    expect(deadPatterns(["docs/ai-gateway/*"], files, { root: "/repo", fs })).toEqual(["docs/ai-gateway/*"]);
  });
});

describe("unloadedSkillFileDiagnostics", () => {
  const configuration = emptyConfiguration("/repo");

  it("reports Markdown files placed directly in .claude/skills", () => {
    // glances keeps seventeen skills this way; three of them here.
    const found = unloadedSkillFileDiagnostics(
      [".claude/settings.json", ".claude/skills/test.md", ".claude/skills/SKILL-plugin.md", ".claude/skills/lint.md"],
      configuration,
    );
    expect(found.map((entry) => entry.code)).toEqual(["AGF303", "AGF303", "AGF303"]);
    expect(found[0].message).toContain(".claude/skills/test.md");
    expect(found[0].suggestion).toContain(".claude/skills/test/SKILL.md");
    expect(found[0].suggestion).toContain(".claude/commands/test.md");
    expect(found[1].suggestion).toContain(".claude/skills/plugin/SKILL.md");
  });

  it("reports a SKILL.md lying directly in the skills directory", () => {
    const [found] = unloadedSkillFileDiagnostics([".claude/skills/SKILL.md"], configuration);
    expect(found.suggestion).toContain(".claude/skills/<name>/SKILL.md");
  });

  it("looks in nested .claude/skills directories too", () => {
    expect(unloadedSkillFileDiagnostics(["apps/web/.claude/skills/review.md"], configuration)).toHaveLength(1);
  });

  it("leaves skills in folders, READMEs, folder instructions and other directories alone", () => {
    expect(
      unloadedSkillFileDiagnostics(
        [
          ".claude/skills/deploy/SKILL.md",
          ".claude/skills/deploy/references/api.md",
          ".claude/skills/README.md",
          ".claude/skills/README.zh.md",
          ".claude/skills/EMIL-SKILLS-README.md",
          ".claude/skills/AGENTS.md",
          ".claude/skills/CLAUDE.md",
          ".claude/commands/review.md",
          ".cursor/skills/review.md",
        ],
        configuration,
      ),
    ).toEqual([]);
  });

  it("leaves a loose page alone when a loaded skill points at it", () => {
    const withSkill = emptyConfiguration("/repo");
    withSkill.skills.push({
      id: "skill:release",
      name: "release",
      description: "Cuts a release.",
      body: "Follow the steps in ../FOLLOW-UPS.md after tagging.",
      resources: [],
      applies: ALWAYS,
      provenance: {
        file: ".claude/skills/release/SKILL.md",
        line: 1,
        platform: "claude",
        scope: "project",
        origin: "declared",
      },
      directory: ".claude/skills/release",
    });
    expect(
      unloadedSkillFileDiagnostics([".claude/skills/release/SKILL.md", ".claude/skills/FOLLOW-UPS.md"], withSkill),
    ).toEqual([]);
  });
});

describe("unreachableDiagnostics: globs whose base no tool documents", () => {
  function nestedRule(file: string, patterns: string[], platform = "cursor") {
    const configuration = emptyConfiguration("/repo");
    const provenance = { file, line: 1, platform, scope: "project" as const, origin: "declared" as const };
    configuration.instructions.push({
      id: nodeId("instruction", provenance),
      title: file,
      body: "Rules.",
      applies: appliesToPaths(patterns),
      provenance,
    });
    return configuration;
  }

  it("does not report a nested rule whose glob matches when read from the root (mastra)", () => {
    // packages/playground-ui/.cursor/rules/frontend.mdc: `globs: packages/playground-ui/src/**`, stored scoped.
    const configuration = nestedRule("packages/playground-ui/.cursor/rules/frontend.mdc", [
      "packages/playground-ui/packages/playground-ui/src/**",
    ]);
    expect(unreachableDiagnostics(configuration, { files: ["packages/playground-ui/src/index.ts"] })).toEqual([]);
  });

  it("does not report a nested rule whose glob matches when read from its own folder (vscode)", () => {
    const configuration = nestedRule(
      "extensions/copilot/.github/instructions/model-prompts.instructions.md",
      ["src/extension/prompts/node/agent/**"],
      "copilot",
    );
    const files = ["extensions/copilot/src/extension/prompts/node/agent/agentPrompt.tsx"];
    expect(unreachableDiagnostics(configuration, { files })).toEqual([]);
  });

  it("does not report a slash-free glob that matches a file further down (label-studio)", () => {
    const configuration = nestedRule(".cursor/rules/tailwind.mdc", ["tailwind.config.js", "tailwind.config.ts"]);
    const [found] = unreachableDiagnostics(configuration, { files: ["web/tailwind.config.js"] });
    expect(found.data?.deadPatterns).toBe("tailwind.config.ts");
  });

  it("still reports a nested rule that matches nothing under either reading", () => {
    const configuration = nestedRule("packages/web/.cursor/rules/x.mdc", ["packages/web/src/legacy/**"]);
    expect(unreachableDiagnostics(configuration, { files: ["packages/web/src/index.ts"] })).toHaveLength(1);
  });
});

describe("ignoredRuleFileDiagnostics: rule folders", () => {
  it("leaves .cursor/rules/<name>/RULE.md alone until that layout is measured (phoenix)", () => {
    expect(
      ignoredRuleFileDiagnostics([".cursor/rules/frontend/RULE.md", "js/app/.cursor/rules/charting/RULE.md"]),
    ).toEqual([]);
    expect(ignoredRuleFileDiagnostics([".cursor/rules/building.md"])).toHaveLength(1);
  });
});
