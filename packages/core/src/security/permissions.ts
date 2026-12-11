/**
 * Permission rules.
 *
 * A permission rule is the one place where a typo silently grants or silently
 * fails to grant. Every finding here is a *documented* mechanic of Claude Code's
 * permission syntax, not a style preference — the value of this check is that it
 * knows the rules a developer reasonably would not:
 *
 *   • `Bash(ls*)` and `Bash(ls *)` are different. Without the space there is no
 *     word boundary, so `Bash(ls*)` also matches `lsof`.
 *   • `:*` is recognised only at the end of a pattern. In `Bash(git:* push)` the
 *     colon is literal and the rule matches nothing.
 *   • An unanchored glob in an *allow* rule — `*`, `B*`, `mcp__*` — is skipped
 *     with a warning and auto-approves nothing.
 *   • Rules are evaluated deny, then ask, then allow, and specificity does not
 *     change that order. A broad deny cannot carry allowlist exceptions, so an
 *     allow rule covered by a deny rule is dead.
 *   • Exec wrappers (`watch`, `setsid`, `ionice`, `flock`) and `find` with
 *     `-exec`/`-delete` are not auto-approved by a prefix rule.
 *   • An `mcp__` rule with parentheses is skipped when the settings file loads.
 *     A deny rule written that way denies nothing.
 *   • A tool's primary content field cannot be matched with `param:value`
 *     syntax. `Bash(command:rm *)` is ignored with a startup warning.
 *   • Environment runners (`npx`, `devbox run`, `docker exec`, …) are not
 *     stripped wrappers, so `Bash(devbox run *)` allows `devbox run rm -rf .`.
 *   • A command is split on `&&`, `||`, `;`, `|`, `|&`, `&` and newlines, and a
 *     rule must match each subcommand on its own. A rule that spans a separator
 *     matches nothing — including `Bash(curl * | sh)` in a deny list.
 *   • The words before the first `*` are all that limit a rule, so in
 *     `Bash(git * main)` only `git` limits it.
 *   • A tool name is a single identifier. `Stop Task` matches no tool.
 *

 * Source: https://code.claude.com/docs/en/permissions
 */

import { type Diagnostic, diagnostic, type Location } from "../diagnostics/index.js";
import type { AgentConfiguration, PermissionRule } from "../ir/index.js";

const PERMISSIONS_DOC = "https://code.claude.com/docs/en/permissions";

/** Commands a prefix rule cannot auto-approve, per the documentation. */
const EXEC_WRAPPERS = ["watch", "setsid", "ionice", "flock"];

/**
 * Fields that hold what a tool actually does, which `param:value` cannot match.
 *
 * Documented, and quoted here because the list is the whole check: "You can't
 * match a tool's primary content field this way: `command` for Bash and
 * PowerShell, `file_path` for Read, Edit, and Write, `path` for Grep and Glob,
 * `notebook_path` for NotebookEdit, and `url` for WebFetch."
 */
const PRIMARY_CONTENT_FIELDS: ReadonlyArray<{ field: string; tools: readonly string[] }> = [
  { field: "command", tools: ["Bash", "PowerShell"] },
  { field: "file_path", tools: ["Read", "Edit", "Write"] },
  { field: "path", tools: ["Grep", "Glob"] },
  { field: "notebook_path", tools: ["NotebookEdit"] },
  { field: "url", tools: ["WebFetch"] },
];

/**
 * Runners that execute their arguments, and that Claude Code does not strip.
 *
 * The documentation names these five and says "such as", so this is the
 * documented list rather than a complete one. Guessing at the rest — `uv run`,
 * `bundle exec`, `pnpm dlx` — would be inventing platform behaviour, which is
 * the mistake this analyser exists to catch in other people's configuration.
 */
const ENVIRONMENT_RUNNERS = ["direnv exec", "devbox run", "mise exec", "docker exec", "npx"];

/**
 * The first shell operator that splits a rule into subcommands, if any.
 *
 * Documented: "The recognized command separators are `&&`, `||`, `;`, `|`,
 * `|&`, `&`, and newlines. A rule must match each subcommand independently."
 * Splitting happens before matching, which is why `Bash(safe-cmd *)` does not
 * cover `safe-cmd && other-cmd` even though `*` matches any text.
 *
 * Quoting matters and is the difference between a useful check and a noisy one.
 * A pipe inside `--jq '.[] | {a}'` or `sed 's|a|b|'` is a character in an
 * argument, not an operator, and 161 rules in a 344-file sample are that shape.
 * `>&` is a redirection, not a background operator, so `2>&1` is not a split —
 * without that, `Bash(bash -i >& /dev/tcp/*)` reads as a dead deny rule.
 */
function commandSeparatorIn(specifier: string): string | undefined {
  let quote: string | undefined;

  for (let index = 0; index < specifier.length; index++) {
    const character = specifier[index];

    if (quote) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ";") return ";";
    if (character === "\n") return "a newline";
    if (character === "|") return specifier[index + 1] === "|" ? "||" : specifier[index + 1] === "&" ? "|&" : "|";
    if (character === "&") {
      if (specifier[index - 1] === ">") continue;
      return specifier[index + 1] === "&" ? "&&" : "&";
    }
  }

  return undefined;
}

function locationOf(rule: PermissionRule): Location {
  return { file: rule.provenance.file, line: rule.provenance.line };
}

interface ParsedRule {
  /** Tool name, e.g. `Bash`. */
  tool: string;
  /** Specifier inside the parentheses, or undefined for a bare tool rule. */
  specifier?: string;
}

/**
 * A specifier with its `:*` suffix written as the space form it means.
 *
 * Documented: "The `:*` suffix is an equivalent way to write a trailing
 * wildcard, so `Bash(ls:*)` matches the same commands as `Bash(ls *)`." Every
 * check that reads the command word has to see the same command either way, or
 * the same rule gets two different verdicts depending on which spelling its
 * author preferred. `Bash(find *)` was reported and `Bash(find:*)` was not, and
 * a repository writing all 45 of its rules in the second form got silence.
 *
 * Only a trailing `:*` is the suffix. In `Bash(git:* push)` the colon is
 * literal, which is a different finding and is left for it.
 */
function commandForm(specifier: string): string {
  return specifier.endsWith(":*") ? `${specifier.slice(0, -2)} *` : specifier;
}

