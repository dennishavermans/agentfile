/**
 * Skill quality analysis.
 *
 * Distinct from `validate.ts`: nothing here violates the specification, so
 * nothing here is an error. These are the ways a specification-compliant skill
 * can still fail to be useful.
 *
 * There is deliberately **no score**. The rework brief is explicit that a
 * scoring system must be explainable and that arbitrary scores are not
 * acceptable, and a single number rolled up from six unrelated signals cannot be
 * explained — it can only be argued with. Each finding stands on its own,
 * carries its own threshold, and says where the threshold came from.
 */

import { join } from "node:path";
import { analyzeSkillRouting, estimateContext, jaccardSimilarity, tokenize } from "../analysis/index.js";
import { type Diagnostic, diagnostic, type Location } from "../diagnostics/index.js";
import type { FileSystem } from "../fs/index.js";
import type { AgentConfiguration, SkillEntry } from "../ir/index.js";
import { basenameOf, dirnameOf } from "../paths/index.js";
import { resolveRelative } from "./references.js";
import { MAX_INSPECTED_BYTES } from "./security.js";
import {
  CLAUDE_EXTENSION_FIELDS,
  CLAUDE_LISTING_LIMIT,
  CURSOR_EXTENSION_FIELDS,
  RECOMMENDED_BODY_LINES,
  RECOMMENDED_BODY_TOKENS,
} from "./spec.js";

const SPEC_URL = "https://agentskills.io/specification";

/** Similarity at which two skill descriptions stop distinguishing themselves. */
export const AMBIGUOUS_DESCRIPTION_SIMILARITY = 0.6;

/** Longest fenced block a body should carry before it belongs in a resource file. */
export const MAX_INLINE_BLOCK_LINES = 80;

function locationOf(skill: SkillEntry): Location {
  return { file: skill.provenance.file, line: skill.provenance.line };
}

function label(skill: SkillEntry): string {
  return skill.name || basenameOf(skill.provenance.file);
}

// ─── Routing ───────────────────────────────────────────────────────────────

/**
 * AGF103 for descriptions an agent cannot route on.
 *
 * Built from `analyzeSkillRouting`, which is the single judgement of routing
 * quality — a second copy of the same reasoning here is how `doctor` and
 * `validate` would end up disagreeing about the same skill.
 *
 * A missing description is filtered out: that is a specification violation
 * (AGF102), not a quality judgement, and reporting it twice under two codes
 * would make one of them noise.
 *
 * This measures metadata quality and nothing else. A description agentfile
 * considers good does not prove any model will pick the skill; a description
 * this thin makes it unlikely for all of them. The brief is explicit that
 * routing analysis must not claim to predict model behaviour, so neither does
 * the wording.
 */
export function routingDiagnostics(configuration: AgentConfiguration): Diagnostic[] {
  const signals = analyzeSkillRouting(configuration);
  const byFile = new Map(configuration.skills.map((skill) => [skill.provenance.file, skill]));
  const diagnostics: Diagnostic[] = [];

  for (const signal of signals) {
    const problems = signal.problems.filter((problem) => problem.kind !== "missing-description");
    if (!problems.length) continue;

    const skill = byFile.get(signal.file);
    if (!skill) continue;

    diagnostics.push(
      diagnostic({
        code: "AGF103",
        message: `Skill "${label(skill)}" is hard to route on: ${problems[0].message}`,
        explanation: [
          ...problems.map((problem) => `  ${problem.message}`),
          "",
          "Current description:",
          `  ${skill.description.trim()}`,
          "",
          "This measures the metadata, not model behaviour. A good description makes",
          "correct routing likely; it does not guarantee it, and agentfile does not",
          `claim otherwise.\n\nSpecification:\n  ${SPEC_URL}`,
        ].join("\n"),
        suggestion:
          "Rewrite the description to say both what the skill does and the situations it should be used in, naming the specific technologies or tasks involved.",
        location: locationOf(skill),
        data: {
          skill: label(skill),
          descriptionLength: signal.descriptionLength,
          problems: problems.map((problem) => problem.kind).join(","),
        },
      }),
    );
  }

  return diagnostics;
}

/**
 * AGF103 for two skills whose descriptions do not distinguish themselves.
 *
 * This is the one "overly broad description" signal that can be measured rather
 * than guessed: whether a description is broad in the abstract is a judgement
 * agentfile will not fake, but whether two skills in the same repository give an
 * agent any basis to choose between them is a comparison.
 */
