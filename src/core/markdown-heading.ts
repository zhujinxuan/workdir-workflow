interface MarkdownHeading {
  readonly title: string;
  readonly start: number;
  readonly end: number;
}

export function markdownH1(title: string): string {
  // A spaced run of literal hashes needs its own ATX closer.
  return /(?:^|[\t ])#+$/.test(title) ? `# ${title} #` : `# ${title}`;
}

export function prependMarkdownH1(body: string, title: string): string {
  const first = body.startsWith("\uFEFF") ? 1 : 0;
  const newline = /\r\n|\n|\r/.exec(body)?.[0] ?? "\n";
  return body.slice(0, first) + markdownH1(title) + newline + body.slice(first);
}

/** Find the first visible ATX or single-line Setext H1; offsets exclude the BOM and final line break. */
export function findMarkdownH1(markdown: string): MarkdownHeading | undefined {
  const newline = /\r\n|\n|\r/g;
  newline.lastIndex = markdown.startsWith("\uFEFF") ? 1 : 0;
  let fence: string | undefined;
  let previous: string | undefined;
  let previousStart = 0;
  while (newline.lastIndex < markdown.length) {
    const start = newline.lastIndex;
    const end = newline.exec(markdown)?.index ?? markdown.length;
    const line = markdown.slice(start, end);
    if (newline.lastIndex === 0) newline.lastIndex = markdown.length;

    const marker = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    const delimiter = marker?.[1];
    const info = marker?.[2] ?? "";
    if (fence !== undefined) {
      if (delimiter?.startsWith(fence) && /^[\t ]*$/.test(info)) fence = undefined;
      continue;
    }
    if (delimiter !== undefined && (delimiter.startsWith("~") || !info.includes("`"))) {
      fence = delimiter;
      previous = undefined;
      continue;
    }

    const title = /^ {0,3}#[\t ]+([^\r\n]*)$/.exec(line)?.[1]?.replace(/(?:^|[\t ]+)#+[\t ]*$/, "").trim();
    if (title) return { title, start, end };
    if (previous !== undefined && /^ {0,3}=+[\t ]*$/.test(line) && /^ {0,3}[^\s#>*`~|]/.test(previous)) {
      return { title: previous.trim(), start: previousStart, end };
    }
    previous = line;
    previousStart = start;
  }
  return undefined;
}
