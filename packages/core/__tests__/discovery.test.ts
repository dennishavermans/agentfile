import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { alwaysLoadedContext, findInstructionOverlap } from "../src/analysis/index.ts";
import { readRootGitIgnore } from "../src/discovery/gitignore.ts";
import {
  checkInstructionImports,
  DEFAULT_IGNORED_DIRECTORIES,
  discover,
  discoverAgentsMd,
  discoverClaudeMd,
  discoverClaudeRules,
  discoverCommands,
  discoverCopilotInstructions,
  discoverCursorRules,
  discoverMcpServers,
  discoverSkills,
  discoverSubagents,
  filesNamed,
  filesUnder,
  findImports,
  governedDirectory,
  scanRepository,
} from "../src/discovery/index.ts";
import { memoryFileSystem } from "../src/fs/index.ts";
import { resolveForPath } from "../src/resolver/index.ts";

const ROOT = "/repo";

function scanOf(files: Record<string, string>) {
  const fs = memoryFileSystem(files);
  return { fs, scan: scanRepository(ROOT, fs) };
}

// ─── Scanning ──────────────────────────────────────────────────────────────

describe("scanRepository", () => {
  it("lists every file as a sorted project-relative path", () => {
    const { scan } = scanOf({
      "/repo/AGENTS.md": "a",
      "/repo/src/index.ts": "b",
      "/repo/apps/web/AGENTS.md": "c",
    });

    expect(scan.files).toEqual(["AGENTS.md", "apps/web/AGENTS.md", "src/index.ts"]);
    expect(scan.truncated).toBe(false);
  });

  it("skips generated and vendored directories", () => {
    const { scan } = scanOf({
      "/repo/AGENTS.md": "a",
      "/repo/node_modules/pkg/AGENTS.md": "b",
      "/repo/dist/AGENTS.md": "c",
      "/repo/coverage/AGENTS.md": "d",
    });

    expect(scan.files).toEqual(["AGENTS.md"]);
    expect(scan.ignored).toEqual(["coverage", "dist", "node_modules"]);
  });

  it("does not skip dot directories that hold agent configuration", () => {
    const { scan } = scanOf({
      "/repo/.claude/CLAUDE.md": "a",
      "/repo/.cursor/rules/main.mdc": "b",
      "/repo/.github/copilot-instructions.md": "c",
      "/repo/.agents/skills/deploy/SKILL.md": "d",
    });

    expect(scan.files).toHaveLength(4);
  });

  it("skips the .git directory", () => {
    const { scan } = scanOf({ "/repo/AGENTS.md": "a", "/repo/.git/config": "b" });
    expect(scan.files).toEqual(["AGENTS.md"]);
  });

  it("reports truncation rather than scanning without bound", () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 30; index++) files[`/repo/file-${index}.md`] = "x";

    const fs = memoryFileSystem(files);
    const scan = scanRepository(ROOT, fs, { maxFiles: 10 });

    expect(scan.truncated).toBe(true);
    expect(scan.files).toHaveLength(10);
    expect(scan.truncationReason).toContain("10 files");
  });

  it("reports truncation when nesting exceeds the depth limit", () => {
    const fs = memoryFileSystem({ "/repo/a/b/c/d/deep.md": "x" });
    const scan = scanRepository(ROOT, fs, { maxDepth: 2 });

    expect(scan.truncated).toBe(true);
    expect(scan.truncationReason).toContain("nesting");
  });

  it("exposes its ignore list so callers can extend it", () => {
    expect(DEFAULT_IGNORED_DIRECTORIES).toContain("node_modules");
    expect(DEFAULT_IGNORED_DIRECTORIES).not.toContain(".claude");
  });
});

describe("scan queries", () => {
  const { scan } = scanOf({
    "/repo/AGENTS.md": "a",
    "/repo/apps/web/AGENTS.md": "b",
    "/repo/.claude/rules/style.md": "c",
    "/repo/apps/web/.claude/rules/api.md": "d",
    "/repo/README.md": "e",
  });

  it("finds files by exact basename", () => {
    expect(filesNamed(scan, "AGENTS.md")).toEqual(["AGENTS.md", "apps/web/AGENTS.md"]);
  });

  it("finds files under a directory at any nesting level", () => {
    expect(filesUnder(scan, [".claude/rules"], ".md")).toEqual([
      ".claude/rules/style.md",
      "apps/web/.claude/rules/api.md",
    ]);
  });
});

// ─── Governed directory ────────────────────────────────────────────────────

describe("governedDirectory", () => {
  it("returns the root for a root-level file", () => {
    expect(governedDirectory("AGENTS.md")).toBe("");
  });

  it("returns the containing directory for a nested instruction file", () => {
    expect(governedDirectory("apps/mobile/AGENTS.md")).toBe("apps/mobile");
  });

  it("walks out of a configuration directory", () => {
    expect(governedDirectory(".claude/CLAUDE.md")).toBe("");
    expect(governedDirectory("apps/web/.claude/rules/api.md")).toBe("apps/web");
    expect(governedDirectory("apps/web/.cursor/rules/api.mdc")).toBe("apps/web");
    expect(governedDirectory(".github/copilot-instructions.md")).toBe("");
  });

  it("walks out of a nested skills directory", () => {
    expect(governedDirectory("apps/mobile/.claude/skills/deploy/SKILL.md")).toBe("apps/mobile");
  });
});

// ─── Imports ───────────────────────────────────────────────────────────────

describe("findImports", () => {
  it("finds a path import", () => {
    expect(findImports("See @docs/git-instructions.md for details.")).toEqual(["docs/git-instructions.md"]);
  });

  it("finds a bare filename import with an extension", () => {
    expect(findImports("@AGENTS.md\n\n## Extra")).toEqual(["AGENTS.md"]);
  });

  it("ignores a mention that is not a path", () => {
    expect(findImports("Ask @claude about it")).toEqual([]);
  });

  it("ignores imports inside an inline code span", () => {
    expect(findImports("Write `@README` to keep it literal")).toEqual([]);
  });

  it("ignores imports inside a fenced code block", () => {
    expect(findImports("```\n@secret/file.md\n```\n")).toEqual([]);
  });

  it("deduplicates and sorts", () => {
    expect(findImports("@b/x.md and @a/y.md and @b/x.md")).toEqual(["a/y.md", "b/x.md"]);
  });

  it("strips trailing sentence punctuation", () => {
    expect(findImports("Read @docs/style.md.")).toEqual(["docs/style.md"]);
  });

  // Biome's CLAUDE.md credits its maintainers as markdown links. The capture
  // used to run through the `](` into the URL, pick up a `/`, and report all
  // twenty-two of them as broken imports.
  it("does not mistake a markdown link for an import", () => {
    expect(findImports("- [Victorien Elvinger @Conaclos](https://github.com/Conaclos)")).toEqual([]);
    expect(findImports("- [@arendjr](https://github.com/arendjr)")).toEqual([]);
  });
});

