# DVC Guide

Data Version Control (DVC) is used for tracking large files (rasters, CAD, PDFs) while Git tracks code and small text files.

Use this guide only for standalone Git/DVC datasets and tool checkouts. Do not run DVC against Cases, Store Packages, or the Source Blob Cache. Bring upstream datasets into a Case through [Source ingest](../../source-storage.md).

## What DVC Tracks

| File Type | Size | Tracker | Example |
|-----------|------|---------|---------|
| `.py`, `.md`, `.json`, `.csv`, `.xlsx` | any | Git | Scripts, docs, small data |
| `.gpkg`, `.shp`, `.dxf`, `.pdf`, `.tif`, `.zip`, `.7z` | < 50 MB | Plain workspace / Git-ignored | Routine deliverables and intermediate outputs |
| `.tif`, `.gpkg`, `.dxf`, `.pdf`, `.zip`, `.7z` | ≥ 50 MB | DVC | Very large rasters, merged datasets, archives |
| `.age` (encrypted) | any | DVC | Encrypted sensitive files (user-initiated) |

**Default rule:** Do not DVC-track files below 50 MB unless the user explicitly asks. Most step outputs are small enough to leave as plain workspace files; this keeps 7z handover, external sharing, and quick inspection simpler.

## Basic Commands

### Track a File

```bash
# Instead of git add for large files
dvc add data/elevation.tif

# This creates:
# - data/elevation.tif.dvc  (metadata, tracked by Git)
# - data/.gitignore         (ignores the actual .tif)

git add data/elevation.tif.dvc data/.gitignore
git commit -m "Add elevation raster"
dvc push
```

### Track a Directory

```bash
dvc add resources/2026-04-15-elevation/
git add resources/2026-04-15-elevation.dvc resources/.gitignore
git commit -m "Add elevation data package"
dvc push
```

### Pull Data

```bash
# Pull all DVC-tracked files
dvc pull

# Pull specific file
dvc pull data/elevation.tif.dvc
```

### Check Status

```bash
# What's changed in DVC-tracked files?
dvc status

# What's not pushed to remote?
dvc status --remote
```

### Reproducing Work

For workflows with dependencies, use `dvc.yaml`:

```yaml
stages:
  extract:
    cmd: uv run python scripts/extract.py
    deps:
      - scripts/extract.py
      - input/raw-data.xlsx
    outs:
      - intermediate/extracted.json

  process:
    cmd: uv run python scripts/process.py
    deps:
      - scripts/process.py
      - intermediate/extracted.json
    outs:
      - output/final.gpkg
```

Run pipeline:
```bash
dvc repro          # Run all stages
dvc repro extract  # Run specific stage
```

## Remote Configuration

### S3-Compatible (Qiniu, MinIO, etc.)

```bash
# Add remote
dvc remote add -d myremote s3://bucket-name/path

# Set endpoint for S3-compatible
dvc remote modify myremote endpointurl https://s3-cn-south-1.qiniucs.com

# Credentials (preferred: environment variables)
export AWS_ACCESS_KEY_ID=xxx
export AWS_SECRET_ACCESS_KEY=yyy

# Or store locally (not committed)
dvc remote modify --local myremote access_key_id xxx
dvc remote modify --local myremote secret_access_key yyy
```

### Multiple Remotes

```bash
dvc remote add production s3://prod-bucket/project
dvc remote add staging s3://staging-bucket/project

# Switch default
dvc remote default production
```

## Best Practices

1. **Git does not track binary files** — `.gitignore` should ignore GPKG, SHP, TIF, DXF, PDF, and other binaries by default.
2. **Do not DVC-track files under 50 MB by default** — leave routine GPKG, SHP, DXF, and PDF as plain workspace files.
3. **DVC-track only when ≥ 50 MB or user explicitly asks** — very large rasters, merged datasets, archives, or encrypted sensitive files.
4. **Step-00 raw files may be DVC-tracked only with explicit user request** — source DXF, survey GPKG, and other inputs needed to reproduce the experiment can be DVC-tracked even if small, but only when the user explicitly asks.
5. **Always commit `.dvc` files and `.gitignore`** after `dvc add`
6. **Push after commit**: `dvc push`
7. **Pull before working**: `dvc pull`
8. **Use `dvc.yaml` for reproducible pipelines** with clear dependencies
9. **Keep DVC cache local**: don't sync `.dvc/cache` via Dropbox/OneDrive
10. **Exclude DVC temp files** in `.gitignore`:
    ```
    .dvc/cache
    .dvc/tmp
    .dvc/plots
    ```

## Troubleshooting

### "dvc status" shows errors

Check `.dvc/config` syntax. Common issue:
```ini
# WRONG (old syntax)
[remote]
    default = qiniu

# CORRECT
[core]
    remote = qiniu
```

### Missing remote credentials

```bash
# Check what's configured
cat .dvc/config
cat .dvc/config.local  # local-only, git-ignored

# Set credentials
dvc remote modify --local myremote access_key_id $KEY
dvc remote modify --local myremote secret_access_key $SECRET
```

### Large .dvc/cache directory

```bash
# Clean unused cache
dvc gc --workspace

# Clean ALL unused (including other branches)
dvc gc
```
