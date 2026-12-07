import { ViewerErrorSchema } from "../schemas/viewer.ts";

export const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export function errorResponse(status: number, code: string, message: string, allow?: string): Response {
  return Response.json(ViewerErrorSchema.parse({ error: { code, message } }), {
    status, headers: { ...JSON_HEADERS, ...(allow === undefined ? {} : { Allow: allow }) },
  });
}

export function uniqueQuery(params: URLSearchParams): Record<string, string> | undefined {
  const query = Object.fromEntries(params);
  return Object.keys(query).length === params.size ? query : undefined;
}
