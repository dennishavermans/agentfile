/// <reference types="node" />
/**
 * `agentfile sync` on a repository someone else wrote.
 *
 * Every path the generator reads or writes comes from that repository: an
 * agent's `output`, an artifact's `output_pattern`, `content_file` and
 * `template`, a skill's name. Each test below plants one such path pointing
 * outside the project and checks three things: the result is an error, nothing
 * was written outside, and nothing from outside reached the output.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generate } from "../src/generator.ts";

let sandbox: string;
let root: string;
let outside: string;
const SECRET = "SECRET-FROM-OUTSIDE-THE-REPOSITORY";

function contract(extra = ""): string {
  return [
    "version: 1",
    "project:",
    "  name: demo",
    "  stack: [typescript]",
    "skills:",
    "  - name: review",
    "    description: Review a change",
    "    steps: [Read the diff]",
    extra,
  ].join("\n");
}

function agent(name: string, config: string, template = "# ${project.name}\n", files: Record<string, string> = {}) {
  const dir = join(root, "ai", "agents", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.yaml"), config);
  writeFileSync(join(dir, "template.md"), template);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
}

function writeContract(extra = "") {
  mkdirSync(join(root, "ai"), { recursive: true });
  writeFileSync(join(root, "ai", "contract.yaml"), contract(extra));
}

function outsideFiles(): string[] {
  return readdirSync(outside).sort();
}

function allContent(result: ReturnType<typeof generate>): string {
  return result.results.map((r) => (r.status === "ok" ? r.content : "")).join("\n");
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "agentfile-generate-"));
  root = join(sandbox, "repo");
  outside = join(sandbox, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), SECRET);
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("generate keeps repository paths inside the project", () => {
  it("still writes an ordinary output", () => {
    writeContract();
    agent("claude", "name: claude\noutput: CLAUDE.md\ndescription: Claude\n");
    const result = generate({ root, agents: ["claude"] });
    expect(result.success).toBe(true);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
  });

  it("refuses an agent output that climbs out of the project", () => {
    writeContract();
    agent("claude", "name: claude\noutput: ../outside/pwned.md\ndescription: Claude\n");
    const result = generate({ root, agents: ["claude"] });
    expect(result.success).toBe(false);
    expect(result.results[0]).toMatchObject({ status: "error", agent: "claude" });
    expect(outsideFiles()).toEqual(["secret.txt"]);
  });

  it("refuses an agent output that is an absolute path outside the project", () => {
    writeContract();
    agent("claude", `name: claude\noutput: ${JSON.stringify(join(outside, "pwned.md"))}\ndescription: Claude\n`);
    const result = generate({ root, agents: ["claude"], dryRun: true });
    expect(result.success).toBe(false);
    expect(outsideFiles()).toEqual(["secret.txt"]);
  });

  it("does not read a file outside the project for its preserved zones", () => {
    writeFileSync(
      join(outside, "secret.txt"),
      `<!-- agentfile:preserve id="x" -->${SECRET}<!-- agentfile:end-preserve -->`,
    );
    writeContract();
    agent(
      "claude",
      "name: claude\noutput: ../outside/secret.txt\ndescription: Claude\n",
      '# t\n<!-- agentfile:preserve id="x" --><!-- agentfile:end-preserve -->\n',
    );
    const result = generate({ root, agents: ["claude"], dryRun: true });
    expect(result.success).toBe(false);
    expect(allContent(result)).not.toContain(SECRET);
  });

  it("refuses an output through a symbolic link that leads outside", () => {
    symlinkSync(outside, join(root, ".github"));
    writeContract();
    agent("copilot", "name: copilot\noutput: .github/copilot-instructions.md\ndescription: Copilot\n");
    const result = generate({ root, agents: ["copilot"] });
    expect(result.success).toBe(false);
    expect(outsideFiles()).toEqual(["secret.txt"]);
  });

  it("does not read an artifact content_file outside the project, in a dry run too", () => {
    writeContract(
      ["artifacts:", "  - name: helper", "    type: agent", "    content_file: ../outside/secret.txt"].join("\n"),
    );
    agent(
      "copilot",
      [
        "name: copilot",
        "output: .github/copilot-instructions.md",
        "description: Copilot",
        "artifact_templates:",
        "  agent:",
        '    output_pattern: ".github/agents/${name}.agent.md"',
        "    template: agent.md",
      ].join("\n"),
      "# ${project.name}\n",
      { "agent.md": "${body}\n" },
    );
    const result = generate({ root, agents: ["copilot"], dryRun: true });
    expect(result.success).toBe(false);
    expect(result.results.find((r) => r.agent === "copilot:agent:helper")).toMatchObject({ status: "error" });
    expect(allContent(result)).not.toContain(SECRET);
  });

  it("does not read an aggregate artifact content_file outside the project", () => {
    writeContract(
      ["artifacts:", "  - name: helper", "    type: agent", "    content_file: ../outside/secret.txt"].join("\n"),
    );
    agent(
      "copilot",
      [
        "name: copilot",
        "output: .github/copilot-instructions.md",
        "description: Copilot",
        "artifact_templates:",
        "  agent:",
        '    output_pattern: ".github/agents.md"',
        "    template: agent.md",
        "    aggregate: true",
      ].join("\n"),
      "# ${project.name}\n",
      { "agent.md": "${artifacts}\n" },
    );
    const result = generate({ root, agents: ["copilot"], dryRun: true });
    expect(result.success).toBe(false);
    expect(allContent(result)).not.toContain(SECRET);
  });

  it("refuses an artifact name that climbs out through output_pattern", () => {
    writeContract(["artifacts:", "  - name: ../../../outside/pwned", "    type: agent"].join("\n"));
    agent(
      "copilot",
      [
        "name: copilot",
        "output: .github/copilot-instructions.md",
        "description: Copilot",
        "artifact_templates:",
        "  agent:",
        '    output_pattern: ".github/agents/${name}.agent.md"',
        "    template: agent.md",
      ].join("\n"),
      "# ${project.name}\n",
      { "agent.md": "body\n" },
    );
    const result = generate({ root, agents: ["copilot"] });
    expect(result.success).toBe(false);
    expect(outsideFiles()).toEqual(["secret.txt"]);
  });

  it("does not load an artifact template from outside the agent's folder", () => {
    writeContract(["artifacts:", "  - name: helper", "    type: agent"].join("\n"));
    agent(
      "copilot",
      [
        "name: copilot",
        "output: .github/copilot-instructions.md",
        "description: Copilot",
        "artifact_templates:",
        "  agent:",
        '    output_pattern: ".github/agents/${name}.agent.md"',
        "    template: ../../../../outside/secret.txt",
      ].join("\n"),
    );
    const result = generate({ root, agents: ["copilot"], dryRun: true });
    expect(result.success).toBe(false);
    expect(result.results.find((r) => r.agent === "copilot:agent")).toMatchObject({ status: "error" });
    expect(allContent(result)).not.toContain(SECRET);
  });

  it("refuses a Cursor skill whose name climbs out of the skills folder", () => {
    mkdirSync(join(root, "ai"), { recursive: true });
    writeFileSync(
      join(root, "ai", "contract.yaml"),
      [
        "version: 1",
        "project:",
        "  name: demo",
        "  stack: [typescript]",
        "skills:",
        "  - name: ../../../../outside/pwned",
        "    description: Escape",
        "    steps: [x]",
        "  - name: ../../../AGENTS",
        "    description: Stays in the project but leaves the skills folder",
        "    steps: [x]",
      ].join("\n"),
    );
    agent("cursor", "name: cursor\noutput: .cursor/rules/project.mdc\ndescription: Cursor\n");
    const result = generate({ root, agents: ["cursor"] });
    expect(result.success).toBe(false);
    const skills = result.results.filter((r) => r.agent.startsWith("cursor:skill:"));
    expect(skills.map((r) => r.status)).toEqual(["error", "error"]);
    expect(outsideFiles()).toEqual(["secret.txt"]);
    expect(existsSync(join(root, "AGENTS.mdc"))).toBe(false);
  });

  it("still writes ordinary Cursor skill files", () => {
    writeContract();
    agent("cursor", "name: cursor\noutput: .cursor/rules/project.mdc\ndescription: Cursor\n");
    const result = generate({ root, agents: ["cursor"] });
    expect(result.success).toBe(true);
    expect(existsSync(join(root, ".cursor/rules/skills/review.mdc"))).toBe(true);
  });
});