// ─── AGENTS.md ─────────────────────────────────────────────────────────────

describe("discoverAgentsMd", () => {
  it("reads the root file as unconditional", () => {
    const { fs, scan } = scanOf({ "/repo/AGENTS.md": "# Root rules" });
    const found = discoverAgentsMd(ROOT, scan, fs);

    expect(found.instructions).toHaveLength(1);
    expect(found.instructions[0].body).toBe("# Root rules");
    expect(found.instructions[0].applies).toEqual({ kind: "always" });
    expect(found.instructions[0].provenance).toMatchObject({ platform: "agents-md", scope: "project" });
  });

  it("scopes a nested file to its subtree", () => {
    const { fs, scan } = scanOf({ "/repo/apps/mobile/AGENTS.md": "# Mobile" });
    const [instruction] = discoverAgentsMd(ROOT, scan, fs).instructions;

    expect(instruction.applies).toEqual({ kind: "directory", directory: "apps/mobile" });
    expect(instruction.provenance.scope).toBe("directory");
  });

  it("records the file as a source with its size", () => {
    const { fs, scan } = scanOf({ "/repo/AGENTS.md": "abc" });
    expect(discoverAgentsMd(ROOT, scan, fs).sources[0]).toEqual({
      path: "AGENTS.md",
      platform: "agents-md",
      scope: "project",
      kind: "instructions",
      bytes: 3,
    });
  });
});

// ─── CLAUDE.md ─────────────────────────────────────────────────────────────

describe("checkInstructionImports", () => {
  it("reports an import whose target is not in the repository", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "Follow instructions in @AGENTS.md." });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);

    const [found] = checkInstructionImports(ROOT, instructions, fs);
    expect(found.code).toBe("AGF004");
    expect(found.message).toContain("AGENTS.md");
  });

  // vllm's rust/CLAUDE.md opens with exactly this sentence. The override file
  // is per-developer and the repository deliberately does not carry it, which
  // the text says out loud.
  it("does not report an import the file itself marks as conditional", () => {
    const { fs, scan } = scanOf({
      "/repo/CLAUDE.md": "First, check @AGENTS.override.md if exists.\nThen, follow @AGENTS.md.",
      "/repo/AGENTS.md": "Rules.",
    });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);

    expect(checkInstructionImports(ROOT, instructions, fs)).toEqual([]);
  });

  it("does not let a conditional elsewhere excuse a different import", () => {
    const { fs, scan } = scanOf({
      "/repo/CLAUDE.md": "Check @local.override.md if present.\nAlways read @docs/rules.md.",
    });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);

    const found = checkInstructionImports(ROOT, instructions, fs);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("docs/rules.md");
  });
});

describe("discoverClaudeMd", () => {
  it("reads CLAUDE.md and .claude/CLAUDE.md as project-scoped", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "root", "/repo/.claude/CLAUDE.md": "also root" });
    const found = discoverClaudeMd(ROOT, scan, fs);

    expect(found.instructions).toHaveLength(2);
    for (const instruction of found.instructions) {
      expect(instruction.applies).toEqual({ kind: "always" });
      expect(instruction.provenance.scope).toBe("project");
    }
  });

  it("treats CLAUDE.local.md as personal, local-scoped configuration", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.local.md": "my notes" });
    expect(discoverClaudeMd(ROOT, scan, fs).instructions[0].provenance.scope).toBe("local");
  });

  it("orders local configuration after shared configuration at the same level", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "shared", "/repo/CLAUDE.local.md": "personal" });
    const configuration = {
      ...discoverClaudeMd(ROOT, scan, fs),
      instructions: discoverClaudeMd(ROOT, scan, fs).instructions,
    };

    const effective = resolveForPath(
      { ...emptyConfigurationFor(ROOT), instructions: configuration.instructions },
      "src/x.ts",
    );

    expect(effective.instructions.map((entry) => entry.node.body)).toEqual(["shared", "personal"]);
  });

  it("records declared imports", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "@AGENTS.md\n\n## Claude Code\nUse plan mode." });
    expect(discoverClaudeMd(ROOT, scan, fs).instructions[0].imports).toEqual(["AGENTS.md"]);
  });

  it("leaves imports undefined when there are none", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "no imports here" });
    expect(discoverClaudeMd(ROOT, scan, fs).instructions[0].imports).toBeUndefined();
  });
});

// Local helper so the CLAUDE.md ordering test can build a configuration.
function emptyConfigurationFor(root: string) {
  return {
    version: 1 as const,
    root,
    project: { stack: [] },
    instructions: [],
    directives: [],
    skills: [],
    subagents: [],
    commands: [],
    hooks: [],
    mcpServers: [],
    permissions: [],
    artifacts: [],
    docs: [],
    sources: [],
  };
}

// ─── .claude/rules ─────────────────────────────────────────────────────────

describe("discoverClaudeRules", () => {
  it("applies a rule with a paths list only to matching files", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/rules/api.md": '---\npaths:\n  - "src/api/**/*.ts"\n---\n\nValidate all input.',
    });

    const [instruction] = discoverClaudeRules(ROOT, scan, fs).instructions;
    expect(instruction.applies).toEqual({ kind: "paths", patterns: ["src/api/**/*.ts"] });
    expect(instruction.body.trim()).toBe("Validate all input.");
  });

  it("accepts a comma-separated paths string", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/rules/api.md": "---\npaths: src/**/*.ts, lib/**/*.ts\n---\n\nBody",
    });

    expect(discoverClaudeRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["src/**/*.ts", "lib/**/*.ts"],
    });
  });

  it("loads a rule without paths unconditionally", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/rules/style.md": "# Style\n\nUse two spaces." });
    expect(discoverClaudeRules(ROOT, scan, fs).instructions[0].applies).toEqual({ kind: "always" });
  });

  it("scopes a nested rule directory to its subtree", () => {
    const { fs, scan } = scanOf({ "/repo/apps/web/.claude/rules/style.md": "Body" });
    expect(discoverClaudeRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "directory",
      directory: "apps/web",
    });
  });

  // This test used to expect AGF003 here, on the belief that frontmatter which
  // fails a YAML parse means a broken rule. Measured on Claude Code 2.1.238: a
  // rule whose frontmatter reads `description: nested: colons: everywhere`
  // still loads its body into context. The parse error is the linter's, not
  // the program's.
  it("keeps a rule whose frontmatter is not YAML, because Claude Code does", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/rules/bad.md": "---\npaths: [unclosed\n---\n\nBody" });
    const found = discoverClaudeRules(ROOT, scan, fs);

    expect(found.diagnostics).toEqual([]);
    expect(found.instructions).toHaveLength(1);
    expect(found.instructions[0].body).toContain("Body");
  });

  it("still reports a frontmatter fence that never closes", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/rules/bad.md": "---\npaths: ['src/**']\n\nBody" });
    const found = discoverClaudeRules(ROOT, scan, fs);

    expect(found.diagnostics.map((item) => item.code)).toContain("AGF003");
  });
});

