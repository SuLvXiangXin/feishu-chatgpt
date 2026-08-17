import {
  prepareFeishuMarkdown,
  segmentReply,
} from "../../src/feishu/renderer.js";
import { describe, expect, it } from "vitest";

describe("segmentReply", () => {
  it("keeps short and empty replies as a single part", () => {
    expect(segmentReply("hello", { maxLength: 10 })).toEqual(["hello"]);
    expect(segmentReply("", { maxLength: 10 })).toEqual([""]);
  });

  it("prefers paragraph boundaries and preserves the exact content", () => {
    const content = "first paragraph\n\nsecond paragraph\n\nthird";
    const parts = segmentReply(content, { maxLength: 25 });
    expect(parts).toEqual(["first paragraph\n\n", "second paragraph\n\nthird"]);
    expect(parts.join("")).toBe(content);
    expect(parts.every((part) => part.length <= 25)).toBe(true);
  });

  it("keeps an ordinary fenced code block together when a boundary is available", () => {
    const content = "Intro text here.\n\n```ts\nconst answer = 42;\n```\n";
    const parts = segmentReply(content, { maxLength: 38 });
    expect(parts[0]).toBe("Intro text here.\n\n");
    expect(parts[1]).toContain("```ts\nconst answer = 42;\n```");
    expect(parts.join("")).toBe(content);
  });

  it("does not split a surrogate pair when forced to hard split", () => {
    const parts = segmentReply("abc😀def", { maxLength: 4 });
    expect(parts.join("")).toBe("abc😀def");
    expect(parts).toEqual(["abc", "😀de", "f"]);
    expect(segmentReply("😀x", { maxLength: 1 })).toEqual(["😀", "x"]);
  });

  it("rejects invalid limits", () => {
    expect(() => segmentReply("x", { maxLength: 0 })).toThrow(RangeError);
  });
});

describe("prepareFeishuMarkdown", () => {
  it("uses mobile-friendly section labels and removes inaccessible local links", () => {
    const source = [
      "## 当前状态",
      "",
      "- 查看 [IMPLEMENTATION.md](/Users/me/project/IMPLEMENTATION.md:12)",
      "- 保留 [官方文档](https://example.com/docs)",
    ].join("\n");
    expect(prepareFeishuMarkdown(source)).toBe(
      [
        "**当前状态**",
        "",
        "- 查看 `IMPLEMENTATION.md`",
        "- 保留 [官方文档](https://example.com/docs)",
      ].join("\n"),
    );
  });

  it("normalizes excessive whitespace without changing code fences", () => {
    expect(prepareFeishuMarkdown("# 结论\r\n\r\n\r\n```ts\r\nx()\r\n```")).toBe(
      "**结论**\n\n```ts\nx()\n```",
    );
  });
});
