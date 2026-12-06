# step-NN-name

> **Historical v1–v4 template.** Read to interpret existing material; do not scaffold or edit frozen trees. For v5 see [Recipe authoring](recipe.md).

One-line summary of what this step does.

## Inputs

| File | Source | Description |
|------|--------|-------------|
| `filename.parquet` | `../step-NN-source/` | Description of input |
| `config.toml` | — | Local config |
| `data.xlsx` | external | External data source |

## Outputs

| File | Description | Consumable By |
|------|-------------|---------------|
| `outputs/result.parquet` | Processed result | `../step-NN-downstream/` |
| `outputs/report.xlsx` | Summary report | — |

<!-- Ad-hoc outputs (images, plots) go in plots/ and are tracked in step-lint.md -->
<!-- Example: `plots/8760-curve.png` | Visualization | — -->

## Timeline

- **YYYY-MM-DD** — What was done

## Analysis

<!-- If step has detailed analysis, put it in analysis.md and link here -->
<!-- See [analysis.md](analysis.md) -->
