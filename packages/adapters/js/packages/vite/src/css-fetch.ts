/**
 * What a stylesheet makes the browser fetch, read from a CSS parse
 * (css-tree): the parser owns escapes (`u\72 l(`, `\(`), strings, comments
 * and custom-property values. This module owns only the fetch semantics:
 * `url()` tokens, strings directly inside `url()`/`image-set()` and a quoted
 * `@import` fetch. A string in a `content` or custom-property value is
 * rendered text.
 */
import * as csstree from "css-tree";

const URL_FUNCTIONS = new Set(["url", "image-set", "-webkit-image-set", "src"]);

/**
 * How many characters the escape at `at` (the backslash) spans: a hex escape
 * consumes its digits and one terminating whitespace (CRLF counts as one),
 * and a backslash-newline continuation consumes the newline.
 */
function escapeLength(text: string, at: number): number {
  const hex = /^[0-9a-fA-F]{1,6}/.exec(text.slice(at + 1, at + 7));
  if (hex) {
    let end = at + 1 + hex[0].length;
    if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
    else if (/[ \t\n\r\f]/.test(text[end] ?? "")) end += 1;
    return end - at;
  }
  if (text[at + 1] === "\r" && text[at + 2] === "\n") return 3;
  return 2;
}

/**
 * CSS escape sequences decoded to their characters. css-tree keeps the
 * escapes in identifiers too: `u\72 l` is `url`.
 */
function decodeEscapes(value: string): string {
  if (!value.includes("\\")) return value;
  return value.replace(
    /\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|\\(\r\n|[\s\S])/g,
    (_, hex: string, char: string) =>
      hex !== undefined
        ? String.fromCodePoint(parseInt(hex, 16))
        : char === "\n" || char === "\r" || char === "\r\n" || char === "\f"
          ? ""
          : char,
  );
}

/**
 * A hand-written scanner for the CSS that css-tree boxes into Raw nodes (an
 * escape-spelled `u\72 l(` with an unquoted argument, a custom property it
 * cannot value-parse). It reads url-function tokens with CSS identifier
 * escapes and quoted or unquoted arguments, and skips comments and bare
 * strings.
 */
function scanRawCss(text: string): string[] {
  const values: string[] = [];
  const length = text.length;
  const readString = (from: number, quote: string): number => {
    let at = from;
    while (at < length && text[at] !== quote && !/[\n\r\f]/.test(text[at])) {
      if (text[at] === "\\") {
        at += escapeLength(text, at);
        continue;
      }
      at++;
    }
    return at < length ? at + 1 : length;
  };
  const readIdentifier = (from: number): { name: string; end: number } => {
    let at = from;
    let name = "";
    while (at < length) {
      const ch = text[at];
      if (/[A-Za-z0-9_-]/.test(ch)) {
        name += ch;
        at++;
        continue;
      }
      if (ch === "\\" && at + 1 < length) {
        const hex = /^[0-9a-fA-F]{1,6}/.exec(text.slice(at + 1, at + 7));
        if (hex) {
          name += String.fromCodePoint(parseInt(hex[0], 16));
          at += 1 + hex[0].length;
          if (text[at] === "\r" && text[at + 1] === "\n") at += 2;
          else if (/[ \t\n\r\f]/.test(text[at] ?? "")) at++;
        } else {
          name += text[at + 1];
          at += 2;
        }
        continue;
      }
      break;
    }
    return { name: name.toLowerCase(), end: at };
  };
  let i = 0;
  while (i < length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readString(i + 1, ch);
      continue;
    }
    if (/[A-Za-z\\]/.test(ch) && !(i > 0 && /[\w-]/.test(text[i - 1]))) {
      const { name, end } = readIdentifier(i);
      if (URL_FUNCTIONS.has(name) && text[end] === "(") {
        let at = end + 1;
        while (at < length && /[ \t\n\r\f]/.test(text[at])) at++;
        const quote = text[at];
        if (quote === '"' || quote === "'") {
          const stringEnd = readString(at + 1, quote);
          values.push(
            decodeEscapes(text.slice(at + 1, Math.max(at + 1, stringEnd - 1))),
          );
          i = stringEnd;
        } else {
          const token = readUnquotedUrl(text, at);
          values.push(token.value);
          i = token.close + 1;
        }
        continue;
      }
      i = Math.max(end, i + 1);
      continue;
    }
    i++;
  }
  return values;
}

/**
 * The unquoted `url(` token starting at `from`. Escapes keep their spans (an
 * escaped trailing space is part of the URL the browser resolves), and the
 * token ends at the first unescaped whitespace or the closing parenthesis.
 * Returns the decoded token and the index of the closing parenthesis.
 */
function readUnquotedUrl(
  text: string,
  from: number,
): { value: string; close: number } {
  const length = text.length;
  let at = from;
  let tokenEnd = from;
  while (at < length && text[at] !== ")") {
    if (text[at] === "\\") {
      at += escapeLength(text, at);
      tokenEnd = at;
      continue;
    }
    if (/[ \t\n\r\f]/.test(text[at])) break;
    at++;
    tokenEnd = at;
  }
  let close = at;
  while (close < length && text[close] !== ")") {
    if (text[close] === "\\") close++;
    close++;
  }
  return {
    value: decodeEscapes(text.slice(from, Math.min(tokenEnd, length))),
    close,
  };
}

