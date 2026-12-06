import { expect, test } from "bun:test";
import { preferredCopy, readH1 } from "../src/viewer/project-data.ts";

test("README H1 selection follows origin, Delivery focus, mtime, then stable slug order", () => {
  const copy = (caseName: string, slug: string, readmeMtime: number, markdown: string) => ({
    caseName, packagePath: `${caseName}/store/${slug}`, readmeMtime,
    manifest: { meta: { slug, origin_case: "original" } }, title: readH1(markdown),
  });
  const origin = copy("original", "source", 1, "\uFEFF```txt\n# Not a title\n```\n# Origin heading ###\n");
  const focus = copy("delivery-case", "focused", 2, "Delivery title\n=============\n");
  const stale = copy("one", "stable-a", 3, "# Older copy\n");
  const newer = copy("two", "stable-b", 4, "# Newer copy\n");
  const tied = copy("three", "stable-a", 4, "# Smaller slug\n");
  const untitled = copy("original", "last-resort", 10, "## Only a subsection");

  expect(preferredCopy([focus, newer, origin], "delivery-case").title).toBe("Origin heading");
  expect(preferredCopy([newer, untitled, focus], "delivery-case").title).toBe("Delivery title");
  expect(preferredCopy([stale, newer, untitled], "delivery-case").title).toBe("Newer copy");
  expect(preferredCopy([newer, tied], null).title).toBe("Smaller slug");
  expect(preferredCopy([untitled], null).manifest.meta.slug).toBe("last-resort");
});
