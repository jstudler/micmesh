import { isValidElement, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import guide from "../../docs/user-guide.md?raw";
import { inline, parseGuide, slug } from "../../src/help/markdown";
import { matchShortcut, type Shortcut } from "../../src/help/shortcuts";

describe("user guide", () => {
  it("splits the bundled guide into sections with lists and paragraphs", () => {
    const parsed = parseGuide(guide);
    expect(parsed.title).toBe("Micmesh user guide");
    const ids = parsed.sections.map((section) => section.id);
    for (const id of ["intro", "terms", "record", "align", "mix", "keyboard-shortcuts", "troubleshooting"]) expect(ids).toContain(id);
    const shortcuts = parsed.sections.find((section) => section.id === "keyboard-shortcuts")!;
    expect(shortcuts.blocks.some((block) => block.kind === "ul" && block.items.some((item) => item.startsWith("`?`")))).toBe(true);
  });

  it("joins wrapped list items and numbers ordered lists", () => {
    const { sections } = parseGuide("# T\n\n## A b!\n\n1. one\n   more\n2. two\n\n- x\n\ntext\nmore text");
    expect(sections).toHaveLength(1);
    expect(sections[0].id).toBe("a-b");
    expect(sections[0].blocks).toEqual([
      { kind: "ol", items: ["one more", "two"] },
      { kind: "ul", items: ["x"] },
      { kind: "p", text: "text more text" },
    ]);
    expect(slug("Privacy and security")).toBe("privacy-and-security");
  });

  it("renders only https and in-page links", () => {
    const nodes = inline("[ok](https://github.com/x) [bad](javascript:alert(1)) **b** `k`");
    const elements = nodes.filter(isValidElement) as ReactElement<{ href?: string; target?: string; rel?: string }>[];
    const links = elements.filter((element) => element.type === "a");
    expect(links).toHaveLength(1);
    expect(links[0].props).toMatchObject({ href: "https://github.com/x", target: "_blank", rel: "noopener noreferrer" });
    expect(nodes).toContain("bad");
    expect(elements.map((element) => element.type)).toEqual(["a", "strong", "kbd"]);
  });
});

describe("shortcuts", () => {
  const shortcuts: Shortcut[] = [{ keys: ["r"], label: "R", description: "", run: () => undefined }];
  const event = (key: string, extra: Partial<KeyboardEvent> = {}) =>
    ({ key, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: null, ...extra }) as KeyboardEvent;

  it("matches keys case-insensitively", () => {
    expect(matchShortcut(event("R"), shortcuts)).toBe(shortcuts[0]);
    expect(matchShortcut(event("x"), shortcuts)).toBeUndefined();
  });

  it("ignores modifier combinations and held keys", () => {
    expect(matchShortcut(event("r", { metaKey: true }), shortcuts)).toBeUndefined();
    expect(matchShortcut(event("r", { ctrlKey: true }), shortcuts)).toBeUndefined();
    expect(matchShortcut(event("r", { repeat: true }), shortcuts)).toBeUndefined();
  });
});
