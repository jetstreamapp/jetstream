import { describe, expect, it } from 'vitest';
import { distillJobLog } from '../lib/ci-log-distiller.mjs';
import { fencedBlock, inlineCode, sanitizeLine, stripAnsi, stripHiddenMarkdown } from '../lib/untrusted-text.mjs';

const ESC = '\u001B';
const BEL = '\u0007';
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

describe('stripAnsi', () => {
  it.each([
    ['colors', `${ESC}[31mred${ESC}[0m`, 'red'],
    ['hyperlinks', `${ESC}]8;;https://example.com${BEL}link${ESC}]8;;${BEL}`, 'link'],
    ['a terminal reset', `a${ESC}cb`, 'ab'],
    ['a charset change', `a${ESC}(Bb`, 'ab'],
    ['8-bit control characters', 'a\u009Bb', 'ab'],
  ])('removes %s', (_name, input, expected) => {
    expect(stripAnsi(input)).toBe(expected);
  });

  it('leaves no control character behind when removing one sequence joins the parts of another', () => {
    expect(stripAnsi(`${ESC}${ESC}Z]52;c;dGV4dA==${BEL}`)).not.toMatch(CONTROL_CHARACTER);
  });

  it('keeps the lines after an unterminated sequence', () => {
    expect(stripAnsi(`a${ESC}]0;title\nnext line`)).toBe('a\nnext line');
  });
});

describe('distillJobLog', () => {
  it('returns text without control characters', () => {
    const timestamp = '2026-01-01T00:00:00.0000000Z ';
    const rawLog = ['##[group]Run pnpm lint\u0008', `Error: broken ${ESC}cvalue\u0000`, `${ESC}[31m##[error]failed${ESC}[0m\rrest`]
      .map((line) => `${timestamp}${line}`)
      .join('\r\n');
    const { cleanedLog, excerpt, failingCommand } = distillJobLog(rawLog);

    expect(failingCommand).toBe('pnpm lint');
    expect(cleanedLog).toBe('##[group]Run pnpm lint\nError: broken value\n##[error]failedrest');
    expect(excerpt).toContain('Error: broken value');
  });
});

describe('sanitizeLine', () => {
  it('keeps a value on one line', () => {
    expect(sanitizeLine(`fix: one\r\n  two\u202E\u200B ${ESC}[2Kthree`)).toBe('fix: one two three');
  });

  it.each([null, undefined, ''])('returns an empty string for %o', (value) => {
    expect(sanitizeLine(value)).toBe('');
  });
});

describe('Markdown code', () => {
  it('uses a fence longer than any backticks in the text', () => {
    expect(fencedBlock('plain')).toBe('```\nplain\n```');
    expect(fencedBlock('a\n````\nb', 'text')).toBe('`````text\na\n````\nb\n`````');
  });

  it('measures backticks after control characters are removed', () => {
    expect(fencedBlock('``\u0001``')).toBe('`````\n````\n`````');
  });

  it('delimits inline code the same way', () => {
    expect(inlineCode('pnpm lint')).toBe('`pnpm lint`');
    expect(inlineCode('echo `date`\n# heading')).toBe('``echo `date` # heading``');
    expect(inlineCode('`date`')).toBe('`` `date` ``');
  });
});

describe('stripHiddenMarkdown', () => {
  it.each([
    ['comments', 'before <!-- hidden --> after', 'before  after'],
    ['a comment left open', 'before <!-- hidden', 'before '],
    ['declarations', 'before <?hidden text?><!HIDDEN text> after', 'before  after'],
    ['link reference definitions', 'before\n\n[//]: # (hidden)\n[id]: <> "hidden\ntext"\n\nafter', 'before\n\n\n\n\nafter'],
    ['definitions inside a quote or list', '> [a]: # "hidden"\n- [b]: # (hidden)', '\n'],
    ['footnotes nothing refers to', 'before\n\n[^1]: hidden\nhidden\n\n    hidden\n\nafter', 'before\n\n\n\nafter'],
    ['HTML attributes', '<img src="a.png" alt="hidden"/> <a title=\'hidden\' href=x>text</a>', '<img/> <a>text</a>'],
    [
      'attributes that contain or follow a backtick',
      '<a title="`hidden`">text</a> \\` <b title="hidden">x</b> `',
      '<a>text</a> \\` <b>x</b> `',
    ],
    ['link titles', '[docs](https://example.com "hidden")', '[docs](https://example.com)'],
  ])('removes %s', (_name, markdown, expected) => {
    expect(stripHiddenMarkdown(markdown)).toBe(expected);
  });

  it.each([
    'Adds **bulk** delete.\n\n- [x] tested\n- [ ] docs\n\nFixes #12',
    '[Note]: this changes how exports work',
    'Returns `Promise<string>` when a < b && c > d',
    'Uses `Map<string, number>` and [docs](https://example.com/a_(b))',
    'Run `release --base <release tag>` or ``echo `<a b>` ``',
    'A claim[^1]\n\n[^1]: The source',
    '| a | b |\n| --- | --- |\n| 1 | 2 |',
    '<details>\n<summary>More</summary>\n\ntext\n\n</details>',
  ])('keeps visible text: %s', (markdown) => {
    expect(stripHiddenMarkdown(markdown)).toBe(markdown);
  });

  it('handles long repetitive input quickly', () => {
    const start = performance.now();
    for (const chunk of ['[a]: b (', '<a b ', '[^a]:\n \n', '](a "', '` `` ', '> - ', '<!', '<?', '\t', '[a]:\t\n']) {
      stripHiddenMarkdown(chunk.repeat(65_536 / chunk.length));
    }
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
