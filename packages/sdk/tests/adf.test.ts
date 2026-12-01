import { describe, expect, it } from "bun:test";
import { type AdfNode, isAdfDocument, markdownToAdf, plainTextToAdf } from "../src/adf.js";

describe("markdownToAdf", () => {
  it("converts paragraphs, keeping a single newline as a hard break", () => {
    const doc = markdownToAdf("First line\nSecond line\n\nNext paragraph");

    expect(doc.version).toBe(1);
    expect(doc.content).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "First line" },
          { type: "hardBreak" },
          { type: "text", text: "Second line" },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "Next paragraph" }] },
    ]);
  });

  it("marks inline code, links, emphasis, and strike", () => {
    const doc = markdownToAdf("A **bold** and *soft* and `code` and ~~gone~~ and [docs](https://example.dev).");

    expect(doc.content[0]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "A " },
        { type: "text", text: "bold", marks: [{ type: "strong" }] },
        { type: "text", text: " and " },
        { type: "text", text: "soft", marks: [{ type: "em" }] },
        { type: "text", text: " and " },
        { type: "text", text: "code", marks: [{ type: "code" }] },
        { type: "text", text: " and " },
        { type: "text", text: "gone", marks: [{ type: "strike" }] },
        { type: "text", text: " and " },
        { type: "text", text: "docs", marks: [{ type: "link", attrs: { href: "https://example.dev" } }] },
        { type: "text", text: "." },
      ],
    });
  });

  it("converts headings, rules, and fenced code with its language", () => {
    const doc = markdownToAdf("## Steps\n\n---\n\n```ts\nconst a = 1;\nconst b = 2;\n```");

    expect(doc.content[0]).toEqual({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Steps" }] });
    expect(doc.content[1]).toEqual({ type: "rule" });
    expect(doc.content[2]).toEqual({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text: "const a = 1;\nconst b = 2;" }],
    });
  });

  it("nests a sublist inside its parent list item", () => {
    const doc = markdownToAdf("- one\n- two\n  - nested\n");

    expect(doc.content[0]).toMatchObject({ type: "bulletList" });
    const items = (doc.content[0] as { content: unknown[] }).content;
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({
      type: "listItem",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "two" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "nested" }] }] }] },
      ],
    });
  });

  it("keeps an ordered list's starting number when it is not one", () => {
    const doc = markdownToAdf("3. third\n4. fourth");

    expect(doc.content[0]).toMatchObject({ type: "orderedList", attrs: { order: 3 } });
  });

  it("converts a blockquote into quoted blocks", () => {
    const doc = markdownToAdf("> quoted\n> still quoted");

    expect(doc.content[0]).toEqual({
      type: "blockquote",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "quoted" },
            { type: "hardBreak" },
            { type: "text", text: "still quoted" },
          ],
        },
      ],
    });
  });

  it("gives a marker-only list item a paragraph, since ADF requires a block inside one", () => {
    const doc = markdownToAdf("- \n- two");

    expect((doc.content[0] as { content: unknown[] }).content[0]).toEqual({
      type: "listItem",
      content: [{ type: "paragraph", content: [] }],
    });
  });

  it("ends a list at a blank line followed by an unindented paragraph", () => {
    const types = (markdown: string) => markdownToAdf(markdown).content.map((node) => node.type);

    expect(types("- one\n- two\n\nAfter the list")).toEqual(["bulletList", "paragraph"]);
    expect(types("1. one\n2. two\n\nAfter the list")).toEqual(["orderedList", "paragraph"]);
    expect(types("- one\n\n**Label:**\n\nMore text\n\n## Heading")).toEqual(["bulletList", "paragraph", "paragraph", "heading"]);
    expect(markdownToAdf("- one\n\nAfter").content[0]).toEqual({
      type: "bulletList",
      content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }],
    });
  });

  it("ends a nested list at a blank line followed by a paragraph at the parent item's indent", () => {
    const doc = markdownToAdf("- parent\n  - child\n\n  Parent continues\n\nOutside");
    const item = (doc.content[0] as { content: Array<{ content: AdfNode[] }> }).content[0];

    expect(doc.content.map((node) => node.type)).toEqual(["bulletList", "paragraph"]);
    expect(item?.content.map((node) => node.type)).toEqual(["paragraph", "bulletList", "paragraph"]);
  });

  it("still continues a list across blank lines between items and into indented item content", () => {
    const types = (markdown: string) => markdownToAdf(markdown).content.map((node) => node.type);

    expect(types("- one\n\n- two")).toEqual(["bulletList"]);
    expect((markdownToAdf("- one\n\n- two").content[0] as { content: unknown[] }).content).toHaveLength(2);
    expect(types("- one\n\n  more of one")).toEqual(["bulletList"]);
    expect(types("- one\n\n# Heading")).toEqual(["bulletList", "heading"]);
    expect(types("- one\n\n1. first")).toEqual(["bulletList", "orderedList"]);
  });

  it("keeps a heading and paragraph after a list at the top level", () => {
    const doc = markdownToAdf("Intro paragraph\n\n- one\n- two\n\n## Next section\n\nClosing paragraph");

    expect(doc.content.map((node) => node.type)).toEqual(["paragraph", "bulletList", "heading", "paragraph"]);
  });

  it("keeps a table directly under a list at the top level, since ADF allows no table in a list item", () => {
    const types = (markdown: string) => markdownToAdf(markdown).content.map((node) => node.type);

    expect(types("- one\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter")).toEqual(["bulletList", "table", "paragraph"]);
    expect(types("1. one\n| A | B |\n| --- | --- |\n| 1 | 2 |")).toEqual(["orderedList", "table"]);
  });

  it("ends a list at a blank line when the next line is indented less than the item's text", () => {
    const types = (markdown: string) => markdownToAdf(markdown).content.map((node) => node.type);

    expect(types("- one\n\n After the list")).toEqual(["bulletList", "paragraph"]);
    expect(types("- one\n\n After the list")).toEqual(["bulletList", "paragraph"]);
    expect(types("- one\n\n ## Heading\n\nAfter")).toEqual(["bulletList", "heading", "paragraph"]);
  });

  it("still keeps a tab-indented paragraph inside its list item", () => {
    expect(markdownToAdf("- one\n\n\tmore of one").content.map((node) => node.type)).toEqual(["bulletList"]);
    expect(markdownToAdf("1. one\n\n   more of one").content.map((node) => node.type)).toEqual(["orderedList"]);
  });

  it("gives an empty blockquote a paragraph for the same reason", () => {
    expect(markdownToAdf(">").content[0]).toEqual({ type: "blockquote", content: [{ type: "paragraph", content: [] }] });
  });

  it("leaves intra-word underscores and spaced asterisks as literal text", () => {
    expect(markdownToAdf("fix the user_id_field validation").content[0]).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "fix the user_id_field validation" }],
    });
    expect(markdownToAdf("2 * 3 * 4").content[0]).toEqual({ type: "paragraph", content: [{ type: "text", text: "2 * 3 * 4" }] });
  });

  it("keeps balanced parentheses inside a link href", () => {
    const doc = markdownToAdf("[x](https://en.wikipedia.org/wiki/Foo_(bar)) tail");

    expect((doc.content[0] as { content: Array<{ marks?: Array<{ attrs?: { href?: string } }> }> }).content[0]?.marks?.[0]?.attrs?.href).toBe(
      "https://en.wikipedia.org/wiki/Foo_(bar)"
    );
  });

  it("takes the language from a fence that carries a longer info string", () => {
    expect(markdownToAdf("```python title=x\nprint(1)\n```").content[0]).toEqual({
      type: "codeBlock",
      attrs: { language: "python" },
      content: [{ type: "text", text: "print(1)" }],
    });
  });

  it("yields a valid empty document for empty input, since ADF rejects an empty text node", () => {
    expect(markdownToAdf("")).toEqual({ type: "doc", version: 1, content: [{ type: "paragraph", content: [] }] });
  });
});

