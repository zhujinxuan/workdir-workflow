import { TimelineEntrySchema, type TimelineEntry } from "../schemas/delivery.ts";

const TIMELINE_HEADING_REGEX = /^##\s+(\d{4}-\d{2}-\d{2}|\d{4}-\d{2})\s+(?:—|-|\|)\s+(.+)$/;

function extractTimelineDeliveryRefs(bodyMarkdown: string): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  const addRef = (raw: string | undefined): void => {
    if (raw === undefined) {
      return;
    }
    const cleaned = raw.trim();
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      refs.push(cleaned);
    }
  };

  const relRegex = /\.\.\/deliveries\/([^\s\/)\]>#?"]+)/g;
  for (const match of bodyMarkdown.matchAll(relRegex)) {
    addRef(match[1]);
  }

  const tagRegex = /\[delivery:([^\s\]\/)]+)\]/g;
  for (const match of bodyMarkdown.matchAll(tagRegex)) {
    addRef(match[1]);
  }

  return refs;
}

function finalizeTimelineEntry(
  headingDate: string,
  title: string,
  bodyLines: readonly string[],
  lineNumber: number,
): TimelineEntry {
  let start = 0;
  let end = bodyLines.length;
  while (start < end && (bodyLines[start] ?? "").trim().length === 0) {
    start += 1;
  }
  while (end > start && (bodyLines[end - 1] ?? "").trim().length === 0) {
    end -= 1;
  }
  const bodyMarkdown = bodyLines.slice(start, end).join("\n");
  const deliveryRefs = extractTimelineDeliveryRefs(bodyMarkdown);
  return TimelineEntrySchema.parse({
    headingDate,
    title: title.trim(),
    bodyMarkdown,
    deliveryRefs,
    lineNumber,
  });
}

export function parseTimelineMarkdown(markdown: string): TimelineEntry[] {
  const stripped = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lines = stripped.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");

  const entries: TimelineEntry[] = [];
  let activeHeading:
    | {
        readonly headingDate: string;
        readonly title: string;
        readonly lineNumber: number;
        readonly bodyLines: string[];
      }
    | undefined;
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^(?:```|~~~)/.test(line.trimStart())) {
      inFence = !inFence;
      if (activeHeading !== undefined) {
        activeHeading.bodyLines.push(line);
      }
      continue;
    }

    if (!inFence) {
      const match = TIMELINE_HEADING_REGEX.exec(line);
      if (match !== null) {
        if (activeHeading !== undefined) {
          entries.push(
            finalizeTimelineEntry(
              activeHeading.headingDate,
              activeHeading.title,
              activeHeading.bodyLines,
              activeHeading.lineNumber,
            ),
          );
        }
        const headingDate = match[1] ?? "";
        const title = match[2] ?? "";
        activeHeading = {
          headingDate,
          title,
          lineNumber: i + 1,
          bodyLines: [],
        };
        continue;
      }
    }

    if (activeHeading !== undefined) {
      activeHeading.bodyLines.push(line);
    }
  }

  if (activeHeading !== undefined) {
    entries.push(
      finalizeTimelineEntry(
        activeHeading.headingDate,
        activeHeading.title,
        activeHeading.bodyLines,
        activeHeading.lineNumber,
      ),
    );
  }

  return entries;
}

