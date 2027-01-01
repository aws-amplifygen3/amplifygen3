/**
 * What an HTML document makes the browser fetch, read from a spec-compliant
 * parse (parse5, scripting enabled). The parser owns entities (named,
 * numeric, and the named ones the spec accepts without a semicolon),
 * raw-text elements (`script`, `style`, `title`, `textarea`, `xmp`),
 * `noscript` under scripting, iframe fallback content (text, never loaded),
 * template content and foreign-content name adjustment (`feImage` keeps its
 * case). This module owns only the fetch semantics: which element and
 * attribute pairs request their URL in their own document context, which
 * base governs each fetch, which declarative shadow roots attach, and the
 * srcset microsyntax.
 */
import * as parse5 from "parse5";

export interface FetchedUrl {
  /** The attribute URL value, entity-decoded by the parser. */
  url: string;
  /** Base hrefs governing this fetch, outermost document first. */
  bases: readonly string[];
}

export interface DocumentFetches {
  /** Attribute URL values the browser requests, each with its bases. */
  urls: FetchedUrl[];
  /** CSS texts that load: style attributes (inline) and CSS style blocks. */
  cssTexts: { text: string; inline: boolean; bases: readonly string[] }[];
}

interface Parse5Node {
  nodeName: string;
  value?: string;
  attrs?: { name: string; value: string; prefix?: string }[];
  childNodes?: Parse5Node[];
  content?: Parse5Node;
}

/**
 * One document's base state. A srcdoc document starts from its parent's
 * effective bases (its fallback base URL) and may add its own first
 * `<base href>`, which rebases only its own elements. A base inside a shadow
 * root is not part of any document and rebases nothing. Base is positional:
 * it governs the fetches parsed after it, as the speculative parser requests
 * them.
 */
interface DocContext {
  parent: readonly string[];
  own: string | null;
}

const basesAt = (doc: DocContext): readonly string[] =>
  doc.own === null ? doc.parent : [...doc.parent, doc.own];

/**
 * Elements without their own case below whose `src` loads. `img`, `video`
 * and `iframe` have cases of their own.
 */
const SRC_ELEMENTS = new Set(["embed", "audio", "frame", "portal"]);
/**
 * SVG elements whose href loads. `href` outranks the deprecated
 * `xlink:href`.
 */
const SVG_HREF_ELEMENTS = new Set(["use", "image", "feimage"]);
/** Elements that can host a declarative shadow root. */
const SHADOW_HOSTS = new Set([
  "article",
  "aside",
  "blockquote",
  "body",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "span",
]);
/** Link `rel` tokens whose target the browser fetches as a subresource. */
export const FETCHING_LINK_RELS = new Set([
  "stylesheet",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "apple-touch-startup-image",
  "mask-icon",
  "manifest",
  "preload",
  "prefetch",
  "modulepreload",
  "prerender",
]);
/**
 * The JavaScript MIME type essences (WHATWG mime-sniff). A classic script
 * with any of these types executes and fetches its `src`, and so do
 * `type=""` and `type="module"`.
 */
const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

/** HTML "ASCII whitespace": a non-breaking space stays inside a URL. */
const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";

/**
 * A candidate's descriptors, validated as the browser does: at most one
 * width (a positive integer), one density (a non-negative float, exclusive
 * with width), one height (a positive integer, only beside a width). Any
 * other token, duplicate or zero width is a parse error that drops the
 * candidate. The unit letter is case-sensitive and the number grammar
 * admits no leading plus: Chromium rejects `1X`, `300W` and `+1x`.
 */
function validDescriptors(text: string): boolean {
  const tokens = text.split(/[ \t\n\f\r]+/).filter(Boolean);
  let width = false;
  let density = false;
  let height = false;
  for (const token of tokens) {
    const kind = token[token.length - 1];
    const body = token.slice(0, -1);
    if (kind === "w" && /^\d+$/.test(body)) {
      if (Number(body) <= 0 || width || density) return false;
      width = true;
    } else if (
      kind === "x" &&
      /^-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(body)
    ) {
      if (Number(body) < 0 || density || width) return false;
      density = true;
    } else if (kind === "h" && /^\d+$/.test(body)) {
      if (Number(body) <= 0 || height) return false;
      height = true;
    } else {
      return false;
    }
  }
  return !(height && !width);
}

