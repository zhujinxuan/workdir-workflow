# Workdir package workflow v5 — confirmed workflow baseline

Status: authoritative store of already-confirmed product and architectural decisions from the 2026-12-03 alignment discussion.
This file is the sole store of those settled decisions: not an open ticket, not an implementation spec. Later decision tickets refine schemas, directory layouts, CLI surfaces, and visualization contracts without reopening these commitments unless a concrete contradiction is surfaced and explicitly approved by the user.

## 1. Core purpose (v5)

Every engineering analysis must answer three questions cleanly and quickly:

1. **What was delivered and verified?** A clean human-facing entry point showing delivered artifacts, human-readable verification reports (HTML/PNG), and an external send ledger.
2. **How was it computed?** Exact, shallow lineage (recommended `<= 4` layers from Source to final package) locking inputs, parameters/methodology (`spec.yaml`), and exact code/tool versions.
3. **Keep trial-and-error out of the way.** Prototype iterations and requirement clarifications run freely without cluttering the delivery view or creating long linear step chains.

## 2. Single primitive — Immutable Store Package

- **One core entity:** Immutable Store Package, replacing v4's mutable steps, axes, declared handoffs, revisions, intakes, and integrations.
- **Content-addressed identity:** `pkg_id = hash(schema + inputs + spec.yaml + implementation)`.
  - External inputs enter as `Source` packages (content-hashed).
  - Upstream internal dependencies reference `pkg_id` + relative artifact path.
- **Unified implementation rule (two modes):**
  - **Hosted mode:** Standard deterministic tools (e.g., `jz-toolshed` CLIs) with zero inline glue scripts; `implementation` locks `repo + commit + uv.lock + CLI command`.
  - **Scripted mode:** Custom analyses or verification plots; `implementation` locks `repo + commit + uv.lock` plus the **content hash of the package's `scripts/` tree**, mechanically preventing silent code-vs-spec drift without relying on manual spec bumps.
- **Package roles:** `Source`, `Build`, and `Verify`.
  - `Verify` depends on `Build` (like a separate Nix derivation), so adding human-review plots, cross-checks, or later comparisons never changes the `Build` package's `pkg_id`.
- **No mutable status on Store packages:** Store packages carry no mutable lifecycle/adoption flags. Prominence/adoption is derived from downstream references, Delivery Zone links, Verify links, or optional external annotations.

## 3. Single-shot Draft lifecycle

- **Draft workspace (`<case>/drafts/`)** is a mutable, single-use build cradle where a Recipe (`spec.yaml` + optional `scripts/`) is authored and iterated.
- **Mid-way interrupts (before seal):** If the user clarifies or adds requirements while a Draft is active, edit `spec.yaml` and code directly in place inside the current Draft.
- **Auto-seal on completion:** Once the build succeeds and agent self-verification passes, the Draft seals immediately into an immutable package under `<case>/store/` and the Draft retires permanently (never reopened or reused).
- **Post-seal revisions:** Any correction or new clarification opens a **new Draft** (optionally seeded from the prior package's Recipe via `--from <pkg_id>`). Its `inputs` point directly to the shallow upstream packages (`<= 4` layers), never chaining onto the rejected sibling; an optional non-data `revised_from: <prev_pkg_id>` hint may cluster iterative variants in visualization without lengthening data lineage.

## 4. Physical layout (Option B: Case-scoped production + Project-scoped delivery timeline)

- **Case-scoped production (`<project>/<YYYY-MM-DD-case>/{drafts/, store/}`):**
  - Each case is 100% self-contained and independently freezable.
  - Messy per-case raw inputs stay inside `<case>/store/` as `Source` packages — never dumped into `<project>/registry/assets/`.
- **Cross-workdir reuse via Closure Copy:**
  - Reusing an upstream package from another case copies the target package and its upstream closure (with original `pkg_id`) into the new case's `store/`. Disk is cheap; self-containment and per-case freezability take priority over cross-case deduplication.
- **Project-scoped Delivery Zone (`<project>/deliveries/`):**
  - High-frequency human front door organized chronologically as a project delivery timeline.
  - Contains human-readable folders holding **Links** into `../<case>/store/<pkg_id>` (clean folder names without ugly hashes; traceability comes from the Link target + metadata) and a strictly factual `dispatch.yaml` send ledger (`channel`, `recipient`, `operator`, `sent_at`, `note`, portable relative target path + hash).
  - Delivery recording is the user's responsibility (triggered when the user sends artifacts externally via WeChat, email, etc.). Agents record only user-supplied send facts and must never infer scheme adoption or external project milestones from a send.
- **Project-scoped Narrative Registry (`<project>/registry/`):**
  - Low-frequency user-dictated context (`timeline.md` for macro external milestones such as 可研修编, 发改委更改, 国债补贴; `current/`; `assets/` for rare official received specs only).
  - Written strictly on user dictation (asynchronous; may lag days/weeks behind deliveries). Agents must never guess or fabricate external events.
  - Read-only visualization overlays `deliveries/` and `registry/timeline.md` on a single combined timeline.

## 5. Human front doors & first-class visualization

- Humans do not `cd` into `<case>/store/` or `<case>/drafts/` to inspect work.
- The human interfaces are:
  1. `<project>/deliveries/` in OS Explorer (direct access to delivered files and linked verification reports);
  2. **Delivery-first Star-Map + Timeline visualization** (inspired by `rengwu/wayfinder-maps` local declarative files: tracing backward `<= 4` layers from deliveries, folding/collapsing unreferenced prototype clusters, previewing HTML/PNG & `spec.yaml`);
  3. Agent/CLI queries and recipe/spec diffs.

## 6. Permanent freeze invariant (no migrate/convert ever)

- Whenever `workdir-workflow` introduces a new major format version, **all existing workdirs from prior versions (including all existing v1–v4 roots) are permanently frozen read-only**.
- **`workdir migrate`, `workdir convert`, or any automated legacy-format migration command will never be implemented.**
- When historical work needs to be revisited or reused under a newer version, an agent reads the frozen old workdir and explicitly re-ingests inputs / re-authors Recipes in the new version.
- This invariant must be codified in `AGENTS.md` (both `workdir-workflow` and `workdirs/`) and in an ADR.
