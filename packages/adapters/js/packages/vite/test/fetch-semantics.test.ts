import { describe, expect, it } from "vitest";
import { parseSrcset, scanDocumentFetches } from "../src/markup-fetch.js";
import { cssFetchedUrls } from "../src/css-fetch.js";

/** Resolve every scanned fetch the way the plugin does: fold each entry's
 *  base chain from the document URL, then resolve the URL against it. */
function resolved(html: string): string[] {
  const documentUrl = new URL("http://amplify.invalid/index.html");
  const out: string[] = [];
  for (const entry of scanDocumentFetches(html).urls) {
    let at = documentUrl;
    let external = false;
    for (const base of entry.bases) {
      try {
        const next = new URL(base, at);
        if (next.origin !== documentUrl.origin) {
          external = true;
          break;
        }
        at = next;
      } catch {
        external = true;
        break;
      }
    }
    if (external) continue;
    try {
      const url = new URL(entry.url, at);
      if (url.origin === documentUrl.origin) out.push(url.pathname);
    } catch {
      // Unresolvable spellings fetch nothing.
    }
  }
  return out.sort();
}

describe("document fetch semantics", () => {
  it("applies a srcdoc document's own base to its elements", () => {
    // The embedded document starts from the parent's base, and its own
    // `<base href>` rebases only its own object.
    expect(
      resolved(
        '<iframe srcdoc="&lt;base href=&quot;/docs/&quot;&gt;&lt;object data=&quot;handbook.html&quot;&gt;&lt;/object&gt;"></iframe>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved(
        '<iframe srcdoc="&lt;base href=&quot;/docs/&quot;&gt;&lt;iframe srcdoc=&quot;&amp;lt;object data=&amp;quot;handbook.html&amp;quot;&amp;gt;&amp;lt;/object&amp;gt;&quot;&gt;&lt;/iframe&gt;"></iframe>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved(
        '<base href="/docs/"><iframe srcdoc="&lt;object data=&quot;handbook.html&quot;&gt;&lt;/object&gt;"></iframe>',
      ),
    ).toEqual(["/docs/handbook.html"]);
  });

  it("ignores a base inside a shadow root", () => {
    expect(
      resolved(
        '<body><section><template shadowrootmode="open"><base href="/preview/"></template></section>' +
          '<object data="docs/handbook.html"></object></body>',
      ),
    ).toEqual(["/docs/handbook.html"]);
  });

  it("never requests the src beside a srcdoc", () => {
    for (const markup of [
      '<iframe srcdoc="<p>Local guide</p>" src="/docs/help.html"></iframe>',
      '<iframe src="/docs/help.html" srcdoc="<p>Local guide</p>"></iframe>',
      '<iframe src="/docs/help.html" srcdoc=""></iframe>',
    ]) {
      expect(resolved(markup)).toEqual([]);
    }
    expect(resolved('<iframe src="/docs/help.html"></iframe>')).toEqual([
      "/docs/help.html",
    ]);
  });

  it("matches SVG fetches by element and attribute namespace", () => {
    // parse5 preserves feImage's case, and it reports the adjusted xlink:href
    // as `href` with a prefix. The unprefixed `href` outranks it.
    expect(
      resolved(
        '<svg xmlns="http://www.w3.org/2000/svg"><defs><filter id="s">' +
          '<feImage href="/docs/handbook.html"></feImage></filter></defs></svg>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved(
        '<svg><image xlink:href="/docs/retired.html" href="/docs/handbook.html"/></svg>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved(
        '<svg><image href="/docs/handbook.html" xlink:href="/docs/retired.html"/></svg>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved('<svg><use xlink:href="/docs/handbook.html"/></svg>'),
    ).toEqual(["/docs/handbook.html"]);
  });

  it("applies disabled to stylesheets only and nomodule to classic scripts only", () => {
    expect(
      resolved(
        '<link rel="preload" as="fetch" crossorigin disabled href="/docs/handbook.html">',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved('<link rel="stylesheet" disabled href="/docs/handbook.css">'),
    ).toEqual([]);
    expect(
      resolved(
        '<script type="module" nomodule src="/docs/handbook.html"></script>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved('<script nomodule src="/docs/handbook.html"></script>'),
    ).toEqual([]);
    expect(
      resolved(
        '<script type="application/x-javascript" src="/docs/handbook.html"></script>',
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      resolved(
        '<script type="application/json" src="/docs/help.html"></script>',
      ),
    ).toEqual([]);
  });

  it("parses srcset with ASCII whitespace and validated descriptors", () => {
    // A nonbreaking space stays inside the URL. A zero width, repeated widths,
    // a width beside a density, or an unknown descriptor drops the candidate,
    // as the browser does.
    expect(parseSrcset("/docs/handbook\u00a0EU.html 1x")).toEqual([
      "/docs/handbook\u00a0EU.html",
    ]);
    expect(parseSrcset("/docs/handbook,2026.html 1x")).toEqual([
      "/docs/handbook,2026.html",
    ]);
    expect(parseSrcset("/docs/help.html 0w")).toEqual([]);
    expect(parseSrcset("/docs/help.html 100w 200w")).toEqual([]);
    expect(parseSrcset("/docs/help.html 100w 2x")).toEqual([]);
    expect(parseSrcset("/docs/help.html 2q")).toEqual([]);
    expect(parseSrcset("/docs/help.html 100h")).toEqual([]);
    expect(parseSrcset("/docs/help.html 100w 50h")).toEqual([
      "/docs/help.html",
    ]);
    // The unit is case-sensitive and the number admits no leading plus.
    // Chromium rejects all three.
    expect(parseSrcset("/docs/help.html 1X")).toEqual([]);
    expect(parseSrcset("/docs/help.html 300W")).toEqual([]);
    expect(parseSrcset("/docs/help.html +1x")).toEqual([]);
    expect(parseSrcset("/docs/help.html 1.5x")).toEqual(["/docs/help.html"]);
    expect(parseSrcset("/docs/help.html 1e1x")).toEqual(["/docs/help.html"]);
    expect(parseSrcset("/docs/a.html 100w, /docs/b.html 200w")).toEqual([
      "/docs/a.html",
      "/docs/b.html",
    ]);
    expect(parseSrcset("/a.html, /b.html 1x")).toEqual(["/a.html", "/b.html"]);
    expect(parseSrcset("/a.html,,/b.html 1x")).toEqual(["/a.html,,/b.html"]);
  });
});

describe("stylesheet fetch semantics", () => {
  it("skips feature queries and namespace preludes", () => {
    // A `@supports` prelude is a feature test and a `@namespace` prelude is a
    // name. Neither loads anything.
    expect(
      cssFetchedUrls(
        '@supports (background: url("/docs/help.html")) { .a{color:red} }',
        false,
      ),
    ).toEqual([]);
    expect(
      cssFetchedUrls(
        '@supports (background-image: image-set("/docs/help.html" 1x)) { .a{color:red} }',
        false,
      ),
    ).toEqual([]);
    expect(
      cssFetchedUrls('@namespace svg url("/docs/help.html");', false),
    ).toEqual([]);
  });

  it("fetches only the @import target, never its supports() condition", () => {
    // The condition is a feature test. The imported sheet is the only fetch in
    // the prelude.
    expect(
      cssFetchedUrls(
        '@import "/theme.css" supports(background-image: url("/docs/help.html")); .sample {color: navy}',
        false,
      ),
    ).toEqual(["/theme.css"]);
    expect(
      cssFetchedUrls(
        '@import url("/theme.css") supports(background-image: image-set("/docs/help.html" 1x)); .sample {display:block}',
        false,
      ),
    ).toEqual(["/theme.css"]);
    expect(
      cssFetchedUrls('@import "/theme.css" supports(display: grid);', false),
    ).toEqual(["/theme.css"]);
  });

  it("reads a raw import prelude's target and ignores its conditions", () => {
    // An escape-spelled `s\75 pports(...)` defeats the parser's prelude
    // grammar, which boxes the prelude into a Raw node. The first token is
    // still the import target the browser fetches, and the condition never
    // fetches.
    expect(
      cssFetchedUrls(
        '@import "/docs/handbook.html" s\\75 pports(display:grid); .sample{display:grid}',
        false,
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      cssFetchedUrls(
        '@import url("/docs/handbook.html") s\\75 pports(display:grid); .sample{display:grid}',
        false,
      ),
    ).toEqual(["/docs/handbook.html"]);
    expect(
      cssFetchedUrls(
        '@import "/theme.css" s\\75 pports(background-image:url("/docs/help.html")); .sample{color:navy}',
        false,
      ),
    ).toEqual(["/theme.css"]);
  });

  it("tokenizes raw import targets with continuations and escape terminators", () => {
    // A backslash-newline inside a quoted target is a continuation (LF, CRLF,
    // CR or FF). A hex escape consumes one terminating whitespace, including a
    // two-character CRLF. CSS whitespace is ASCII only, so a nonbreaking space
    // stays part of the filename.
    const target = ["/docs/handbook.html"];
    expect(
      cssFetchedUrls(
        '@import "/docs/hand\\\nbook.html" s\\75 pports(display:grid);',
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        '@import "/docs/hand\\\r\nbook.html" s\\75 pports(display:grid);',
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        "@import '/docs/hand\\\rbook.html' s\\75 pports(display:grid);",
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        "@import '/docs/hand\\\fbook.html' s\\75 pports(display:grid);",
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        '@import url("/docs/hand\\\nbook.html") s\\75 pports(display:grid);',
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        '@import "/docs/h\\61\r\nndbook.html" s\\75 pports(display:grid);',
        false,
      ),
    ).toEqual(target);
    expect(
      cssFetchedUrls(
        '@import "/docs/h\\61\fndbook.html" s\\75 pports(display:grid);',
        false,
      ),
    ).toEqual(target);
    for (const sheet of [
      "@import url(\u00a0guide.html) s\\75 pports(display:grid);",
      '@import url("\u00a0guide.html") s\\75 pports(display:grid);',
      "@import url(\\a0 guide.html) s\\75 pports(display:grid);",
    ]) {
      expect(cssFetchedUrls(sheet, false)).toEqual(["\u00a0guide.html"]);
    }
    // The parsed path handles the unescaped condition's continuation too.
    expect(
      cssFetchedUrls(
        '@import "/docs/hand\\\nbook.html" supports(display:grid);',
        false,
      ),
    ).toEqual(target);
  });

  it("keeps an escaped trailing space inside an unquoted import target", () => {
    // `url(/docs/handbook.html\\ )` ends with an escaped space, which is part
    // of the URL the browser resolves (its URL parser then strips it). The
    // token ends only at unescaped whitespace or the closing parenthesis, in
    // raw and parsed preludes alike.
    const spaced = ["/docs/handbook.html "];
    expect(
      cssFetchedUrls(
        "@import url(/docs/handbook.html\\ ) s\\75 pports(display:grid); .s{color:navy}",
        false,
      ),
    ).toEqual(spaced);
    expect(
      cssFetchedUrls(
        "@import url(/docs/handbook.html\\   ) s\\75 pports(display:grid); .s{color:navy}",
        false,
      ),
    ).toEqual(spaced);
    expect(
      cssFetchedUrls(
        "@import url(/docs/handbook.html\\ ) supports(display:grid); .s{color:navy}",
        false,
      ),
    ).toEqual(spaced);
    expect(
      cssFetchedUrls(
        "@import url(/docs/handbook.html\\20) s\\75 pports(display:grid); .s{color:navy}",
        false,
      ),
    ).toEqual(spaced);
    expect(
      cssFetchedUrls(
        '@import "/docs/handbook.html " s\\75 pports(display:grid); .s{color:navy}',
        false,
      ),
    ).toEqual(spaced);
    expect(cssFetchedUrls(".a{background:url(/x\\ y.html)}", false)).toEqual([
      "/x y.html",
    ]);
  });

  it("keeps parsed layer and media conditions inert around the target", () => {
    expect(
      cssFetchedUrls(
        '@import url("/theme.css") layer(brand) supports(background-image:url("/docs/help.html")); .s{color:navy}',
        false,
      ),
    ).toEqual(["/theme.css"]);
    expect(
      cssFetchedUrls(
        '@import "/theme.css" layer(frontend) supports(background:url("/docs/help.html")) screen; .x{color:red}',
        false,
      ),
    ).toEqual(["/theme.css"]);
    expect(
      cssFetchedUrls(
        '@import "/theme.css" supports((display:grid) and (background-image:image-set("/docs/help.html" 1x)));',
        false,
      ),
    ).toEqual(["/theme.css"]);
  });

  it("keeps loads inside at-rule blocks and @import preludes", () => {
    expect(
      cssFetchedUrls(
        '@supports (display:grid){ .a{background:url("/docs/ok.html")} }',
        false,
      ),
    ).toEqual(["/docs/ok.html"]);
    expect(
      cssFetchedUrls(
        "@media (min-width:1px){.a{background:url(/docs/m.html)}}",
        false,
      ),
    ).toEqual(["/docs/m.html"]);
    expect(cssFetchedUrls('@import "/docs/imp.html";', false)).toEqual([
      "/docs/imp.html",
    ]);
    expect(cssFetchedUrls('@import url("/docs/imp2.html");', false)).toEqual([
      "/docs/imp2.html",
    ]);
    expect(
      cssFetchedUrls(".c{background:u\\72 l(/docs/handbook.html)}", false),
    ).toEqual(["/docs/handbook.html"]);
  });
});
