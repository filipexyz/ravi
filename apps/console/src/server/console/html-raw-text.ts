const TAG_NAME_END = /[\s/>]/;

function asciiLower(value: string) {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function isTagAt(lower: string, index: number, prefix: string) {
  if (!lower.startsWith(prefix, index)) return false;
  const next = lower[index + prefix.length];
  return next === undefined || TAG_NAME_END.test(next);
}

function indexOfTag(lower: string, prefix: string, from: number) {
  let index = lower.indexOf(prefix, from);
  while (index !== -1 && !isTagAt(lower, index, prefix)) index = lower.indexOf(prefix, index + 1);
  return index;
}

/**
 * Removes each `<name …>…</name …>` element of the given raw-text tags in linear time. The name must end at whitespace,
 * `/` or `>`, so `<style-guide>` stays. An element without a closing tag stays as text, so an unclosed `<script` no longer
 * hides the rest of the body. This is a textual search: an opener inside a comment or an attribute value that is followed
 * by a real closing tag still removes the text between them. Use a DOM parser when that matters.
 */
export function stripRawTextElements(value: string, names: string[]): string {
  let result = value;
  for (const name of names) {
    // ASCII-only lowercase keeps every index the same; toLowerCase() can lengthen a string ("İ" becomes two units).
    const lower = asciiLower(result);
    let out = "";
    let cursor = 0;
    for (;;) {
      const open = indexOfTag(lower, `<${name}`, cursor);
      if (open === -1) break;
      const close = indexOfTag(lower, `</${name}`, open + name.length + 1);
      if (close === -1) break;
      const end = lower.indexOf(">", close);
      if (end === -1) break;
      out += `${result.slice(cursor, open)} `;
      cursor = end + 1;
    }
    result = out + result.slice(cursor);
  }
  return result;
}

const TAG_START = /[A-Za-z/!?]/;

/**
 * Replaces each tag with a space, in linear time. As in the HTML tokenizer, a tag starts at a `<` followed by a letter,
 * `/`, `!` or `?` and runs to the next `>`; any other `<` (as in `a < b`) is text. A tag start with no later `>` stays
 * as text too, so nothing a reader can see is dropped by a missing `>`.
 */
export function stripTags(value: string): string {
  let out = "";
  let cursor = 0;
  let from = 0;
  for (;;) {
    const open = value.indexOf("<", from);
    if (open === -1) break;
    if (!TAG_START.test(value[open + 1] ?? "")) {
      from = open + 1;
      continue;
    }
    const close = value.indexOf(">", open + 1);
    if (close === -1) break;
    out += `${value.slice(cursor, open)} `;
    cursor = close + 1;
    from = cursor;
  }
  return out + value.slice(cursor);
}

/** Display text of an HTML mail body: raw-text elements and tags removed, the common entities decoded. */
export function htmlToDisplayText(value: string | null): string | null {
  if (!value) return null;
  const text =
    stripTags(
      stripRawTextElements(value, ["style", "script"])
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n"),
    )
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      // Last, so "&amp;lt;" stays "&lt;" instead of becoming "<".
      .replace(/&amp;/g, "&");
  const cleaned = text.replace(/\u0000/g, "").trim();
  return cleaned || null;
}
