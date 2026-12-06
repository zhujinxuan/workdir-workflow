import type { F as KmlFeature } from "@tmcw/togeojson";

export interface DelimitedRequest {
  kind: "delimited";
  url: string;
  size: number;
  delimiter: "," | "\t";
}

export interface DelimitedSlice {
  rows: string[][];
  clippedColumns: boolean;
  clippedRows: boolean;
}

export interface KmlRequest {
  kind: "kml";
  url: string;
  size: number;
}

export interface KmlSlice {
  featureCollection: { type: "FeatureCollection"; features: KmlFeature[] };
  truncated: boolean;
}

export type PreviewWorkerRequest = DelimitedRequest | KmlRequest;
export type PreviewWorkerReply =
  | { ok: true; kind: "delimited"; slice: DelimitedSlice }
  | { ok: true; kind: "kml"; slice: KmlSlice }
  | { ok: false; message: string };

export function readWorkerPreview(request: DelimitedRequest, signal: AbortSignal): Promise<DelimitedSlice>;
export function readWorkerPreview(request: KmlRequest, signal: AbortSignal): Promise<KmlSlice>;
export function readWorkerPreview(request: PreviewWorkerRequest, signal: AbortSignal): Promise<DelimitedSlice | KmlSlice> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<DelimitedSlice | KmlSlice>();
  // The same-origin asset is built as ESM; use the module loader under worker-src 'self'.
  const worker = new Worker("/assets/preview-worker.js", { type: "module" });
  function dispose() {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  }
  function abort() {
    dispose();
    reject(signal.reason);
  }
  signal.addEventListener("abort", abort, { once: true });
  worker.onmessage = ({ data }: MessageEvent<PreviewWorkerReply>) => {
    dispose();
    if (!data.ok) reject(new Error(data.message));
    else if (data.kind === request.kind) resolve(data.slice);
    else reject(new Error("The preview worker returned the wrong result type."));
  };
  worker.onerror = (event) => {
    dispose();
    reject(new Error(event.message || "The preview worker failed."));
  };
  worker.onmessageerror = () => {
    dispose();
    reject(new Error("The preview worker returned an unreadable result."));
  };
  worker.postMessage(request);
  return promise;
}