/** Splits `Tool(specifier)` into its parts. */
export function parsePermissionRule(rule: string): ParsedRule {
  const match = rule.trim().match(/^([^(]+)\((.*)\)$/);
  if (!match) return { tool: rule.trim() };
  return { tool: match[1].trim(), specifier: match[2] };
}

/**
 * AGF506 for a wildcard with no word boundary.
 *
 * `Bash(ls*)` matching `lsof` is the single most surprising documented behaviour
 * in the permission syntax, and the difference from `Bash(ls *)` is one space.
 *
 * The mechanism is a `*` continuing a word, so it only applies when the
 * character before it is part of one. After punctuation the boundary is already
 * there: `Bash(rm -rf /*)` cannot match a command other than `rm`, the `*` only
 * extends a path, and the fix this check would otherwise suggest —
 * `Bash(rm -rf / *)` — is a different rule that stops matching `rm -rf /etc`.
 * Handing someone a change that quietly weakens their deny rule is worse than
 * saying nothing.
 */
function missingWordBoundary(rule: PermissionRule): Diagnostic[] {
  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];
  if (!specifier.endsWith("*") || specifier.endsWith(" *")) return [];
  if (!/[A-Za-z0-9_]\*$/.test(specifier)) return [];

  const prefix = specifier.slice(0, -1);
  if (!prefix || prefix.endsWith(":")) return [];

  // A rule that opens with `*` matches any text before the prefix as well, so
  // the word boundary this check is about decides nothing — and the sentence it
  // would print is false, because no program is named `*xmrig`. `programWildcard`
  // says the true thing for allow rules; for deny rules there is nothing to say.
  if (prefix.trimStart().startsWith("*")) return [];

  // What the fusion can reach decides the volume. On a one-word prefix the
  // star continues the program name itself, so `Bash(python*)` quietly grants
  // `python3` with any arguments — a different interpreter, not a longer
  // spelling. After that first word the fused text must still share the
  // prefix, so the reach is bounded by what commands happen to extend it:
  // `git logfoo` is nobody's command. Measured on Claude Code 2.1.238 for the
  // prisma shape: `Bash(pnpm build*)` approves `pnpm buildx`.
  const singleWord = !prefix.trim().includes(" ");
  const severity = rule.effect === "allow" ? (singleWord ? "warning" : "info") : "info";

  return [
    diagnostic({
      code: "AGF506",
      severity,
      message: singleWord
        ? `Permission rule ${rule.rule} also matches every program whose name starts with "${prefix}"`
        : `Permission rule ${rule.rule} has no word boundary, so it matches more than "${prefix}"`,
      explanation: [
        `A \`*\` with no space before it does not enforce a word boundary, so this rule`,
        `also matches any command starting with "${prefix}" — \`${prefix}x\`, \`${prefix}foo\`, and so on.`,
        singleWord
          ? `\nThe prefix is a bare program name, so the fusion swaps the program itself:\n\`${prefix}3\`, \`${prefix}w\`, or any sibling binary, each with any arguments the\nwildcard then spans.`
          : "",
        "",
        `\`Bash(${prefix} *)\` — with the space — matches only \`${prefix}\` followed by arguments.`,
        rule.effect === "allow"
          ? "\nAs an allow rule this grants more than it appears to."
          : "\nAs a deny or ask rule this is broader than it appears, which is usually the safe direction.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion: `Write \`Bash(${prefix} *)\` if you meant the command "${prefix}" with any arguments.`,
      location: locationOf(rule),
      data: {
        rule: rule.rule,
        effect: rule.effect,
        problem: "missing-word-boundary",
        consequence: singleWord ? "program-substitution" : "prefix-fusion",
      },
    }),
  ];
}

/**
 * AGF506 for `:*` used anywhere but the end, where the colon is literal.
 *
 * Documented for Bash, and for PowerShell which "use the same shape as Bash
 * rules": "The `:*` suffix is an equivalent way to write a trailing wildcard...
 * The `:*` form is only recognized at the end of a pattern."
 *
 * It is not a rule about colons in general. Other tools give the colon their own
 * meaning — `WebFetch(domain:*.example.com)` is a documented form that matches
 * any subdomain at any depth — and reading `:*` there as a broken Bash prefix
 * calls a working rule dead.
 */
const COLON_WILDCARD_TOOLS = ["Bash", "PowerShell"];

function misplacedColonWildcard(rule: PermissionRule): Diagnostic[] {
  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (!COLON_WILDCARD_TOOLS.includes(tool)) return [];
  if (!specifier?.includes(":*")) return [];
  if (specifier.endsWith(":*")) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Permission rule ${rule.rule} matches nothing: \`:*\` is only recognised at the end of a pattern`,
      explanation: [
        "Anywhere else the colon is treated as a literal character, so this rule never",
        "matches a real command. Nothing reports it at load time — the rule simply has",
        "no effect.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion: "Move `:*` to the end of the pattern, or use a space-separated prefix form instead.",
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "misplaced-colon-wildcard" },
    }),
  ];
}

/**
 * AGF506 for an unanchored glob in an allow rule.
 *
 * Documented: allow rules accept tool-name globs only after a literal
 * `mcp__<server>__` prefix. Anything else is skipped with a warning and
 * auto-approves nothing — so the rule a team wrote to grant access grants none.
 */
