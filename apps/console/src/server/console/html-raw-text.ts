const TAG_NAME_END = /[\s/>]/;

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
 * `/` or `>`, so `<style-guide>` stays. An element without a closing tag runs to the end of the input, as in a browser.
 */
export function stripRawTextElements(value: string, names: string[]): string {
  let result = value;
  for (const name of names) {
    const lower = result.toLowerCase();
    let out = "";
    let cursor = 0;
    for (;;) {
      const open = indexOfTag(lower, `<${name}`, cursor);
      if (open === -1) break;
      out += `${result.slice(cursor, open)} `;
      const close = indexOfTag(lower, `</${name}`, open + name.length + 1);
      if (close === -1) {
        cursor = result.length;
        break;
      }
      const end = lower.indexOf(">", close);
      cursor = end === -1 ? result.length : end + 1;
    }
    result = out + result.slice(cursor);
  }
  return result;
}
