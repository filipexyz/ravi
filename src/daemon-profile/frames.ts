/**
 * Names the source file of a sampled JavaScript frame.
 *
 * Bun already maps a sampled frame's line and column back to the original source (1-based), but it reports the file
 * that was loaded: in production that is the bundle (`dist/bundle/index.js`), so the line alone matches dozens of
 * files, and the frame's name is the minified one. Where the bundle declares that name, looked up in the bundle's
 * source map, names the original file, but only when every declaration of the name that could hold the line falls in
 * one file: a minified name repeats across scopes, and a confident wrong file is worse than "not resolved".
 * Running from source (`src/*.ts`), the loaded file and the names are already the original ones.
 */

import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";

export interface FrameLocation {
  /** `src/path.ts:line`, or the best label available when the file cannot be named. */
  at: string;
  /** Whether `at` names the original file (false: the label is the bundle position or the minified name). */
  resolved: boolean;
  /** When the minified name is declared in more than one source file: those files (at most `MAX_CANDIDATES`). */
  candidates?: string[];
}

/** Declarations kept per minified name; a name declared more often than this is treated as ambiguous. */
const MAX_DECLARATIONS = 64;
const MAX_CANDIDATES = 5;

interface Declaration {
  source: string;
  /** 1-based line of the declaration in the original file. */
  line: number;
}

interface BundleIndex {
  lineStarts: number[];
  map: SourceMap;
  /** Generated offsets of each declared name (`null` past `MAX_DECLARATIONS`), built in one pass over the bundle. */
  offsets: Map<string, number[] | null>;
  declarations: Map<string, Declaration[] | null>;
}

const bundles = new Map<string, BundleIndex | null>();

function srcRelative(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/src/");
  if (index >= 0) return normalized.slice(index + 1);
  if (normalized.startsWith("src/")) return normalized;
  const parentRelative = normalized.replace(/^(\.\.\/)+/, "");
  return parentRelative;
}

/** `function name(`, `function* name(`, or `name=function` / `name=(` / `name=x=>` (the name is group 1 or 2). */
const DECLARATION =
  /(?:function\*?\s+([A-Za-z_$][\w$]*)\s*\(|[\s,;{(]([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>))/g;

function loadBundle(url: string): BundleIndex | null {
  if (bundles.has(url)) return bundles.get(url) ?? null;
  let index: BundleIndex | null = null;
  try {
    const mapPath = `${url}.map`;
    if (existsSync(mapPath)) {
      const text = readFileSync(url, "utf8");
      const lineStarts = [0];
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
      // One pass names every declaration; a lookup is then a map read, not a scan of the bundle per name (a scan
      // per name cost about 9 ms on the 10 MB production bundle; correctness review of 3ba2442d, N3).
      const offsets = new Map<string, number[] | null>();
      for (const match of text.matchAll(DECLARATION)) {
        const name = match[1] ?? match[2]!;
        const list = offsets.get(name);
        if (list === null) continue;
        const offset = match.index + match[0].indexOf(name, match[1] ? 8 : 1);
        if (!list) offsets.set(name, [offset]);
        else if (list.length >= MAX_DECLARATIONS) offsets.set(name, null);
        else list.push(offset);
      }
      const map = new SourceMap(JSON.parse(readFileSync(mapPath, "utf8")));
      index = { lineStarts, map, offsets, declarations: new Map() };
    }
  } catch {
    // no-cause: an unreadable bundle or map leaves the frame labelled with its bundle position; the profile still runs.
    index = null;
  }
  bundles.set(url, index);
  return index;
}

/** Every place the bundle declares `name`, as original file and line; `null` when it is declared too often to tell. */
function declarationsOf(bundle: BundleIndex, name: string): Declaration[] | null {
  if (bundle.declarations.has(name)) return bundle.declarations.get(name) ?? null;
  const offsets = bundle.offsets.get(name);
  let result: Declaration[] | null = null;
  if (offsets) {
    result = [];
    for (const offset of offsets) {
      let low = 0;
      let high = bundle.lineStarts.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (bundle.lineStarts[mid]! <= offset) low = mid;
        else high = mid - 1;
      }
      const entry = bundle.map.findEntry(low, offset - bundle.lineStarts[low]!) as {
        originalSource?: string;
        originalLine?: number;
      };
      if (entry?.originalSource) {
        result.push({ source: srcRelative(entry.originalSource), line: (entry.originalLine ?? 0) + 1 });
      }
    }
  } else if (offsets === null) result = null;
  else result = [];
  bundle.declarations.set(name, result);
  return result;
}

/**
 * The original file of a frame of the bundle. Minified names repeat across scopes (on the 04/12 production bundle,
 * `Y` is declared 178 times in 142 files), so the first declaration is not an answer: every declaration of the name is
 * mapped, those after the sampled line are dropped (a function is declared before the lines it runs), and the frame
 * is resolved only when one file is left. Otherwise it stays unresolved and lists the files it could be in.
 */
export function resolveFrame(
  frame: { name: string; line: number; column: number },
  url: string | undefined,
): FrameLocation {
  const line = frame.line > 0 && frame.line < 0xffffffff ? frame.line : null;
  if (!url || line === null) return { at: frame.name || "(anonymous)", resolved: false };
  if (/\.[cm]?tsx?$/.test(url)) return { at: `${srcRelative(url)}:${line}`, resolved: true };
  const unresolved = `${frame.name || "(anonymous)"} @ ${srcRelative(url)}:${line}:${frame.column}`;
  const bundle = loadBundle(url);
  if (!bundle || !frame.name) return { at: unresolved, resolved: false };
  const declarations = declarationsOf(bundle, frame.name);
  if (declarations === null) return { at: unresolved, resolved: false };
  const files = [...new Set(declarations.filter((entry) => entry.line <= line).map((entry) => entry.source))];
  if (files.length === 1) return { at: `${files[0]}:${line}`, resolved: true };
  if (files.length === 0) return { at: unresolved, resolved: false };
  return { at: unresolved, resolved: false, candidates: files.sort().slice(0, MAX_CANDIDATES) };
}

/** @internal */
export function resetFrameResolverForTests(): void {
  bundles.clear();
}