function unanchoredAllowGlob(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (specifier !== undefined) return [];
  if (!tool.includes("*")) return [];
  if (/^mcp__[^*]+__/.test(tool)) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Allow rule "${rule.rule}" auto-approves nothing`,
      explanation: [
        "Allow rules accept a glob in the tool-name position only after a literal",
        "`mcp__<server>__` prefix, where the server segment contains no glob. Any other",
        "unanchored glob is skipped with a warning at startup and approves nothing.",
        "",
        "The rule looks like a broad grant and is not one, which is the worst of both:",
        "a reader believes access was given, and the agent still prompts.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion:
        'Name the tool explicitly, or scope the glob to one server: "mcp__github__get_*". A deny or ask rule may use a bare glob.',
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "unanchored-allow-glob" },
    }),
  ];
}

/** AGF506 for a prefix rule over a command the documentation says it cannot approve. */
function unapprovableWrapper(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const written = commandForm(specifier);
  const command = written.trim().split(/\s+/)[0].replace(/\*$/, "");
  if (!EXEC_WRAPPERS.includes(command) && command !== "find") return [];
  if (!written.includes("*")) return [];

  return [
    diagnostic({
      code: "AGF506",
      message: `Allow rule ${rule.rule} does not auto-approve ${command}`,
      explanation: [
        command === "find"
          ? "A `Bash(find *)` rule does not cover `find` with `-exec` or `-delete`, so those forms still prompt."
          : `Exec wrappers such as ${EXEC_WRAPPERS.join(", ")} cannot be auto-approved by a prefix rule, so this always prompts in manual mode.`,
        "",
        "The rule is not wrong, but it does not do what it looks like it does.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion: "Write an exact-match rule for the full command string you want approved.",
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "unapprovable-wrapper" },
    }),
  ];
}

/**
 * AGF506 for an `mcp__` rule that carries a specifier.
 *
 * Documented: "When Claude Code loads a settings file, it skips any `mcp__` rule
 * that has parentheses." Skipped, not narrowed — the rule is discarded whole.
 *
 * On a deny rule that is the worst outcome in a permissions file. The rule reads
 * as a restriction, a reviewer counts it as one, and the tool it names is
 * unrestricted. Claude Code does say so, in the invalid-settings dialog and in
 * `claude doctor`, but only to whoever starts an interactive session — not to
 * the reviewer reading the diff, which is where this is decided.
 */
function mcpRuleWithSpecifier(rule: PermissionRule): Diagnostic[] {
  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (!tool.startsWith("mcp__") || specifier === undefined) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `${rule.effect === "deny" ? "Deny" : rule.effect === "ask" ? "Ask" : "Allow"} rule ${rule.rule} is skipped when the settings file loads`,
      explanation: [
        "Claude Code skips any `mcp__` rule that has parentheses. The rule is discarded",
        "whole rather than applied loosely, so it has no effect at all.",
        "",
        rule.effect === "deny"
          ? `Nothing about ${tool} is denied. A deny rule that does not deny is the most\nexpensive kind of mistake in a permissions file: it reads as a restriction and\nis counted as one by whoever reviews it.`
          : `Nothing about ${tool} is ${rule.effect === "ask" ? "gated" : "approved"} by this rule.`,
        "",
        "Claude Code reports the skipped rule in the invalid-settings dialog and in",
        "`claude doctor`, so it is visible to whoever starts a session — but not in the",
        "diff where the rule was added.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion:
        rule.effect === "deny"
          ? `Drop the parentheses to cover every use of the tool: "${tool}". To match one parameter on an MCP tool, pass the deny rule with \`--disallowedTools\` instead, which is the only place that works.`
          : `Drop the parentheses to cover every use of the tool: "${tool}". Settings files cannot match a parameter on an MCP tool.`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, tool, problem: "mcp-rule-with-specifier" },
    }),
  ];
}

/**
 * AGF506 for `param:value` naming a tool's primary content field.
 *
 * Documented: a rule like `Bash(command:rm *)` "would be bypassable by a
 * compound command, so Claude Code ignores it and emits a startup warning".
 *
 * This is the shape someone writes when they have read about parameter matching
 * and not the sentence that excludes these fields. It is also the most natural
 * spelling: `command` really is the Bash tool's parameter, so the rule looks
 * right, and the correct form drops the field name that made it look right.
 *
 * Only deny and ask rules, because only they do parameter matching: "Deny and
 * ask rules can match a top-level input parameter", while "allow rules continue
 * to use each tool's own specifier syntax". So `allow: ["Bash(command:*)"]` is
 * not a parameter rule at all — it is a Bash prefix rule with the documented
 * `:*` trailing wildcard, and it works. Three real configurations write exactly
 * that, and reporting them would be inventing a defect.
 */
function primaryContentFieldRule(rule: PermissionRule): Diagnostic[] {
  if (rule.effect === "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (specifier === undefined) return [];

  // Whitespace around the colon is ignored, per the documentation.
  const parameter = specifier.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]*)$/);
  if (!parameter) return [];

  const [, field, value] = parameter;
  const entry = PRIMARY_CONTENT_FIELDS.find((candidate) => candidate.field === field);
  if (!entry?.tools.includes(tool)) return [];

  const replacement = field === "url" ? `${tool}(domain:<host>)` : `${tool}(${value})`;

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Permission rule ${rule.rule} is ignored: \`${field}\` is ${tool}'s primary content field`,
      explanation: [
        `Parameter matching works on a tool's other input fields, but not on the one`,
        `that carries what the tool does. A rule naming \`${field}\` on ${tool} would be`,
        "bypassable by a compound command, so Claude Code ignores it and warns at",
        "startup.",
        "",
        rule.effect === "deny"
          ? "Nothing is denied. The rule reads as a restriction and is not one."
          : `Nothing is ${rule.effect === "ask" ? "gated" : "approved"} by this rule.`,
        "",
        "The fields this applies to are `command` on Bash and PowerShell, `file_path` on",
        "Read, Edit and Write, `path` on Grep and Glob, `notebook_path` on NotebookEdit,",
        "and `url` on WebFetch.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion:
        field === "url"
          ? `Match the hostname instead: ${replacement}. WebFetch rules use a \`domain:\` prefix.`
          : `Drop the field name and write the value as the specifier: ${replacement}.`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, field, tool, problem: "primary-content-field" },
    }),
  ];
}

/**
 * AGF506 for an allow rule whose wildcard sits directly after an environment runner.
 *
 * Documented: these runners "are not in the list" of stripped wrappers, and
 * "because these tools execute their arguments as a command, a rule like
 * `Bash(devbox run *)` matches whatever comes after `run`, including
 * `devbox run rm -rf .`".
 *
 * It is the mirror image of `unapprovableWrapper`. That one reports a rule that
 * approves less than it looks like it does, which is an annoyance. This one
 * reports a rule that approves more, which is an unbounded grant written in a
 * form that does not read as one.
 *
 * Only the wildcard immediately after the runner is reported. `Bash(devbox run
 * npm *)` constrains the inner command and is the shape the documentation
 * recommends; the danger is specifically that the inner command is unconstrained.
 */
