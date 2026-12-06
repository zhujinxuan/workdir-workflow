import type {
  ViewerArrowField, ViewerParquet, ViewerParquetField, ViewerParquetMetadataEntry,
} from "../../schemas/viewer.ts";
import type { DelimitedSlice } from "./preview-worker-client.ts";

function delimitedHeaders(rows: readonly string[][], width: number): readonly string[] | undefined {
  const first = rows[0];
  // Delimited text does not declare headers. Keep ambiguous rows in the body.
  if (first === undefined || rows.length < 2 || rows.some((row) => row.length !== width)) return undefined;
  const labels = new Set<string>();
  for (const cell of first) {
    const label = cell.trim();
    if (label === "" || !Number.isNaN(Number(label)) || labels.has(label)) return undefined;
    labels.add(label);
  }
  return first;
}

export function DelimitedPreview({ slice }: { slice: DelimitedSlice }) {
  const { rows, clippedColumns, clippedRows } = slice;
  if (rows.length === 0) return <p class="wp-preview-note">{clippedRows ? "No complete records in the preview slice." : "No records."}</p>;
  const width = rows.reduce((count, row) => Math.max(count, row.length), 0);
  const columns = Array.from({ length: width }, (_, index) => index);
  const headers = delimitedHeaders(rows, width);
  const records = headers === undefined ? rows : rows.slice(1);
  return <>
    <p class="wp-preview-note">{clippedRows ? `Showing the first ${records.length} records.` : `${records.length} records.`}
      {clippedColumns && ` Showing at most ${width} columns.`}</p>
    <div class="wp-preview-table-scroll" tabIndex={0} role="region" aria-label="Delimited preview rows">
      <table class="wp-preview-table">
        <thead><tr><th scope="col">Row</th>{columns.map((i) => <th key={i} scope="col">{headers?.[i] ?? `Column ${i + 1}`}</th>)}</tr></thead>
        <tbody>{records.map((row, index) => <tr key={index}>
          <th scope="row">{index + 1}</th>{columns.map((i) => <td key={i}>{row[i] ?? ""}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}

function Fields({ fields }: { fields: readonly (ViewerParquetField | ViewerArrowField)[] }) {
  return <ul class="wp-preview-fields">
    {fields.map((field, index) => <li key={index}>
      <code>{field.name}</code> <span>{field.type ?? "group"}</span>
      {"nullable" in field && <span> · {field.nullable ? "nullable" : "required"}</span>}
      {field.children.length > 0 && <Fields fields={field.children} />}
    </li>)}
  </ul>;
}

function Metadata({ entries }: { entries: readonly ViewerParquetMetadataEntry[] }) {
  return entries.length === 0 ? <p class="wp-preview-note">No key-value entries.</p> : <dl class="wp-preview-metadata">
    {entries.map(({ key, value, formatted }, index) => <div key={index}>
      <dt><code>{key}</code></dt><dd><pre>{formatted ?? value ?? "null"}</pre></dd>
    </div>)}
  </dl>;
}

export function ParquetPreview({ data }: { data: ViewerParquet }) {
  const columns = data.schema.map(({ name }) => name);
  const arrow = data.arrowSchema;
  return <>
    <p class="wp-preview-note">Showing {data.rows.length} of {data.rowCount} rows.</p>
    {data.rows.length > 0 && <div class="wp-preview-table-scroll" tabIndex={0} role="region" aria-label="Parquet preview rows">
      <table class="wp-preview-table">
        <thead><tr><th scope="col">Row</th>{columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
        <tbody>{data.rows.map((row, index) => <tr key={index}>
          <th scope="row">{index + 1}</th>{columns.map((column, columnIndex) => {
            const value = Object.hasOwn(row, column) ? row[column] : undefined;
            return <td key={columnIndex}>{typeof value === "string" ? value : JSON.stringify(value) ?? "—"}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>}
    <details class="wp-preview-details" open>
      <summary>Parquet schema</summary>
      <Fields fields={data.schema} />
    </details>
    <details class="wp-preview-details" open>
      <summary>ARROW:schema</summary>
      {arrow === null ? <p class="wp-preview-note">No embedded Arrow schema.</p> : <>
        <Fields fields={arrow.fields} />
        <Metadata entries={arrow.metadata} />
        <details class="wp-preview-details"><summary>Encoded Arrow schema</summary><pre class="wp-preview-text">{arrow.encoded}</pre></details>
      </>}
    </details>
    <details class="wp-preview-details" open>
      <summary>Thrift FileMetaData.key_value_metadata</summary>
      <Metadata entries={data.fileMetadata} />
    </details>
  </>;
}