describe("plainTextToAdf", () => {
  const p = (...lines: string[]): AdfNode => ({
    type: "paragraph",
    content: lines.flatMap((text, index) => [...(index > 0 ? [{ type: "hardBreak" }] : []), { type: "text", text }]),
  });

  it("makes a paragraph of each block separated by a blank line, keeping a === fence line literal", () => {
    expect(plainTextToAdf("line one\n\n===\n\nline two")).toEqual({ type: "doc", version: 1, content: [p("line one"), p("==="), p("line two")] });
  });

  it("makes a hard break of each single newline inside a block", () => {
    expect(plainTextToAdf("Hi Dana,\nThe fix is live.\n===\n\nThanks").content).toEqual([p("Hi Dana,", "The fix is live.", "==="), p("Thanks")]);
  });

  it("leaves markdown characters literal", () => {
    const lines = ["# heading", "* star", "- dash", "> quote", "1. one", "---", "===", "**bold** _em_ `code` ~~gone~~ [a](https://b.dev)", "\\* | a | b |", "- [ ] task"];

    expect(plainTextToAdf(lines.join("\n")).content).toEqual([p(...lines)]);
    expect(plainTextToAdf("```\ncode\n```").content).toEqual([p("```", "code", "```")]);
    expect(plainTextToAdf(lines.join("\n\n")).content).toEqual(lines.map((line) => p(line)));
  });

  it("keeps spacing inside a line", () => {
    expect(plainTextToAdf("  indented  text \n\ttabbed").content).toEqual([p("  indented  text ", "\ttabbed")]);
  });

  it("separates blocks on runs of blank lines, whitespace-only lines, and CRLF, and ignores outer blank lines", () => {
    expect(plainTextToAdf("\n\none\n\n\n\ntwo\n \t\nthree\n").content).toEqual([p("one"), p("two"), p("three")]);
    expect(plainTextToAdf("one\r\nmore\r\n\r\ntwo\r\n").content).toEqual([p("one", "more"), p("two")]);
  });

  it("yields a valid empty document for empty input, since ADF rejects an empty text node", () => {
    expect(plainTextToAdf(" \n\n")).toEqual({ type: "doc", version: 1, content: [{ type: "paragraph", content: [] }] });
  });
});

