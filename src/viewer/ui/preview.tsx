import { Component, type ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  ViewerArtifactSchema, ViewerGeoPackageSchema, ViewerParquetSchema,
  type ViewerArtifact, type ViewerGeoPackage, type ViewerParquet,
} from "../../schemas/viewer.ts";
import { artifactUrl, getJson, handoff } from "./api.ts";
import { GeoPackagePreview, SpatialPreview } from "./preview-map.tsx";
import { mountMedia } from "./preview-media.ts";
import { DelimitedPreview, ParquetPreview } from "./preview-table.tsx";
import { readWorkerPreview, type DelimitedSlice, type KmlSlice } from "./preview-worker-client.ts";
import { createTaskScope } from "./state.ts";
import "./preview.css";

const PREVIEW_TIMEOUT = 5000;

export interface PreviewFile {
  path: string;
  name: string;
  size?: number;
  sha256?: string | undefined;
}

interface HandoffAction {
  kind: "open-explorer" | "open-file";
  path: string;
  label: string;
}

export function HandoffActions({ actions }: { actions: readonly HandoffAction[] }) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");

  async function launch({ kind, path }: HandoffAction) {
    setPending(true);
    setFailure("");
    try {
      await handoff(kind, path);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }

  return <>
    <div class="wp-inspector-actions">
      {actions.map((action) => <button type="button" key={action.label} disabled={pending} onClick={() => void launch(action)}>{action.label}</button>)}
    </div>
    {failure && <p class="wp-preview-error" role="alert">{failure}</p>}
  </>;
}

function FileHandoffs({ path }: { path: string }) {
  return <HandoffActions actions={[
    { kind: "open-explorer", path, label: "Open in Explorer" },
    { kind: "open-file", path, label: "Open Default App" },
  ]} />;
}

function FileHeading({ file, description }: { file: PreviewFile; description?: ViewerArtifact | undefined }) {
  const bytes = description?.size ?? file.size;
  const digest = description?.sha256 ?? file.sha256;
  return <header class="wp-preview-heading">
    <h3>{file.name}</h3>
    <p class="wp-preview-note">
      {description && <>{description.format.toUpperCase()} · Tier {description.tier}{bytes !== undefined && " · "}</>}
      {bytes !== undefined && `${bytes.toLocaleString()} bytes`}
    </p>
    {digest && <code title="Content digest">{digest}</code>}
  </header>;
}

class PreviewBoundary extends Component<{ file: PreviewFile; children: ComponentChildren }, { failure: string | null }> {
  state: { failure: string | null } = { failure: null };

  static getDerivedStateFromError(error: unknown) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.failure === null) return this.props.children;
    const { file } = this.props;
    return <section class="wp-file-preview">
      <FileHeading file={file} />
      <p class="wp-preview-error" role="alert">Cannot display this preview: {this.state.failure}</p>
      <FileHandoffs path={file.path} />
    </section>;
  }
}

type PreviewContent =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "delimited"; slice: DelimitedSlice }
  | { kind: "parquet"; data: ViewerParquet }
  | { kind: "gpkg"; data: ViewerGeoPackage }
  | { kind: "kml"; data: KmlSlice }
  | { kind: "handoff"; message: string }
  | { kind: "media" };

type PreviewState =
  | { status: "loading" }
  | { status: "ready"; description: ViewerArtifact; content: PreviewContent }
  | { status: "failed"; message: string; description: ViewerArtifact | undefined };

function Content({ content, path }: { content: PreviewContent; path: string }) {
  switch (content.kind) {
    case "text": return <>
      {content.truncated && <p class="wp-preview-note">Showing the first 512 KiB.</p>}
      <pre class="wp-preview-text" tabIndex={0}>{content.text}</pre>
    </>;
    case "delimited": return <DelimitedPreview slice={content.slice} />;
    case "parquet": return <ParquetPreview data={content.data} />;
    case "gpkg": return <GeoPackagePreview path={path} initial={content.data} />;
    case "kml": return <SpatialPreview data={content.data} />;
    case "handoff": return <p class="wp-preview-note">{content.message} Use a desktop application to inspect the file.</p>;
    case "media": return null;
  }
}

function rawPreviewUrl({ path, rawUrl }: ViewerArtifact): string {
  return rawUrl ?? artifactUrl("raw", path);
}

async function readContent(description: ViewerArtifact, signal: AbortSignal): Promise<Exclude<PreviewContent, { kind: "media" }>> {
  const { path, size, format } = description;
  switch (format) {
    case "text": {
      // With no explicit range, the server supplies the BOM-stripped 512 KiB prefix or the whole file.
      const response = await fetch(rawPreviewUrl(description), { signal, redirect: "error" });
      if (!response.ok) throw new Error(`Cannot read the text file (${response.status}).`);
      return { kind: "text", text: await response.text(), truncated: response.status === 206 };
    }
    case "csv":
    case "tsv": return { kind: "delimited", slice: await readWorkerPreview({
      kind: "delimited", url: rawPreviewUrl(description), size, delimiter: format === "csv" ? "," : "\t",
    }, signal) };
    case "parquet": return { kind: "parquet", data: await getJson(artifactUrl("parquet", path), ViewerParquetSchema, signal) };
    case "gpkg": return { kind: "gpkg", data: await getJson(artifactUrl("gpkg", path), ViewerGeoPackageSchema, signal) };
    case "kml": return { kind: "kml", data: await readWorkerPreview({ kind: "kml", url: rawPreviewUrl(description), size }, signal) };
    default: throw new Error("Unexpected inline preview format.");
  }
}

function FilePreview({ file }: { file: PreviewFile }) {
  const mediaHost = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const { path, name } = file;

  useLayoutEffect(() => {
    const host = mediaHost.current;
    if (!host) return;
    const scope = createTaskScope();
    let description: ViewerArtifact | undefined;
    let disposeMedia: (() => void) | undefined;

    void scope.run(async (signal): Promise<{ description: ViewerArtifact; content: PreviewContent }> => {
      description = await getJson(artifactUrl("", path), ViewerArtifactSchema, signal);
      const { tier, format, refusal } = description;
      let content: PreviewContent;
      if (tier === 3) {
        content = { kind: "handoff", message: refusal?.message ?? "This file has no inline preview." };
      } else if (format === "html" || format === "pdf" || format === "image") {
        disposeMedia = await mountMedia(host, format, rawPreviewUrl(description), name, signal);
        content = { kind: "media" };
      } else {
        content = await readContent(description, signal);
      }
      return { description, content };
    }, PREVIEW_TIMEOUT).then((result) => {
      if (result !== undefined) setState({ status: "ready", ...result });
    }, (error: unknown) => {
      setState({ status: "failed", message: error instanceof Error ? error.message : String(error), description });
    });

    return () => {
      scope.cancel();
      disposeMedia?.();
    };
  }, [path, name]);

  return <section class="wp-file-preview" aria-label="File preview">
    {state.status === "loading" ? <FileHeading file={file} /> : <FileHeading file={file} description={state.description} />}
    {state.status === "loading" && <p class="wp-preview-note" role="status">Loading preview…</p>}
    {state.status === "failed" && <p class="wp-preview-error" role="alert">{state.message}</p>}
    <div class="wp-preview-media" ref={mediaHost} />
    {state.status === "ready" && <Content content={state.content} path={path} />}
    <FileHandoffs path={path} />
  </section>;
}

export function ArtifactPreview({ file }: { file: PreviewFile }) {
  return <PreviewBoundary key={file.path} file={file}><FilePreview file={file} /></PreviewBoundary>;
}