export function ambiguousRoutingDiagnostics(configuration: AgentConfiguration): Diagnostic[] {
  const skills = configuration.skills.filter((skill) => skill.description.trim());
  const tokenSets = skills.map((skill) => new Set(tokenize(skill.description.toLowerCase())));
  const diagnostics: Diagnostic[] = [];

  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const similarity = jaccardSimilarity(tokenSets[i], tokenSets[j]);
      if (similarity < AMBIGUOUS_DESCRIPTION_SIMILARITY) continue;

      const percentage = Math.round(similarity * 100);
      diagnostics.push(
        diagnostic({
          code: "AGF103",
          message: `Skills "${label(skills[i])}" and "${label(skills[j])}" have ${percentage}% similar descriptions`,
          explanation: [
            "An agent chooses between skills using their descriptions alone. These two",
            "give it very little to go on:",
            "",
            `  ${label(skills[i])} — ${skills[i].description.trim()}`,
            `  ${label(skills[j])} — ${skills[j].description.trim()}`,
            "",
            "Similarity is measured on words, not meaning. If these are genuinely",
            "different skills, say what separates them in the descriptions.",
          ].join("\n"),
          suggestion:
            "Make each description name what is specific to that skill — the technology, the task, or the situation the other one does not cover.",
          location: locationOf(skills[i]),
          related: [{ location: locationOf(skills[j]), message: `${percentage}% similar description` }],
          data: { skills: `${label(skills[i])},${label(skills[j])}`, similarity },
        }),
      );
    }
  }

  return diagnostics;
}

// ─── Context ───────────────────────────────────────────────────────────────

/** Longest fenced block in a markdown body, in lines. */
function longestFencedBlock(body: string): { lines: number; startLine: number } {
  const lines = body.split("\n");
  let longest = 0;
  let longestStart = 0;
  let fence: string | undefined;
  let start = 0;

  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^\s*(`{3,}|~{3,})/);
    if (!match) continue;

    if (fence && lines[index].trimStart().startsWith(fence)) {
      const length = index - start;
      if (length > longest) {
        longest = length;
        longestStart = start;
      }
      fence = undefined;
    } else if (!fence) {
      fence = match[1];
      start = index;
    }
  }

  return { lines: longest, startLine: longestStart + 1 };
}

/**
 * AGF104 when a skill body is larger than the specification recommends.
 *
 * Skills exist for progressive disclosure: metadata at startup, the body only on
 * activation, resources only on demand. A body large enough to be a document
 * defeats the middle step — everything in it loads the moment the skill is
 * selected, whether or not it is relevant to the request.
 */
export function contextDiagnostics(configuration: AgentConfiguration): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const skill of configuration.skills) {
    const estimate = estimateContext(skill.body);
    const location = locationOf(skill);

    if (estimate.estimatedTokens > RECOMMENDED_BODY_TOKENS || estimate.lines > RECOMMENDED_BODY_LINES) {
      const reasons = [
        estimate.estimatedTokens > RECOMMENDED_BODY_TOKENS
          ? `roughly ${estimate.estimatedTokens.toLocaleString("en-US")} tokens against a recommended ${RECOMMENDED_BODY_TOKENS.toLocaleString("en-US")}`
          : "",
        estimate.lines > RECOMMENDED_BODY_LINES
          ? `${estimate.lines} lines against a recommended ${RECOMMENDED_BODY_LINES}`
          : "",
      ].filter(Boolean);

      diagnostics.push(
        diagnostic({
          code: "AGF104",
          message: `Skill "${label(skill)}" body is ${reasons.join(" and ")}`,
          explanation: [
            "Skills exist for progressive disclosure: metadata loads at startup, the body",
            "only when the skill is selected, and resources only when they are needed. A",
            "body this large defeats the middle step — all of it enters context the moment",
            "the skill is chosen, relevant or not.",
            "",
            "The token figure is estimated from character length, not measured with any",
            `target's tokenizer. Both limits are the specification's recommendations.\n\nSpecification:\n  ${SPEC_URL}`,
          ].join("\n"),
          suggestion:
            "Move reference material into `references/` and detailed procedures into `scripts/`, leaving the body as the instructions the agent needs every time it uses this skill.",
          location,
          data: {
            skill: label(skill),
            estimatedTokens: estimate.estimatedTokens,
            lines: estimate.lines,
            method: estimate.method,
          },
        }),
      );
    }

    const block = longestFencedBlock(skill.body);
    if (block.lines > MAX_INLINE_BLOCK_LINES) {
      diagnostics.push(
        diagnostic({
          code: "AGF104",
          message: `Skill "${label(skill)}" embeds a ${block.lines}-line code block in its body`,
          explanation:
            "A block this size is reference material, and it loads in full every time the skill is selected. " +
            "As a file under `references/` or `scripts/` it would load only when it is actually needed.",
          suggestion: "Move the block into a resource file and link to it from the body.",
          location: { file: skill.provenance.file, line: block.startLine },
          data: { skill: label(skill), blockLines: block.lines },
        }),
      );
    }
  }

  return diagnostics;
}

// ─── Resources ─────────────────────────────────────────────────────────────

/** Relative links and inline paths mentioned in a skill body. */
function referencedPaths(body: string): Set<string> {
  const found = new Set<string>();

  // Markdown links, plus bare paths in prose or inline code.
  for (const match of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) found.add(match[1].trim());
  for (const match of body.matchAll(/`([^`\n]+)`/g)) found.add(match[1].trim());
  for (const match of body.matchAll(/(?:^|\s)((?:scripts|references|assets)\/[\w./-]+)/g)) found.add(match[1]);

  return found;
}

/** True when the body mentions a resource by path or by filename. */
function isReferenced(resourcePath: string, references: ReadonlySet<string>, body: string): boolean {
  if (references.has(resourcePath) || references.has(`./${resourcePath}`)) return true;

  const name = basenameOf(resourcePath);
  for (const reference of references) {
    if (reference === name || reference.endsWith(`/${name}`)) return true;
  }

  // A script is often named in prose rather than linked.
  return body.includes(resourcePath) || body.includes(name);
}

/** Where to read the files a skill bundles, so references can be followed through them. */
export interface SkillResourceOptions {
  /** Absolute project root. */
  root: string;
  fs: FileSystem;
  /** Largest bundled file to read. Defaults to `MAX_INSPECTED_BYTES`. */
  maxBytes?: number;
}

/**
 * Files never read for the paths they mention: images, media, archives, fonts
 * and compiled code. Skipped before reading, so a large binary costs nothing;
 * anything else is read and dropped if it turns out to be binary after all.
 */
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tif",
  ".tiff",
  ".avif",
  ".pdf",
  ".zip",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".tar",
  ".jar",
  ".mp3",
  ".mp4",
  ".wav",
  ".ogg",
  ".mov",
  ".webm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".wasm",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".bin",
  ".class",
  ".pyc",
  ".node",
]);

