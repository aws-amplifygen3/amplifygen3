/**
 * Zero-dependency codegen module that reads a JSON Schema (draft-07)
 * and emits TypeScript type declarations.
 *
 * Handles the subset of JSON Schema keywords used by the deployment spec:
 * type, properties, required, enum, const, oneOf, $ref, additionalProperties, items
 */

/** Name mapping from schema definition names to desired TypeScript type names */
const NAME_MAP: Record<string, string> = {
  Middleware: "MiddlewareSection",
  MiddlewareMatcher: "MatcherStatement",
  MiddlewareMatcherCondition: "MatcherCondition",
};

/**
 * Definitions that should be inlined rather than emitted as separate types.
 * These are small enums used in only one place where inlining is cleaner.
 */
const INLINE_DEFINITIONS: Set<string> = new Set(["Protocol"]);

/**
 * Mapping for RouteTarget oneOf inline objects.
 * Maps the `kind` const value to the desired TypeScript interface name.
 */
const ROUTE_TARGET_KIND_MAP: Record<string, string> = {
  static: "StaticRouteTarget",
  compute: "ComputeRouteTarget",
  redirect: "RedirectRouteTarget",
  rewrite: "RewriteRouteTarget",
  imageOptimization: "ImageOptimizationRouteTarget",
  headers: "HeadersRouteTarget",
};

interface CodegenOptions {
  schema: object;
  rootTypeName: string;
}

interface JsonSchema {
  $schema?: string;
  title?: string;
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  oneOf?: JsonSchema[];
  $ref?: string;
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  definitions?: Record<string, JsonSchema>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  minItems?: number;
  minProperties?: number;
}

/**
 * Resolve a schema definition name to its TypeScript type name.
 */
function resolveTypeName(schemaName: string): string {
  return NAME_MAP[schemaName] ?? schemaName;
}

/**
 * Resolve a $ref string like "#/definitions/Foo" to the TypeScript type name.
 */
function resolveRef(ref: string): string {
  const prefix = "#/definitions/";
  if (!ref.startsWith(prefix)) {
    throw new Error(`Unsupported $ref format: ${ref}`);
  }
  const defName = ref.slice(prefix.length);
  return resolveTypeName(defName);
}

/**
 * Convert a JSON Schema node to a TypeScript type expression (inline).
 * If `isRequiredField` is true and the node is an array with minItems >= 1,
 * a non-empty tuple type is generated.
 */
function schemaToTypeExpr(
  node: JsonSchema,
  definitions: Record<string, JsonSchema>,
  isRequiredField: boolean = false,
): string {
  if (node.$ref) {
    const prefix = "#/definitions/";
    if (node.$ref.startsWith(prefix)) {
      const defName = node.$ref.slice(prefix.length);
      // If this is an inlined definition, expand it directly
      if (INLINE_DEFINITIONS.has(defName) && definitions[defName]) {
        return schemaToTypeExpr(
          definitions[defName],
          definitions,
          isRequiredField,
        );
      }
    }
    return resolveRef(node.$ref);
  }

  if (node.const !== undefined) {
    if (typeof node.const === "string") {
      return `"${node.const}"`;
    }
    return String(node.const);
  }

  if (node.enum) {
    return node.enum
      .map((v) => (typeof v === "string" ? `"${v}"` : String(v)))
      .join(" | ");
  }

  if (node.oneOf) {
    return node.oneOf
      .map((variant) => {
        if (variant.$ref) {
          return resolveRef(variant.$ref);
        }
        return inlineObjectType(variant, definitions);
      })
      .join(" | ");
  }

  if (node.type === "array" && node.items) {
    const itemType = schemaToTypeExpr(node.items, definitions);
    // Required array fields with minItems >= 1 → non-empty tuple type [T, ...T[]]
    if (isRequiredField && node.minItems && node.minItems >= 1) {
      return `[${itemType}, ...${itemType}[]]`;
    }
    // Wrap union types in parens for array
    if (itemType.includes("|")) {
      return `(${itemType})[]`;
    }
    return `${itemType}[]`;
  }

  if (node.type === "object") {
    if (
      node.additionalProperties &&
      typeof node.additionalProperties === "object"
    ) {
      const valueType = schemaToTypeExpr(
        node.additionalProperties,
        definitions,
      );
      return `Record<string, ${valueType}>`;
    }
    if (node.properties) {
      return inlineObjectType(node, definitions);
    }
    return "Record<string, unknown>";
  }

  if (
    node.additionalProperties &&
    typeof node.additionalProperties === "object" &&
    !node.type
  ) {
    const valueType = schemaToTypeExpr(node.additionalProperties, definitions);
    return `Record<string, ${valueType}>`;
  }

  if (node.type === "string") return "string";
  if (node.type === "integer" || node.type === "number") return "number";
  if (node.type === "boolean") return "boolean";

  return "unknown";
}

