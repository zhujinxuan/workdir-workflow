import { expect, test } from "bun:test";
import { preferredCopy } from "../src/viewer/project-data.ts";

test("Package title selection follows origin, Delivery focus, mtime, then stable slug order", () => {
  const copy = (caseName: string, slug: string, readmeMtime: number, title?: string) => ({
    caseName, packagePath: `${caseName}/store/${slug}`, readmeMtime,
    manifest: { meta: { slug, origin_case: "original" } }, title,
  });
  const origin = copy("original", "source", 1, "Origin heading");
  const focus = copy("delivery-case", "focused", 2, "Delivery title");
  const stale = copy("one", "stable-a", 3, "Older copy");
  const newer = copy("two", "stable-b", 4, "Newer copy");
  const tied = copy("three", "stable-a", 4, "Smaller slug");
  const untitled = copy("original", "last-resort", 10);

  expect(preferredCopy([focus, newer, origin], "delivery-case").title).toBe("Origin heading");
  expect(preferredCopy([newer, untitled, focus], "delivery-case").title).toBe("Delivery title");
  expect(preferredCopy([stale, newer, untitled], "delivery-case").title).toBe("Newer copy");
  expect(preferredCopy([newer, tied], null).title).toBe("Smaller slug");
  expect(preferredCopy([untitled], null).manifest.meta.slug).toBe("last-resort");
});
