import "reflect-metadata";
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { getRegistry } from "../cli/registry-snapshot.js";
import { listDefaultSkillGateRules } from "../cli/skill-gates.js";

setDefaultTimeout(60_000);

/**
 * A skill that cites a command or a flag the CLI does not have sends the agent
 * into a trial-and-error loop (skills study of 2026-12-03: four dead commands
 * in `contacts`, a stale `create-thread` signature). This test reads every
 * `SKILL.md` and `references/*.md` of the internal plugins and fails when a
 * citation of `ravi <group> <command> [--flag]` names a command or flag that
 * the real registry does not have, and when a default skill gate points at a
 * skill that does not exist.
 *
 * It is a ratchet, not a gate: it runs inside the existing shard of the
 * Quality Gate and adds no check. Known old misses sit in KNOWN_MISSES; the
 * list may only shrink. A miss that is fixed and still listed also fails, so
 * the list never rots.
 */

const PLUGINS_DIR = join(import.meta.dir, "internal");

/** Flags every command accepts or the CLI adds around it. */
const UNIVERSAL_FLAGS = new Set(["--help", "-h", "--json", "--version", "-V"]);

/** `file :: citation` for misses that predate this test. Only ever remove lines. */
const KNOWN_MISSES: readonly string[] = [];

interface Skill {
  file: string;
  /** Frontmatter `name:` */
  name: string;
  plugin: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (entry.endsWith(".md")) out.push(path);
  }
  return out;
}

function skillFiles(): string[] {
  return walk(PLUGINS_DIR).filter((file) => /\/skills\/[^/]+\/(SKILL\.md|references\/.+\.md)$/.test(file));
}

function skillIdentities(): Skill[] {
  const skills: Skill[] = [];
  for (const file of skillFiles()) {
    if (!file.endsWith("/SKILL.md")) continue;
    const text = readFileSync(file, "utf8");
    const name = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim();
    const plugin = /\/internal\/([^/]+)\//.exec(file)?.[1];
    if (name && plugin) skills.push({ file, name, plugin });
  }
  return skills;
}

/** The inline (`ravi ...`) and fenced-line (`ravi ...`) citations of a markdown file. */
function citations(text: string): string[] {
  const found: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      const stripped = line.replace(/^\$\s+/, "").replace(/^[A-Z_]+=\S+\s+/, "");
      if (/^ravi\s/.test(stripped)) found.push(stripped);
      continue;
    }
    for (const match of line.matchAll(/`(ravi\s[^`]+)`/g)) found.push(match[1]!);
  }
  return found;
}

function commandWords(citation: string): { words: string[]; flags: string[] } {
  // A trailing shell comment (`ravi x y   # note`) is prose, not part of the command.
  const tokens = citation
    .replace(/\s#\s.*$/, "")
    .replace(/\\$/, "")
    .split(/\s+/)
    .slice(1);
  const words: string[] = [];
  for (const token of tokens) {
    if (/^[a-z][a-z0-9-]*$/.test(token)) words.push(token);
    else break;
  }
  const flags: string[] = [];
  for (const token of tokens) {
    // `--html|--dir`, `--execute)`, `--base;` and `--session=x` are one flag each.
    for (const part of token.split("|")) {
      const match = /^(--[a-z][a-z0-9-]*)/.exec(part.replace(/^[[(]+/, ""));
      if (match) flags.push(match[1]!);
    }
  }
  return { words, flags };
}

function collectMisses(): string[] {
  const registry = getRegistry();
  const byFullName = new Map(registry.commands.map((command) => [command.fullName, command]));
  for (const command of registry.commands) {
    for (const alias of command.aliases ?? []) byFullName.set(`${command.groupSegments.join(".")}.${alias}`, command);
  }
  const groupPaths = new Set<string>();
  const topGroups = new Set<string>();
  for (const group of registry.groups) {
    groupPaths.add(group.segments.join("."));
    topGroups.add(group.segments[0]!);
    for (const alias of group.aliases ?? []) topGroups.add(alias);
  }
  for (const command of registry.commands) {
    const segments = command.groupSegments;
    for (let i = 1; i <= segments.length; i++) groupPaths.add(segments.slice(0, i).join("."));
  }

  const misses: string[] = [];
  for (const file of skillFiles()) {
    const rel = relative(join(PLUGINS_DIR, "..", ".."), file);
    for (const citation of citations(readFileSync(file, "utf8"))) {
      const { words, flags } = commandWords(citation);
      if (words.length === 0 || !topGroups.has(words[0]!)) continue;

      let command = undefined as (typeof registry.commands)[number] | undefined;
      let used = 0;
      for (let n = Math.min(words.length, 4); n >= 1; n--) {
        const found = byFullName.get(words.slice(0, n).join("."));
        if (found) {
          command = found;
          used = n;
          break;
        }
      }
      if (!command) {
        const asGroup = words.slice(0, Math.min(words.length, 3));
        // A group alone (`ravi tags`) is a help listing. A group plus a word that
        // is neither a command nor a subgroup is a dead citation.
        let groupLen = 0;
        for (let n = asGroup.length; n >= 1; n--) {
          if (groupPaths.has(asGroup.slice(0, n).join("."))) {
            groupLen = n;
            break;
          }
        }
        // `ravi crm pipeline help <op>` is the built-in help subcommand of a group.
        if (groupLen > 0 && words.length > groupLen && words[groupLen] !== "help")
          misses.push(`${rel} :: ravi ${words.slice(0, groupLen + 1).join(" ")}`);
        continue;
      }

      const allowed = new Set<string>(UNIVERSAL_FLAGS);
      for (const option of command.options) {
        const parsed = option.parsed as { longFlag?: string; shortFlag?: string } | undefined;
        if (parsed?.longFlag) allowed.add(parsed.longFlag);
        if (parsed?.shortFlag) allowed.add(parsed.shortFlag);
        for (const flag of option.flags.split(/[ ,|]+/)) if (flag.startsWith("-")) allowed.add(flag);
      }
      void used;
      for (const flag of flags) {
        if (!allowed.has(flag)) misses.push(`${rel} :: ravi ${words.slice(0, used).join(" ")} ${flag}`);
      }
    }
  }
  return [...new Set(misses)].sort();
}

describe("skills cite commands and flags that exist", () => {
  const misses = collectMisses();

  it("cites no command or flag that is missing from the CLI, beyond the known old ones", () => {
    const fresh = misses.filter((miss) => !KNOWN_MISSES.includes(miss));
    expect(fresh).toEqual([]);
  });

  it("keeps no stale entry in KNOWN_MISSES", () => {
    const stale = KNOWN_MISSES.filter((entry) => !misses.includes(entry));
    expect(stale).toEqual([]);
  });
});

describe("default skill gates point at skills that exist", () => {
  const skills = skillIdentities();
  const ids = new Set<string>();
  for (const skill of skills) {
    ids.add(`${skill.plugin}-${skill.name}`);
    ids.add(skill.name);
  }

  it("resolves the skill of every default rule", () => {
    const missing = listDefaultSkillGateRules()
      .filter((rule) => !ids.has(rule.skill))
      .map((rule) => `${rule.id} -> ${rule.skill}`);
    expect(missing).toEqual([]);
  });
});