function unstrippedRunner(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const command = commandForm(specifier).trim();
  const runner = ENVIRONMENT_RUNNERS.find((candidate) =>
    new RegExp(`^${candidate.replace(/ /g, "\\s+")}\\s+\\*`).test(command),
  );
  if (!runner) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Allow rule ${rule.rule} approves any command, because ${runner} runs its arguments`,
      explanation: [
        `Claude Code strips a fixed set of wrappers before matching a Bash rule, and`,
        `${runner} is not one of them. It is matched as written, and everything after it`,
        `is the wildcard — so this rule approves \`${runner} rm -rf .\` exactly as readily`,
        `as it approves the command it was written for.`,
        "",
        "The grant is unbounded. It is written in a form that reads as a narrow one,",
        "which is why it is worth reporting rather than leaving to review.",
        "",
        "The runners the documentation names are direnv exec, devbox run, mise exec,",
        "npx, and docker exec.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}#process-wrappers`,
      ].join("\n"),
      suggestion: `Name the inner command too, one rule per command you want approved: "Bash(${runner} npm test)".`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, runner, problem: "unstripped-runner" },
    }),
  ];
}

/**
 * AGF506 for an allow rule that spans a command separator.
 *
 * Documented: a command is split on `&&`, `||`, `;`, `|`, `|&`, `&` and
 * newlines, and "a rule must match each subcommand independently".
 *
 * Allow rules only, and that limit was measured rather than read. Against
 * Claude Code 2.1.238, with `printf` and `tee` as the two halves so neither is
 * a built-in read-only command:
 *
 *   allow both subcommands separately          -> runs
 *   allow only `Bash(printf hi | tee out.txt)` -> refused
 *   allow both, deny the same whole compound   -> refused
 *
 * The first two say an allow rule spanning a separator grants nothing, which is
 * what the documented sentence implies. The third says a deny rule spanning one
 * still blocks, which it does not — deny is also matched against the whole
 * command, not only against the pieces. Confirmed on `|` and on `&&`.
 *
 * So `Bash(curl * | sh)` in a deny list does its job, and an earlier version of
 * this check called 67 such rules dead on the strength of a sentence written
 * about allow semantics. `Bash(cd src && go build:*)` in an allow list really
 * does grant nothing.
 */
function separatorSpanningRule(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const separator = commandSeparatorIn(specifier);
  if (!separator) return [];

  const [first] = specifier.split(/\s*(?:\|\||\||;|&&|&)\s*/);

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Allow rule ${rule.rule} approves nothing: ${separator} splits a command before rules are matched`,
      explanation: [
        `Claude Code splits a command on \`&&\`, \`||\`, \`;\`, \`|\`, \`|&\`, \`&\` and newlines,`,
        "then requires an allow rule for each subcommand on its own. No subcommand",
        "contains the separator, so this rule is compared against fragments it cannot",
        "equal, and the command it was written for still prompts.",
        "",
        "Deny rules are not affected: those are also matched against the whole command,",
        "so a deny spanning a separator does block.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}#compound-commands`,
      ].join("\n"),
      suggestion: `Write one rule per subcommand — starting with "Bash(${first.trim() || "..."})". Claude Code needs a rule matching every part before it runs the whole thing.`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, separator, problem: "separator-spanning-rule" },
    }),
  ];
}

/**
 * Tools whose requests change state the moment a method or data flag appears.
 *
 * `gh api` is the measured case: its own help documents that "adding request
 * parameters will automatically switch the request method to POST", and on
 * Claude Code 2.1.238 an allow rule of `Bash(gh api repos*)` auto-approved
 * `-X DELETE`, `-f description=x`, and a `git/refs/heads/<branch> -X DELETE`.
 *
 * Deliberately not curl or wget: the same flags ride their wildcards, but a
 * curl request carries only the credentials the command spells out, so the
 * write the flag unlocks is a write nothing is authorised to make. `gh api`
 * sends the user's token on every call. Warning on every wildcarded curl rule
 * would be the wall of noise this band exists to avoid.
 */
const API_TOOLS: ReadonlyArray<{ prefix: RegExp; label: string; flags: string }> = [
  { prefix: /^gh\s+api\b/, label: "gh api", flags: "`-X`/`--method`, or `-f`/`-F`, which switch the request to POST" },
];

/**
 * AGF506 for an API-tool rule whose wildcard admits method-changing flags.
 *
 * A prefix rule cannot see the HTTP method, and a `*` matches any characters
 * including spaces, so the flags ride wherever a wildcard stands — appended
 * after a trailing star, or tucked inside a mid-rule one: with a pinned
 * `/comments` tail after the star, `gh api -X DELETE repos/o/r/pulls/1/comments`
 * still matches, the flags riding inside the wildcard's span. A rule that
 * reads as a read grant is a write grant, bounded only by the token's scopes.
 */
function apiMethodRideAlong(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const form = commandForm(specifier);
  if (!form.includes("*")) return [];

  const api = API_TOOLS.find((candidate) => candidate.prefix.test(form.trim()));
  if (!api) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "warning",
      message: `Allow rule ${rule.rule} approves ${api.label} writes, not just reads`,
      explanation: [
        `A \`*\` matches any characters including spaces, so this rule's wildcard also`,
        `admits ${api.flags}.`,
        "",
        "Measured on Claude Code 2.1.238 with `Bash(gh api repos*)`: `-X DELETE`,",
        "`-f description=x`, and deleting a branch through `git/refs` were all",
        "auto-approved. What that reaches is bounded only by the token's scopes —",
        "a default `gh auth` token cannot delete a repository, but can delete",
        "branches, edit repository settings, and delete comments and releases.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion:
        "Pin the exact endpoints without wildcards where possible, or add a PreToolUse hook that blocks method and data flags so the rule grants only reads.",
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "api-method-ride-along", consequence: "remote-write" },
    }),
  ];
}

/**
 * Runners that will execute an arbitrary program if asked in the right place.
 */
const EXEC_CAPABLE_RUNNERS: ReadonlyArray<{ program: string; via: string }> = [
  { program: "pnpm", via: "`pnpm exec` / `pnpm dlx`" },
  { program: "npm", via: "`npm exec` / `npx`" },
  { program: "yarn", via: "`yarn exec` / `yarn dlx`" },
  { program: "bun", via: "`bun x`" },
  { program: "npx", via: "npx itself" },
  { program: "docker", via: "`docker exec` / `docker run`" },
  { program: "kubectl", via: "`kubectl exec`" },
];

