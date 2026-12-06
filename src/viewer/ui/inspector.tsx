import { useState } from "preact/hooks";
import type { ViewerNode } from "../../schemas/viewer.ts";
import { ArtifactPreview, HandoffActions, type PreviewFile } from "./preview.tsx";
import "./inspector.css";

interface InspectorProps {
  node: ViewerNode;
  selection: readonly string[];
  onClose: () => void;
  onInput: (pkgId: string) => void;
}

const ROLE_LABEL = { source: "Source", build: "Build", verify: "Verify" };
const SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "artifacts", label: "Artifacts & Verify" },
  { id: "metadata", label: "Recipe & Manifest" },
] as const;

type Section = typeof SECTIONS[number]["id"];

function Overview({ node, onInput }: Pick<InspectorProps, "node" | "onInput">) {
  const inputs = Object.entries(node.inputs);
  return <>
    <section class="wp-inspector-card">
      <h3>Package metadata</h3>
      <dl class="wp-inspector-metadata">
        <div><dt>pkg_id</dt><dd><code>{node.pkgId}</code></dd></div>
        <div><dt>meta.hermeticity</dt><dd>{node.hermeticity}</dd></div>
        <div><dt>dehydrated</dt><dd>{String(node.dehydrated)}</dd></div>
        <div><dt>Slug</dt><dd><code>{node.slug}</code></dd></div>
        <div><dt>Case</dt><dd>{node.caseName}</dd></div>
        {node.cases.length > 1 && <div><dt>Present in</dt><dd>{node.cases.join(", ")}</dd></div>}
      </dl>
      {node.dehydrated && <p class="wp-inspector-muted">Local Source files have been pruned. A preview can read from a configured mirror when available; the Viewer does not restore files.</p>}
    </section>
    <section class="wp-inspector-card">
      <h3>Inputs ({inputs.length})</h3>
      {inputs.length === 0 ? <p class="wp-inspector-muted">No upstream inputs.</p> : <ul class="wp-inspector-list">
        {inputs.map(([slot, input]) => <li key={slot}>
          <button type="button" class="wp-inspector-item" onClick={() => onInput(input.pkg)}>
            <strong>{slot}</strong><code>{input.pkg}</code>
            {input.path && <span class="wp-inspector-muted">{input.path}</span>}
          </button>
        </li>)}
      </ul>}
    </section>
  </>;
}

interface ArtifactsProps extends Pick<InspectorProps, "node" | "selection" | "onInput"> {
  path: string | undefined;
  onSelect: (path: string) => void;
}

function Artifacts({ node, selection, onInput, path, onSelect }: ArtifactsProps) {
  const verifications = node.verifications.filter((entry) => selection.length === 0 ||
    entry.deliveryFolders.some((folder) => selection.includes(folder)));
  const output = node.outputs.find((entry) => entry.projectPath === path);
  const verification = verifications.find(({ preview }) => preview !== null && preview.path === path);
  const defaultOutput = node.outputs.find(({ path }) => /\.html?$/i.test(path)) ?? node.outputs[0];
  let file: PreviewFile | undefined;
  let chosenOutput = output;
  let chosenVerification = verification;
  if (!chosenOutput && !chosenVerification) {
    chosenOutput = defaultOutput;
    if (!chosenOutput) chosenVerification = verifications.find(({ preview }) => preview !== null);
  }
  if (chosenOutput) {
    file = { name: chosenOutput.path, path: chosenOutput.projectPath, size: chosenOutput.size, sha256: chosenOutput.sha256 };
  } else if (chosenVerification?.preview) {
    const { preview, name } = chosenVerification;
    file = { ...preview, name: `${name} · ${preview.path.slice(preview.path.lastIndexOf("/") + 1)}` };
  }

  return <>
    <section class="wp-inspector-card">
      <h3>{ROLE_LABEL[node.role]} outputs ({node.outputs.length})</h3>
      {node.outputs.length === 0 ? <p class="wp-inspector-muted">No outputs recorded in the Manifest.</p> : <ul class="wp-inspector-list wp-inspector-files">
        {node.outputs.map(({ path, projectPath, size }) => <li key={projectPath}>
          <button type="button" class="wp-inspector-item wp-inspector-file" aria-pressed={file?.path === projectPath} onClick={() => onSelect(projectPath)}>
            <code>{path}</code><span class="wp-inspector-muted">{size.toLocaleString()} B</span>
          </button>
        </li>)}
      </ul>}
    </section>
    {node.role === "build" && <section class="wp-inspector-card">
      <h3>Attached Verify packages ({verifications.length})</h3>
      {verifications.length === 0 ? <p class="wp-inspector-muted">No Verify packages attached to this Build in the selected Deliveries.</p> : <ul class="wp-inspector-list">
        {verifications.map(({ name, pkgId, preview }) => <li key={pkgId} class="wp-inspector-verify">
          {preview === null ? <span>{name} <span class="wp-inspector-muted">· No preview</span></span> :
            <button type="button" class="wp-inspector-item" aria-pressed={file?.path === preview.path} onClick={() => onSelect(preview.path)}>{name}</button>}
          <button type="button" class="wp-inspector-small" onClick={() => onInput(pkgId)} aria-label={`Inspect Verify package ${name}`}>Inspect</button>
        </li>)}
      </ul>}
    </section>}
    {file && <ArtifactPreview file={file} />}
  </>;
}

