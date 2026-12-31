import { describe, expect, it } from "vitest";
import { CODE_ALPHABET, formatCode, isValidCode, normalizeCode } from "../../shared/protocol";

describe("session codes", () => {
  it("normalizes typed codes", () => {
    expect(normalizeCode(" abc-def ")).toBe("ABCDEF");
    expect(normalizeCode("ab c_d.ef")).toBe("ABCDEF");
  });

  it("accepts only six characters from the alphabet", () => {
    expect(isValidCode("ABCDEF")).toBe(true);
    expect(isValidCode("ABCDE")).toBe(false);
    expect(isValidCode("ABCDEFG")).toBe(false);
    // Ambiguous characters are excluded from the alphabet.
    for (const char of "01IOL") expect(CODE_ALPHABET.includes(char)).toBe(false);
    expect(isValidCode("ABCDE0")).toBe(false);
  });

  it("formats as two groups", () => {
    expect(formatCode("ABCDEF")).toBe("ABC-DEF");
  });
});
