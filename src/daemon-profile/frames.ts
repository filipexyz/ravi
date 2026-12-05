/**
 * How a sampled JavaScript frame is labelled: as the sampler reported it, never attributed to a source file.
 *
 * The sampler reports a frame's function name, the file that was loaded (the bundle, in production) and a line and
 * column. Four rounds of review showed that turning that into "this source file" cannot be done with certainty from
 * the frame alone: the name repeats across files and forms (a method, a class), and whether the line and column are
 * generated or original depends on how the loaded file was built (an external TypeScript map gave 65 of 65 samples
 * to a function that never ran). A wrong file stated with confidence is worse than none, so this version reports the
 * raw frame, `resolved: false`, and the attribution to source files is a separate work item.
 */

import { basename } from "node:path";
import { QUERY_PACKAGE_ROOT } from "../db/query-time-window.js";

export interface FrameLocation {
  /** `<function> @ <loaded file>:<line>:<column>`, as the sampler reported it. */
  at: string;
  /** Always false in this version: no frame is attributed to a source file. */
  resolved: false;
}

export interface RawFrame {
  name: string;
  line: number;
  column: number;
}

const UNKNOWN = 0xffffffff;

/** The loaded file relative to the package (`dist/bundle/index.js`), or its base name: never the host's directories. */
export function loadedFileLabel(url: string | undefined, root: string = QUERY_PACKAGE_ROOT): string {
  if (!url) return "(unknown file)";
  const normalized = url.replace(/\\/g, "/");
  const own = `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  if (normalized.startsWith(own)) {
    const relative = normalized.slice(own.length);
    if (!relative.split("/").some((segment) => segment === ".." || segment === "node_modules")) return relative;
  }
  return `(outside the package) ${basename(normalized)}`;
}

export function rawFrameLocation(frame: RawFrame, url: string | undefined, root?: string): FrameLocation {
  const position =
    frame.line > 0 && frame.line < UNKNOWN
      ? `:${frame.line}${frame.column > 0 && frame.column < UNKNOWN ? `:${frame.column}` : ""}`
      : "";
  return { at: `${frame.name || "(anonymous)"} @ ${loadedFileLabel(url, root)}${position}`, resolved: false };
}