/**
 * AGF506 for a wildcard standing where a runner's subcommand can go.
 *
 * A mid-rule `*` spans multiple space-separated words — measured:
 * `pnpm --filter a b c test` satisfies `Bash(pnpm --filter * test*)` — so a
 * wildcard that appears before the runner's subcommand is pinned can hold an
 * exec form and everything after it. Measured on Claude Code 2.1.238:
 * `pnpm --filter web exec rm -rf ./x build` was auto-approved by both
 * `Bash(pnpm --filter * build*)` and `Bash(pnpm --filter * build)`.
 *
 * The check stays quiet once the subcommand is pinned before the first star:
 * in `Bash(npx rhachet run --skill sedreplace --glob '*.ts')` the wildcard can
 * only vary an argument to rhachet, and calling that arbitrary execution would
 * be the wall of noise this band exists to avoid.
 */
function execAdmittingWildcard(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const words = commandForm(specifier).trim().split(/\s+/);
  const starAt = words.findIndex((word) => word.includes("*"));
  if (starAt < 2 || starAt === words.length - 1) return []; // leading-verb stars belong to wildcardBeforeSubcommand; trailing stars cannot swallow the subcommand

  const runner = EXEC_CAPABLE_RUNNERS.find((candidate) => candidate.program === words[0]);
  if (!runner) return [];

  // Pinned subcommand before the star means the wildcard can no longer choose
  // what runs — only flag-shaped words may precede it.
  if (!words.slice(1, starAt).every((word) => word.startsWith("-"))) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "warning",
      message: `Allow rule ${rule.rule} lets the wildcard choose what ${words[0]} runs`,
      explanation: [
        `A mid-rule \`*\` spans multiple space-separated words, and here it stands where`,
        `the ${words[0]} subcommand goes — so an exec form (${runner.via}) and everything`,
        "after it fit inside the wildcard as long as the rest of the rule still matches.",
        "",
        "Measured on Claude Code 2.1.238: `pnpm --filter web exec rm -rf ./x build` was",
        "auto-approved by `Bash(pnpm --filter * build)`.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}#wildcard-patterns`,
      ].join("\n"),
      suggestion: `Pin the subcommand before the wildcard — one rule per subcommand — or guard ${words[0]} exec forms with a PreToolUse hook.`,
      location: locationOf(rule),
      data: {
        rule: rule.rule,
        effect: rule.effect,
        problem: "exec-admitting-wildcard",
        consequence: "arbitrary-command",
      },
    }),
  ];
}

/**
 * AGF506 for an allow rule whose wildcard stands where the subcommand goes.
 *
 * Documented: "Claude Code matches everything before the first `*` as written,
 * so those words are what limit the rule", with a startup warning "about an
 * allow rule with a `*` before the subcommand, such as `Bash(git * main)`".
 *
 * The text after the wildcard still narrows what matches, so this is not an
 * unbounded grant — it is a rule whose limit is one word long when it reads as
 * though it were three.
 *
 * Measured on Claude Code 2.1.238 with `Bash(git * main)` as the only rule, in
 * a throwaway repository: `git branch -D main` deleted the branch, and
 * `git -c core.fsmonitor=<script> diff main` ran the named script. Neither was
 * approved with no rule present, and `git branch -D dev` was not approved, so
 * the grant is this rule and the tail is what selects it.
 *
 * An earlier spelling of this note claimed a measured `git push --force origin
 * main`. That measurement could not be reproduced cleanly, because the machine
 * it ran on carried `Bash(git push *)` in its own user settings, which approves
 * every push on its own. The documented behaviour is unchanged — the table
 * lists `git push origin main` as matching — but the sentence said "measured"
 * about something the harness could not separate, so it is gone.
 */
function wildcardBeforeSubcommand(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const words = commandForm(specifier).trim().split(/\s+/);
  if (words.length < 3 || words[1] !== "*" || words[0].includes("*")) return [];

  return [
    diagnostic({
      code: "AGF506",
      message: `Allow rule ${rule.rule} is limited only by "${words[0]}"`,
      explanation: [
        "Claude Code matches everything before the first `*` as written, and those words",
        `are what limit the rule. Here that is \`${words[0]}\` alone: the wildcard stands where`,
        "the subcommand goes, so every subcommand is approved as long as the rest of the",
        "command still matches.",
        "",
        `\`${rule.rule}\` approves \`${words[0]} ${words.slice(2).join(" ")}\` whatever runs in place of the`,
        "wildcard, and the wildcard spans spaces. Measured on Claude Code 2.1.238 with",
        "`Bash(git * main)` as the only rule: `git branch -D main` deleted the branch, and",
        "`git -c core.fsmonitor=<script> diff main` ran the named script. Claude Code's",
        'documentation describes the same reach — the wildcard covers "every git',
        'subcommand and every option before it", including `-c`, "which makes git run a',
        'program you name" — and warns about this shape at startup.',
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}#wildcard-patterns`,
      ].join("\n"),
      suggestion: `Name the subcommand and put the wildcard after it, one rule per subcommand you want approved.`,
      location: locationOf(rule),
      data: {
        rule: rule.rule,
        effect: rule.effect,
        program: words[0],
        problem: "wildcard-before-subcommand",
        consequence: "unconstrained-verb",
      },
    }),
  ];
}