/**
 * The URLs of a `srcset`/`imagesrcset` value, by the HTML microsyntax. A
 * candidate's URL is a maximal run of non-ASCII-whitespace. Commas inside it
 * (a data: URL, `handbook,2026.html`) belong to the URL, and only trailing
 * commas end a candidate. A descriptor run ends at the next top-level comma,
 * and an invalid run drops its candidate.
 */
export function parseSrcset(value: string): string[] {
  const urls: string[] = [];
  let i = 0;
  const length = value.length;
  while (i < length) {
    while (i < length && (isAsciiWhitespace(value[i]) || value[i] === ",")) {
      i++;
    }
    if (i >= length) break;
    const start = i;
    while (i < length && !isAsciiWhitespace(value[i])) i++;
    let url = value.slice(start, i);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url !== "") urls.push(url);
      continue;
    }
    // Descriptors until the next comma outside parentheses.
    const descriptorStart = i;
    let inParens = false;
    while (i < length) {
      const ch = value[i];
      if (inParens) {
        if (ch === ")") inParens = false;
      } else if (ch === "(") {
        inParens = true;
      } else if (ch === ",") {
        break;
      }
      i++;
    }
    const descriptors = value.slice(descriptorStart, i);
    i++;
    if (url !== "" && validDescriptors(descriptors)) urls.push(url);
  }
  return urls;
}

/**
 * A plain (unprefixed) attribute. Parse5 adjusts foreign content, so
 * `xlink:href` arrives as name `href` with a prefix. Matching by name alone
 * would let the deprecated attribute shadow the modern one.
 */
function attribute(node: Parse5Node, name: string): string | undefined {
  return node.attrs?.find((entry) => entry.name === name && !entry.prefix)
    ?.value;
}

function xlinkAttribute(node: Parse5Node, name: string): string | undefined {
  return node.attrs?.find(
    (entry) => entry.name === name && entry.prefix === "xlink",
  )?.value;
}

function hasAttribute(node: Parse5Node, name: string): boolean {
  return node.attrs?.some((entry) => entry.name === name) ?? false;
}

