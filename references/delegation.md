# Accept an explicit delegation once

Use on the **named executor**, for a request that identifies the sealed record for each Recipe Input Slot. For a Current Slot, a previous dispatch, an ambiguous Project, version or deliverable, stop at **received** and name what still needs selecting. Acceptance reserves one Case; it neither opens it nor authorizes a run, disconnection or publication of unrelated material.

## Keep one local original

Use the following operations in a private persistent Bun JS session on the executor. Bind values as data, never as shell or SQL text. All receiving sessions for this executor use the **same** absolute `file` on durable local storage in a private Agent directory outside workdirs, checkouts, caches, shared mounts and session scratch. Keep this ledger and execution evidence across reconnects and index cleanup. Never send them to RustFS. Only `wpkg` may write managed workdir state.

**Provision once**, before receiving any messages. Record the file location and stable configured `executor` hostId with the Agent's local operating settings. Use owner-only permissions (private ACL on Windows). Never initialize on a retry, after loss, or as a way around an open error.

```js
import { openSync, closeSync } from 'node:fs'
import { Database } from 'bun:sqlite'
closeSync(openSync(file, 'wx', 0o600))
const init = new Database(file, { readwrite: true, create: false })
init.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
  CREATE TABLE owner(host TEXT PRIMARY KEY NOT NULL);
  CREATE TABLE receipt(n INTEGER PRIMARY KEY, k TEXT NOT NULL UNIQUE,
    original TEXT NOT NULL, session TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE event(n INTEGER PRIMARY KEY, k TEXT NOT NULL REFERENCES receipt(k),
    kind TEXT NOT NULL, detail TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE UNIQUE INDEX once ON event(k,kind) WHERE kind IN ('accepted','started');
  CREATE UNIQUE INDEX reservation ON event(json_extract(detail,'$.caseName'))
    WHERE kind='accepted';`)