/**
 * The target of an `@import`, read from its prelude's source text: the first
 * prelude token as CSS reads it, a quoted string or a `url(...)` argument,
 * escapes included. Reading the source also covers a prelude the parser
 * boxed into a Raw node (an escape-spelled `s\75 pports(...)` defeats its
 * grammar). The conditions after the target never fetch.
 */
function rawImportTarget(text: string): string | null {
  const length = text.length;
  let i = 0;
  while (i < length) {
    const ch = text[i];
    if (/[ \t\n\r\f]/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? length : end + 2;
      continue;
    }
    break;
  }
  if (i >= length) return null;
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    let at = i + 1;
    while (at < length && text[at] !== quote && !/[\n\r\f]/.test(text[at])) {
      if (text[at] === "\\") {
        at += escapeLength(text, at);
        continue;
      }
      at++;
    }
    return decodeEscapes(text.slice(i + 1, Math.min(at, length)));
  }
  // An identifier, escapes included: only `url(` can carry the target.
  let name = "";
  let at = i;
  while (at < length) {
    const ch = text[at];
    if (/[A-Za-z0-9_-]/.test(ch)) {
      name += ch;
      at++;
      continue;
    }
    if (ch === "\\" && at + 1 < length) {
      const hex = /^[0-9a-fA-F]{1,6}/.exec(text.slice(at + 1, at + 7));
      if (hex) {
        name += String.fromCodePoint(parseInt(hex[0], 16));
        at += 1 + hex[0].length;
        if (text[at] === "\r" && text[at + 1] === "\n") at += 2;
        else if (/[ \t\n\r\f]/.test(text[at] ?? "")) at++;
      } else {
        name += text[at + 1];
        at += 2;
      }
      continue;
    }
    break;
  }
  if (name.toLowerCase() !== "url" || text[at] !== "(") return null;
  at++;
  while (at < length && /[ \t\n\r\f]/.test(text[at])) at++;
  const argQuote = text[at];
  if (argQuote === '"' || argQuote === "'") {
    let end = at + 1;
    while (
      end < length &&
      text[end] !== argQuote &&
      !/[\n\r\f]/.test(text[end])
    ) {
      if (text[end] === "\\") {
        end += escapeLength(text, end);
        continue;
      }
      end++;
    }
    return decodeEscapes(text.slice(at + 1, Math.min(end, length)));
  }
  return readUnquotedUrl(text, at).value;
}

export function cssFetchedUrls(text: string, inline: boolean): string[] {
  const values: string[] = [];
  let sheet: csstree.CssNode;
  try {
    sheet = csstree.parse(text, {
      context: inline ? "declarationList" : "stylesheet",
      parseValue: true,
      parseCustomProperty: true,
      positions: true,
      onParseError: () => {},
    });
  } catch {
    return scanRawCss(text);
  }
  csstree.walk(sheet, {
    enter(node: csstree.CssNode) {
      // A fetch happens only where the engine loads the value. An at-rule
      // prelude is a test or a name: `@supports (background: url(x))`
      // probes support and `@namespace url(x)` binds a prefix, and neither
      // requests the URL. `@import` fetches only its target, the first
      // prelude token. `rawImportTarget` reads it from the prelude's source,
      // escapes included, whether the parser modeled the prelude or boxed it
      // Raw. Its layer, media and supports() conditions never fetch.
      if (node.type === "Atrule") {
        if (decodeEscapes(node.name).toLowerCase() === "import") {
          const prelude = (
            node as {
              prelude?: {
                loc?: {
                  start?: { offset?: number };
                  end?: { offset?: number };
                };
              } | null;
            }
          ).prelude;
          const start = prelude?.loc?.start?.offset;
          const end = prelude?.loc?.end?.offset;
          if (typeof start === "number" && typeof end === "number") {
            const target = rawImportTarget(text.slice(start, end));
            if (target !== null) values.push(target);
          }
        }
        return;
      }
      const containerAtrule = (
        this as unknown as { atrule?: { name?: string } | null }
      ).atrule;
      const atruleName =
        containerAtrule?.name === undefined
          ? null
          : decodeEscapes(containerAtrule.name).toLowerCase();
      const inertPrelude =
        (this as unknown as { atrulePrelude?: unknown }).atrulePrelude != null;
      if (node.type === "Url") {
        if (!inertPrelude) values.push(node.value);
        return;
      }
      if (node.type === "Raw") {
        if (inertPrelude) return;
        const inDeclaration =
          (this as unknown as { declaration?: unknown }).declaration != null;
        if (!inDeclaration && atruleName !== null) {
          // An unparsed at-rule prelude: `@import`'s was already read at its
          // Atrule node, and any other at-rule's is a test or a name.
          return;
        }
        values.push(...scanRawCss(node.value));
        return;
      }
      if (node.type !== "String" || inertPrelude) return;
      const containerFunction = (
        this as unknown as { function?: { name?: string } | null }
      ).function;
      const functionName =
        containerFunction?.name === undefined
          ? null
          : decodeEscapes(containerFunction.name).toLowerCase();
      if (functionName !== null && URL_FUNCTIONS.has(functionName)) {
        values.push(node.value);
      }
    },
  });
  return values;
}