// ─── Cursor ────────────────────────────────────────────────────────────────

describe("discoverCursorRules", () => {
  it("treats alwaysApply as unconditional", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/main.mdc": "---\ndescription: Global\nalwaysApply: true\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({ kind: "always" });
  });

  it("treats globs as path-scoped", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/api.mdc": "---\ndescription: API\nglobs: src/api/**\nalwaysApply: false\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["src/api/**"],
    });
  });

  // `.mdc` is not YAML. Cursor takes the raw text after `globs:`, so the list
  // form is a pattern containing brackets and quotes, and matches nothing.
  it("reports the YAML list form as unmatchable rather than reading it", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/api.mdc": '---\nglobs: ["src/api/**"]\nalwaysApply: false\n---\n\nBody',
    });

    const found = discoverCursorRules(ROOT, scan, fs);
    expect(found.diagnostics[0].code).toBe("AGF306");
    expect(found.diagnostics[0].suggestion).toBe("Write the patterns bare and comma-separated: globs: src/api/**");
    // Not path-scoped: it would otherwise be reported dead a second time.
    expect(found.instructions[0].applies).toEqual({ kind: "manual" });
  });

  // `[abc]*.ts` is a character class, a perfectly ordinary glob. An early
  // version of AGF306 flagged any leading `[` and called it a YAML list.
  it("does not mistake a glob character class for a YAML list", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/cc.mdc": "---\nglobs: [abc]*.ts\n---\n\nBody",
    });

    const found = discoverCursorRules(ROOT, scan, fs);
    expect(found.diagnostics).toEqual([]);
    expect(found.instructions[0].applies).toEqual({ kind: "paths", patterns: ["[abc]*.ts"] });
  });

  it("reports a quoted glob as unmatchable", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/py.mdc": '---\nglobs: "*.py"\nalwaysApply: false\n---\n\nBody',
    });

    const found = discoverCursorRules(ROOT, scan, fs);
    expect(found.diagnostics[0].code).toBe("AGF306");
    expect(found.diagnostics[0].suggestion).toBe("Write the patterns bare and comma-separated: globs: *.py");
  });

  // The shape that started all this. Invalid YAML, valid Cursor, and the one
  // thing agentfile must not tell anyone to quote.
  it("reads a bare-asterisk glob as the pattern Cursor matches on", () => {
    const { fs, scan } = scanOf({ "/repo/.cursor/rules/py.mdc": "---\nglobs: *.py\n---\n\nBody" });

    const found = discoverCursorRules(ROOT, scan, fs);
    expect(found.diagnostics).toEqual([]);
    expect(found.instructions[0].applies).toEqual({ kind: "paths", patterns: ["*.py"] });
  });

  it("treats a description with no globs as agent-selected", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/maybe.mdc": "---\ndescription: Use when writing tests\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({ kind: "model-selected" });
  });

  it("treats a rule with no routing metadata as manual only", () => {
    const { fs, scan } = scanOf({ "/repo/.cursor/rules/manual.mdc": "Just a body, no frontmatter" });
    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({ kind: "manual" });
  });

  it("uses the description as the title when there is one", () => {
    const { fs, scan } = scanOf({ "/repo/.cursor/rules/a.mdc": "---\ndescription: Nice title\n---\n\nBody" });
    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].title).toBe("Nice title");
  });

  // A subproject's rule directory scopes its globs to that subproject. Matched
  // at the repository root instead, `python/.cursor/rules` writing `globs: *.py`
  // was called dead while python/conftest.py sat beside it, and called live
  // whenever an unrelated *.py existed at the root.
  it("scopes a nested rule's globs to the directory it governs", () => {
    const { fs, scan } = scanOf({
      "/repo/python/.cursor/rules/py.mdc": "---\nglobs: *.py\nalwaysApply: false\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["python/*.py"],
    });
  });

  it("leaves a root rule's globs alone", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/py.mdc": "---\nglobs: *.py\nalwaysApply: false\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["*.py"],
    });
  });

  // A leading slash is the author anchoring to the repository root themselves.
  it("does not nest a pattern the author anchored to the root", () => {
    const { fs, scan } = scanOf({
      "/repo/python/.cursor/rules/py.mdc": "---\nglobs: /scripts/*.py\nalwaysApply: false\n---\n\nBody",
    });

    expect(discoverCursorRules(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["scripts/*.py"],
    });
  });
});

// ─── Copilot ───────────────────────────────────────────────────────────────

describe("discoverCopilotInstructions", () => {
  it("reads the repository-wide file as unconditional", () => {
    const { fs, scan } = scanOf({ "/repo/.github/copilot-instructions.md": "# Copilot" });
    const [instruction] = discoverCopilotInstructions(ROOT, scan, fs).instructions;

    expect(instruction.applies).toEqual({ kind: "always" });
    expect(instruction.provenance.platform).toBe("copilot");
  });

  it("reads applyTo as comma-separated globs", () => {
    const { fs, scan } = scanOf({
      "/repo/.github/instructions/ts.instructions.md": '---\napplyTo: "**/*.ts,**/*.tsx"\n---\n\nUse strict mode.',
    });

    expect(discoverCopilotInstructions(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["**/*.ts", "**/*.tsx"],
    });
  });

  it("does not split a glob on the spaces inside a brace group", () => {
    const { fs, scan } = scanOf({
      "/repo/.github/instructions/a.instructions.md": '---\napplyTo: "src/**/*.{ts,tsx}"\n---\n\nBody',
    });

    expect(discoverCopilotInstructions(ROOT, scan, fs).instructions[0].applies).toEqual({
      kind: "paths",
      patterns: ["src/**/*.{ts,tsx}"],
    });
  });
});

// ─── Skills ────────────────────────────────────────────────────────────────

