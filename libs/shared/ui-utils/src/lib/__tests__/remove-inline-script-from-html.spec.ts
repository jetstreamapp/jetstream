import { describe, expect, it } from 'vitest';
import { removeInlineScriptFromHtml } from '../shared-ui-utils';

describe('removeInlineScriptFromHtml', () => {
  it('removes inline event handler attributes in every quoting style', () => {
    const html = `<a href="/x" onclick="go()" onmouseover='hover()' onfocus=blur()>Link</a>`;
    expect(removeInlineScriptFromHtml(html)).toBe('<a href="/x">Link</a>');
  });

  it('removes script blocks, including ones that span lines', () => {
    const html = '<div>a</div><SCRIPT type="text/javascript">\n  var x = 1;\n</SCRIPT ><div>b</div>';
    expect(removeInlineScriptFromHtml(html)).toBe('<div>a</div><div>b</div>');
  });

  it('keeps the markup and attributes the changeset parser reads', () => {
    const html =
      '<div class="pbBody"><table><tbody><tr><td><a href="/changemgmt/x?id=1" onclick="x()">My set</a></td></tr></tbody></table></div>';
    expect(removeInlineScriptFromHtml(html)).toBe(
      '<div class="pbBody"><table><tbody><tr><td><a href="/changemgmt/x?id=1">My set</a></td></tr></tbody></table></div>',
    );
  });

  it('does not let removal splice nested fragments into a new script tag or handler', () => {
    expect(removeInlineScriptFromHtml('<scr<script></script>ipt>alert(1)</script>')).not.toMatch(/<script/i);
    expect(removeInlineScriptFromHtml('<a o onclick="x()"nclick="y()">a</a>')).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('removes an unterminated script block and stays fast on repeated fragments', () => {
    expect(removeInlineScriptFromHtml('<div>a</div><script>alert(1)')).toBe('<div>a</div>');
    const started = Date.now();
    removeInlineScriptFromHtml('</script'.repeat(50000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('keeps indexes aligned when non-ASCII text changes length on lowercasing', () => {
    expect(removeInlineScriptFromHtml('<p>İİİ</p><script>x()</script><p>İ</p>')).toBe('<p>İİİ</p><p>İ</p>');
  });

  it('leaves custom elements that merely start with "script" and URLs containing "/on...=" alone', () => {
    const html = '<scripted-widget href="/a/online=1">ok</scripted-widget>';
    expect(removeInlineScriptFromHtml(html)).toBe(html);
  });
});
