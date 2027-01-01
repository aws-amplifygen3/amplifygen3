/**
 * Which `ROLLUP_FILE_URL` references in a module's final code the engine
 * keeps, judged by reachability from what it reports rendering. Lexical
 * scoping comes from a scope analyzer (eslint-scope): a parameter, catch
 * binding, destructured default or inner-block local named like a top-level
 * binding resolves to its own variable, never the outer one. This module
 * owns only the liveness policy: which variables the rendered exports reach,
 * which initializers provably execute, which branches a production build
 * eliminates, and how finely the engine tree-shakes (object properties and
 * destructured halves, but never across a rest element). It is used only
 * when the engine never called `resolveFileUrl` during the render. When it
 * did, the references it resolved are the ones it kept, and they outrank
 * any analysis.
 */
import * as eslintScope from "eslint-scope";

interface EstreeNode {
  type: string;
  start: number;
  end: number;
  range?: [number, number];
  value?: unknown;
  name?: string;
  computed?: boolean;
  [key: string]: unknown;
}

interface Range {
  start: number;
  end: number;
}

function isNode(value: unknown): value is EstreeNode {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as EstreeNode).type === "string"
  );
}

function children(node: EstreeNode): EstreeNode[] {
  const out: EstreeNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "range" || key === "loc") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out;
}

/** eslint-scope resolves positions through `range`, but the ESTree parsers
 *  Vite ships emit `start`/`end`, so the ranges are attached up front. */
function attachRanges(node: EstreeNode): void {
  node.range = [node.start, node.end];
  for (const child of children(node)) attachRanges(child);
}

function literalTruth(
  node: EstreeNode | null | undefined,
  isProduction: boolean,
): boolean | null {
  if (!node) return null;
  if (node.type === "Literal") return Boolean(node.value);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = literalTruth(node.argument as EstreeNode, isProduction);
    return inner === null ? null : !inner;
  }
  // `import.meta.env.DEV|PROD` can reach final module code unreplaced on
  // engines that substitute at render time. The build knows its mode.
  if (node.type === "MemberExpression" && node.computed !== true) {
    const property = node.property as EstreeNode;
    const object = node.object as EstreeNode;
    if (
      property.type === "Identifier" &&
      (property.name === "DEV" || property.name === "PROD") &&
      object.type === "MemberExpression" &&
      object.computed !== true &&
      (object.property as EstreeNode).type === "Identifier" &&
      (object.property as EstreeNode).name === "env" &&
      (object.object as EstreeNode).type === "MetaProperty"
    ) {
      return property.name === "DEV" ? !isProduction : isProduction;
    }
  }
  return null;
}

/** `null`/`undefined`-ness of a literal, for `??` pruning. */
function literalNullish(node: EstreeNode | null | undefined): boolean | null {
  if (!node) return null;
  if (node.type === "Literal") return node.value === null;
  if (node.type === "Identifier" && node.name === "undefined") return true;
  if (node.type === "TemplateLiteral") return false;
  return null;
}

/** Ranges a production build provably eliminates: branches off constant
 *  tests, short-circuits, nullish fallbacks and non-matching literal switch
 *  clauses. */
function collectDeadRanges(
  node: EstreeNode,
  into: Range[],
  isProduction: boolean,
): void {
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    const truth = literalTruth(node.test as EstreeNode, isProduction);
    if (truth === true && node.alternate) {
      const alternate = node.alternate as EstreeNode;
      into.push({ start: alternate.start, end: alternate.end });
    }
    if (truth === false) {
      const consequent = node.consequent as EstreeNode;
      into.push({ start: consequent.start, end: consequent.end });
    }
  }
  if (node.type === "LogicalExpression") {
    const right = node.right as EstreeNode;
    if (node.operator === "??") {
      const nullish = literalNullish(node.left as EstreeNode);
      if (nullish === false) into.push({ start: right.start, end: right.end });
    } else {
      const truth = literalTruth(node.left as EstreeNode, isProduction);
      if (
        (node.operator === "&&" && truth === false) ||
        (node.operator === "||" && truth === true)
      ) {
        into.push({ start: right.start, end: right.end });
      }
    }
  }
  if (node.type === "SwitchStatement") {
    const discriminant = node.discriminant as EstreeNode;
    if (discriminant.type === "Literal") {
      for (const clause of (node.cases as EstreeNode[]) ?? []) {
        const test = clause.test as EstreeNode | null;
        if (
          test &&
          test.type === "Literal" &&
          test.value !== discriminant.value
        ) {
          into.push({ start: clause.start, end: clause.end });
        }
      }
    }
  }
  for (const child of children(node)) {
    collectDeadRanges(child, into, isProduction);
  }
}

