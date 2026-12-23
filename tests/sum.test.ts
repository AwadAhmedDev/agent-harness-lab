import { describe, expect, it } from "vitest";
import { sum } from "../src/sum.js";

describe("sum", () => {
  it("additionne deux nombres positifs", () => {
    expect(sum(5, 3)).toBe(8);
  });

  it("additionne un nombre positif et un nombre négatif", () => {
    expect(sum(5, -3)).toBe(2);
  });

  it("retourne zéro lorsque les deux nombres sont nuls", () => {
    expect(sum(0, 0)).toBe(0);
  });
});