const JS_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"];
const MARKDOWN_EXTENSIONS = [".md", ".mdx", ".markdown"];

function extensionOf(path: string): string {
  const name = basenameOf(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/**
 * The files a script imports, as paths relative to the skill directory.
 *
 * JavaScript and TypeScript import a sibling as `./os.mjs` — which the
 * file-name check already sees — but just as often as `./os`, or as `./os.js`
 * for a file that is `os.ts`. Python imports a module, never a file name.
 * Each import is turned into the files it could load; for JavaScript only
 * relative imports count, because a bare specifier is a package, not something
 * in the skill. Markdown is read for both, since its code examples import too.
 */
function importedPaths(file: string | undefined, text: string): Set<string> {
  // No file is SKILL.md itself, at the skill's root.
  const directory = file ? dirnameOf(file) : "";
  const found = new Set<string>();
  const extension = file ? extensionOf(file) : ".md";
  // A page's code examples count too: a body that shows
  // `from core.gif_builder import GIFBuilder` tells the agent to load that file.
  const prose = MARKDOWN_EXTENSIONS.includes(extension);

  if (prose || JS_EXTENSIONS.includes(extension)) {
    const specifiers = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"'\n]+)["']/g;
    for (const match of text.matchAll(specifiers)) {
      const resolved = resolveRelative(directory, match[1]);
      if (!resolved) continue;
      found.add(resolved);
      for (const candidate of JS_EXTENSIONS) {
        found.add(`${resolved}${candidate}`);
        found.add(`${resolved}/index${candidate}`);
      }
      // TypeScript's ESM convention: `./util.js` in the source names `util.ts`.
      if (/\.[mc]?js$/.test(resolved)) {
        for (const candidate of [".ts", ".mts", ".cts", ".tsx"]) found.add(resolved.replace(/\.[mc]?js$/, candidate));
      }
    }
  }

  if (prose || extension === ".py") {
    const module = (base: string | undefined, name: string) => {
      if (base === undefined || !name) return;
      const path = [base, name.replaceAll(".", "/")].filter(Boolean).join("/");
      found.add(`${path}.py`);
      found.add(`${path}/__init__.py`);
    };
    const names = (list: string) =>
      list
        .replace(/[()]/g, "")
        .split(",")
        .map((part) => part.trim().split(/\s+/)[0])
        .filter(Boolean);

    for (const match of text.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([^\n#]+)/gm)) {
      const [, dots, from, imported] = match;
      // `from .x import y` climbs one package per dot beyond the first; a
      // script run directly finds its siblings by plain name, so no dots means
      // the script's own folder.
      const base = dots.length > 1 ? resolveRelative(directory, "../".repeat(dots.length - 1)) : directory;
      if (from) module(base, from);
      else for (const name of names(imported)) module(base, name);
    }
    for (const match of text.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
      for (const name of names(match[1])) module(directory, name);
    }
  }

  return found;
}

/**
 * True when `text` names `folder/` as a folder: followed by nothing that
 * continues the path. `surfaces/` names the folder; `surfaces/browser.md` names
 * a file and is judged as one. A path that only ends in the folder's name, such
 * as `<skill>/surfaces/` or `../surfaces/`, names it too, and so does one that
 * ends a sentence: the full stop in `under assets/.` is punctuation. An explicit
 * `./canvas-fonts` needs no trailing slash; a bare word without one is prose.
 */
function mentionsFolder(text: string, folder: string): boolean {
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|[\\s(\\[\`'"/])(?:(?:\\./)?${escaped}/|\\./${escaped})(?=$|[\\s)\\]\`'",;:!?*|]|\\.(?:\\s|$))`,
    "m",
  ).test(text);
}

/** Every folder a resource sits in, innermost last: `assets/tools/x.png` gives `assets`, `assets/tools`. */
function foldersOf(path: string): string[] {
  const segments = path.split("/").slice(0, -1);
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

/** A bundled file's text, or undefined when it is binary, too large, or unreadable. */
function readBundled(skill: SkillEntry, path: string, options: SkillResourceOptions): string | undefined {
  if (!skill.directory || BINARY_EXTENSIONS.has(extensionOf(path))) return undefined;
  let text: string;
  try {
    text = options.fs.readFile(join(options.root, skill.directory, path));
  } catch {
    return undefined;
  }
  if (text.length > (options.maxBytes ?? MAX_INSPECTED_BYTES) || text.includes("\u0000")) return undefined;
  return text;
}

/** How a bundled file is reached. */
interface Reach {
  /** Pointed at by SKILL.md itself: its description, licence or body. */
  fromSkill: boolean;
  /** Bundled Markdown pages that point at it. */
  fromPages: string[];
}

/**
 * The bundled files something in the skill points at, and from where.
 *
 * Starts from what is always loaded, the description, the licence and the
 * body, and follows every file they point at through to the files that one
 * points at, the way an agent reading the skill would. A file counts as
 * pointed at when it is linked, named by path or by file name, sits in a
 * folder that is named, or is imported by a script or a page's code example.
 * A file reachable only from another unreferenced file stays unreferenced: a
 * chain no one starts is still left over.
 *
 * Without `options` nothing is read, and only the description, the licence and
 * the body count, which is what this check did before it followed references.
 */
function resourceReach(skill: SkillEntry, options?: SkillResourceOptions): Map<string, Reach> {
  const reach = new Map<string, Reach>();
  const folders = [...new Set(skill.resources.flatMap((resource) => foldersOf(resource.path)))];
  // `license` belongs with them: the specification defines it as a licence name
  // or a reference to a bundled licence file, and `license: Complete terms in
  // LICENSE.txt` is how Anthropic's own skills point at theirs.
  const pending: Array<{ file?: string; text: string }> = [
    { text: [skill.description, skill.license ?? "", skill.body].join("\n") },
  ];

  for (let source = pending.pop(); source; source = pending.pop()) {
    const references = referencedPaths(source.text);
    const named = new Set(folders.filter((folder) => mentionsFolder(source.text, folder)));
    const imported = importedPaths(source.file, source.text);
    const page = source.file !== undefined && MARKDOWN_EXTENSIONS.includes(extensionOf(source.file));

    for (const resource of skill.resources) {
      if (resource.path === source.file) continue;
      const pointedAt =
        imported.has(resource.path) ||
        foldersOf(resource.path).some((folder) => named.has(folder)) ||
        isReferenced(resource.path, references, source.text);
      if (!pointedAt) continue;

      const known = reach.get(resource.path);
      if (known) {
        if (page && source.file) known.fromPages.push(source.file);
        continue;
      }
      reach.set(resource.path, {
        fromSkill: source.file === undefined,
        fromPages: page && source.file ? [source.file] : [],
      });
      const text = options ? readBundled(skill, resource.path, options) : undefined;
      if (text !== undefined) pending.push({ file: resource.path, text });
    }
  }

  return reach;
}

const BEST_PRACTICES_URL = "https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices";

/**
 * AGF105 for resource layout.
 *
 * Info severity throughout, deliberately. A platform may list a skill directory
 * rather than following links, so an unreferenced file is not necessarily
 * broken — it is worth knowing about and not worth failing a build over.
 */
export function resourceDiagnostics(configuration: AgentConfiguration, options?: SkillResourceOptions): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const skill of configuration.skills) {
    if (!skill.resources.length) continue;

    const reach = resourceReach(skill, options);

    // "Keep file references one level deep from SKILL.md" is about reference
    // chains, not folders: the specification allows any files and directories,
    // and Anthropic's own guidance organises references as
    // `reference/finance.md`. Measuring folder depth reported CybeDefend's
    // `assets/tools/*.png` and every page under `references/api/` while saying
    // nothing about the chain the rule is for: a page only another page links
    // to, which an agent may preview rather than read. Pages only, because a
    // script importing a script is code, not a reference an agent reads.
    const chained = skill.resources.filter((resource) => {
      const found = reach.get(resource.path);
      return (
        MARKDOWN_EXTENSIONS.includes(extensionOf(resource.path)) &&
        found &&
        !found.fromSkill &&
        found.fromPages.length > 0
      );
    });
    if (chained.length) {
      diagnostics.push(
        diagnostic({
          code: "AGF105",
          message: `Skill "${label(skill)}" has ${chained.length} page${chained.length === 1 ? "" : "s"} reached only through another page`,
          explanation: [
            'The specification asks for references one level deep: "Keep file references',
            'one level deep from `SKILL.md`. Avoid deeply nested reference chains."',
            "Anthropic's skill-authoring guidance gives the reason: a file referenced from",
            "another referenced file may be previewed with `head` rather than read in full,",
            "so what it says can be missed. SKILL.md does not point at these; another page does:",
            "",
            ...chained
              .slice(0, 5)
              .map((resource) => `  ${resource.path} (from ${reach.get(resource.path)?.fromPages[0]})`),
            ...(chained.length > 5 ? [`  …and ${chained.length - 5} more`] : []),
            "",
            "Folders are not the concern: a page may sit at any depth, as long as SKILL.md",
            "points at it.",
            `\nSpecification:\n  ${SPEC_URL}#file-references`,
            `Skill authoring best practices:\n  ${BEST_PRACTICES_URL}`,
          ].join("\n"),
          suggestion: "Link each of these from SKILL.md, or name the folder they sit in there.",
          location: locationOf(skill),
          data: { skill: label(skill), chainedReferences: chained.length },
        }),
      );
    }

    // The description counts as pointing at a file, not just the body. It is
    // the part of a skill that is always loaded, and a skill whose description
    // says "see references/setup.md" has pointed at that file as plainly as the
    // body could. Searching only the body reported real, linked resources as
    // orphans — found by verifying agentfile's own findings against PostHog.
    //
    // So do the files those point at. Searching only SKILL.md reported 34 of
    // the 50 files in CybeDefend's skill as mentioned by nothing, when 32 are
    // linked from its pages, imported by its scripts, or sit in `surfaces/`,
    // a folder its body names. The two left are the ones nothing points at.
    const unreferenced = skill.resources.filter((resource) => !reach.has(resource.path));

    if (unreferenced.length) {
      diagnostics.push(
        diagnostic({
          code: "AGF105",
          message: `Skill "${label(skill)}" bundles ${unreferenced.length} file${unreferenced.length === 1 ? "" : "s"} nothing mentions`,
          explanation: [
            ...(options
              ? [
                  "These files ship with the skill, and nothing in it points at them: not its",
                  "description, licence or body, and no file those lead to, by link, by name,",
                  "by folder, or by import:",
                ]
              : ["These files ship with the skill and neither its description, licence nor body", "points at them:"]),
            "",
            ...unreferenced.slice(0, 5).map((resource) => `  ${resource.path} (${resource.kind})`),
            ...(unreferenced.length > 5 ? [`  …and ${unreferenced.length - 5} more`] : []),
            "",
            "A platform may list the skill directory rather than following links, so this",
            "is not necessarily broken — but a file the instructions never mention is more",
            "often left over than deliberate.",
          ].join("\n"),
          suggestion: "Reference each file from the body where it should be used, or remove it.",
          location: locationOf(skill),
          data: { skill: label(skill), unreferenced: unreferenced.length },
        }),
      );
    }
  }

  return diagnostics;
}

// ─── Portability ───────────────────────────────────────────────────────────

/**
 * AGF106 for frontmatter that does not travel.
 *
 * Non-spec keys are not a mistake — Claude Code documents several, and they are
 * useful. They are a constraint: claude.ai uploads and the Skills API reject
 * keys outside the specification, so a skill using them is not portable to those
 * surfaces. Saying which keys and whose extension they are is the difference
 * between a useful warning and a scold.
 */
export function portabilityDiagnostics(configuration: AgentConfiguration): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const skill of configuration.skills) {
    const extensionKeys = Object.keys(skill.extensions ?? {}).sort();
    const location = locationOf(skill);

    if (extensionKeys.length) {
      const attributed = extensionKeys.map((key) => {
        const owners = [
          CLAUDE_EXTENSION_FIELDS.includes(key) ? "Claude Code" : "",
          CURSOR_EXTENSION_FIELDS.includes(key) ? "Cursor" : "",
        ].filter(Boolean);
        return `  ${key}${owners.length ? ` — documented by ${owners.join(" and ")}` : " — not documented by any platform agentfile has verified"}`;
      });

      diagnostics.push(
        diagnostic({
          code: "AGF106",
          message: `Skill "${label(skill)}" uses ${extensionKeys.length} frontmatter field${extensionKeys.length === 1 ? "" : "s"} outside the specification`,
          explanation: [
            ...attributed,
            "",
            "These work where the platform that defines them reads the skill. They are",
            "rejected by claude.ai uploads and the Skills API, which accept only the",
            "specification's fields, so a skill using them cannot be shared through those",
            `surfaces unchanged.\n\nSpecification:\n  ${SPEC_URL}`,
          ].join("\n"),
          suggestion:
            "Keep them if the skill is only ever loaded from this repository. If it needs to be shareable, move the behaviour into the body and drop the extension fields.",
          location,
          data: { skill: label(skill), fields: extensionKeys.join(",") },
        }),
      );
    }

    // Claude Code truncates the skill listing at a documented length; a
    // description plus when_to_use beyond it is silently cut.
    const whenToUse = String(skill.extensions?.when_to_use ?? "");
    const listingLength = skill.description.trim().length + whenToUse.trim().length;
    if (listingLength > CLAUDE_LISTING_LIMIT) {
      diagnostics.push(
        diagnostic({
          code: "AGF106",
          message: `Skill "${label(skill)}" has ${listingLength} characters of routing metadata, over Claude Code's ${CLAUDE_LISTING_LIMIT}-character listing limit`,
          explanation:
            "Claude Code truncates `description` plus `when_to_use` at that length in its skill listing. " +
            "Truncation happens where the limit falls, not where the meaning ends, so the part that decides routing may be the part that is cut.",
          suggestion: "Bring the combined length under the limit, putting the decisive wording first.",
          location,
          data: { skill: label(skill), listingLength, limit: CLAUDE_LISTING_LIMIT },
        }),
      );
    }
  }

  return diagnostics;
}

/** Every quality finding for every skill. */
export function analyzeSkillQuality(configuration: AgentConfiguration, options?: SkillResourceOptions): Diagnostic[] {
  return [
    ...routingDiagnostics(configuration),
    ...ambiguousRoutingDiagnostics(configuration),
    ...contextDiagnostics(configuration),
    ...resourceDiagnostics(configuration, options),
    ...portabilityDiagnostics(configuration),
  ];
}
