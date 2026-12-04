/**
 * Names the source file of a sampled JavaScript frame.
 *
 * Bun already maps a sampled frame's line and column back to the original source (1-based), but it reports the file
 * that was loaded: in production that is the bundle (`dist/bundle/index.js`), so the line alone matches dozens of
 * files, and the frame's name is the minified one. The minified name is unique enough to find where the function is
 * declared in the bundle; that generated position, looked up in the bundle's source map, names the original file.
 * Running from source (`src/*.ts`), the loaded file and the names are already the original ones.
 */

import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";

export interface FrameLocation {
  /** `src/path.ts:line`, or the best label available when the file cannot be named. */
  at: string;
  /** Whether `at` names the original file (false: the label is the bundle position or the minified name). */
  resolved: boolean;
}

interface BundleIndex {
  text: string;
  lineStarts: number[];
  map: SourceMap;
  byName: Map<string, string | null>;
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

function loadBundle(url: string): BundleIndex | null {
  if (bundles.has(url)) return bundles.get(url) ?? null;
  let index: BundleIndex | null = null;
  try {
    const mapPath = `${url}.map`;
    if (existsSync(mapPath)) {
      const text = readFileSync(url, "utf8");
      const lineStarts = [0];
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
      index = { text, lineStarts, map: new SourceMap(JSON.parse(readFileSync(mapPath, "utf8"))), byName: new Map() };
    }
  } catch {
    // no-cause: an unreadable bundle or map leaves the frame labelled with its bundle position; the profile still runs.
    index = null;
  }
  bundles.set(url, index);
  return index;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Where the bundle declares `name` (`function name(` or `name=function` / `name=(`), as the original file. */
function declarationSource(bundle: BundleIndex, name: string): string | null {
  if (bundle.byName.has(name)) return bundle.byName.get(name) ?? null;
  const pattern = new RegExp(
    `(?:function\\*?\\s+${escapeRegExp(name)}\\s*\\(|[\\s,;{(]${escapeRegExp(name)}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>))`,
  );
  const match = pattern.exec(bundle.text);
  let source: string | null = null;
  if (match) {
    const offset = match.index + match[0].indexOf(name);
    let low = 0;
    let high = bundle.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (bundle.lineStarts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    const entry = bundle.map.findEntry(low, offset - bundle.lineStarts[low]!) as { originalSource?: string };
    source = entry?.originalSource ? srcRelative(entry.originalSource) : null;
  }
  bundle.byName.set(name, source);
  return source;
}

export function resolveFrame(
  frame: { name: string; line: number; column: number },
  url: string | undefined,
): FrameLocation {
  const line = frame.line > 0 && frame.line < 0xffffffff ? frame.line : null;
  if (!url || line === null) return { at: frame.name || "(anonymous)", resolved: false };
  if (/\.[cm]?tsx?$/.test(url)) return { at: `${srcRelative(url)}:${line}`, resolved: true };
  const bundle = loadBundle(url);
  const source = bundle && frame.name ? declarationSource(bundle, frame.name) : null;
  if (source) return { at: `${source}:${line}`, resolved: true };
  return { at: `${frame.name || "(anonymous)"} @ ${srcRelative(url)}:${line}:${frame.column}`, resolved: false };
}

/** @internal */
export function resetFrameResolverForTests(): void {
  bundles.clear();
}