/**
 * AGF506 for an allow rule whose wildcard stands where the program goes.
 *
 * Documented, and about this exact shape: "In `Bash(* --version)`, the `*`
 * stands in for the program, so any program matches." The vendor's own table
 * lists `bash -c 'echo hi' --version` as a match for that rule, and
 * `npm --help x` for `Bash(* --help *)`. So the rule approves a *shape* rather
 * than a command, and any program at all can wear that shape.
 *
 * The same table settles what the tail does: `Bash(* --help *)` "matches
 * `npm --help x` but not `npm --help`", because a trailing `*` only matches the
 * bare command when it is the rule's only wildcard.
 *
 * This is the sharpest version of the wildcard family and the quietest-looking:
 * `Bash(* --version)` reads as a harmless courtesy for version banners.
 *
 * Measured on Claude Code 2.1.238, with a file-creating command as the probe so
 * that the read-only classifier cannot approve it on its own:
 *
 * - `bash -c 'touch <marker>' --version` under `Bash(* --version)` ran, and the
 *   marker appeared.
 * - The same command with no rules at all did not run, so the grant is the
 *   rule's doing and not the environment's.
 * - The same command without the trailing flag did not run, and neither did
 *   `... --version extra`: the tail still has to match, which is precisely what
 *   makes the rule read narrower than it is.
 * - `Bash(* --help *)` approved `bash -c 'touch <marker>' --help extra`.
 *
 * Allow rules only. A leading `*` in a deny rule is breadth in the safe
 * direction, and denies are where the shape is most common: in a 364-file
 * sample, of 39 files carrying leading-star Bash rules most were denies such as
 * `Bash(*xmrig*)` and `Bash(* | sh)`. Reporting those would bury the finding
 * that matters under a list of careful deny lines.
 */
function programWildcard(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];

  const form = commandForm(specifier).trim();
  if (!form.startsWith("*")) return [];

  const tail = form.slice(1).trim();

  // `Bash(*)` is the honest spelling of the same reach: it reads as "every
  // command" and is every command. It is still worth a line in an audit,
  // because the reader's remaining guards are deny rules, hooks and the
  // sandbox, and those are worth knowing about deliberately.
  if (!tail) {
    return [
      diagnostic({
        code: "AGF506",
        severity: "warning",
        message: `Allow rule ${rule.rule} approves every Bash command`,
        explanation: [
          "The wildcard stands where the program goes and nothing follows it, so this rule",
          "matches any command at all. Measured on Claude Code 2.1.238: a file-creating",
          "command was auto-approved under this rule, and was not approved with no rules",
          "present.",
          "",
          "Deny rules, `PreToolUse` hooks and the sandbox are what remain in front of a",
          "command once this rule is in the allow list. Deny still wins: the same command",
          "was blocked when a matching deny rule was added beside this one.",
          `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
        ].join("\n"),
        suggestion:
          "Keep it only if every Bash command in this project is meant to run unattended. Otherwise name the programs you approve, one rule each.",
        location: locationOf(rule),
        data: {
          rule: rule.rule,
          effect: rule.effect,
          problem: "unrestricted-bash",
          consequence: "arbitrary-command",
        },
      }),
    ];
  }

  // `Bash(*vitest*)` and `Bash(*biome*)` are the other shape in the wild, and
  // there the tail names the program the author had in mind. Saying so makes
  // the fix one edit rather than a research task.
  const leading = tail.replace(/^\*+/, "").split(/\s+/)[0]?.replace(/\*+$/, "") ?? "";
  const namedInTail = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(leading) ? leading : "";

  return [
    diagnostic({
      code: "AGF506",
      severity: "warning",
      message: `Allow rule ${rule.rule} names no program: the wildcard chooses it`,
      explanation: [
        "Claude Code matches everything before the first `*` as written, and those words",
        "are what limit the rule. This rule opens with the wildcard, so there is nothing",
        `limiting it: any program at all is approved as long as the command still ${
          tail.endsWith("*") ? `matches "${tail}"` : `ends with "${tail}"`
        }.`,
        "",
        "Measured on Claude Code 2.1.238, with a file-creating command as the probe so",
        "the read-only classifier could not approve it alone. Under `Bash(* --version)`,",
        "`bash -c 'touch <marker>' --version` ran and the marker appeared; under",
        "`Bash(* --help *)`, the same command with `--help extra` ran. Neither ran with",
        "no rules present, without the flag, or with a word after `--version` — the tail",
        "still has to match, which is what makes a rule of this shape read narrower than",
        "it is.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}#wildcard-patterns`,
      ].join("\n"),
      suggestion: namedInTail
        ? `Write \`Bash(${namedInTail} *)\` if you meant ${namedInTail} with any arguments — that is what this rule reads as, and it is not what it matches.`
        : `Name the program before the wildcard, one rule per program you approve — \`Bash(node ${tail})\` rather than \`${rule.rule}\`.`,
      location: locationOf(rule),
      data: {
        rule: rule.rule,
        effect: rule.effect,
        tail,
        problem: "program-wildcard",
        consequence: "arbitrary-command",
      },
    }),
  ];
}

/**
 * AGF506 for a rule written `Tool: pattern` instead of `Tool(pattern)`.
 *
 * glances denies nine paths as `"Read: .venv-uv/**"`, `"Read: .git/**"` and so
 * on. Claude Code reads each entry as a tool named `Read: .venv-uv/**`, which
 * does not exist, so the whole deny list protects nothing. Measured on Claude
 * Code 2.1.341 and again on 2.1.345, with glances' settings.json passed as
 * `--settings`: as written, Read returned a file under `.venv-uv/`; written
 * `Read(.venv-uv/**)`, the same Read was refused with "File is in a directory
 * that is denied by your permission settings"; with no deny list, the read
 * succeeded. On 2.1.345 the interactive startup screen shows no warning for
 * it, while it does warn for `Bash(git * main)`.
 *
 * Reported on its own because the generic message — a tool name cannot contain
 * a space — points at the wrong fix. The intended rule is plain to read off the
 * entry, so the suggestion gives it.
 */
function colonFormRule(rule: PermissionRule): Diagnostic[] {
  const match = rule.rule.trim().match(/^([A-Z][A-Za-z0-9_]*)\s*:\s*(\S.*)$/);
  if (!match) return [];
  const [, tool, specifier] = match;
  const intended = `${tool}(${specifier})`;

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: `Permission rule ${rule.rule} matches nothing: write it ${intended}`,
      explanation: [
        `A rule names its tool and then puts the pattern in parentheses. Written with a colon, the whole`,
        `entry is read as the name of a tool, and no tool is called ${JSON.stringify(rule.rule)}.`,
        "",
        rule.effect === "allow"
          ? "Nothing is approved by this entry, so the commands it was meant to allow still prompt."
          : `Nothing is ${rule.effect === "ask" ? "gated" : "denied"} by this entry, and Claude Code does not warn about it: measured on Claude Code 2.1.345, a deny rule written \`Read: .venv-uv/**\` let Read open a file under .venv-uv/, and \`Read(.venv-uv/**)\` refused it.`,
        `\nPermission rule syntax:\n  https://code.claude.com/docs/en/permissions`,
      ].join("\n"),
      suggestion: `Write it as ${intended}.`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "colon-form", intended },
    }),
  ];
}