/**
 * Generate an inline object type expression like `{ key: Type; key2?: Type2 }`.
 */
function inlineObjectType(
  node: JsonSchema,
  definitions: Record<string, JsonSchema>,
): string {
  if (!node.properties) return "Record<string, unknown>";

  const requiredSet = new Set(node.required ?? []);
  const fields = Object.entries(node.properties).map(([key, propSchema]) => {
    const optional = requiredSet.has(key) ? "" : "?";
    const typeExpr = schemaToTypeExpr(propSchema, definitions);
    return `${key}${optional}: ${typeExpr}`;
  });

  return `{ ${fields.join("; ")} }`;
}

/**
 * Generate interface fields as lines of code.
 */
function generateInterfaceFields(
  properties: Record<string, JsonSchema>,
  required: string[],
  definitions: Record<string, JsonSchema>,
): string[] {
  const requiredSet = new Set(required);
  const lines: string[] = [];

  for (const [key, propSchema] of Object.entries(properties)) {
    const isRequired = requiredSet.has(key);
    const optional = isRequired ? "" : "?";
    const typeExpr = schemaToTypeExpr(propSchema, definitions, isRequired);
    lines.push(`  ${key}${optional}: ${typeExpr};`);
  }

  return lines;
}

/**
 * Check if a oneOf definition has inline objects with `kind` discriminators
 * (i.e., the RouteTarget pattern).
 */
function isKindDiscriminatedOneOf(node: JsonSchema): boolean {
  if (!node.oneOf) return false;
  return node.oneOf.some(
    (variant) => !variant.$ref && variant.properties?.kind?.const !== undefined,
  );
}

/**
 * Generate separate named interfaces for a kind-discriminated oneOf.
 * Returns the interfaces and the union type declaration.
 */
function generateKindDiscriminatedTypes(
  defName: string,
  node: JsonSchema,
  definitions: Record<string, JsonSchema>,
): string[] {
  const lines: string[] = [];
  const variantNames: string[] = [];

  for (const variant of node.oneOf!) {
    if (variant.$ref) {
      variantNames.push(resolveRef(variant.$ref));
      continue;
    }

    const kindValue = variant.properties?.kind?.const as string | undefined;
    if (!kindValue) continue;

    const interfaceName = ROUTE_TARGET_KIND_MAP[kindValue];
    if (!interfaceName) continue;

    variantNames.push(interfaceName);

    const requiredSet = new Set(variant.required ?? []);
    lines.push(`export interface ${interfaceName} {`);

    for (const [key, propSchema] of Object.entries(variant.properties!)) {
      const optional = requiredSet.has(key) ? "" : "?";
      const typeExpr = schemaToTypeExpr(
        propSchema as JsonSchema,
        definitions,
        requiredSet.has(key),
      );
      lines.push(`  ${key}${optional}: ${typeExpr};`);
    }

    lines.push("}");
    lines.push("");
  }

  // Emit the union type
  const tsName = resolveTypeName(defName);
  lines.push(`export type ${tsName} =`);
  lines.push(`  | ${variantNames.join("\n  | ")};`);
  lines.push("");

  return lines;
}

/**
 * Generate TypeScript declarations for a single schema definition.
 */