describe("discoverSkills", () => {
  // trigger.dev's drizzle skill: an unquoted description carrying
  // `conventions: `, rejected by every strict YAML parser. Measured on Claude
  // Code 2.1.238: the skill loads, and the agent echoes the description back
  // verbatim. agentfile 2.1.0 reported it as a parse error and as having no
  // description at all.
  it("reads a description no strict YAML parser accepts, because the loader does", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/drizzle/SKILL.md":
        "---\nname: drizzle\ndescription: Covers this repo's conventions: a dedicated schema, pooler-safe connections.\n---\n\nBody.\n",
    });
    const found = discoverSkills(ROOT, scan, fs);

    expect(found.diagnostics).toEqual([]);
    expect(found.skills[0].description).toContain("pooler-safe connections");
  });

  it("reads the specification fields as first-class data", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/pdf-processing/SKILL.md": [
        "---",
        "name: pdf-processing",
        "description: Extract PDF text. Use when handling PDFs.",
        "license: Apache-2.0",
        "compatibility: Requires python3",
        "metadata:",
        "  author: example-org",
        "  version: '1.0'",
        "allowed-tools: Read Bash",
        "---",
        "",
        "# Steps",
      ].join("\n"),
    });

    const [skill] = discoverSkills(ROOT, scan, fs).skills;
    expect(skill.name).toBe("pdf-processing");
    expect(skill.description).toBe("Extract PDF text. Use when handling PDFs.");
    expect(skill.license).toBe("Apache-2.0");
    expect(skill.compatibility).toBe("Requires python3");
    expect(skill.metadata).toEqual({ author: "example-org", version: "1.0" });
    expect(skill.allowedTools).toEqual(["Read", "Bash"]);
    expect(skill.body.trim()).toBe("# Steps");
  });

  it("preserves non-specification frontmatter as extensions", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/deploy/SKILL.md":
        "---\nname: deploy\ndescription: d\nmodel: opus\neffort: high\n---\n\nBody",
    });

    expect(discoverSkills(ROOT, scan, fs).skills[0].extensions).toEqual({ model: "opus", effort: "high" });
  });

  it("falls back to the directory name when frontmatter has no name", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/skills/deploy/SKILL.md": "---\ndescription: d\n---\n\nBody" });
    expect(discoverSkills(ROOT, scan, fs).skills[0].name).toBe("deploy");
  });

  it("classifies bundled resources by convention", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: d\n---\n\nBody",
      "/repo/.claude/skills/pdf/scripts/extract.py": "print()",
      "/repo/.claude/skills/pdf/references/REFERENCE.md": "ref",
      "/repo/.claude/skills/pdf/assets/template.docx": "bin",
      "/repo/.claude/skills/pdf/notes.txt": "misc",
    });

    expect(discoverSkills(ROOT, scan, fs).skills[0].resources).toEqual([
      { path: "assets/template.docx", kind: "asset" },
      { path: "notes.txt", kind: "other" },
      { path: "references/REFERENCE.md", kind: "reference" },
      { path: "scripts/extract.py", kind: "script" },
    ]);
  });

  it("attributes each skills directory to its platform", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\n",
      "/repo/.cursor/skills/b/SKILL.md": "---\nname: b\ndescription: d\n---\n",
      "/repo/.github/skills/c/SKILL.md": "---\nname: c\ndescription: d\n---\n",
      "/repo/.agents/skills/d/SKILL.md": "---\nname: d\ndescription: d\n---\n",
    });

    const platforms = discoverSkills(ROOT, scan, fs).skills.map(
      (skill) => `${skill.name}:${skill.provenance.platform}`,
    );
    expect(platforms.sort()).toEqual(["a:claude", "b:cursor", "c:copilot", "d:generic"]);
  });

  it("offers a root skill everywhere and a nested skill only in its subtree", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/shared/SKILL.md": "---\nname: shared\ndescription: d\n---\n",
      "/repo/apps/mobile/.claude/skills/rn/SKILL.md": "---\nname: rn\ndescription: d\n---\n",
    });

    const skills = discoverSkills(ROOT, scan, fs).skills;
    const shared = skills.find((skill) => skill.name === "shared");
    const nested = skills.find((skill) => skill.name === "rn");

    expect(shared?.applies).toEqual({ kind: "model-selected" });
    expect(nested?.applies).toEqual({ kind: "paths", patterns: ["apps/mobile/**"] });
  });

  it("honours a paths frontmatter list", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/rn/SKILL.md": '---\nname: rn\ndescription: d\npaths: ["apps/mobile/**"]\n---\n',
    });

    expect(discoverSkills(ROOT, scan, fs).skills[0].applies).toEqual({
      kind: "paths",
      patterns: ["apps/mobile/**"],
    });
  });

  it("honours disable-model-invocation as manual-only", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/deploy/SKILL.md":
        "---\nname: deploy\ndescription: d\ndisable-model-invocation: true\n---\n",
    });

    expect(discoverSkills(ROOT, scan, fs).skills[0].applies).toEqual({ kind: "manual" });
  });

  it("records the skill directory", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/skills/deploy/SKILL.md": "---\nname: deploy\ndescription: d\n---\n" });
    expect(discoverSkills(ROOT, scan, fs).skills[0].directory).toBe(".claude/skills/deploy");
  });
});

// ─── Subagents ─────────────────────────────────────────────────────────────

describe("discoverCommands", () => {
  // Measured on Claude Code 2.1.238: a command whose frontmatter reads
  // `description: uses: colons, badly: everywhere` is listed with exactly
  // that description.
  it("carries a colon-laden description through, because the loader does", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/colonful.md": "---\ndescription: uses: colons, badly: everywhere\n---\n\nSay hi.\n",
    });
    const found = discoverCommands(ROOT, scan, fs);

    expect(found.diagnostics).toEqual([]);
    expect(found.commands[0].description).toBe("uses: colons, badly: everywhere");
  });

  it("reads a Claude Code command with its frontmatter", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/deploy.md": [
        "---",
        "description: Deploy to an environment",
        "argument-hint: [environment]",
        "allowed-tools: Bash(kubectl:*), Read",
        "model: sonnet",
        "disable-model-invocation: true",
        "---",
        "",
        "Deploy $1. Cluster: !`kubectl cluster-info`",
      ].join("\n"),
    });

    const [command] = discoverCommands(ROOT, scan, fs).commands;
    expect(command.name).toBe("deploy");
    expect(command.description).toBe("Deploy to an environment");
    expect(command.argumentHint).toBe("[environment]");
    expect(command.allowedTools).toEqual(["Bash(kubectl:*)", "Read"]);
    expect(command.model).toBe("sonnet");
    expect(command.disableModelInvocation).toBe(true);
    expect(command.inlineCommands).toEqual(["kubectl cluster-info"]);
    expect(command.provenance.platform).toBe("claude");
  });

  it("names a command after its file, and a subdirectory does not rename it", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/frontend/component.md": "Create a component named $1.",
    });

    expect(discoverCommands(ROOT, scan, fs).commands[0].name).toBe("component");
  });

  it("extracts every piece of inline shell in body order", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/status.md": "Diff: !`git diff --stat`\nBranch: !`git branch --show-current`",
    });

    expect(discoverCommands(ROOT, scan, fs).commands[0].inlineCommands).toEqual([
      "git diff --stat",
      "git branch --show-current",
    ]);
  });

  it("reads a Cursor command as plain prompt text", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/commands/fix-lint.md": "# Fix Lint\n\nRun the linter and fix everything it reports.",
    });

    const [command] = discoverCommands(ROOT, scan, fs).commands;
    expect(command.name).toBe("fix-lint");
    expect(command.provenance.platform).toBe("cursor");
    expect(command.inlineCommands).toEqual([]);
    expect(command.body).toContain("# Fix Lint");
  });

  it("reports an @-reference whose target does not exist", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/review.md": "Review the changes against @docs/style-guide.md before approving.",
    });

    const { diagnostics } = discoverCommands(ROOT, scan, fs);
    expect(diagnostics.map((item) => item.code)).toContain("AGF004");
    expect(diagnostics[0].message).toContain("docs/style-guide.md");
  });

  it("accepts an @-reference whose target exists", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/review.md": "Review against @docs/style-guide.md.",
      "/repo/docs/style-guide.md": "Rules.",
    });

    expect(discoverCommands(ROOT, scan, fs).diagnostics).toEqual([]);
  });

  it("does not check an @-reference built from arguments", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/open.md": "Open @src/$1.ts and summarise it.",
    });

    expect(discoverCommands(ROOT, scan, fs).diagnostics).toEqual([]);
  });

  it("records each command as a source file", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/commands/a.md": "A.",
      "/repo/.cursor/commands/b.md": "B.",
    });

    const { sources } = discoverCommands(ROOT, scan, fs);
    expect(sources.map((source) => source.kind)).toEqual(["command", "command"]);
    expect(sources.map((source) => source.platform).sort()).toEqual(["claude", "cursor"]);
  });
});

describe("discoverSubagents", () => {
  it("reads name, description, tools, and model", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/agents/reviewer.md": [
        "---",
        "name: code-reviewer",
        "description: Reviews code. Use after writing code.",
        "tools: Read, Grep, Glob, Bash",
        "disallowedTools: Write, Edit",
        "model: sonnet",
        "---",
        "",
        "You are a senior code reviewer.",
      ].join("\n"),
    });

    const [subagent] = discoverSubagents(ROOT, scan, fs).subagents;
    expect(subagent.name).toBe("code-reviewer");
    expect(subagent.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
    expect(subagent.disallowedTools).toEqual(["Write", "Edit"]);
    expect(subagent.model).toBe("sonnet");
    expect(subagent.body.trim()).toBe("You are a senior code reviewer.");
  });

  it("finds subagents in nested directories", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/agents/review/security.md": "---\nname: security\ndescription: d\n---\n",
    });

    expect(discoverSubagents(ROOT, scan, fs).subagents[0].name).toBe("security");
  });

  it("falls back to the filename when frontmatter has no name", () => {
    const { fs, scan } = scanOf({ "/repo/.claude/agents/helper.md": "---\ndescription: d\n---\n" });
    expect(discoverSubagents(ROOT, scan, fs).subagents[0].name).toBe("helper");
  });

  it("preserves other documented fields as extensions", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/agents/a.md": "---\nname: a\ndescription: d\npermissionMode: plan\nmaxTurns: 5\n---\n",
    });

    expect(discoverSubagents(ROOT, scan, fs).subagents[0].extensions).toEqual({
      permissionMode: "plan",
      maxTurns: 5,
    });
  });
});

// ─── MCP ───────────────────────────────────────────────────────────────────

describe("discoverMcpServers", () => {
  it("reads a stdio server", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({
        mcpServers: { db: { command: "npx", args: ["-y", "server"], env: { KEY: "value" } } },
      }),
    });

    const [server] = discoverMcpServers(ROOT, scan, fs).mcpServers;
    expect(server).toMatchObject({
      name: "db",
      transport: "stdio",
      command: "npx",
      args: ["-y", "server"],
      env: { KEY: "value" },
    });
  });

  it("reads a remote server and its timeout", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({
        mcpServers: { stripe: { type: "http", url: "https://mcp.stripe.com", timeout: 600000 } },
      }),
    });

    expect(discoverMcpServers(ROOT, scan, fs).mcpServers[0]).toMatchObject({
      transport: "http",
      url: "https://mcp.stripe.com",
      timeoutMs: 600000,
    });
  });

  it("normalises the streamable-http alias to http", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({ mcpServers: { a: { type: "streamable-http", url: "https://x" } } }),
    });

    expect(discoverMcpServers(ROOT, scan, fs).mcpServers[0].transport).toBe("http");
  });

  it("reports a url with no type, which the platform skips silently", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({ mcpServers: { broken: { url: "https://x" } } }),
    });

    const found = discoverMcpServers(ROOT, scan, fs);
    expect(found.mcpServers).toHaveLength(0);
    expect(found.diagnostics[0].code).toBe("AGF001");
    expect(found.diagnostics[0].message).toContain('has a "url" but no "type"');
    expect(found.diagnostics[0].suggestion).toContain('"type": "http"');
  });

  it("reports a stdio server with no command", () => {
    const { fs, scan } = scanOf({ "/repo/.mcp.json": JSON.stringify({ mcpServers: { a: { args: ["x"] } } }) });
    const found = discoverMcpServers(ROOT, scan, fs);

    expect(found.diagnostics[0].message).toContain('no "command"');
  });

  it("reports an unrecognised transport", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({ mcpServers: { a: { type: "carrier-pigeon", url: "https://x" } } }),
    });

    expect(discoverMcpServers(ROOT, scan, fs).diagnostics[0].message).toContain("unrecognised type");
  });

  it("reports malformed JSON", () => {
    const { fs, scan } = scanOf({ "/repo/.mcp.json": "{ not json" });
    expect(discoverMcpServers(ROOT, scan, fs).diagnostics[0].code).toBe("AGF003");
  });

  it("reports a file with no mcpServers object", () => {
    const { fs, scan } = scanOf({ "/repo/.mcp.json": JSON.stringify({ servers: {} }) });
    expect(discoverMcpServers(ROOT, scan, fs).diagnostics[0].message).toContain('no "mcpServers" object');
  });

  // A plugin may declare its servers bare, with no `mcpServers` wrapper.
  // Measured on Claude Code 2.1.238 through `--plugin-dir`: both shapes spawn
  // the server. Anthropic's own marketplace ships ten of the bare shape, so
  // demanding the wrapper here reports working configuration as broken.
  it("reads a plugin's bare server map, with no mcpServers wrapper", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "/repo/.mcp.json": JSON.stringify({ github: { type: "http", url: "https://api.example/mcp/" } }),
    });

    const found = discoverMcpServers(ROOT, scan, fs);
    expect(found.diagnostics).toEqual([]);
    expect(found.mcpServers).toMatchObject([{ name: "github", transport: "http", url: "https://api.example/mcp/" }]);
  });

  it("still reads a plugin's wrapped server map", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "/repo/.mcp.json": JSON.stringify({ mcpServers: { ctx: { type: "http", url: "https://api.example/mcp/" } } }),
    });

    const found = discoverMcpServers(ROOT, scan, fs);
    expect(found.diagnostics).toEqual([]);
    expect(found.mcpServers).toMatchObject([{ name: "ctx" }]);
  });

  it("finds the plugin manifest beside the file, not at the repository root", () => {
    const { fs, scan } = scanOf({
      "/repo/plugins/demo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo" }),
      "/repo/plugins/demo/.mcp.json": JSON.stringify({ db: { command: "npx" } }),
    });

    expect(discoverMcpServers(ROOT, scan, fs).diagnostics).toEqual([]);
  });

  // The wrapper stays mandatory at project scope: measured with the same probe,
  // a bare project-level `.mcp.json` spawned nothing.
  it("still requires the wrapper when no plugin manifest sits beside the file", () => {
    const { fs, scan } = scanOf({
      "/repo/.mcp.json": JSON.stringify({ github: { type: "http", url: "https://api.example/mcp/" } }),
    });

    const found = discoverMcpServers(ROOT, scan, fs);
    expect(found.mcpServers).toEqual([]);
    expect(found.diagnostics[0].message).toContain('no "mcpServers" object');
  });

  it("does not treat a sibling directory's manifest as this file's", () => {
    const { fs, scan } = scanOf({
      "/repo/plugins/demo/.claude-plugin/plugin.json": JSON.stringify({ name: "demo" }),
      "/repo/other/.mcp.json": JSON.stringify({ db: { command: "npx" } }),
    });

    expect(discoverMcpServers(ROOT, scan, fs).diagnostics[0].message).toContain('no "mcpServers" object');
  });
});

// ─── Import checking ───────────────────────────────────────────────────────

describe("import checking", () => {
  it("reports an import that points at a missing file", () => {
    const result = discover({ root: ROOT, fs: memoryFileSystem({ "/repo/CLAUDE.md": "@docs/missing.md" }) });

    const found = result.diagnostics.find((item) => item.code === "AGF004");
    expect(found?.message).toContain("docs/missing.md");
  });

  it("does not mistake scoped npm packages in prose for imports", () => {
    expect(findImports("- `$next-rspack` - @next/rspack-core and @next/rspack-binding maintenance")).toEqual([]);
    expect(findImports("Uses @types/node and @babel/core under the hood.")).toEqual([]);
    // An extension or a deeper path is still an import.
    expect(findImports("See @docs/setup.md and @packages/next/src/README.md")).toEqual([
      "docs/setup.md",
      "packages/next/src/README.md",
    ]);
  });

  it("stays quiet when the import resolves", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/CLAUDE.md": "@AGENTS.md", "/repo/AGENTS.md": "shared" }),
    });

    expect(result.diagnostics.filter((item) => item.code === "AGF004")).toHaveLength(0);
  });

  it("does not judge imports outside the repository", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/CLAUDE.md": "@~/.claude/my-notes.md" }),
    });

    expect(result.diagnostics.filter((item) => item.code === "AGF004")).toHaveLength(0);
  });

  it("resolves an import relative to the importing file", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/apps/web/CLAUDE.md": "@style.md",
        "/repo/apps/web/style.md": "styles",
      }),
    });

    expect(result.diagnostics.filter((item) => item.code === "AGF004")).toHaveLength(0);
  });

  // n8n's `.github/CLAUDE.md` opens with `@../AGENTS.md`, and the target is a
  // real file at the root. The old resolver used the directory the file
  // governs — the root — so `..` escaped the repository and the import was
  // reported missing.
  it("resolves an import upward from the importing file's own directory", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/.github/CLAUDE.md": "@../AGENTS.md",
        "/repo/AGENTS.md": "# Shared guidance",
      }),
    });

    expect(result.diagnostics.filter((item) => item.code === "AGF004")).toHaveLength(0);
  });

  // Measured on Claude Code 2.1.238: a chain of imports loads `sub/leaf.md`
  // from `sub/mid.md` while an identically named file at the root stays
  // unloaded. Root-relative is not a fallback, so an import that only
  // resolves that way is genuinely broken.
  it("does not resolve an import against the repository root, because Claude Code does not", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/apps/web/CLAUDE.md": "@docs/setup.md",
        "/repo/docs/setup.md": "only exists at the root",
      }),
    });

    const found = result.diagnostics.find((item) => item.code === "AGF004");
    expect(found?.message).toContain("docs/setup.md");
  });

  it("stays silent on an import that escapes the repository", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/CLAUDE.md": "@../shared/notes.md" }),
    });

    expect(result.diagnostics.filter((item) => item.code === "AGF004")).toHaveLength(0);
  });
});

// ─── Orchestration ─────────────────────────────────────────────────────────

describe("discover", () => {
  it("works on a repository that has never used agentfile", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/AGENTS.md": "# Team rules",
        "/repo/.github/copilot-instructions.md": "# Copilot",
        "/repo/.cursor/rules/main.mdc": "---\nalwaysApply: true\n---\n\nBody",
      }),
    });

    expect(result.hasContract).toBe(false);
    expect(result.configuration.instructions).toHaveLength(3);
    expect(result.platforms).toEqual(["agents-md", "copilot", "cursor"]);
  });

  it("carries disableAllHooks into the IR, from either settings file", () => {
    // Without this the hook auditor cannot see the switch, and reports every
    // hook in the repository as something that runs.
    const shared = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/.claude/settings.json": JSON.stringify({
          disableAllHooks: true,
          hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] },
        }),
      }),
    });

    const entry = shared.configuration.settings.find((s) => s.key === "disableAllHooks");
    expect(entry?.value).toBe("true");
    expect(entry?.provenance.scope).toBe("project");

    const local = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/.claude/settings.local.json": JSON.stringify({ disableAllHooks: false }) }),
    });

    // Recorded even when false: the resolver needs it to outrank a lower file.
    const localEntry = local.configuration.settings.find((s) => s.key === "disableAllHooks");
    expect(localEntry?.value).toBe("false");
    expect(localEntry?.provenance.scope).toBe("local");
  });

  it("finds nothing, quietly, in an empty repository", () => {
    const result = discover({ root: ROOT, fs: memoryFileSystem({}) });

    expect(result.configuration.instructions).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(result.platforms).toEqual([]);
  });

  it("includes the agentfile contract as one source among the rest", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/AGENTS.md": "# Team rules",
        "/repo/ai/contract.yaml": [
          "version: 1",
          "project:",
          "  name: Demo",
          "  stack: [typescript]",
          "rules:",
          "  coding:",
          "    - Use pnpm",
          "skills:",
          "  - name: s",
          "    description: d",
          "    steps: [one]",
        ].join("\n"),
      }),
    });

    expect(result.hasContract).toBe(true);
    expect(result.configuration.project.name).toBe("Demo");
    expect(result.configuration.directives).toHaveLength(1);
    expect(result.platforms).toEqual(["agentfile", "agents-md"]);
  });

  it("warns when the scan is truncated so a partial report is not mistaken for a clean one", () => {
    const files: Record<string, string> = { "/repo/AGENTS.md": "x" };
    for (let index = 0; index < 20; index++) files[`/repo/file-${index}.md`] = "x";

    const result = discover({ root: ROOT, fs: memoryFileSystem(files), maxFiles: 5 });
    const finding = result.diagnostics.find((item) => item.code === "AGF006");

    expect(finding).toBeDefined();
    expect(finding?.message).toContain("truncated");
    expect(finding?.severity).toBe("warning");
  });

  // This assertion is the one that was missing. The truncation warning used to
  // be emitted as AGF002, "configuration file not found", and no test noticed
  // because the only assertion was on the word "truncated" in the message. A
  // code carries its meaning into `agentfile rule`, into a SARIF ruleId, and
  // into whatever `severity:` entry a user writes to silence it, so the code is
  // the part worth pinning.
  it("does not report truncation as a missing configuration file", () => {
    const files: Record<string, string> = { "/repo/AGENTS.md": "x" };
    for (let index = 0; index < 20; index++) files[`/repo/file-${index}.md`] = "x";

    const result = discover({ root: ROOT, fs: memoryFileSystem(files), maxFiles: 5 });
    expect(result.diagnostics.map((item) => item.code)).not.toContain("AGF002");
  });

  it("resolves discovered configuration for a path", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({
        "/repo/AGENTS.md": "# Root",
        "/repo/apps/mobile/AGENTS.md": "# Mobile",
        "/repo/.claude/rules/api.md": '---\npaths: ["src/api/**"]\n---\n\nAPI rules',
      }),
    });

    const mobile = resolveForPath(result.configuration, "apps/mobile/src/Login.tsx");
    expect(mobile.instructions.map((entry) => entry.node.body.trim())).toEqual(["# Root", "# Mobile"]);

    const api = resolveForPath(result.configuration, "src/api/users.ts");
    expect(api.instructions.map((entry) => entry.node.body.trim())).toEqual(["# Root", "API rules"]);
  });

  it("reuses a provided scan instead of walking twice", () => {
    const fs = memoryFileSystem({ "/repo/AGENTS.md": "x" });
    const scan = scanRepository(ROOT, fs);
    const result = discover({ root: ROOT, fs, scan });

    expect(result.scan).toBe(scan);
  });
});

// ─── Symlinked instruction files ────────────────────────────────────────────

describe("symlinked instruction files", () => {
  /**
   * A memory filesystem where CLAUDE.md is a symlink to AGENTS.md.
   *
   * The override normalises before comparing, because callers reach it through
   * `join(root, file)`, which produces backslashes on Windows. `memoryFileSystem`
   * already normalises internally; an override that compares the raw string
   * would silently stop matching on one platform and pass on the other.
   */
  function linkedFs(body: string) {
    const inner = memoryFileSystem({ "/repo/AGENTS.md": body, "/repo/CLAUDE.md": body });
    const asPosix = (path: string) => path.replaceAll("\\", "/");
    return {
      ...inner,
      realPath: (path: string) => (asPosix(path) === "/repo/CLAUDE.md" ? "/repo/AGENTS.md" : inner.realPath(path)),
    };
  }

  const body = "- Use pnpm as the package manager, never npm or yarn.\n- Never commit directly to main; open a PR.\n";

  it("marks the link with its real file and keeps both nodes for resolution", () => {
    const result = discover({ root: ROOT, fs: linkedFs(body) });

    const claude = result.configuration.instructions.find((entry) => entry.provenance.file === "CLAUDE.md");
    const agents = result.configuration.instructions.find((entry) => entry.provenance.file === "AGENTS.md");

    expect(claude?.provenance.realFile).toBe("AGENTS.md");
    expect(claude?.provenance.note).toContain("symlink");
    expect(agents?.provenance.realFile).toBeUndefined();
  });

  it("does not report a file as duplicating its own symlink", () => {
    const result = discover({ root: ROOT, fs: linkedFs(body) });
    const overlaps = findInstructionOverlap(result.configuration.instructions);
    expect(overlaps).toHaveLength(0);
  });

  it("counts the shared text once in always-loaded context and derived rules", () => {
    const linked = discover({ root: ROOT, fs: linkedFs(body) });
    const copied = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/AGENTS.md": body, "/repo/CLAUDE.md": body }),
    });

    const linkedAlways = alwaysLoadedContext(linked.configuration);
    const copiedAlways = alwaysLoadedContext(copied.configuration);

    expect(linkedAlways.files).toEqual(["AGENTS.md"]);
    expect(linkedAlways.estimate.characters).toBe(body.length);
    // A genuine copy still counts twice, because a session genuinely loads both.
    expect(copiedAlways.estimate.characters).toBe(body.length * 2);
    expect(linked.configuration.directives.length).toBe(copied.configuration.directives.length / 2);
  });

  it("still reports genuine copies as duplication", () => {
    const result = discover({
      root: ROOT,
      fs: memoryFileSystem({ "/repo/AGENTS.md": body, "/repo/CLAUDE.md": body }),
    });
    expect(findInstructionOverlap(result.configuration.instructions).length).toBeGreaterThan(0);
  });

  it("leaves a symlink alone when its target is not a discovered instruction file", () => {
    const inner = memoryFileSystem({ "/repo/AGENTS.md": body });
    const fs = {
      ...inner,
      realPath: (path: string) => (path === "/repo/AGENTS.md" ? "/somewhere/else/AGENTS.md" : inner.realPath(path)),
    };

    const result = discover({ root: ROOT, fs });
    const agents = result.configuration.instructions.find((entry) => entry.provenance.file === "AGENTS.md");
    expect(agents?.provenance.realFile).toBeUndefined();
  });
});

