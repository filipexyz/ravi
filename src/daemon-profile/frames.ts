/**
 * Names the source file of a sampled JavaScript frame, only when that is certain.
 *
 * Bun maps a sampled frame's line and column back to the ORIGINAL source (1-based) through the bundle's source map,
 * but reports the file that was loaded: in production the bundle (`dist/bundle/index.js`). So the original position
 * is known and the original file is not. The source map says which original files have a mapped position at exactly
 * that line and column; when only one file does, the frame is in that file, whatever its name or the form of its
 * declaration (a function, a method, a class). When several do, the frame stays unresolved and lists them.
 *
 * Earlier rounds matched the minified NAME to its declarations: a method or a class was never indexed, so a function
 * with the same short name in another file won with full confidence (Codex review of 4de2b2dc, B1: 98.4% of the
 * samples named a file that never ran). Names are no longer used to pick a file.
 *
 * The map of the production bundle is about 31 MB: it is read and scanned in a worker, never on the daemon's main
 * thread, once per profile and only for the positions that profile asks about.
 */

import { existsSync } from "node:fs";
import { safeRealpathSync } from "../fs/safe-realpath.js";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { QUERY_PACKAGE_ROOT } from "../db/query-time-window.js";

export interface FrameLocation {
  /** `src/path.ts:line` when resolved; otherwise the frame's name and original position, without a host path. */
  at: string;
  /** Whether `at` names the original file of this package with certainty. */
  resolved: boolean;
  /** When the position exists in more than one original file: those files (at most `MAX_CANDIDATES`). */
  candidates?: string[];
  /** How many files hold the position, when there are more than the candidates listed. */
  candidateCount?: number;
}

export interface RawFrame {
  name: string;
  line: number;
  column: number;
}

const MAX_CANDIDATES = 5;
const UNKNOWN = 0xffffffff;

/** `src/…` when `path` is a file of this package's `src/`, else null (a dependency's `node_modules/x/src/` is not). */
export function packageSourcePath(path: string, root: string = QUERY_PACKAGE_ROOT): string | null {
  // Compared on real paths: a temporary directory behind a symlink, or a checkout reached through another letter
  // case, is still the same file.
  const normalized = realPath(path).replace(/\\/g, "/");
  const own = `${realPath(root).replace(/\\/g, "/").replace(/\/+$/, "")}/src/`;
  if (!normalized.startsWith(own)) return null;
  const relative = normalized.slice(own.length);
  if (relative.split("/").some((segment) => segment === ".." || segment === "node_modules")) return null;
  return `src/${relative}`;
}

/** The real path of `path`, or of its longest existing ancestor followed by the rest, so links resolve either way. */
function realPath(path: string): string {
  let head = path;
  let rest = "";
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      return rest ? join(safeRealpathSync(head), rest) : safeRealpathSync(head);
    } catch {
      // no-cause: this part does not exist on the host; try its parent and keep the rest as written.
      const parent = dirname(head);
      if (parent === head) return path;
      rest = rest ? join(basename(head), rest) : basename(head);
      head = parent;
    }
  }
  return path;
}

/** A label for a file that is not this package's: its base name only, never the host's directories. */
function outsideLabel(path: string): string {
  return `(outside the package) ${basename(path.replace(/\\/g, "/"))}`;
}

function unresolvedLabel(frame: RawFrame): string {
  return `${frame.name || "(anonymous)"} (line ${frame.line}:${frame.column}, file not known)`;
}

/**
 * The scan the worker runs: for each asked position (0-based original line and column), the indexes of the original
 * files with a mapping there. One pass over the VLQ `mappings`, nothing stored but the answers. Self-contained: it is
 * sent to the worker as source text.
 */
export function scanSourceMapPositions(mappings: string, asked: Array<[number, number]>): number[][] {
  const wanted = new Map<string, number>();
  for (const [index, [line, column]] of asked.entries()) wanted.set(`${line}:${column}`, index);
  const found: Array<Set<number>> = asked.map(() => new Set<number>());
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const digit = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64.length; i += 1) digit[B64.charCodeAt(i)] = i;
  let source = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let field = 0;
  let value = 0;
  let shift = 0;
  let fields = [0, 0, 0, 0, 0];
  const endSegment = () => {
    if (field >= 4) {
      source += fields[1]!;
      originalLine += fields[2]!;
      originalColumn += fields[3]!;
      const index = wanted.get(`${originalLine}:${originalColumn}`);
      if (index !== undefined) found[index]!.add(source);
    }
    field = 0;
    fields = [0, 0, 0, 0, 0];
  };
  for (let i = 0; i < mappings.length; i += 1) {
    const code = mappings.charCodeAt(i);
    if (code === 44 /* , */ || code === 59 /* ; */) {
      endSegment();
      continue;
    }
    const d = code < 128 ? digit[code]! : -1;
    if (d < 0) continue;
    value += (d & 31) << shift;
    if (d & 32) {
      shift += 5;
      continue;
    }
    const signed = value & 1 ? -(value >>> 1) : value >>> 1;
    if (field < 5) fields[field] = signed;
    field += 1;
    value = 0;
    shift = 0;
  }
  endSegment();
  return found.map((set) => [...set]);
}