init.query('INSERT INTO owner VALUES (?)').run(executor)
init.exec('COMMIT')
init.close()
```

## Look up before selecting

Open the original on every new session. Use the channel and account identifiers, `kind` (`message` or `request`) and `id` (original message ID or caller's stable request number) as nonempty strings. A resend uses the **original** tuple, not its new transport ID. Keep the named executor on the sender's copy too; route all retries there. Missing identity or uncertainty about which machine received it requires clarification, not a new number.

```js
import { Database } from 'bun:sqlite'
const db = new Database(file, { readwrite: true, create: false, strict: true })
db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
if (db.query('SELECT host FROM owner').get()?.host !== executor) throw Error('Wrong ledger')
const key = JSON.stringify([channel, account, kind, id])
const lookup = db.query('SELECT * FROM receipt WHERE k=?')
const history = db.query('SELECT * FROM event WHERE k=? ORDER BY n')
const append = db.query('INSERT INTO event(k,kind,detail) VALUES (?,?,?)')
```

**Status or uncertain delivery:** read `lookup.get(key)` and `history.all(key)` only. Return the accepted snapshot and subsequent state or result, or the outstanding question if only received. No receipt on an uncertain lookup, unreadable ledger, wrong host, failed transaction or indeterminate commit → report **unknown**; reconcile against the original executor and sender. Never infer absence from RustFS, an empty directory, a timeout or a missing reply.

**Delivery:** use `original` = the exact original task text including all structured instructions, not a paraphrase, timestamped wrapper or regenerated selection. Preserve its original `session` separately. The task must contain no credentials or payload files. For a structured message retain its stable original serialization on the sender and reuse that string on retries. Only process as a first delivery when the authoritative ledger is available and there is no unresolved prior attempt.

```js
const disposition = db.transaction(() => {
  const prior = lookup.get(key)
  if (prior) {
    if (prior.original === original) return 'replay'
    append.run(key, 'conflict', JSON.stringify({ session, original }))
    return 'conflict'
  }
  db.query('INSERT INTO receipt(k,original,session) VALUES (?,?,?)').run(key, original, session)
  return 'received'
}).immediate()
```

- `replay`: return status as above, even if the first session is still preparing. **Stop.** No second selection, Case, worker or run.
- `conflict`: retain both messages; report the differing instructions without changing the original task. **Stop.** Changed parameters require a distinct request.
- `received`: only this session proceeds. Compare earlier requests (`db.query('SELECT k,original FROM receipt WHERE n < ? ORDER BY n DESC').iterate(lookup.get(key).n)`) for the same work, including another number or wording. Compare Project, input selections, constraints and deliverables, not just text. Ask about any suspected duplicate before acceptance. Record the answer with `append.run(key,'clarification',JSON.stringify(answer))`, including the answering message identity and prior key. If confirmed a retry under a new number, append `append.run(key,'duplicate',JSON.stringify({priorKey}))`; return the prior task's status now and on future lookups. Never accept this number. For an explicitly new experiment record the authorization; never edit the prior row. Do not disclose other accounts' requests.

To resolve a pending question, continue the **original** received request with the separately attributed answer, not a replacement message under the same number. If the receiving session disappeared, establish the original state and owner before continuing; never take over an interrupted computation.

## Pin every edge before accepting

1. Capture the agreed `project`, `constraints` (Recipe, parameters, tool versions and other limits), `deliverables` (names, roles and required files, including terminal Verify), and `basis` (the explicit selection and any clarification or recomputation authority). Separate user requirements from executor choices. Check the complete set of Recipe slots against the request. For each direct slot make one `roots` entry `{slot, hostId, pkgId, recordId, path?}`. Both IDs are full lowercase `sha256:` values; omit `path` only for the whole output tree. A name, a prefix, a Package ID alone, a matching result or a `pkg trace` node cannot identify a record.
2. Use trusted `wpkg` evidence, including for a selection not yet published. On the origin, use the saved successful `pkg verify --json` result for the exact Case and record; if onboarding is necessary, [meet its preconditions first](../commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence). Check `data.pkgId` and `data.recordId` against the selection; resolve any issue or unchecked scope affecting the chain. Use `data.records`, **not** a lookup by Package ID. For each reachable row retain `{role, pkgId, recordId, origin: manifest.origin, inputs: manifest.inputs}`. Each upstream input has the same shape as a root, including the optional path. Confirm each selected path matches an `out/<path>` file or directory prefix in the **target** row's `manifest.files`. Preserve the original host and location, not a copy's path. Send only this binding metadata with the task, not the file trees, unrelated Project references, local evidence paths or secrets.
3. On the executor, walk the supplied `records` projections from every root to Source. Run this only with the verified path evidence above. An error means **received, not accepted**: report the affected slot chain and ask for the exact evidence or a corrected request. Verify is terminal evidence only. Do not merge two records for one Package ID to fit a Case.

```js
const byId = new Map()
for (const row of records) {
  byId.set(row.recordId, byId.has(row.recordId) ? null : row)
}
const pinned = new Map()
const visiting = new Set()
const full = /^sha256:[0-9a-f]{64}$/
function walk(edges, chain) {
  const slots = new Set()
  for (const {slot, hostId, pkgId, recordId, path} of edges) {
    const here = [...chain, slot]
    const fail = why => { throw Error(`${here.join(' -> ')}: ${why}`) }
    if (!slot || slots.has(slot)) fail('missing or repeated slot')
    slots.add(slot)
    if (!hostId || !full.test(pkgId) || !full.test(recordId)) fail('need origin and both exact IDs')
    if (path !== undefined && (typeof path !== 'string' || /[\\\0]/.test(path) ||
        path.split('/').some(p => !p || p === '.' || p === '..'))) fail('invalid output path')
    if (visiting.has(recordId)) fail('cycle')
    const prior = pinned.get(pkgId)
    if (prior) {
      if (prior.record.recordId !== recordId || prior.record.origin.hostId !== hostId)
        fail(`incompatible with ${prior.chain.join(' -> ')}: ${prior.record.recordId} vs ${recordId}`)
      continue
    }
    const record = byId.get(recordId)
    if (!record || record.pkgId !== pkgId || record.origin?.hostId !== hostId)
      fail('missing, ambiguous or mismatched record evidence')
    if (!['source','build'].includes(record.role)) fail('not a compute input')
    if (!Array.isArray(record.inputs) || (record.role === 'source' && record.inputs.length)) fail('invalid inputs')
    pinned.set(pkgId, { record, chain: here })
    visiting.add(recordId)
    walk(record.inputs, here)
    visiting.delete(recordId)
  }
}
walk(roots, [])
```

Union shared upstream rows only when the projections agree exactly; keep **all** incoming slot edges. A path narrows consumption, never verification of the package. If evidence is incomplete, record the question with `append.run(key,'waiting-selection',JSON.stringify(question))`. Start a fresh walk after clarification.

## Commit one reservation, then reply

Use the executor's confirmed absolute `workdirs` root, validated single-name Project and executor-local date. Reserve a fresh dated name; leave the directory absent. Do not call `case new` to hold a place. A collision or unknown occupant blocks this reservation; never reuse it. Run only after resolving all questions above.

```js
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
const now = new Date()
const day = [now.getFullYear(), now.getMonth()+1, now.getDate()].map(n => String(n).padStart(2,'0')).join('-')
const caseName = `${day}-job-${crypto.randomUUID().replaceAll('-','').slice(0,20)}`
const snapshot = { executor, workdirs, project, caseName, constraints, deliverables, basis,
  roots, records: Array.from(pinned.values(), item => item.record) }
