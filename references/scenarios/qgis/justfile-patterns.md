# Justfile Patterns

> **Legacy standalone checkout examples.** These tasks illustrate repo automation, not v5 production. Use [Recipes](../../recipe.md) inside a Case.

Just provides a convenient way to document and run project steps. Every work directory should have its own `Justfile`.

## Basic Structure

```makefile
# decisions/2026-05-01-layout-eval/Justfile

# Default: show all available tasks
default:
    @just --list

# Step 1: Load and normalize inputs
step1:
    uv run python step-01-load/normalize.py

# Step 2: Apply spatial constraints
step2: step1
    uv run python step-02-constraints/apply.py

# Step 3: Generate outputs
step3: step2
    uv run python step-03-output/generate.py

# Run all steps
all: step1 step2 step3

# Pull DVC-tracked data for this workdir
pull:
    dvc pull

# Encrypt sensitive outputs (user-requested only)
encrypt:
    @for %%f in (output/*.pdf output/*.gpkg) do \
        if exist "%%f" age -e -i ../../key.txt -o "%%f.age" "%%f" && del "%%f"

# Decrypt inputs
decrypt:
    @if not exist key.txt age -d -o key.txt ../../key.txt.age
    @for %%f in (input/*.age) do \
        age -d -i key.txt -o "input/%%~nf" "input/%%f"

# Clean generated files (keep inputs)
clean:
    @if exist output rmdir /s /q output
    @if exist intermediate rmdir /s /q intermediate
    @echo "Cleaned generated files"
```

## Patterns by Work Directory Type

### Decision Package Justfile

```makefile
# decisions/2026-05-01-turbine-selection/Justfile

set dotenv-load := true

step1:
    uv run python step-01-extract/load_excel.py

step2: step1
    uv run python step-02-filter/apply_constraints.py

step3: step2
    uv run python step-03-select/pick_primary.py

step4: step3
    uv run python step-04-export/generate_gpkg.py

all: step1 step2 step3 step4

# Generate comparison report
report:
    uv run python step-04-export/generate_report.py

clean:
    @if exist output rmdir /s /q output
    @if exist intermediate rmdir /s /q intermediate
    @mkdir output
    @mkdir intermediate
```

### Resource Package Justfile

```makefile
# resources/2026-05-01-elevation-data/Justfile

# Fetch from S3/DVC remote
fetch:
    dvc pull

# Preprocess raw data
preprocess:
    uv run python scripts/clip_dem.py
    uv run python scripts/reproject.py

# Validate outputs
validate:
    uv run python scripts/check_coverage.py

all: fetch preprocess validate
```

### Publish Package Justfile

```makefile
# publish/2026-05-01-deliverable/Justfile

# Generate all deliverables
generate:
    uv run python scripts/create_dxf.py
    uv run python scripts/create_pdf_maps.py
    uv run python scripts/package_shapes.py

# Create zip archive for delivery
package: generate
    uv run python scripts/zip_package.py

# Verify deliverables
verify:
    uv run python scripts/check_deliverables.py

all: generate package verify
```

## Root Project Justfile

```makefile
# project-root/Justfile

# Pull all DVC data
pull:
    dvc pull

# Push all DVC data
push:
    dvc push

# Decrypt key for working with sensitive files
decrypt-key:
    age -d -o key.txt key.txt.age
    @echo "Decrypted key.txt - DO NOT COMMIT"

# Lock key file
lock-key:
    @if exist key.txt del key.txt
    @echo "Removed key.txt"

# Run all tests
test:
    uv run pytest

# Update dependencies
update:
    uv sync

# Show project status
status:
    @echo "Git status:"
    @git status --short
    @echo ""
    @echo "DVC status:"
    @dvc status
```

## Cross-Platform Considerations

Windows (batch-like) vs Unix (bash-like):

```makefile
# Cross-platform example using conditional
step1:
    uv run python step-01/script.py

# For complex OS-specific logic, use Python
setup:
    uv run python scripts/setup.py
```

## Best Practices

1. **Default task shows help** — never have a destructive default
2. **Steps declare dependencies** — `step2: step1` ensures order
3. **Use `uv run`** — never bare `python`
4. **Include `clean`** — for regenerating from scratch
5. **Document with comments** — explain what each step does
6. **Keep it simple** — if a step needs complex logic, put it in Python
7. **Use `set dotenv-load := true`** if steps need environment variables

## Common Commands Reference

```bash
just              # Run default task (usually shows help)
just step1        # Run step 1
just step3        # Runs step1, step2, then step3 (via dependencies)
just all          # Run complete pipeline
just clean        # Clean generated files
just --list       # Show all available tasks
```
