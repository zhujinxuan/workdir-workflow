import fs from "node:fs";
import path from "node:path";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";

const CASE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/;
const MAX_CASE_SLUG_LENGTH = 24;

export interface CreateCaseInput {
  readonly slug: string;
  readonly project: string;
  readonly rootDir: string;
  readonly cwd: string;
  readonly title?: string;
  readonly now?: Date;
}

export interface CreateCaseResult {
  readonly project: string;
  readonly slug: string;
  readonly caseName: string;
  readonly caseDir: string;
  readonly draftsDir: string;
  readonly storeDir: string;
  readonly title?: string;
}

export function validateCaseSlug(slug: string): void {
  if (slug.length === 0 || slug.length > MAX_CASE_SLUG_LENGTH) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLUG",
      `Invalid case slug "${slug}": must be 1..${MAX_CASE_SLUG_LENGTH} characters matching ${CASE_SLUG_REGEX.source}.`,
      { slug, maxLength: MAX_CASE_SLUG_LENGTH },
    );
  }
  if (!CASE_SLUG_REGEX.test(slug)) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLUG",
      `Invalid case slug "${slug}": must match ASCII lowercase ${CASE_SLUG_REGEX.source}.`,
      { slug },
    );
  }
}

export function validateProjectName(project: string): void {
  const trimmed = project.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== project ||
    project === "." ||
    project === ".." ||
    project.includes("/") ||
    project.includes("\\") ||
    project.includes("\0")
  ) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PROJECT",
      `Invalid project name "${project}": must be a non-empty single directory name without path separators.`,
      { project },
    );
  }
}

export function formatLocalDatePrefix(now: Date = new Date()): string {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function createCase(input: CreateCaseInput): CreateCaseResult {
  validateCaseSlug(input.slug);
  validateProjectName(input.project);

  const rootDir = path.resolve(input.rootDir);
  const projectDir = path.join(rootDir, input.project);
  const datePrefix = formatLocalDatePrefix(input.now);
  const caseName = `${datePrefix}-${input.slug}`;
  const caseDir = path.join(projectDir, caseName);

  assertNotFrozenLegacy([rootDir, projectDir, caseDir], input.cwd);

  if (fs.existsSync(caseDir)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "CASE_ALREADY_EXISTS",
      `Case directory already exists: ${caseDir}`,
      { caseDir },
    );
  }

  const draftsDir = path.join(caseDir, "drafts");
  const storeDir = path.join(caseDir, "store");
  fs.mkdirSync(draftsDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  return {
    project: input.project,
    slug: input.slug,
    caseName,
    caseDir,
    draftsDir,
    storeDir,
    ...(input.title !== undefined ? { title: input.title } : {}),
  };
}