// ─── Precision fixes from the December 2026 repository hunt ────────────────

describe("checkInstructionImports: personal files and prose", () => {
  it("does not report an import of a file the root .gitignore excludes", () => {
    // anki CLAUDE.md line 123, with anki's own .gitignore line 22.
    const { fs, scan } = scanOf({
      "/repo/CLAUDE.md": "See @.claude/user.md",
      "/repo/.gitignore": "target\n.claude/user.md\n",
    });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toEqual([]);
  });

  it("still reports it when the .gitignore does not exclude it", () => {
    const { fs, scan } = scanOf({ "/repo/CLAUDE.md": "See @.claude/user.md", "/repo/.gitignore": "target\n" });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toHaveLength(1);
  });

  it("does not take a negated .gitignore entry as an exclusion", () => {
    const { fs, scan } = scanOf({
      "/repo/CLAUDE.md": "See @.claude/user.md",
      "/repo/.gitignore": ".claude/*\n!.claude/user.md\n",
    });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toHaveLength(1);
  });

  it("does not read a package subpath in prose as a missing import", () => {
    // superset CLAUDE.md line 40.
    const { fs, scan } = scanOf({
      "/repo/CLAUDE.md":
        "- **Use @superset-ui/core** - Don't import Ant Design directly, prefer Ant Design component wrappers from @superset-ui/core/components",
    });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toEqual([]);
  });

  it("still reports a missing import that names a file", () => {
    const { fs, scan } = scanOf({ "/repo/sub/CLAUDE.md": "The checks are in REVIEW.md.\n\n@REVIEW.md" });
    const { instructions } = discoverClaudeMd(ROOT, scan, fs);
    const found = checkInstructionImports(ROOT, instructions, fs);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("REVIEW.md");
  });
});

