/**
 * Keeping a path that a repository supplies inside the folder it belongs to.
 *
 * Paths in `ai/contract.yaml`, an agent's `config.yaml` and the manifest are
 * written by whoever wrote the repository, and `agentfile sync` runs on
 * repositories people clone. Joining such a path onto the project root is not
 * enough: `join(root, "../../.bashrc")` is a path outside the root, and so is
 * any path that passes through a symbolic link pointing elsewhere.
 *
 * The check therefore runs twice. First on the path as written: resolved
 * against the root, then compared with `path.relative`, never by string
 * prefix — the Node.js pattern of OWASP's Path Traversal Prevention Cheat Sheet,
 * which also warns that such a lexical check still lets a symbolic link inside
 * the base lead outside it. So the second check runs on where the path
 * physically leads, canonicalized with realpath as CWE-22's mitigations
 * recommend. Both must stay inside the root's own physical location. A path
 * that cannot be followed — a link whose target does not exist — cannot be
 * checked, and is refused rather than trusted.
 *
 *   https://cheatsheetseries.owasp.org/cheatsheets/Path_Traversal_Prevention_Cheat_Sheet.html
 *   https://cwe.mitre.org/data/definitions/22.html
 */

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A path from repository content that leads outside the folder it must stay in. */
export class PathOutsideRootError extends Error {
  readonly code = "PATH_OUTSIDE_ROOT";

  constructor(
    /** The path as the repository wrote it. */
    readonly path: string,
    /** The folder it had to stay inside. */
    readonly root: string,
    reason: string,
  ) {
    super(`"${path}" ${reason} ${root}, so agentfile will not read or write it`);
    this.name = "PathOutsideRootError";
  }
}

/**
 * True when `target` is `base` itself or inside it. Both must be absolute and
 * already resolved. Compares path segments, never string prefixes, so a sibling
 * such as `/repo-evil` is not inside `/repo`, while a name that merely starts
 * with two dots, such as `..notes.md`, is.
 */
export function isInsideDirectory(base: string, target: string): boolean {
  const path = relative(base, target);
  if (path === "") return true;
  // On Windows a target on another drive comes back absolute.
  if (isAbsolute(path)) return false;
  return path !== ".." && !path.startsWith(`..${sep}`);
}

/**
 * Where `path` physically leads: the nearest part of it that exists, resolved
 * through every symbolic link, with the parts that do not exist yet appended.
 * Throws when an existing part cannot be resolved, which is what a link to a
 * missing target does.
 */
function physicalLocation(path: string): string {
  const missing: string[] = [];
  let current = path;

  for (;;) {
    // lstat, not stat: a link whose target is missing still exists as a link,
    // and writing through it would create the target wherever it points.
    if (lstatSync(current, { throwIfNoEntry: false })) {
      return missing.length ? join(realpathSync(current), ...missing) : realpathSync(current);
    }
    const parent = dirname(current);
    if (parent === current) return path;
    missing.unshift(basename(current));
    current = parent;
  }
}

/**
 * Resolves `path` against `root` and returns the absolute result, or throws a
 * {@link PathOutsideRootError} when the result is outside `root`, either as
 * written or once symbolic links are followed. Absolute paths are resolved
 * as they are, so they pass only when they point inside `root`.
 *
 * Use it wherever a path that came from repository content is about to be
 * read, written or deleted.
 */
export function resolveInsideRoot(root: string, path: string): string {
  const base = resolve(root);
  const target = resolve(base, path);

  if (!isInsideDirectory(base, target)) {
    throw new PathOutsideRootError(path, root, "resolves to a location outside");
  }

  let physicalBase: string;
  let physicalTarget: string;
  try {
    physicalBase = physicalLocation(base);
    physicalTarget = physicalLocation(target);
  } catch {
    throw new PathOutsideRootError(
      path,
      root,
      "passes through a symbolic link that cannot be resolved, so it may lead outside",
    );
  }

  if (!isInsideDirectory(physicalBase, physicalTarget)) {
    throw new PathOutsideRootError(path, root, "passes through a symbolic link that leads outside");
  }

  return target;
}

/** {@link resolveInsideRoot} as a yes-or-no question, for filtering rather than failing. */
export function staysInsideRoot(root: string, path: string): boolean {
  try {
    resolveInsideRoot(root, path);
    return true;
  } catch {
    return false;
  }
}