export function scanDocumentFetches(html: string): DocumentFetches {
  const urls: FetchedUrl[] = [];
  const cssTexts: {
    text: string;
    inline: boolean;
    bases: readonly string[];
  }[] = [];

  const textContent = (node: Parse5Node): string =>
    (node.childNodes ?? [])
      .map((child) => (child.nodeName === "#text" ? (child.value ?? "") : ""))
      .join("");

  const take = (value: string | undefined, doc: DocContext) => {
    if (value) urls.push({ url: value, bases: basesAt(doc) });
  };
  const takeSet = (value: string | undefined, doc: DocContext) => {
    if (!value) return;
    const bases = basesAt(doc);
    for (const url of parseSrcset(value)) urls.push({ url, bases });
  };

  const scanInto = (markup: string, doc: DocContext): void => {
    let document: Parse5Node;
    try {
      document = parse5.parse(markup, {
        scriptingEnabled: true,
      }) as unknown as Parse5Node;
    } catch {
      // An unparseable document contributes no fetched positions.
      return;
    }
    visit(document, null, doc, false);
  };

  const visit = (
    node: Parse5Node,
    parentTag: string | null,
    doc: DocContext,
    inShadow: boolean,
  ) => {
    // Foreign content keeps its case (`feImage`). Fetch rules match the
    // element, not its spelling.
    const tag = node.nodeName.toLowerCase();
    if (tag === "#comment" || tag === "#text") return;

    if (tag === "template") {
      // A declarative shadow root is parsed, attached and loaded only when
      // its mode is valid and its parent can host one that is not already
      // taken. Everything else is inert: a plain template, an invalid mode,
      // an unsupported host, a second root on the same host. Host
      // bookkeeping happens in the parent loop below.
      return;
    }

    if (node.attrs) {
      const style = attribute(node, "style");
      if (style)
        cssTexts.push({ text: style, inline: true, bases: basesAt(doc) });
    }

    switch (tag) {
      case "base": {
        // Only this document's first base rebases anything, and a base
        // inside a shadow root never does.
        const href = attribute(node, "href");
        if (!inShadow && href !== undefined && doc.own === null) {
          doc.own = href;
        }
        break;
      }
      case "img":
        take(attribute(node, "src"), doc);
        takeSet(attribute(node, "srcset"), doc);
        break;
      case "source":
        if (parentTag === "picture") {
          takeSet(attribute(node, "srcset"), doc);
        } else if (parentTag === "video" || parentTag === "audio") {
          take(attribute(node, "src"), doc);
        }
        break;
      case "track":
        // Chromium fetches a text track only when it is the default one. A
        // metadata track without a loading mode makes no request.
        if (
          (parentTag === "video" || parentTag === "audio") &&
          hasAttribute(node, "default")
        ) {
          take(attribute(node, "src"), doc);
        }
        break;
      case "script": {
        // Only an executable script fetches its src. A data block type never
        // loads, and `nomodule` turns off classic scripts only: a module
        // script ignores it.
        const type = (attribute(node, "type") ?? "").trim().toLowerCase();
        const executable =
          type === "" || type === "module" || JAVASCRIPT_MIME_TYPES.has(type);
        const skipped = type !== "module" && hasAttribute(node, "nomodule");
        if (executable && !skipped) {
          take(attribute(node, "src"), doc);
        }
        break;
      }
      case "link": {
        // `disabled` turns off only the stylesheet fetch: a disabled preload
        // still requests. rel decides the rest.
        const disabled = hasAttribute(node, "disabled");
        const tokens = (attribute(node, "rel") ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        const fetches = tokens.some(
          (token) =>
            FETCHING_LINK_RELS.has(token) &&
            !(disabled && token === "stylesheet"),
        );
        if (fetches) {
          take(attribute(node, "href"), doc);
          takeSet(attribute(node, "imagesrcset"), doc);
        }
        break;
      }
      case "input":
        // Keyword matching is case-insensitive but never trimmed: an input
        // whose type is " image " is a text input.
        if ((attribute(node, "type") ?? "").toLowerCase() === "image") {
          take(attribute(node, "src"), doc);
        }
        break;
      case "object":
        take(attribute(node, "data"), doc);
        break;
      case "video":
        take(attribute(node, "src"), doc);
        take(attribute(node, "poster"), doc);
        break;
      case "iframe": {
        // A srcdoc supplies the document, even an empty one, so `src` is
        // never requested beside it, whatever the attribute order.
        if (hasAttribute(node, "srcdoc")) {
          const srcdoc = attribute(node, "srcdoc");
          if (srcdoc) {
            // The embedded document inherits this document's effective bases
            // as its fallback and applies its own `<base href>` on top.
            // Parse5 already entity-decoded the value.
            scanInto(srcdoc, { parent: basesAt(doc), own: null });
          }
        } else {
          take(attribute(node, "src"), doc);
        }
        // Children are fallback content the browser never loads. Parse5
        // parses them as text, so there is nothing to walk.
        return;
      }
      case "style": {
        const type = (attribute(node, "type") ?? "").trim().toLowerCase();
        if (type === "" || type === "text/css") {
          cssTexts.push({
            text: textContent(node),
            inline: false,
            bases: basesAt(doc),
          });
        }
        return;
      }
      default:
        if (SRC_ELEMENTS.has(tag)) take(attribute(node, "src"), doc);
        if (SVG_HREF_ELEMENTS.has(tag)) {
          // Chromium prefers the modern `href` whenever both are present,
          // whatever the attribute order.
          take(attribute(node, "href") ?? xlinkAttribute(node, "href"), doc);
        }
    }

    // Children, with declarative-shadow bookkeeping per host.
    let shadowTaken = false;
    const supportsShadow =
      SHADOW_HOSTS.has(tag) || (tag.includes("-") && !tag.startsWith("#"));
    for (const child of node.childNodes ?? []) {
      if (child.nodeName.toLowerCase() === "template") {
        const mode = (attribute(child, "shadowrootmode") ?? "").toLowerCase();
        const attaches =
          (mode === "open" || mode === "closed") &&
          supportsShadow &&
          !shadowTaken;
        if (attaches) {
          shadowTaken = true;
          for (const inner of child.content?.childNodes ?? []) {
            // A shadow tree is not the document: its elements resolve
            // against the host document's bases, and its own base elements
            // rebase nothing.
            visit(inner, tag, doc, true);
          }
        }
        continue;
      }
      visit(child, tag, doc, inShadow);
    }
  };

  scanInto(html, { parent: [], own: null });
  return { urls, cssTexts };
}