describe("discoverSkills: a SKILL.md outside a skill folder", () => {
  it("does not take .claude/skills/SKILL.md for a skill, since Claude Code does not load it", () => {
    const frontmatter = "---\nname: billing\ndescription: Billing work.\n---\n\nBody.\n";
    const { fs, scan } = scanOf({
      "/repo/.claude/skills/SKILL.md": frontmatter,
      "/repo/.claude/skills/billing/SKILL.md": frontmatter,
      "/repo/.claude/skills/notes/MYSKILL.md": frontmatter,
    });
    const found = discoverSkills(ROOT, scan, fs);
    expect(found.skills.map((entry) => entry.provenance.file)).toEqual([".claude/skills/billing/SKILL.md"]);
  });
});

describe("readRootGitIgnore: the cases git was asked about", () => {
  // Each expectation is what `git check-ignore --no-index` answered in the
  // repository named, with that repository's .gitignore lines.
  const ignoreOf = (files: Record<string, string>) => readRootGitIgnore(ROOT, memoryFileSystem(files));

  it("does not let a directory pattern match a file one level up (trpc)", () => {
    const gitignore = ignoreOf({ "/repo/.gitignore": "packages/*/*/\n!packages/*/src/\n" });
    expect(gitignore.ignores("packages/client/vitest.config.ts")).toBe(false);
    expect(gitignore.ignores("packages/client/dist/index.js")).toBe(true);
    expect(gitignore.ignores("packages/client/src/index.ts")).toBe(false);
  });

  it("honours a negation in a nested .gitignore (ClickHouse tests/.gitignore)", () => {
    const gitignore = ignoreOf({ "/repo/.gitignore": "*.lib\n", "/repo/tests/.gitignore": "!*.lib\n" });
    expect(gitignore.ignores("tests/queries/0_stateless/replication.lib")).toBe(false);
    expect(gitignore.ignores("src/replication.lib")).toBe(true);
  });

  it("reads a nested .gitignore relative to its own directory (netdata)", () => {
    const gitignore = ignoreOf({
      "/repo/.gitignore": "build/\n",
      "/repo/src/crates/netflow-plugin/.gitignore": "!src/query/grouping/build/**\n",
    });
    expect(gitignore.ignores("src/crates/netflow-plugin/src/query/grouping/build/rank.rs")).toBe(false);
    expect(gitignore.ignores("build/out.o")).toBe(true);
  });

  it("treats dir/** as covering the directory, and dir/**/ as covering only its subdirectories (TensorRT-LLM)", () => {
    const generated = ignoreOf({ "/repo/.gitignore": "ingestion/src/metadata/generated/**\n" });
    expect(generated.ignores("ingestion/src/metadata/generated", { directory: true })).toBe(true);
    expect(generated.ignores("ingestion/src/metadata/generated")).toBe(false);

    const models = ignoreOf({ "/repo/cpp/tests/resources/.gitignore": "models/**/\n" });
    expect(models.ignores("cpp/tests/resources/models/agentfile-probe.md")).toBe(false);
    expect(models.ignores("cpp/tests/resources/models/gpt/weights.bin")).toBe(true);
  });

  it("ignores nothing without a .gitignore", () => {
    expect(ignoreOf({ "/repo/AGENTS.md": "x" }).ignores("anything.md")).toBe(false);
  });
});

