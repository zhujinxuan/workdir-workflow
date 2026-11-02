# Create workdir structure for experiments
# Usage: nu scripts/create-workdir.nu <experiment-name> [description]
# 
# Creates: {location}/{YYYY-MM-DD}-{name}/
#   ├── README.md
#   └── step-00-source/             # Raw data directory (empty, ready for files)

def main [name: string, description = "Experiment", --location = "temp"] {
    if ($name | is-empty) {
        echo "Usage: nu scripts/create-workdir.nu <experiment-name> [description] [--location temp]"
        echo "Example: nu scripts/create-workdir.nu analyze-turbines 'Process turbine power curves'"
        exit 1
    }

    let date = (date now | format date "%Y-%m-%d")
    let workdir = $"($location)/($date)-($name)"

    # Create step-00-source for raw data (replaces old input/ directory)
    mkdir $"($workdir)/step-00-source"

    # Create README
    let title = ($name | str replace '-' ' ')
    let readme = $"# ($title)

Created: ($date)

## Purpose
($description)

## Workflow

```
step-00-source/        ← Raw data (copy source files here)
    │
    ▼
step-01-.../           ← First processing
    │
    ▼
step-02-.../           ← Continue as needed
```

## Step Summaries

<!-- Add step summaries as you create them -->

## Key Decisions

<!-- Document important decisions here -->

## Notes
"
    $readme | save $"($workdir)/README.md"

    echo $"Created: ($workdir)"
    echo "Structure:"
    echo $"  ($workdir)/"
    echo "    README.md"
    echo "    step-00-source/          # Raw data — copy source files here"
    echo ""
    echo "Next: Copy step-lint.md template to each step directory"
    echo "  cp references/step-lint.md ($workdir)/step-00-source/"
}
