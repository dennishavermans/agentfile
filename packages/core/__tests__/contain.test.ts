/// <reference types="node" />
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isInsideDirectory, PathOutsideRootError, resolveInsideRoot, staysInsideRoot } from "../src/fs/contain.ts";

let sandbox: string;
let root: string;
let outside: string;

beforeEach(() => {
  // realpath: on macOS the temporary folder is itself behind a symbolic link
  // (/var → /private/var), which is exactly the case the physical check must
  // not mistake for an escape.
  sandbox = mkdtempSync(join(tmpdir(), "agentfile-contain-"));
  root = join(sandbox, "repo");
  outside = join(sandbox, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "not yours");
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("isInsideDirectory", () => {
  it("compares segments, not string prefixes", () => {
    expect(isInsideDirectory("/repo", "/repo")).toBe(true);
    expect(isInsideDirectory("/repo", "/repo/a/b.md")).toBe(true);
    expect(isInsideDirectory("/repo", "/repo-evil/x")).toBe(false);
    expect(isInsideDirectory("/repo", "/")).toBe(false);
    expect(isInsideDirectory("/repo", "/repo/..notes.md")).toBe(true);
  });
});

describe("resolveInsideRoot", () => {
  it("returns the absolute path for a path inside the root", () => {
    expect(resolveInsideRoot(root, "CLAUDE.md")).toBe(resolve(root, "CLAUDE.md"));
    expect(resolveInsideRoot(root, ".github/agents/x.agent.md")).toBe(resolve(root, ".github/agents/x.agent.md"));
  });

  it("allows a path that climbs and comes back down inside the root", () => {
    expect(resolveInsideRoot(root, "docs/../CLAUDE.md")).toBe(resolve(root, "CLAUDE.md"));
  });

  it("allows a file whose name merely starts with two dots", () => {
    expect(resolveInsideRoot(root, "..notes.md")).toBe(resolve(root, "..notes.md"));
  });

  it("allows folders that do not exist yet, which is every first sync", () => {
    expect(resolveInsideRoot(root, "a/b/c/d.md")).toBe(resolve(root, "a/b/c/d.md"));
  });

  it("refuses a relative path that climbs out", () => {
    expect(() => resolveInsideRoot(root, "../outside/secret.txt")).toThrow(PathOutsideRootError);
    expect(() => resolveInsideRoot(root, "docs/../../outside/x.md")).toThrow(PathOutsideRootError);
    expect(() => resolveInsideRoot(root, "..")).toThrow(PathOutsideRootError);
  });

  it("refuses a sibling folder whose name starts with the root's name", () => {
    mkdirSync(`${root}-evil`);
    expect(() => resolveInsideRoot(root, `../${"repo"}-evil/x.md`)).toThrow(PathOutsideRootError);
  });

  it("refuses an absolute path outside the root, and accepts one inside it", () => {
    expect(() => resolveInsideRoot(root, join(outside, "secret.txt"))).toThrow(PathOutsideRootError);
    expect(resolveInsideRoot(root, join(root, "AGENTS.md"))).toBe(join(root, "AGENTS.md"));
  });

  it("refuses a path through a symbolic link that leads outside", () => {
    symlinkSync(outside, join(root, "docs"));
    expect(() => resolveInsideRoot(root, "docs/secret.txt")).toThrow(/symbolic link that leads outside/);
    expect(() => resolveInsideRoot(root, "docs/new/file.md")).toThrow(PathOutsideRootError);
  });

  it("refuses a link to a file outside", () => {
    symlinkSync(join(outside, "secret.txt"), join(root, "notes.md"));
    expect(() => resolveInsideRoot(root, "notes.md")).toThrow(PathOutsideRootError);
  });

  it("refuses a dangling link, whose target a write would create wherever it points", () => {
    symlinkSync(join(outside, "created-by-write.txt"), join(root, "CLAUDE.md"));
    expect(() => resolveInsideRoot(root, "CLAUDE.md")).toThrow(/cannot be resolved/);
  });

  it("allows a symbolic link that stays inside the root", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    expect(resolveInsideRoot(root, "alias/file.md")).toBe(resolve(root, "alias/file.md"));
  });

  it("works when the root itself is reached through a symbolic link", () => {
    const linkedRoot = join(sandbox, "linked-repo");
    symlinkSync(root, linkedRoot);
    expect(resolveInsideRoot(linkedRoot, "CLAUDE.md")).toBe(join(linkedRoot, "CLAUDE.md"));
    expect(() => resolveInsideRoot(linkedRoot, "../outside/secret.txt")).toThrow(PathOutsideRootError);
    expect(realpathSync(linkedRoot)).toBe(realpathSync(root));
  });

  it("names the path and the folder in the message, and carries a code", () => {
    try {
      resolveInsideRoot(root, "../../.bashrc");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PathOutsideRootError);
      expect((error as PathOutsideRootError).code).toBe("PATH_OUTSIDE_ROOT");
      expect((error as Error).message).toContain('"../../.bashrc"');
      expect((error as Error).message).toContain(root);
    }
  });
});

describe("staysInsideRoot", () => {
  it("answers instead of throwing", () => {
    expect(staysInsideRoot(root, "CLAUDE.md")).toBe(true);
    expect(staysInsideRoot(root, "../outside/secret.txt")).toBe(false);
  });
});
