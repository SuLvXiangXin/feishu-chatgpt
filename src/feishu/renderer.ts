export interface SegmentReplyOptions {
  maxLength?: number;
}

export function prepareFeishuMarkdown(content: string): string {
  return content
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(
      /\[([^\]\n]+)\]\((<?)([^)\n]+)(>?)\)/gu,
      (match, label: string, _open: string, rawTarget: string) => {
        const target = rawTarget.trim();
        if (
          target.startsWith("/") ||
          target.startsWith("./") ||
          target.startsWith("../") ||
          target.startsWith("file://")
        ) {
          return `\`${label.replaceAll("`", "")}\``;
        }
        return match;
      },
    )
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gmu, "**$1**")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Splits a reply without changing its contents. Paragraphs and lines are
 * preferred boundaries, which keeps ordinary fenced code blocks together.
 */
export function segmentReply(
  content: string,
  options: SegmentReplyOptions = {},
): string[] {
  const maxLength = options.maxLength ?? 3_500;
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) {
    throw new RangeError("maxLength must be a positive safe integer");
  }
  if (content.length === 0) return [""];

  const parts: string[] = [];
  let offset = 0;
  while (content.length - offset > maxLength) {
    const end = offset + maxLength;
    const splitAt = preferredBoundary(content, offset, end);
    parts.push(content.slice(offset, splitAt));
    offset = splitAt;
  }
  parts.push(content.slice(offset));
  return parts;
}

function preferredBoundary(
  content: string,
  start: number,
  end: number,
): number {
  const minimumUsefulBoundary = start + Math.floor((end - start) * 0.5);
  const window = content.slice(start, end);
  const fencePositions = [...window.matchAll(/```/gu)].map(
    (match) => match.index,
  );
  if (fencePositions.length % 2 === 1) {
    const unmatchedFence = fencePositions.at(-1);
    if (unmatchedFence !== undefined && unmatchedFence > 0) {
      return start + unmatchedFence;
    }
  }
  for (const separator of ["\n\n", "\n", " "]) {
    const relative = window.lastIndexOf(separator);
    const boundary = start + relative + separator.length;
    if (relative >= 0 && boundary >= minimumUsefulBoundary) return boundary;
  }
  return avoidSurrogateSplit(content, end);
}

function avoidSurrogateSplit(content: string, index: number): number {
  const previous = content.charCodeAt(index - 1);
  const next = content.charCodeAt(index);
  const splitsPair =
    previous >= 0xd800 &&
    previous <= 0xdbff &&
    next >= 0xdc00 &&
    next <= 0xdfff;
  if (!splitsPair) return index;
  return index > 1 ? index - 1 : Math.min(content.length, index + 1);
}
