import { z } from "zod";

const WorkerResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), json: z.string() }).strict(),
  z.object({ ok: z.literal(false) }).strict(),
]);

export class PreviewWorkerError extends Error {
  constructor(readonly code: "PREVIEW_READ_FAILED" | "PREVIEW_TIMEOUT") {
    super(code === "PREVIEW_TIMEOUT" ? "The preview exceeded its time limit" : "Unable to decode this artifact for preview");
  }
}

export async function runPreviewWorker(source: URL | Blob, input: unknown, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const objectUrl = source instanceof URL ? undefined : URL.createObjectURL(source);
  try {
    return await collectPreview(new Worker(objectUrl ?? source.toString()), input, signal);
  } finally {
    if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
  }
}

async function collectPreview(worker: Worker, input: unknown, signal?: AbortSignal): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const cancel = () => reject(signal?.reason);
  const timeout = setTimeout(() => reject(new PreviewWorkerError("PREVIEW_TIMEOUT")), 4500);
  try {
    worker.onmessage = (event: MessageEvent<unknown>) => {
      const result = WorkerResultSchema.safeParse(event.data);
      if (result.success && result.data.ok) resolve(result.data.json);
      else reject(new PreviewWorkerError("PREVIEW_READ_FAILED"));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new PreviewWorkerError("PREVIEW_READ_FAILED"));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    signal?.throwIfAborted();
    worker.postMessage(input);
    return await promise;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    worker.terminate();
  }
}
