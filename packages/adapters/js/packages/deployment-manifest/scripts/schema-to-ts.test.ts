import { describe, it, expect } from "vitest";
import { generateTypeScript } from "./schema-to-ts";
import * as ts from "typescript";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Helper: verify that generated TypeScript output compiles without errors
 * using TypeScript's in-memory transpileModule API.
 */
function assertCompiles(source: string): void {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      strict: true,
      noEmit: false,
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  const diagnostics = result.diagnostics ?? [];
  if (diagnostics.length > 0) {
    const messages = diagnostics.map((d) =>
      ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    );
    throw new Error(`TypeScript compilation failed:\n${messages.join("\n")}`);
  }
}

describe("schema-to-ts codegen", () => {
  describe("object with properties", () => {
    it("generates an interface with required and optional fields", () => {
      const schema = {
        title: "TestRoot",
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "integer" },
          active: { type: "boolean" },
        },
        required: ["name", "age"],
        definitions: {},
      };

      const output = generateTypeScript({ schema, rootTypeName: "TestRoot" });

      expect(output).toContain("export interface TestRoot {");
      expect(output).toContain("name: string;");
      expect(output).toContain("age: number;");
      expect(output).toContain("active?: boolean;");
    });
  });

  describe("enum definition", () => {
    it("generates a string literal union type", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {},
        definitions: {
          Status: {
            type: "string",
            enum: ["active", "inactive", "pending"],
          },
        },
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain(
        'export type Status = "active" | "inactive" | "pending";',
      );
    });
  });

  describe("oneOf with $ref", () => {
    it("generates a union type from references", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {},
        definitions: {
          Animal: {
            oneOf: [
              { $ref: "#/definitions/Cat" },
              { $ref: "#/definitions/Dog" },
            ],
          },
          Cat: {
            type: "object",
            properties: { meow: { type: "boolean" } },
            required: ["meow"],
          },
          Dog: {
            type: "object",
            properties: { bark: { type: "boolean" } },
            required: ["bark"],
          },
        },
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("export type Animal =");
      expect(output).toContain("Cat");
      expect(output).toContain("Dog");
      expect(output).toContain("export interface Cat {");
      expect(output).toContain("export interface Dog {");
    });
  });

  describe("$ref resolution", () => {
    it("resolves $ref to the definition type name", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          config: { $ref: "#/definitions/Config" },
        },
        required: ["config"],
        definitions: {
          Config: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
            },
            required: ["enabled"],
          },
        },
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("config: Config;");
      expect(output).toContain("export interface Config {");
    });
  });

  describe("array items", () => {
    it("generates T[] for array types", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          items: { type: "array", items: { $ref: "#/definitions/Item" } },
        },
        required: ["tags", "items"],
        definitions: {
          Item: {
            type: "object",
            properties: { id: { type: "integer" } },
            required: ["id"],
          },
        },
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("tags: string[];");
      expect(output).toContain("items: Item[];");
    });
  });

  describe("additionalProperties", () => {
    it("generates Record<string, T> for object with additionalProperties", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          metadata: {
            type: "object",
            additionalProperties: { type: "string" },
          },
        },
        required: ["metadata"],
        definitions: {},
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("metadata: Record<string, string>;");
    });

    it("generates Record<string, T> with $ref value type", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          compute: {
            type: "object",
            additionalProperties: { $ref: "#/definitions/Compute" },
          },
        },
        required: ["compute"],
        definitions: {
          Compute: {
            type: "object",
            properties: { runtime: { type: "string" } },
            required: ["runtime"],
          },
        },
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("compute: Record<string, Compute>;");
    });
  });

  describe("const value", () => {
    it("generates string literal type for const", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          kind: { const: "static" },
        },
        required: ["kind"],
        definitions: {},
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain('"static"');
    });
  });

  describe("required vs optional field handling", () => {
    it("marks required fields without ? and optional fields with ?", () => {
      const schema = {
        title: "Root",
        type: "object",
        properties: {
          id: { type: "integer" },
          name: { type: "string" },
          description: { type: "string" },
          active: { type: "boolean" },
        },
        required: ["id", "name"],
        definitions: {},
      };

      const output = generateTypeScript({ schema, rootTypeName: "Root" });

      expect(output).toContain("id: number;");
      expect(output).toContain("name: string;");
      expect(output).toContain("description?: string;");
      expect(output).toContain("active?: boolean;");
      // Ensure required fields don't have ?
      expect(output).not.toContain("id?:");
      expect(output).not.toContain("name?:");
    });
  });

  describe("full round-trip with actual deployment spec schema", () => {
    it("generates compilable TypeScript from the deployment spec schema", () => {
      const schemaPath = path.resolve(
        __dirname,
        "../src/schema/deployment-specification.json",
      );
      const schemaContent = fs.readFileSync(schemaPath, "utf-8");
      const schema = JSON.parse(schemaContent);

      const output = generateTypeScript({
        schema,
        rootTypeName: "HostingManifest",
      });

      // Verify it compiles
      assertCompiles(output);
    });

    it("contains the auto-generated header comment", () => {
      const schemaPath = path.resolve(
        __dirname,
        "../src/schema/deployment-specification.json",
      );
      const schemaContent = fs.readFileSync(schemaPath, "utf-8");
      const schema = JSON.parse(schemaContent);

      const output = generateTypeScript({
        schema,
        rootTypeName: "HostingManifest",
      });

      expect(output).toContain(
        "// Auto-generated from deployment-specification.json — do not edit manually",
      );
    });
  });

  describe("all current type names present in generated output", () => {
    const expectedTypeNames = [
      "HostingManifest",
      "RouteConfiguration",
      "RouteLifecycle",
      "RouteTarget",
      "StaticRouteTarget",
      "ComputeRouteTarget",
      "RedirectRouteTarget",
      "RewriteRouteTarget",
      "ImageOptimizationRouteTarget",
      "HeadersRouteTarget",
      "Compute",
      "ComputeRuntime",
      "ManagedCompute",
      "CustomerProvidedCompute",
      "ImageSettings",
      "RemotePattern",
      "LogicStatement",
      "RouteCondition",
      "RouteConditionType",
      "Operation",
      "MiddlewareSection",
      "MiddlewareConfig",
      "MatcherStatement",
      "MatcherCondition",
    ];

    it("contains all exported type names from index.ts", () => {
      const schemaPath = path.resolve(
        __dirname,
        "../src/schema/deployment-specification.json",
      );
      const schemaContent = fs.readFileSync(schemaPath, "utf-8");
      const schema = JSON.parse(schemaContent);

      const output = generateTypeScript({
        schema,
        rootTypeName: "HostingManifest",
      });

      for (const typeName of expectedTypeNames) {
        expect(
          output,
          `Expected type "${typeName}" to be present in generated output`,
        ).toMatch(new RegExp(`export (interface|type) ${typeName}\\b`));
      }
    });
  });

  describe("snapshot test for generated types.ts", () => {
    it("matches the snapshot of generated output", () => {
      const schemaPath = path.resolve(
        __dirname,
        "../src/schema/deployment-specification.json",
      );
      const schemaContent = fs.readFileSync(schemaPath, "utf-8");
      const schema = JSON.parse(schemaContent);

      const output = generateTypeScript({
        schema,
        rootTypeName: "HostingManifest",
      });

      expect(output).toMatchSnapshot();
    });
  });
});
