/**
 * Helpers for text the release and CI scripts did not write themselves: CI logs, test names, PR titles
 * and bodies, commit subjects. That text ends up in a terminal, in a Markdown file or in an LLM's
 * context, so it is reduced to what a reader can actually see and kept inside the place it is put.
 */

// Matching a control character is the entire point here: CI output is full of color codes. Besides
// CSI sequences (colors, cursor movement) this removes OSC sequences (window titles, hyperlinks,
// clipboard writes) and the shorter escapes such as a charset change or a terminal reset. An OSC
// sequence never spans lines, so one that is left open cannot swallow the text after it.
// oxlint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B\r\n]*(?:\u0007|\u001B\\)?|\u001B[ -/]*[0-~]/g;
// Any other C0/C1 control character except tab, line feed and carriage return.
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Zero-width and bidirectional formatting characters, the BOM, and Unicode tag characters.
const INVISIBLE_CHARACTERS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu;

// HTML comments render as nothing on GitHub but the API returns them verbatim. The second alternative
// catches one that was left open.
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
/** Processing instructions, declarations and CDATA, which render as nothing just like a comment */
const HTML_DECLARATION = /<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<![a-zA-Z][^>]*>/g;
/**
 * An HTML tag with attributes. An escaped character or an inline code span is matched first and left
 * alone, so a placeholder such as `--base <release tag>` survives when it is written as code.
 */
const ESCAPE_OR_CODE_OR_TAG_WITH_ATTRIBUTES =
  /\\[^\n]|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)|<([a-zA-Z][a-zA-Z0-9-]*)(?:\s+[a-zA-Z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)+\s*(\/?)>/g;

/** Quote and list markers a definition can sit behind */
const BLOCK_PREFIX = String.raw`^[ \t]*(?:(?:>|[-*+][ \t]|\d+[.)][ \t])[ \t]*)*`;
const LINK_DESTINATION = String.raw`(?:<[^<>\n]*>|[^\s<]\S*)`;
const LINK_TITLE = String.raw`(?:"(?:\\[\s\S]|(?!\n[ \t]*\n)[^"\\])*"|'(?:\\[\s\S]|(?!\n[ \t]*\n)[^'\\])*'|\((?:\\[\s\S]|(?!\n[ \t]*\n)[^()\\])*\))`;
/** `[label]: destination "title"`. A line with any other text after the destination is ordinary, visible text. */
const LINK_REFERENCE_DEFINITION = new RegExp(
  String.raw`${BLOCK_PREFIX}\[(?!\^)(?:\\.|[^\[\]\\])+\]:[ \t]*\n?[ \t]*${LINK_DESTINATION}(?:[ \t]*\n?[ \t]*${LINK_TITLE})?[ \t]*$`,
  'gm',
);
const INLINE_LINK_TITLE = new RegExp(String.raw`(\]\((?:<[^<>\n]*>|[^\s()<>]+))\s+${LINK_TITLE}\s*\)`, 'g');
const FOOTNOTE_REFERENCE = /\[\^([^\]\s]+)\](?!:)/g;
/** `[^label]: text`, the lines that directly continue it, and any indented paragraphs below it */
const FOOTNOTE_DEFINITION = new RegExp(
  String.raw`${BLOCK_PREFIX}\[\^([^\]\s]+)\]:.*(?:\n(?![ \t]*(?:\n|\[\^)).+|(?:\n[ \t]*)+\n(?: {4}|\t)[ \t]*\S.*)*`,
  'gm',
);

/** Remove terminal escape sequences and control characters so text can be read, matched and diffed as plain text. */
export function stripAnsi(value) {
  // Control characters go last: an escape character that was not part of a recognized sequence is one of them
  return (value || '').replace(ANSI_ESCAPE, '').replace(CONTROL_CHARACTERS, '');
}

/** Multi-line text without escape sequences, control characters or invisible characters. */
export function sanitizeText(value) {
  return stripAnsi(value).replace(INVISIBLE_CHARACTERS, '').replace(/\r\n?/g, '\n');
}

/** A name, title or commit subject: sanitized and kept to one line, so it cannot pass for a line of its own. */
export function sanitizeLine(value) {
  return sanitizeText(value).replace(/\s+/g, ' ').trim();
}

export function stripHtmlComments(value) {
  return value.replace(HTML_COMMENT, '');
}

/**
 * Drop the parts of a Markdown document that GitHub does not show in the rendered page: comments, link
 * reference definitions, footnotes nothing refers to, HTML attributes and link titles.
 *
 * This works on patterns rather than a parsed document, so a fenced code sample containing the same
 * syntax loses it too (`<Modal size="lg">` becomes `<Modal>`). That is fine for text that is only summarized.
 */
export function stripHiddenMarkdown(markdown) {
  const visibleText = stripHtmlComments(markdown).replace(HTML_DECLARATION, '').replace(LINK_REFERENCE_DEFINITION, '');
  const referencedFootnotes = new Set([...visibleText.matchAll(FOOTNOTE_REFERENCE)].map(([, label]) => label.toLowerCase()));

  return visibleText
    .replace(FOOTNOTE_DEFINITION, (definition, label) => (referencedFootnotes.has(label.toLowerCase()) ? definition : ''))
    .replace(ESCAPE_OR_CODE_OR_TAG_WITH_ATTRIBUTES, (match, _backticks, tagName, selfClosing) =>
      tagName ? `<${tagName}${selfClosing}>` : match,
    )
    .replace(INLINE_LINK_TITLE, '$1)');
}

function longestBacktickRun(text) {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}

/** A Markdown code block whose fence is longer than any run of backticks in the text, so the text cannot close it. */
export function fencedBlock(value, language = '') {
  // Sanitized before measuring, since removing a character can join two shorter runs of backticks
  const text = stripAnsi(value);
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** The inline counterpart of `fencedBlock`. */
export function inlineCode(value) {
  const text = sanitizeLine(value);
  const delimiter = '`'.repeat(longestBacktickRun(text) + 1);
  // Markdown strips one space on each side, which keeps a leading or trailing backtick apart from the delimiter
  const padding = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${delimiter}${padding}${text}${padding}${delimiter}`;
}