function generateDefinition(
  defName: string,
  node: JsonSchema,
  definitions: Record<string, JsonSchema>,
): string[] {
  const tsName = resolveTypeName(defName);
  const lines: string[] = [];

  // Handle kind-discriminated oneOf (RouteTarget pattern)
  if (isKindDiscriminatedOneOf(node)) {
    return generateKindDiscriminatedTypes(defName, node, definitions);
  }

  // Handle oneOf with $ref variants (union type)
  if (node.oneOf && !node.properties) {
    const variants = node.oneOf.map((variant) => {
      if (variant.$ref) {
        return resolveRef(variant.$ref);
      }
      return inlineObjectType(variant, definitions);
    });
    lines.push(`export type ${tsName} =`);
    lines.push(`  | ${variants.join("\n  | ")};`);
    lines.push("");
    return lines;
  }

  // Handle enum (string literal union)
  if (node.enum) {
    const values = node.enum.map((v) =>
      typeof v === "string" ? `"${v}"` : String(v),
    );
    lines.push(`export type ${tsName} = ${values.join(" | ")};`);
    lines.push("");
    return lines;
  }

  // Handle const
  if (node.const !== undefined) {
    const value =
      typeof node.const === "string" ? `"${node.const}"` : String(node.const);
    lines.push(`export type ${tsName} = ${value};`);
    lines.push("");
    return lines;
  }

  // Handle object with properties (interface)
  if (node.type === "object" && node.properties) {
    lines.push(`export interface ${tsName} {`);
    lines.push(
      ...generateInterfaceFields(
        node.properties,
        node.required ?? [],
        definitions,
      ),
    );
    lines.push("}");
    lines.push("");
    return lines;
  }

  // Handle object with only additionalProperties (Record type)
  if (
    node.type === "object" &&
    node.additionalProperties &&
    typeof node.additionalProperties === "object"
  ) {
    const valueType = schemaToTypeExpr(node.additionalProperties, definitions);
    lines.push(`export type ${tsName} = Record<string, ${valueType}>;`);
    lines.push("");
    return lines;
  }

  // Handle simple type alias
  if (node.type === "string") {
    lines.push(`export type ${tsName} = string;`);
    lines.push("");
    return lines;
  }

  if (node.type === "integer" || node.type === "number") {
    lines.push(`export type ${tsName} = number;`);
    lines.push("");
    return lines;
  }

  if (node.type === "boolean") {
    lines.push(`export type ${tsName} = boolean;`);
    lines.push("");
    return lines;
  }

  // Fallback: unknown
  lines.push(`export type ${tsName} = unknown;`);
  lines.push("");
  return lines;
}

/**
 * Generate the root interface from the schema's top-level properties.
 */
function generateRootInterface(
  schema: JsonSchema,
  rootTypeName: string,
  definitions: Record<string, JsonSchema>,
): string[] {
  const lines: string[] = [];

  if (schema.properties) {
    lines.push(`export interface ${rootTypeName} {`);
    lines.push(
      ...generateInterfaceFields(
        schema.properties,
        schema.required ?? [],
        definitions,
      ),
    );
    lines.push("}");
    lines.push("");
  }

  return lines;
}

/**
 * Determine the order in which definitions should be emitted.
 * Puts enum/const types first, then interfaces, then unions.
 * This ensures types are defined before they are referenced.
 */
function getDefinitionOrder(definitions: Record<string, JsonSchema>): string[] {
  const enums: string[] = [];
  const interfaces: string[] = [];
  const unions: string[] = [];

  for (const [name, def] of Object.entries(definitions)) {
    if (def.enum || def.const !== undefined) {
      enums.push(name);
    } else if (def.oneOf) {
      unions.push(name);
    } else {
      interfaces.push(name);
    }
  }

  return [...enums, ...interfaces, ...unions];
}

/**
 * Main codegen entry point.
 * Generates TypeScript type declarations from a JSON Schema.
 */
export function generateTypeScript(options: CodegenOptions): string {
  const schema = options.schema as JsonSchema;
  const definitions = schema.definitions ?? {};
  const rootTypeName = options.rootTypeName;

  const output: string[] = [];

  // Header comment
  output.push(
    "// Auto-generated from deployment-specification.json — do not edit manually",
  );
  output.push("");

  // Generate root interface first (if it has properties and isn't in definitions)
  if (schema.properties && !definitions[rootTypeName]) {
    output.push(...generateRootInterface(schema, rootTypeName, definitions));
  }

  // Generate definitions in a stable order
  const orderedDefs = getDefinitionOrder(definitions);

  for (const defName of orderedDefs) {
    const def = definitions[defName];

    // Skip the root type if it's also in definitions (we already generated it)
    if (defName === rootTypeName && schema.properties) {
      continue;
    }

    // Skip definitions that are inlined into their usage sites
    if (INLINE_DEFINITIONS.has(defName)) {
      continue;
    }

    output.push(...generateDefinition(defName, def, definitions));
  }

  // Ensure trailing newline
  const result = output.join("\n");
  return result.endsWith("\n") ? result : result + "\n";
}