const accepted = db.transaction(() => {
  if (lookup.get(key)?.original !== original) throw Error('Original request differs')
  if (db.query("SELECT 1 FROM event WHERE k=? AND kind='duplicate'").get(key)) throw Error('Use prior request')
  if (db.query("SELECT 1 FROM event WHERE k=? AND kind='accepted'").get(key)) return false
  if (lstatSync(join(workdirs, project, caseName), {throwIfNoEntry:false})) throw Error('Occupied Case')
  append.run(key, 'accepted', JSON.stringify(snapshot))
  return true
}).immediate()
const events = history.all(key)
const lock = JSON.parse(events.find(e => e.kind === 'accepted').detail)
```

Only after commit and successful readback reply with key, executor, Project, reserved Case, selection basis, each exact slot reference and path, and current blockers. Use **only `lock`** thereafter, including across midnight. `accepted === false` means return the original state only. A lost commit response goes through status lookup, never a blind second reservation.

- **Accepted, waiting for materials:** append `append.run(key,'materials',JSON.stringify(finding))` with target, observation time, chain, exact reference and reason (not published, missing, denied, offline or unverified). Recheck only that binding. A later Slot change or available alternative has no effect. On mismatching bytes or binding, stop and retain expected versus observed IDs, paths, digests and evidence. No fallback or recomputation.
- **Not yet safe to disconnect:** acceptance alone never permits opening a partial Case or starting work. Require independent readiness of the named session, publication and executor verification of every locked dependency, whole direct packages local, and complete atomic Case opening at the reservation. Reconcile an existing destination against original opening evidence, never directory presence.
- **Execution:** only the owning session, after readiness, may claim a start with `append.run(key,'started',JSON.stringify({session,caseName:lock.caseName}))`. Only a confirmed successful insert permits starting; an existing start or uncertainty is not permission to retry. No automatic resume or machine switch. Keep separate append-only events for computation, Push, handoff and reply; read them in `n` order. Persist each agreed result's exact references and files before replying. A lost reply changes none of these facts.
- **Explicit recomputation:** require a new request number, fresh accepted Case and a real [Draft run and Seal](../commands/workdir-run-draft.md) there. Save the process audit (executor, session, command, actual tools, times and exit), run and Seal JSON outside the Draft with the request. Match Case, Draft, run outputs and adopted witness, and trace actual sealed bindings through intermediates back to every locked slot, including paths. Append the evidence and comparisons to the computation event. Identical bytes can follow fresh execution; a start claim, Store hit, Seal or self-check alone cannot prove it. Report missing or contradictory evidence instead of claiming completion.