const PURE_ANNOTATION = /[@#]__PURE__\s*\*\/\s*$/;
const PURE_CONSTRUCTORS = new Set(["URL"]);

/** Property names an object literal defines with a getter or setter. */
function accessorProperties(init: EstreeNode | null | undefined): Set<string> {
  const names = new Set<string>();
  if (init?.type !== "ObjectExpression") return names;
  for (const property of (init.properties as EstreeNode[]) ?? []) {
    if (property.type !== "Property") continue;
    if (property.kind !== "get" && property.kind !== "set") continue;
    const key = propertyKeyName(property);
    if (key !== null) names.add(key);
  }
  return names;
}

function propertyKeyName(property: EstreeNode): string | null {
  const key = property.key as EstreeNode | undefined;
  if (!key) return null;
  if (property.computed === true) {
    return key.type === "Literal" && typeof key.value === "string"
      ? key.value
      : null;
  }
  if (key.type === "Identifier") return key.name as string;
  if (key.type === "Literal" && typeof key.value === "string") {
    return key.value;
  }
  return null;
}

/**
 * Whether an expression provably executes when its statement runs: a call or
 * mutation the engine cannot drop (not `/* @__PURE__ *\/`-annotated, not a
 * `new URL` of the real global constructor), or a property read that
 * triggers a module-level getter. An annotated call's whole subtree is
 * droppable.
 */
function hasImpureExpression(
  node: unknown,
  code: string,
  dead: readonly Range[],
  getterOwners: ReadonlyMap<string, Set<string>>,
  honorPure: boolean,
  localStarts: ReadonlySet<number>,
): boolean {
  if (Array.isArray(node)) {
    return node.some((item) =>
      hasImpureExpression(
        item,
        code,
        dead,
        getterOwners,
        honorPure,
        localStarts,
      ),
    );
  }
  if (!isNode(node)) return false;
  if (
    dead.some((range) => range.start <= node.start && node.end <= range.end)
  ) {
    return false;
  }
  if (
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return false;
  }
  if (
    node.type === "CallExpression" ||
    node.type === "NewExpression" ||
    node.type === "TaggedTemplateExpression" ||
    node.type === "AwaitExpression" ||
    node.type === "AssignmentExpression" ||
    node.type === "UpdateExpression"
  ) {
    const callee = node.callee as EstreeNode | undefined;
    const pureConstructor =
      node.type === "NewExpression" &&
      callee?.type === "Identifier" &&
      PURE_CONSTRUCTORS.has(callee.name as string) &&
      // Only the real global constructor is known droppable: a local class
      // of the same name may register anything in its constructor.
      !localStarts.has(callee.start);
    const annotated =
      honorPure &&
      PURE_ANNOTATION.test(
        code.slice(Math.max(0, node.start - 48), node.start),
      );
    // An annotated call is droppable with its arguments, on engines that
    // honor the annotation.
    if (annotated) return false;
    if (!pureConstructor) return true;
  }
  if (node.type === "MemberExpression") {
    const object = node.object as EstreeNode;
    const key = propertyKeyName({
      type: "Property",
      key: node.property,
      computed: node.computed,
      start: 0,
      end: 0,
    } as EstreeNode);
    if (
      object.type === "Identifier" &&
      key !== null &&
      getterOwners.get(object.name as string)?.has(key)
    ) {
      return true;
    }
  }
  for (const child of children(node)) {
    if (
      hasImpureExpression(
        child,
        code,
        dead,
        getterOwners,
        honorPure,
        localStarts,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The expressions a class runs at definition time: its heritage clause,
 * computed member keys, static blocks and static field initializers. A side
 * effect in any of them keeps the declaration in the output even when the
 * class binding itself is never read.
 */
function classStaticExecution(node: EstreeNode): EstreeNode[] {
  const pieces: EstreeNode[] = [];
  const superClass = node.superClass as EstreeNode | null | undefined;
  if (superClass) pieces.push(superClass);
  const classBody = node.body as EstreeNode | undefined;
  for (const member of (classBody?.body as EstreeNode[]) ?? []) {
    if (member.type === "StaticBlock") {
      pieces.push(member);
      continue;
    }
    if (member.computed === true && isNode(member.key)) {
      pieces.push(member.key as EstreeNode);
    }
    if (
      member.type === "PropertyDefinition" &&
      member.static === true &&
      isNode(member.value)
    ) {
      pieces.push(member.value as EstreeNode);
    }
  }
  return pieces;
}

interface Part {
  range: Range;
  /** The module-scope variable names this part declares. */
  names: string[];
  /** The export names this part is visible under. */
  exported: string[];
  /** Whether the part's initializer provably executes. */
  executes: boolean;
  /** Identifier-bound object literal, for property-level tree-shaking. */
  objectInit: EstreeNode | null;
  live: boolean;
}

/** Mirrors a destructuring pattern leaf onto its initializer part. */
function initPartFor(
  pattern: EstreeNode,
  init: EstreeNode | null | undefined,
  leaf: EstreeNode,
): EstreeNode | null {
  if (!init) return null;
  if (pattern === leaf) return init;
  if (pattern.type === "AssignmentPattern") {
    return initPartFor(pattern.left as EstreeNode, init, leaf);
  }
  if (pattern.type === "ObjectPattern" && init.type === "ObjectExpression") {
    for (const property of (pattern.properties as EstreeNode[]) ?? []) {
      if (property.type !== "Property") continue;
      const key = propertyKeyName(property);
      if (key === null) continue;
      const match = ((init.properties as EstreeNode[]) ?? []).find(
        (candidate) =>
          candidate.type === "Property" && propertyKeyName(candidate) === key,
      );
      if (!match) continue;
      const found = initPartFor(
        property.value as EstreeNode,
        match.value as EstreeNode,
        leaf,
      );
      if (found) return found;
    }
    return null;
  }
  if (pattern.type === "ArrayPattern" && init.type === "ArrayExpression") {
    const elements = (init.elements as (EstreeNode | null)[]) ?? [];
    const patternElements = (pattern.elements as (EstreeNode | null)[]) ?? [];
    for (let index = 0; index < patternElements.length; index++) {
      const patternElement = patternElements[index];
      const initElement = elements[index];
      if (!patternElement || !initElement) continue;
      const found = initPartFor(patternElement, initElement, leaf);
      if (found) return found;
    }
    return null;
  }
  return null;
}

function containsRest(pattern: EstreeNode): boolean {
  if (pattern.type === "RestElement") return true;
  return children(pattern).some(containsRest);
}

/**
 * How finely the judging engine tree-shakes, per engine release. Rollup
 * splits destructured halves but keeps them across a rest element, honors
 * pure annotations and shakes statically-keyed property reads. Early
 * Rolldown (before 1.2) splits even rest-extracted halves and ignores pure
 * annotations. The 1.2 line keeps whole object literals and ignores
 * annotations. Rolldown 1.5 and later behave like Rollup.
 */
export interface EngineShaking {
  splitRest: boolean;
  honorPure: boolean;
  shakeProperties: boolean;
}

export const ROLLUP_SHAKING: EngineShaking = {
  splitRest: false,
  honorPure: true,
  shakeProperties: true,
};

export function engineShakingFor(
  rolldownVersion: string | undefined,
): EngineShaking {
  if (!rolldownVersion) return ROLLUP_SHAKING;
  const match = /^(\d+)\.(\d+)/.exec(rolldownVersion);
  const major = match ? Number(match[1]) : 0;
  const minor = match ? Number(match[2]) : 0;
  if (major === 1 && minor < 2) {
    return { splitRest: true, honorPure: false, shakeProperties: true };
  }
  if (major === 1 && minor < 3) {
    return { splitRest: false, honorPure: false, shakeProperties: false };
  }
  return ROLLUP_SHAKING;
}

export function liveFileUrlReferences(
  code: string,
  renderedExports: readonly string[] | null,
  moduleRendered: boolean,
  parse: ((code: string) => unknown) | null,
  isProduction = true,
  engine: EngineShaking = ROLLUP_SHAKING,
): Set<string> | "all" {
  if (renderedExports === null || parse === null) return "all";
  let program: EstreeNode;
  let moduleScope: eslintScope.Scope;
  // Identifier positions that resolve to a local binding in any scope. An
  // identifier outside the set is a true global.
  const localStarts = new Set<number>();
  try {
    program = parse(code) as EstreeNode;
    attachRanges(program);
    const manager = eslintScope.analyze(
      program as unknown as Parameters<typeof eslintScope.analyze>[0],
      { ecmaVersion: 2022, sourceType: "module" },
    );
    const found =
      manager.scopes.find((scope) => scope.type === "module") ??
      manager.globalScope;
    if (!found) return "all";
    moduleScope = found;
    for (const scope of manager.scopes) {
      for (const reference of scope.references) {
        if (reference.resolved) {
          localStarts.add(
            (reference.identifier as unknown as EstreeNode).start,
          );
        }
      }
    }
  } catch {
    return "all";
  }
  const body = (program.body as EstreeNode[] | undefined) ?? [];
  const dead: Range[] = [];
  collectDeadRanges(program, dead, isProduction);
  const inDead = (at: number): boolean =>
    dead.some((range) => range.start <= at && at < range.end);

  // Export surface: declaration-wrapped names and specifier aliases. The
  // specifier identifiers are declarations of visibility, not uses.
  const aliasExports = new Map<string, string[]>();
  const exportSpecifierRanges: Range[] = [];
  const declaredExported = new Set<string>();
  const sideEffectStatements: Range[] = [];
  let defaultExport: EstreeNode | null = null;
  for (const node of body) {
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "VariableDeclaration":
      case "FunctionDeclaration":
      case "ClassDeclaration":
        break;
      case "ExportNamedDeclaration": {
        const declaration = node.declaration as EstreeNode | null;
        if (declaration) {
          // The variables come from the scope analyzer below. Here, record
          // only which names the declaration exports.
          markDeclared(declaration, declaredExported);
        }
        if (!node.source) {
          for (const specifier of (node.specifiers as EstreeNode[]) ?? []) {
            exportSpecifierRanges.push({
              start: specifier.start,
              end: specifier.end,
            });
            const local = specifier.local as EstreeNode | undefined;
            const exported = specifier.exported as EstreeNode | undefined;
            if (local?.type !== "Identifier") continue;
            const exportedName =
              exported?.type === "Identifier"
                ? (exported.name as string)
                : typeof exported?.value === "string"
                  ? exported.value
                  : (local.name as string);
            const names = aliasExports.get(local.name as string) ?? [];
            names.push(exportedName);
            aliasExports.set(local.name as string, names);
          }
        }
        break;
      }
      case "ExportDefaultDeclaration":
        defaultExport = node;
        break;
      default:
        sideEffectStatements.push({ start: node.start, end: node.end });
    }
  }

  // Getter-owning object literals, for impure property reads.
  const getterOwners = new Map<string, Set<string>>();
  for (const variable of moduleScope.variables) {
    const def = variable.defs[0];
    if (!def || def.node.type !== "VariableDeclarator") continue;
    const init = (def.node as unknown as EstreeNode).init as
      EstreeNode | null | undefined;
    const accessors = accessorProperties(init);
    if (accessors.size > 0) getterOwners.set(variable.name, accessors);
  }
  // A plain alias (`const alias = info`) reads through the same accessors.
  // Ownership propagates until stable, so a getter reached through any alias
  // chain still counts as execution.
  let aliased = true;
  while (aliased) {
    aliased = false;
    for (const variable of moduleScope.variables) {
      const def = variable.defs[0];
      if (!def || def.node.type !== "VariableDeclarator") continue;
      const init = (def.node as unknown as EstreeNode).init as
        EstreeNode | null | undefined;
      if (init?.type !== "Identifier") continue;
      const source = getterOwners.get(init.name as string);
      if (!source) continue;
      const mine = getterOwners.get(variable.name);
      if (!mine) {
        getterOwners.set(variable.name, new Set(source));
        aliased = true;
        continue;
      }
      for (const key of source) {
        if (!mine.has(key)) {
          mine.add(key);
          aliased = true;
        }
      }
    }
  }

  // One part per module-scope variable, at the finest granularity the engine
  // tree-shakes: a destructured half owns exactly its initializer element,
  // except across a rest element, which forces the engine to keep the whole
  // initializer.
  const parts: Part[] = [];
  const partsByVariable = new Map<string, Part>();
  // Variables that share one undivided declarator (a rest element, or a
  // pairing the initializer shape cannot mirror) share one part: the engine
  // keeps or drops that initializer as a whole, so its halves live and die
  // together.
  const wholeDeclaratorParts = new Map<EstreeNode, Part>();
  for (const variable of moduleScope.variables) {
    const def = variable.defs[0];
    if (!def) continue;
    const node = def.node as unknown as EstreeNode;
    let range: Range = { start: node.start, end: node.end };
    let objectInit: EstreeNode | null = null;
    let executes = false;
    let shared: EstreeNode | null = null;
    if (node.type === "VariableDeclarator") {
      const id = node.id as EstreeNode;
      const init = node.init as EstreeNode | null | undefined;
      if (id.type === "Identifier") {
        if (init?.type === "ObjectExpression") objectInit = init;
        executes = hasImpureExpression(
          init ?? null,
          code,
          dead,
          getterOwners,
          engine.honorPure,
          localStarts,
        );
      } else if (engine.splitRest || !containsRest(id)) {
        const leaf = def.name as unknown as EstreeNode;
        const part = initPartFor(id, init ?? null, leaf);
        if (part) {
          range = { start: part.start, end: part.end };
          executes = hasImpureExpression(
            part,
            code,
            dead,
            getterOwners,
            engine.honorPure,
            localStarts,
          );
        } else {
          shared = node;
          executes = hasImpureExpression(
            init ?? null,
            code,
            dead,
            getterOwners,
            engine.honorPure,
            localStarts,
          );
        }
      } else {
        shared = node;
        executes = hasImpureExpression(
          init ?? null,
          code,
          dead,
          getterOwners,
          engine.honorPure,
          localStarts,
        );
      }
    } else if (node.type === "ClassDeclaration") {
      executes = classStaticExecution(node).some((piece) =>
        hasImpureExpression(
          piece,
          code,
          dead,
          getterOwners,
          engine.honorPure,
          localStarts,
        ),
      );
    }
    const exported = [
      ...(declaredExported.has(variable.name) ? [variable.name] : []),
      ...(aliasExports.get(variable.name) ?? []),
    ];
    if (shared !== null) {
      const existing = wholeDeclaratorParts.get(shared);
      if (existing) {
        existing.names.push(variable.name);
        existing.exported.push(...exported);
        existing.executes = existing.executes || executes;
        partsByVariable.set(variable.name, existing);
        continue;
      }
    }
    const part: Part = {
      range,
      names: [variable.name],
      exported,
      executes,
      objectInit,
      live: false,
    };
    if (shared !== null) wholeDeclaratorParts.set(shared, part);
    parts.push(part);
    partsByVariable.set(variable.name, part);
  }
  if (defaultExport) {
    parts.push({
      range: { start: defaultExport.start, end: defaultExport.end },
      names: [],
      exported: ["default"],
      executes: false,
      objectInit: null,
      live: false,
    });
  }

  const containerAt = (at: number): Part | "side-effect" | null => {
    let found: Part | null = null;
    for (const part of parts) {
      if (part.range.start > at || at >= part.range.end) continue;
      if (
        !found ||
        part.range.end - part.range.start < found.range.end - found.range.start
      ) {
        found = part;
      }
    }
    if (found) return found;
    if (sideEffectStatements.some((s) => s.start <= at && at < s.end)) {
      return "side-effect";
    }
    return null;
  };

  // Reference edges, lexically resolved: container part (or an always-run
  // side-effect statement) -> referenced module variable.
  const edges = new Map<Part, Set<Part>>();
  const rootedVariables = new Set<Part>();
  for (const variable of moduleScope.variables) {
    const target = partsByVariable.get(variable.name);
    if (!target) continue;
    for (const reference of variable.references) {
      // A destructuring or assignment write is not a use: the pattern's own
      // identifier must never feed liveness back through the part that
      // happens to contain it.
      if (!reference.isRead()) continue;
      const at = (reference.identifier as unknown as EstreeNode).start;
      if (inDead(at)) continue;
      if (
        exportSpecifierRanges.some(
          (range) => range.start <= at && at < range.end,
        )
      ) {
        continue;
      }
      if (target.range.start <= at && at < target.range.end) continue;
      const container = containerAt(at);
      if (container === "side-effect") {
        if (moduleRendered) rootedVariables.add(target);
      } else if (container && container !== target) {
        const set = edges.get(container) ?? new Set<Part>();
        set.add(target);
        edges.set(container, set);
      }
    }
  }

  const rendered = new Set(renderedExports);
  for (const part of parts) {
    if (part.exported.some((name) => rendered.has(name))) part.live = true;
    if (part.executes && moduleRendered) part.live = true;
  }
  for (const part of rootedVariables) part.live = true;
  let grew = true;
  while (grew) {
    grew = false;
    for (const part of parts) {
      if (!part.live) continue;
      for (const target of edges.get(part) ?? []) {
        if (!target.live) {
          target.live = true;
          grew = true;
        }
      }
    }
  }

  // Property-level tree-shaking: a live object literal used only through
  // statically-keyed member reads keeps exactly the accessed properties.
  // Member usage is read off the scope analyzer's references.
  const memberAccess = new Map<number, string | "other">();
  const indexMembers = (node: EstreeNode): void => {
    if (node.type === "MemberExpression") {
      const object = node.object as EstreeNode;
      if (object.type === "Identifier") {
        const key = propertyKeyName({
          type: "Property",
          key: node.property,
          computed: node.computed,
          start: 0,
          end: 0,
        } as EstreeNode);
        memberAccess.set(object.start, key ?? "other");
      }
    }
    for (const child of children(node)) indexMembers(child);
  };
  indexMembers(program);
  for (const variable of moduleScope.variables) {
    if (!engine.shakeProperties) break;
    const part = partsByVariable.get(variable.name);
    if (!part?.live || !part.objectInit) continue;
    if (part.exported.some((name) => rendered.has(name))) continue;
    const accessed = new Set<string>();
    let whole = false;
    for (const reference of variable.references) {
      if (!reference.isRead()) continue;
      const at = (reference.identifier as unknown as EstreeNode).start;
      if (inDead(at)) continue;
      if (
        exportSpecifierRanges.some(
          (range) => range.start <= at && at < range.end,
        )
      ) {
        continue;
      }
      if (part.range.start <= at && at < part.range.end) continue;
      const usage = memberAccess.get(at);
      if (usage === undefined || usage === "other") {
        whole = true;
        break;
      }
      accessed.add(usage);
    }
    if (whole) continue;
    for (const property of (part.objectInit.properties as EstreeNode[]) ?? []) {
      if (property.type !== "Property") continue;
      const key = propertyKeyName(property);
      if (key !== null && !accessed.has(key)) {
        dead.push({ start: property.start, end: property.end });
      }
    }
  }

  const result = new Set<string>();
  for (const match of code.matchAll(
    /import\.meta\.ROLLUP_FILE_URL_([\w$]+)/g,
  )) {
    const at = match.index ?? 0;
    if (inDead(at)) continue;
    const container = containerAt(at);
    const kept =
      container === "side-effect"
        ? moduleRendered
        : container !== null && container.live;
    if (kept) result.add(match[1]);
  }
  return result;
}

function markDeclared(declaration: EstreeNode, into: Set<string>): void {
  if (declaration.type === "VariableDeclaration") {
    for (const declarator of (declaration.declarations as EstreeNode[]) ?? []) {
      collectPatternNames(declarator.id as EstreeNode, into);
    }
    return;
  }
  const id = declaration.id as EstreeNode | null | undefined;
  if (id?.type === "Identifier") into.add(id.name as string);
}

function collectPatternNames(pattern: EstreeNode, into: Set<string>): void {
  if (pattern.type === "Identifier") {
    into.add(pattern.name as string);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of (pattern.properties as EstreeNode[]) ?? []) {
      collectPatternNames(
        (property.type === "RestElement"
          ? property.argument
          : property.value) as EstreeNode,
        into,
      );
    }
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of (pattern.elements as (EstreeNode | null)[]) ?? []) {
      if (element) collectPatternNames(element, into);
    }
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternNames(pattern.left as EstreeNode, into);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternNames(pattern.argument as EstreeNode, into);
  }
}
