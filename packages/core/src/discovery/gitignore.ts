/**
 * Whether the repository's own `.gitignore` says a path is not meant to be committed.
 *
 * Two kinds of finding depend on it, and both were false in real repositories:
 *
 *   • An import of a personal file. anki's CLAUDE.md says "See @.claude/user.md",
 *     ansible's imports `@CLAUDE.local.md`, langflow's `@.claude/CLAUDE.md`. Each
 *     target is listed in that repository's `.gitignore`: a per-developer file
 *     that a fresh clone is supposed to lack. Reporting it as broken reports the
 *     design.
 *   • A pattern aimed at generated code. OpenMetadata's `schema-first.md` rule is
 *     scoped to `ingestion/src/metadata/generated/**`, which its `.gitignore`
 *     excludes because a build writes it. The pattern matches nothing in a
 *     checkout and everything in a working tree.
 *
 * This is used only to suppress findings, never to produce one, so it is
 * deliberately conservative where it cannot be exact:
 *
 *   • The root `.gitignore` and the `.gitignore` of every directory on the way
 *     to the path are read; `.git/info/exclude` and a global excludes file are
 *     not, since they belong to one machine rather than to the repository.
 *   • Any matching negation (`!pattern`), in any of those files, makes the
 *     answer "not ignored", without modelling git's rule that a file under an
 *     excluded directory cannot be re-included. The error is towards keeping
 *     the finding.
 *
 * Checked against `git check-ignore --no-index` across 94 repositories
 * (510,783 paths: tracked files, every directory, and a made-up file in each):
 * it never calls a path ignored that git does not.
 */

import { join } from "node:path";
import type { FileSystem } from "../fs/index.js";
import { normalizePath } from "../paths/index.js";

interface IgnorePattern {
  negated: boolean;
  /** Matches a path relative to the repository root. */
  regex: RegExp;
  /** A trailing slash: only directories match. */
  directoryOnly: boolean;
  /**
   * A pattern ending in a double star with no slash after it: every file
   * inside, so the directory as a whole counts as ignored. With a trailing
   * slash it covers only the directories inside: TensorRT-LLM's
   * `cpp/tests/resources/.gitignore` has `models/` + double star + `/`, and
   * leaves `models/x.md` tracked.
   */
  coversContents: boolean;
  /** For `*<suffix>` with no slash and no other wildcard: the suffix. */
  suffix?: string;
}

/** Translates one gitignore glob into a regular expression over a whole relative path. */
function toRegex(body: string, anchored: boolean): RegExp {
  let source = "";
  for (let index = 0; index < body.length; index++) {
    const character = body[index];
    if (character === "*") {
      if (body[index + 1] === "*") {
        // `**/` spans any number of directories, including none; a trailing `**` spans the rest.
        if (body[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[") {
      const close = body.indexOf("]", index + 1);
      if (close === -1) {
        source += "\\[";
      } else {
        source += `[${body
          .slice(index + 1, close)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\")}]`;
        index = close;
      }
    } else if (character === "\\" && index + 1 < body.length) {
      source += body[index + 1].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      index += 1;
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  // Unanchored: git matches a slash-free pattern against the name at any depth.
  return new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`);
}

function parse(text: string): IgnorePattern[] {
  const patterns: IgnorePattern[] = [];

  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;

    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);

    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);

    // A slash at the start or in the middle anchors the pattern to the root.
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;

    patterns.push({
      negated,
      regex: toRegex(line, anchored),
      directoryOnly,
      coversContents: line.endsWith("/**") && !directoryOnly,
      suffix: !anchored && /^\*[^*?[\\/]+$/.test(line) ? line.slice(1) : undefined,
    });
  }

  return patterns;
}

/** The path itself and each of its ancestor directories, shortest first. */
function selfAndAncestors(path: string): Array<{ path: string; isAncestor: boolean }> {
  const segments = path.split("/");
  return segments.map((_, index) => ({
    path: segments.slice(0, index + 1).join("/"),
    isAncestor: index < segments.length - 1,
  }));
}

export interface GitIgnore {
  /**
   * True only when the root `.gitignore` excludes the path and no negation matches it.
   *
   * Pass `directory` when the path is known to be a directory. git answers
   * differently for one: under `generated/**`, `git check-ignore generated`
   * says no and `git check-ignore generated/` says yes.
   */
  ignores(path: string, options?: { directory?: boolean }): boolean;
  /**
   * Root `.gitignore` entries that exclude generated files by naming
   * convention, as the suffix they match: `*.gen.ts` gives `.gen.ts`,
   * `*_pb2.py` gives `_pb2.py`. A plain extension such as `*.log` is not one:
   * it says nothing about what a build writes where.
   */
  generatedFileSuffixes: readonly string[];
}

/** `gen`, `generated`, `g`, `pb`, `pb2`, `grpc`, `freezed`: words code generators put before the extension. */
const GENERATED_SUFFIX = /^(?:[._-][A-Za-z0-9]+)*[._-](?:gen|generated|g|pb2?|grpc|freezed)\.[A-Za-z0-9]+$/i;

const NOTHING_IGNORED: GitIgnore = { ignores: () => false, generatedFileSuffixes: [] };

/** Reads the root `.gitignore`, and nested ones as paths lead into them. A repository without any ignores nothing. */
export function readRootGitIgnore(root: string, fs: FileSystem): GitIgnore {
  const cache = new Map<string, IgnorePattern[]>();
  const patternsIn = (directory: string): IgnorePattern[] => {
    let patterns = cache.get(directory);
    if (patterns) return patterns;
    try {
      patterns = parse(fs.readFile(join(root, directory, ".gitignore")));
    } catch {
      patterns = [];
    }
    cache.set(directory, patterns);
    return patterns;
  };

  if (!patternsIn("").length && !fs.exists(root)) return NOTHING_IGNORED;

  const generatedFileSuffixes = patternsIn("")
    .filter((pattern) => !pattern.negated && !pattern.directoryOnly && pattern.suffix !== undefined)
    .map((pattern) => pattern.suffix as string)
    .filter((suffix) => GENERATED_SUFFIX.test(suffix));

  return {
    generatedFileSuffixes,
    ignores(input: string, options: { directory?: boolean } = {}): boolean {
      const path = normalizePath(input).replace(/^\.\//, "").replace(/\/$/, "");
      if (!path || path.startsWith("..")) return false;

      let excluded = false;
      const candidates = selfAndAncestors(path);
      // Each .gitignore sees paths relative to its own directory: the root, then
      // each ancestor directory of the path in turn.
      for (const base of ["", ...candidates.filter((candidate) => candidate.isAncestor).map((c) => c.path)]) {
        const patterns = patternsIn(base);
        if (!patterns.length) continue;
        const prefix = base ? `${base}/` : "";

        for (const candidate of candidates) {
          if (prefix && !candidate.path.startsWith(prefix)) continue;
          const relative = candidate.path.slice(prefix.length);
          const isDirectory = candidate.isAncestor || options.directory === true;
          for (const pattern of patterns) {
            // A directory-only pattern can only match a directory; for the path
            // itself that is known only when the caller says so.
            if (pattern.directoryOnly && !isDirectory) continue;
            const whole = !candidate.isAncestor && options.directory === true && pattern.coversContents;
            const matches = pattern.regex.test(relative) || (whole && pattern.regex.test(`${relative}/`));
            if (!matches) continue;
            if (pattern.negated) return false;
            excluded = true;
          }
        }
      }
      return excluded;
    },
  };
}