describe("isAdfDocument", () => {
  it("recognises a document a caller already built", () => {
    expect(isAdfDocument({ type: "doc", version: 1, content: [] })).toBe(true);
    expect(isAdfDocument("# not adf")).toBe(false);
  });
  it("treats a backslash before punctuation as an escape", () => {
    expect(markdownToAdf("\\*not em\\* and \\# and C:\\Temp").content[0]).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "*not em* and # and C:\\Temp" }],
    });
  });

  it("converts a task list, with a generated local id on the list and each item", () => {
    const [list] = markdownToAdf("- [ ] todo\n- [x] done").content;
    expect(list).toEqual({
      type: "taskList",
      attrs: { localId: expect.any(String) },
      content: [
        { type: "taskItem", attrs: { localId: expect.any(String), state: "TODO" }, content: [{ type: "text", text: "todo" }] },
        { type: "taskItem", attrs: { localId: expect.any(String), state: "DONE" }, content: [{ type: "text", text: "done" }] },
      ],
    });
  });

  it("keeps a list a bullet list when only some items are tasks", () => {
    expect(markdownToAdf("- [ ] todo\n- plain").content[0]?.type).toBe("bulletList");
  });

  it("converts a GitHub-style table with a header row and inline cells", () => {
    const [table] = markdownToAdf("| A | B |\n|---|:-:|\n| **x** | y \\| z |\n| only |").content;
    const cell = (type: string, content: AdfNode[]) => ({ type, attrs: {}, content: [{ type: "paragraph", content }] });
    expect(table).toEqual({
      type: "table",
      content: [
        { type: "tableRow", content: [cell("tableHeader", [{ type: "text", text: "A" }]), cell("tableHeader", [{ type: "text", text: "B" }])] },
        { type: "tableRow", content: [cell("tableCell", [{ type: "text", text: "x", marks: [{ type: "strong" }] }]), cell("tableCell", [{ type: "text", text: "y | z" }])] },
        { type: "tableRow", content: [cell("tableCell", [{ type: "text", text: "only" }]), cell("tableCell", [])] },
      ],
    });
  });

  it("does not close a fenced block on a shorter inner fence", () => {
    const [code] = markdownToAdf("````\n```\ninner\n```\n````").content;
    expect(code).toEqual({ type: "codeBlock", content: [{ type: "text", text: "```\ninner\n```" }] });
  });
});
