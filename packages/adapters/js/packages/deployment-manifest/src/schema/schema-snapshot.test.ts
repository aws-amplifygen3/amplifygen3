import { describe, it, expect } from "vitest";
import schema from "./deployment-specification.json";

describe("deployment-specification schema snapshot", () => {
  it("should match the committed schema snapshot", () => {
    expect(schema).toMatchSnapshot();
  });
});