/**
 * AGF506 for a tool name that no tool can have.
 *
 * Documented: a tool label can differ from its canonical name — "the tool
 * labeled `Stop Task` in the transcript has the canonical name `TaskStop`" —
 * and "permission rules and hook matchers match the canonical name only".
 *
 * Only names that cannot be canonical are reported, which in practice means
 * names containing whitespace. Checking against a list of known tools would
 * catch more, and would also start reporting every tool added after this
 * version shipped. A structural rule cannot drift, and it turns out to catch
 * something else worth catching: JSON has no comments, so a `// ─── Git ───`
 * line written into a permissions array is a rule, and an inert one. All 27
 * matches in a 344-file sample are exactly that.
 */
function impossibleToolName(rule: PermissionRule): Diagnostic[] {
  const { tool } = parsePermissionRule(rule.rule);
  if (!/\s/.test(tool.trim())) return [];

  const colonForm = colonFormRule(rule);
  if (colonForm.length) return colonForm;

  const looksLikeComment = /^(?:\/\/|#|\/\*)/.test(tool.trim());

  return [
    diagnostic({
      code: "AGF506",
      severity: "error",
      message: looksLikeComment
        ? `${rule.effect} entry ${JSON.stringify(rule.rule)} is a permission rule, not a comment`
        : `Permission rule ${rule.rule} names no tool, because a tool name cannot contain a space`,
      explanation: [
        looksLikeComment
          ? "JSON has no comments, so this line is an entry in the permissions array like\nany other. Claude Code reads it as a tool name, finds no such tool, and the\nentry does nothing."
          : "A tool name is a single identifier. The label shown in the transcript can differ\nfrom it — the tool labelled `Stop Task` is canonically `TaskStop` — and rules\nmatch the canonical name only.",
        "",
        rule.effect === "allow"
          ? "Nothing is approved by this entry."
          : `Nothing is ${rule.effect === "ask" ? "gated" : "denied"} by this entry.`,
        `\nTool names:\n  https://code.claude.com/docs/en/tools-reference`,
      ].join("\n"),
      suggestion: looksLikeComment
        ? "Remove the entry. To label a group of rules, use a key Claude Code ignores, or keep the note outside the settings file."
        : "Use the canonical tool name, which is one word — `TaskStop` rather than `Stop Task`.",
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, problem: "impossible-tool-name" },
    }),
  ];
}

/**
 * AGF506, informational, for an allow rule trying to pin a network tool to a host.
 *
 * Documented as a caution rather than a defect: "Bash permission patterns that
 * try to constrain command arguments are fragile. For example,
 * `Bash(curl http://github.com/ *)` intends to restrict curl to GitHub URLs, but
 * won't match variations like" options before the URL, `https`, redirects,
 * variables, and extra spaces.
 *
 * Recorded, not raised. The rule does work for the commands it matches — the
 * point is that the ones it misses still prompt, and that this is not a network
 * boundary. An exact-match rule is not reported: it covers one command
 * precisely, which is the opposite of fragile.
 */
