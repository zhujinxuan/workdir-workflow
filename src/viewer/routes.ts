export function projectHref(project: string): string {
  return `/p/${encodeURIComponent(project)}/`;
}
