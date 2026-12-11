/** Characters that can stand right before a command word: an operator, a quote, `=` or a path's last `/`. */
const INVOCATION_BOUNDARY = new Set([";", "&", "|", "(", ")", "`", "'", '"', "=", "/"]);
const SINGLE_WHITESPACE = /^\s$/;
const WORD_OR_DASH = /^[\w-]$/;

function isWhitespaceAt(text: string, index: number): boolean {
  return index < text.length && SINGLE_WHITESPACE.test(text.charAt(index));
}

/**
 * Whether `words` appear in `text` as one invocation: the first word at the start or right after whitespace, an
 * operator, a quote, `=` or a path's last `/`; the words separated by whitespace; the last one not followed by a word
 * character or `-`. Linear in the text: each occurrence of the first word is checked once, and the whitespace after a
 * word belongs to that occurrence only.
 */
export function containsInvocation(text: string, words: readonly string[]): boolean {
  const [first, ...rest] = words;
  if (!first) return false;
  for (let start = text.indexOf(first); start >= 0; start = text.indexOf(first, start + 1)) {
    if (start > 0) {
      const before = text.charAt(start - 1);
      if (!INVOCATION_BOUNDARY.has(before) && !SINGLE_WHITESPACE.test(before)) continue;
    }
    let index = start + first.length;
    let matched = true;
    for (const word of rest) {
      if (!isWhitespaceAt(text, index)) {
        matched = false;
        break;
      }
      while (isWhitespaceAt(text, index)) index += 1;
      if (!text.startsWith(word, index)) {
        matched = false;
        break;
      }
      index += word.length;
    }
    if (matched && !(index < text.length && WORD_OR_DASH.test(text.charAt(index)))) return true;
  }
  return false;
}