export function Inspector({ node, selection, onClose, onInput }: InspectorProps) {
  const [section, setSection] = useState<Section>(node.role === "build" || node.role === "verify" ? "artifacts" : "overview");
  const [artifactPath, setArtifactPath] = useState<string>();
  const [metadata, setMetadata] = useState<"spec" | "manifest">(node.specPath === null ? "manifest" : "spec");
  const spec = metadata === "spec" && node.specPath !== null;
  const metadataFile = { path: spec ? node.specPath ?? node.manifestPath : node.manifestPath, name: spec ? "spec.yaml" : "manifest.json" };

  return <aside class="wp-inspector" aria-label="Package inspector" onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
  }}>
    <header class="wp-inspector-head">
      <div class="wp-inspector-title">
        <h2>{node.title}</h2>
        <button type="button" class="wp-inspector-close" onClick={onClose} aria-label="Close inspector">×</button>
      </div>
      <div class="wp-inspector-badges">
        <span>{ROLE_LABEL[node.role]}</span><span>{node.hermeticity}</span>
        <span title={`Lineage depth ${node.depth}`}>{node.deep ? "D5+" : `D${node.depth}`}</span>
        {node.dehydrated && <span class="wp-inspector-accent">Dehydrated</span>}
      </div>
      <p class="wp-inspector-case">{node.caseName} · <code title={node.pkgId}>{node.pkgId.slice(0, 19)}</code></p>
      <HandoffActions actions={[
        { kind: "open-explorer", path: node.packagePath, label: "Open in Explorer" },
        ...(node.readmePath === null ? [] : [{ kind: "open-file", path: node.readmePath, label: "Open README.md" }] as const),
      ]} />
    </header>
    <nav class="wp-inspector-tabs" aria-label="Inspector sections">
      {SECTIONS.map(({ id, label }) => <button type="button" key={id} aria-current={section === id ? "true" : undefined} onClick={() => setSection(id)}>{label}</button>)}
    </nav>
    <div class="wp-inspector-body">
      {section === "overview" && <Overview node={node} onInput={onInput} />}
      {section === "artifacts" && <Artifacts node={node} selection={selection} onInput={onInput} path={artifactPath} onSelect={setArtifactPath} />}
      {section === "metadata" && <>
        <section class="wp-inspector-card">
          <h3>Package files</h3>
          <div class="wp-inspector-actions">
            {node.specPath !== null && <button type="button" aria-pressed={spec} onClick={() => setMetadata("spec")}>spec.yaml</button>}
            <button type="button" aria-pressed={!spec} onClick={() => setMetadata("manifest")}>manifest.json</button>
          </div>
          {node.specPath === null && <p class="wp-inspector-muted">No spec.yaml in this Package.</p>}
        </section>
        <ArtifactPreview file={metadataFile} />
      </>}
    </div>
  </aside>;
}