function fragileArgumentPattern(rule: PermissionRule): Diagnostic[] {
  if (rule.effect !== "allow") return [];

  const { tool, specifier } = parsePermissionRule(rule.rule);
  if (tool !== "Bash" || !specifier) return [];
  const written = commandForm(specifier);
  if (!/^\s*(?:curl|wget)[\s.]/.test(written) || !written.includes("*")) return [];

  const host = written.match(/https?:\/\/([^\s/*:"']+)/);
  if (!host) return [];
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i.test(host[1])) return [];

  return [
    diagnostic({
      code: "AGF506",
      severity: "info",
      message: `Allow rule ${rule.rule} does not confine ${host[1]} to itself`,
      explanation: [
        `The rule matches the text of the command, so it covers the spelling written here`,
        "and not the others that reach the same place: options before the URL, `https` for",
        "`http`, a redirect through a shortener, the URL held in a variable, or an extra",
        "space. Those still prompt rather than being approved, so nothing is granted by",
        "accident — but this is not a network boundary, and it reads like one.",
        "",
        "Claude Code's own guidance is to deny `curl` and `wget` outright and allow",
        "`WebFetch(domain:…)` instead, which matches on the hostname after the URL is",
        "resolved, and to enforce anything stricter in a PreToolUse hook.",
        `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
      ].join("\n"),
      suggestion: `No action needed if this is a convenience. To make it a boundary, deny \`Bash(curl *)\` and \`Bash(wget *)\` and allow \`WebFetch(domain:${host[1]})\`.`,
      location: locationOf(rule),
      data: { rule: rule.rule, effect: rule.effect, host: host[1], problem: "fragile-argument-pattern" },
    }),
  ];
}

/** True when `broad` covers everything `narrow` would match, per prefix semantics. */
function covers(broad: ParsedRule, narrow: ParsedRule): boolean {
  if (broad.tool !== narrow.tool) return false;
  // A bare tool rule covers every specifier of that tool.
  if (broad.specifier === undefined) return true;
  if (narrow.specifier === undefined) return false;

  const prefix = broad.specifier.replace(/(\s\*|:\*|\*)$/, "");
  if (prefix === broad.specifier) return broad.specifier === narrow.specifier;

  return narrow.specifier.startsWith(prefix);
}

/**
 * AGF506 for an allow rule a deny or ask rule already overrides.
 *
 * Documented: rules are evaluated deny, then ask, then allow, and specificity
 * does not change the order. So a narrower allow rule under a broader deny rule
 * is dead — it reads as an exception and is not one.
 */
function shadowedAllow(configuration: AgentConfiguration): Diagnostic[] {
  const parsed = configuration.permissions.map((rule) => ({ rule, parsed: parsePermissionRule(rule.rule) }));
  const blocking = parsed.filter((entry) => entry.rule.effect !== "allow");
  const diagnostics: Diagnostic[] = [];

  for (const allow of parsed.filter((entry) => entry.rule.effect === "allow")) {
    const blocker = blocking.find((entry) => covers(entry.parsed, allow.parsed));
    if (!blocker) continue;

    diagnostics.push(
      diagnostic({
        code: "AGF506",
        message: `Allow rule ${allow.rule.rule} is overridden by ${blocker.rule.effect} rule ${blocker.rule.rule}`,
        explanation: [
          `Rules are evaluated deny, then ask, then allow, and specificity does not change`,
          `that order. \`${blocker.rule.rule}\` matches everything \`${allow.rule.rule}\` matches, so the`,
          blocker.rule.effect === "deny"
            ? "call is blocked and the allow rule never takes effect."
            : "call still prompts and the allow rule never takes effect.",
          "",
          "A broad deny rule cannot carry allowlist exceptions. The allow rule reads as",
          "an exception and is not one.",
          `\nPermission syntax:\n  ${PERMISSIONS_DOC}`,
        ].join("\n"),
        suggestion:
          blocker.rule.effect === "deny"
            ? `Narrow \`${blocker.rule.rule}\` so it no longer covers this call, or remove the allow rule.`
            : `Narrow \`${blocker.rule.rule}\`, or accept that this call prompts.`,
        location: locationOf(allow.rule),
        related: [{ location: locationOf(blocker.rule), message: `${blocker.rule.effect} rule that wins` }],
        data: {
          rule: allow.rule.rule,
          effect: allow.rule.effect,
          overriddenBy: blocker.rule.rule,
          problem: "shadowed-allow",
        },
      }),
    );
  }

  return diagnostics;
}

/** Claude Code's changelog entry that stopped project and local files setting this mode. */
const BYPASS_IGNORED_SINCE = "2.1.257";

/**
 * AGF506 for `bypassPermissions` set in a project or local settings file.
 *
 * Claude Code 2.1.257 changed `defaultMode: "bypassPermissions"` in
 * `.claude/settings.json` and `.claude/settings.local.json` "to be ignored, like
 * `auto`" (its changelog). Measured on 2.1.322 in a trusted workspace, twice:
 * with the mode in either file the session started in `default` mode and a
 * command that needs approval was not run, while an allow rule in the same
 * project file was honoured, so the file was read. Passing
 * `--permission-mode bypassPermissions` on the command line did take effect.
 *
 * Until this was measured the finding said the file "starts every session in
 * bypassPermissions mode", at error severity. That is now true only of clients
 * older than 2.1.257; on a current one the line is dead. Neither is what the
 * file appears to say, which is the AGF506 definition, so it stays AGF506 at
 * the code's own severity.
 */
function bypassMode(configuration: AgentConfiguration): Diagnostic[] {
  return configuration.settings
    .filter((setting) => setting.key === "permissions.defaultMode" && setting.value === "bypassPermissions")
    .map((setting) => {
      const local = setting.provenance.scope === "local";
      return diagnostic({
        code: "AGF506",
        message: `${setting.provenance.file} sets bypassPermissions, which current Claude Code ignores in this file`,
        explanation: [
          `Claude Code ${BYPASS_IGNORED_SINCE} and later ignore \`defaultMode: "bypassPermissions"\` in`,
          ".claude/settings.json and .claude/settings.local.json. Measured on 2.1.322 in a",
          "trusted workspace: the session started in default mode and a command that needs",
          "approval was not run, while an allow rule in the same file was honoured.",
          "",
          `So the line does nothing on a current client. On a client older than ${BYPASS_IGNORED_SINCE},`,
          "its changelog implies it still starts every session in bypassPermissions mode,",
          "which skips permission prompts and which Claude Code's documentation reserves for",
          "isolated environments such as containers or VMs. Either way it does not do what",
          "it appears to.",
          "",
          local
            ? "This file is personal and usually untracked, so it affects one machine."
            : "This file is committed, so each teammate's Claude Code version decides which of the two it is.",
          `\nPermission modes:\n  ${PERMISSIONS_DOC}#permission-modes`,
        ].join("\n"),
        suggestion: local
          ? "Remove it. On a disposable machine, pass `--permission-mode bypassPermissions` when starting Claude Code, which takes effect."
          : "Remove it from the committed file. Where bypass is wanted, such as a disposable container, pass `--permission-mode bypassPermissions` there, which takes effect.",
        location: { file: setting.provenance.file, line: setting.provenance.line },
        data: {
          setting: setting.key,
          value: setting.value,
          scope: setting.provenance.scope,
          ignoredSince: BYPASS_IGNORED_SINCE,
        },
      });
    });
}

/**
 * Every finding for one rule.
 *
 * A rule that spans a command separator matches nothing, and every other check
 * here asks whether a rule matches too much or too little. Those questions do
 * not arise for a rule that matches nothing, so that finding is reported alone
 * rather than alongside three consequences of it. `Bash(curl:* | sh)` is dead
 * because of the pipe; that its colon is also misplaced is not the reader's
 * problem, and the fix for the pipe does not leave the colon behind.
 */
function findingsFor(rule: PermissionRule): Diagnostic[] {
  const named = impossibleToolName(rule);
  if (named.length) return named;

  const dead = separatorSpanningRule(rule);
  if (dead.length) return dead;

  // The sharpest statement about a wildcard subsumes the duller ones: a rule
  // whose star admits writes or picks the subcommand should not also nag about
  // word boundaries. One fact per rule.
  const rideAlong = apiMethodRideAlong(rule);
  const execWildcard = execAdmittingWildcard(rule);
  const verbWildcard = wildcardBeforeSubcommand(rule);
  const programStar = programWildcard(rule);
  const louder = rideAlong.length || execWildcard.length || verbWildcard.length || programStar.length;
  const fusion = louder ? [] : missingWordBoundary(rule);

  return [
    ...rideAlong,
    ...execWildcard,
    ...verbWildcard,
    ...programStar,
    ...fusion,
    ...misplacedColonWildcard(rule),
    ...unanchoredAllowGlob(rule),
    ...unapprovableWrapper(rule),
    ...mcpRuleWithSpecifier(rule),
    ...primaryContentFieldRule(rule),
    ...unstrippedRunner(rule),
    ...fragileArgumentPattern(rule),
  ];
}

/** Every permission finding for a configuration. */
export function auditPermissions(configuration: AgentConfiguration): Diagnostic[] {
  return [
    ...configuration.permissions.flatMap(findingsFor),
    ...shadowedAllow(configuration),
    ...bypassMode(configuration),
  ];
}
