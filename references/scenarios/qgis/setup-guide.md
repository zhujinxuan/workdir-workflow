# Project Setup Guide

> **Legacy QGIS checkout example, not Case setup.** The examples describe a standalone pre-v5 repository layout. For production see [QGIS Cases](../qgis.md); do not add DVC, UV, or a Justfile to a Case Store.

Complete guide for initializing a new QGIS workdir project.

## Prerequisites

- [uv](https://docs.astral.sh/uv/) installed
- [git](https://git-scm.com/) installed
- [dvc](https://dvc.org/) installed (`uv pip install dvc[s3]`)
- [age](https://github.com/FiloSottile/age) installed (for encryption)
- [just](https://github.com/casey/just) installed (optional but recommended)

## Step-by-Step Setup

### 1. Initialize UV Project

```bash
cd /path/to/project-root
uv init
```

This creates:
- `pyproject.toml`
- `.python-version`
- `README.md`
- `main.py` (placeholder)

### 2. Configure Python Version

```bash
uv python install 3.13
uv python pin 3.13
```

### 3. Add Dependencies

```bash
uv add geopandas shapely pyproj simplekml openpyxl pandas
uv add --dev dvc[s3]
```

Common geospatial dependencies:
- `geopandas` & `shapely` - vector processing
- `pyproj` - coordinate transformations
- `simplekml` - KML generation
- `openpyxl` - Excel read/write
- `rasterio` - raster processing (if needed)
- `fiona` - vector I/O (usually pulled by geopandas)

### 4. Initialize Git

```bash
git init
git branch -m main
```

### 5. Create .gitignore

```gitignore
# Python
__pycache__/
*.py[cod]
*$py.class
*.so
.Python
.venv/
venv/

# UV
uv.lock

# DVC
.dvc/cache
.dvc/tmp
.dvc/plots

# Geospatial binaries
*.gpkg
*.shp
*.shx
*.dbf
*.prj
*.cpg
*.sbn
*.sbx
*.qix
*.tif
*.tiff
*.geotiff
*.img
*.asc
*.dem

# CAD
*.dxf
*.dwg
*.dwf

# Documents
*.pdf

# Archives
*.zip
*.rar
*.7z
*.tar.gz

# QGIS
*.qgs~
*.qgz~
*.qgd
*.qpt

# IDE
.vscode/
.idea/
*.swp
*.swo

# OS
.DS_Store
Thumbs.db

# Age keys (NEVER commit raw keys)
key.txt
!key.txt.age
```

### 6. Initialize DVC

```bash
dvc init
git add .dvc .gitignore
```

### 7. Configure DVC Remote (S3)

Edit `.dvc/config`:

```ini
[core]
    autostage = true
    remote = default
[remote "default"]
    url = s3://your-bucket/project-name
    endpointurl = https://s3-your-region.your-provider.com
```

For Qiniu:
```ini
[core]
    autostage = true
    remote = qiniu
[remote "qiniu"]
    url = s3://windfarm-dvc/default
    endpointurl = https://s3-cn-south-1.qiniucs.com
```

Set credentials via environment:
```bash
export AWS_ACCESS_KEY_ID=your-key
export AWS_SECRET_ACCESS_KEY=your-secret
```

Or use `.dvc/config.local` (git-ignored):
```bash
dvc remote modify --local qiniu access_key_id your-key
dvc remote modify --local qiniu secret_access_key your-secret
```

### 8. Create Root Justfile

```makefile
# Root Justfile for QGIS project

# Pull all DVC-tracked data
pull:
    dvc pull

# Push all DVC-tracked data
push:
    dvc push

# Decrypt sensitive files (requires password)
decrypt:
    age -d -o key.txt key.txt.age
    @echo "Decrypted key.txt. NEVER commit this file."

# Run tests if any
test:
    uv run pytest

# Default: show help
help:
    @just --list
```

### 9. Create Root README.md

```markdown
# {Project Name}

## Directory Structure

- `decisions/` — Engineering evaluations and design choices
- `resources/` — External inputs and reference data
- `publish/` — Deliverables for external stakeholders

## Quick Start

```bash
# Setup environment
uv sync

# Pull data
dvc pull

# Decrypt sensitive files (if needed)
just decrypt
```

## Conventions

See [QGIS Cases](../qgis.md) for current analysis conventions.
```

### 10. Initial Commit

```bash
git add .
git commit -m "Initialize project structure with UV, DVC, and workdir conventions"
```

## Legacy Files

If the project already has files that don't follow the convention:

1. **Leave them as-is.** Do not reorganize unless user explicitly asks.
2. Add legacy directories to `.gitignore` if they contain large binaries.
3. Document their existence in root `README.md` under a "Legacy Files" section.

## Next Steps

- Create your first work directory: see [workflow-examples.md](workflow-examples.md)
- Set up encryption: see [encryption-guide.md](encryption-guide.md)
- Configure DVC: see [dvc-guide.md](dvc-guide.md)
