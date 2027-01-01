import type { ReactNode } from "react";

// A small Markdown subset for the bundled user guide (docs/user-guide.md):
// headings, paragraphs, lists, **bold**, *italic*, `code` and links.
// Builds React elements, never HTML strings.

export type Block = { kind: "p"; text: string } | { kind: "ul" | "ol"; items: string[] };
export type GuideSection = { id: string; title: string; blocks: Block[] };

export function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// Splits the guide at `## ` headings. Text before the first one is the intro.
export function parseGuide(markdown: string): { title: string; sections: GuideSection[] } {
  let title = "";
  const sections: GuideSection[] = [{ id: "intro", title: "Introduction", blocks: [] }];
  let list: Extract<Block, { kind: "ul" | "ol" }> | undefined;
  let paragraph: string[] = [];
  const current = () => sections[sections.length - 1];
  const flush = () => {
    if (paragraph.length) current().blocks.push({ kind: "p", text: paragraph.join(" ") });
    paragraph = [];
    list = undefined;
  };
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const item = line.match(/^(?:([-*])|\d+\.)\s+(.*)$/);
    if (line.startsWith("# ")) {
      flush();
      title = line.slice(2).trim();
    } else if (line.startsWith("## ")) {
      flush();
      const heading = line.slice(3).trim();
      sections.push({ id: slug(heading), title: heading, blocks: [] });
    } else if (item) {
      if (paragraph.length) flush();
      const kind = item[1] ? "ul" : "ol";
      if (!list || list.kind !== kind) {
        list = { kind, items: [] };
        current().blocks.push(list);
      }
      list.items.push(item[2]);
    } else if (/^\s+\S/.test(line) && list) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
    } else if (!line.trim()) {
      flush();
    } else {
      list = undefined;
      paragraph.push(line.trim());
    }
  }
  flush();
  return { title, sections: sections.filter((section) => section.blocks.length || section.id !== "intro") };
}

// Only https links (opened in a new tab) and in-page anchors are rendered as links.
const SAFE_LINK = /^(https:\/\/|#)/;

export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const [, code, bold, italic, label, href] = match;
    if (code !== undefined) out.push(<kbd key={key++}>{code}</kbd>);
    else if (bold !== undefined) out.push(<strong key={key++}>{inline(bold)}</strong>);
    else if (italic !== undefined) out.push(<em key={key++}>{inline(italic)}</em>);
    else if (SAFE_LINK.test(href))
      out.push(
        <a key={key++} href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
          {label}
        </a>,
      );
    else out.push(label);
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, index) => {
        if (block.kind === "p") return <p key={index}>{inline(block.text)}</p>;
        const List = block.kind;
        return (
          <List key={index}>
            {block.items.map((item, i) => (
              <li key={i}>{inline(item)}</li>
            ))}
          </List>
        );
      })}
    </>
  );
}