describe("checkInstructionImports: a symlinked instruction file", () => {
  // ray: python/ray/data/_internal/datasource/.claude/CLAUDE.md -> ../AGENTS.md,
  // and AGENTS.md imports @REVIEW.md, which sits beside AGENTS.md.
  it("does not report an import found relative to the file the link points at", () => {
    const files = {
      "/repo/data/AGENTS.md": "Review rules: @REVIEW.md",
      "/repo/data/REVIEW.md": "Checks.",
      "/repo/data/.claude/CLAUDE.md": "Review rules: @REVIEW.md",
    };
    const base = memoryFileSystem(files);
    // The check joins with node:path, so on Windows the path arrives with backslashes.
    const fs = {
      ...base,
      realPath: (path: string) =>
        path.replace(/\\/g, "/").endsWith("/repo/data/.claude/CLAUDE.md") ? join(ROOT, "data", "AGENTS.md") : path,
    };
    const { instructions } = discoverClaudeMd(ROOT, scanRepository(ROOT, fs), fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toEqual([]);
  });

  it("still reports it when the file is not a link", () => {
    const fs = memoryFileSystem({
      "/repo/data/REVIEW.md": "Checks.",
      "/repo/data/.claude/CLAUDE.md": "Review rules: @REVIEW.md",
    });
    const { instructions } = discoverClaudeMd(ROOT, scanRepository(ROOT, fs), fs);
    expect(checkInstructionImports(ROOT, instructions, fs)).toHaveLength(1);
  });
});

describe("discovery: frontmatter that only the lenient reader can read", () => {
  it("strips the quotes from a quoted paths value in a .claude/rules file (OpenMetadata)", () => {
    const { fs, scan } = scanOf({
      "/repo/.claude/rules/frontend-styling.md":
        '---\ndescription: Frontend styling — Tailwind tw: prefix, design tokens\npaths: "ui/**/*.{ts,tsx,less,css}"\n---\n\n# Styling\n',
      "/repo/ui/src/App.tsx": "",
    });
    const [rule] = discoverClaudeRules(ROOT, scan, fs).instructions;
    expect(rule.applies).toEqual({ kind: "paths", patterns: ["ui/**/*.{ts,tsx,less,css}"] });
  });

  it("labels a Cursor rule with an empty description by its file (Helicone)", () => {
    const { fs, scan } = scanOf({
      "/repo/.cursor/rules/ai-gateway-docs.mdc":
        "---\ndescription:\nglobs: docs/ai-gateway/*\nalwaysApply: false\n---\n\nDocs.\n",
    });
    const [rule] = discoverCursorRules(ROOT, scan, fs).instructions;
    expect(rule.title).toBe(".cursor/rules/ai-gateway-docs.mdc");
  });
});