/** Reads the map and scans it in a worker; resolves to the map's `sources` and the scan, or null on any failure. */
export type PositionScanner = (
  mapPath: string,
  asked: Array<[number, number]>,
) => Promise<{ sources: string[]; matches: number[][] } | null>;

const WORKER_TIMEOUT_MS = 30_000;

export const scanInWorker: PositionScanner = (mapPath, asked) =>
  new Promise((done) => {
    const code = `const scan = ${scanSourceMapPositions.toString()};
self.onmessage = async (event) => {
  try {
    const map = JSON.parse(await Bun.file(event.data.mapPath).text());
    postMessage({ sources: map.sources ?? [], matches: scan(String(map.mappings ?? ""), event.data.asked) });
  } catch (error) {
    postMessage({ failed: String(error && error.message ? error.message : error) });
  }
};`;
    let worker: Worker;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })));
    } catch {
      // no-cause: without a worker the frames stay unresolved; the profile still reports lag, SQL and native calls.
      done(null);
      return;
    }
    const timer = setTimeout(() => {
      worker.terminate();
      done(null);
    }, WORKER_TIMEOUT_MS);
    worker.onmessage = (event: MessageEvent) => {
      clearTimeout(timer);
      worker.terminate();
      const data = event.data as { sources?: string[]; matches?: number[][]; failed?: string };
      done(data.sources && data.matches ? { sources: data.sources, matches: data.matches } : null);
    };
    worker.onerror = () => {
      clearTimeout(timer);
      worker.terminate();
      done(null);
    };
    worker.postMessage({ mapPath, asked });
  });

function sourceAbsolute(dirs: string[], raw: string): string {
  for (const dir of dirs) {
    const candidate = resolvePath(dir, raw);
    if (existsSync(candidate)) return candidate;
  }
  return resolvePath(dirs[0]!, raw);
}

/**
 * The locations of `frames`, all loaded from `url`. A `.ts` file is its own source (running from source); a bundle is
 * resolved through `<url>.map`, a frame per original position unique to one file of this package's `src/`.
 */
export async function resolveFrames(
  frames: RawFrame[],
  url: string | undefined,
  options: { scan?: PositionScanner; root?: string; mapExists?: (path: string) => Promise<boolean> } = {},
): Promise<FrameLocation[]> {
  const root = options.root ?? QUERY_PACKAGE_ROOT;
  const valid = (frame: RawFrame) => frame.line > 0 && frame.line < UNKNOWN && frame.column > 0;
  if (!url) return frames.map((frame) => ({ at: unresolvedLabel(frame), resolved: false }));
  if (/\.[cm]?tsx?$/.test(url)) {
    const own = packageSourcePath(url, root);
    return frames.map((frame) =>
      own && valid(frame)
        ? { at: `${own}:${frame.line}`, resolved: true }
        : { at: `${outsideLabel(url)}:${frame.line}`, resolved: false },
    );
  }
  const mapPath = `${url}.map`;
  const exists = options.mapExists ?? (async (path: string) => existsSync(path));
  const asked = frames.filter(valid);
  const scan =
    asked.length > 0 && (await exists(mapPath))
      ? await (options.scan ?? scanInWorker)(
          mapPath,
          asked.map((f) => [f.line - 1, f.column - 1]),
        )
      : null;
  const bundleDirs = [...new Set([dirname(url), realPath(dirname(url)), dirname(url).replace(/^\/private\//, "/")])];
  return frames.map((frame) => {
    const index = asked.indexOf(frame);
    if (!scan || index < 0) return { at: unresolvedLabel(frame), resolved: false };
    const files = scan.matches[index]!.map((source) => {
      const raw = scan.sources[source] ?? "";
      // Relative to the bundle's directory as the bundler saw it, which may be the real path or the linked one (a
      // symlinked temp dir adds or drops a `..`): the reading that names an existing file wins.
      const absolute = isAbsolute(raw) ? raw : sourceAbsolute(bundleDirs, raw);
      return packageSourcePath(absolute, root) ?? outsideLabel(absolute);
    });
    const distinct = [...new Set(files)].sort();
    if (distinct.length === 1 && distinct[0]!.startsWith("src/")) {
      return { at: `${distinct[0]}:${frame.line}`, resolved: true };
    }
    if (distinct.length === 0) return { at: unresolvedLabel(frame), resolved: false };
    return {
      at: unresolvedLabel(frame),
      resolved: false,
      candidates: distinct.slice(0, MAX_CANDIDATES),
      ...(distinct.length > MAX_CANDIDATES ? { candidateCount: distinct.length } : {}),
    };
  });
}
