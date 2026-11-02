#!/usr/bin/env bun
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { Database } from 'bun:sqlite';
import { loadConfig } from '../core/config.ts';
import type { WorkdirConfig } from '../core/schema.ts';
import { deriveWorkdir, type DeliverableKind, type DerivedWorkdir } from '../core/derive.ts';
import { scanRoots } from './scanner.ts';
import { openEvents, latestTsByWorkdir, appendEvent, recentEvents, type EventRecord } from './events.ts';
import { addTag, rmTag, setArchived, setTitle } from '../core/mutate.ts';

// ---- SSE hub ----

interface SseClient {
  controller: ReadableStreamDefaultController<string>;
}

interface SseHub {
  clients: Set<SseClient>;
  broadcast(e: EventRecord): void;
}

function createHub(): SseHub {
  const clients = new Set<SseClient>();
  return {
    clients,
    broadcast(e) {
      const chunk = `data: ${JSON.stringify(e)}\n\n`;
      for (const c of clients) {
        try {
          c.controller.enqueue(chunk);
        } catch {
          clients.delete(c);
        }
      }
    },
  };
}

function sseStream(db: Database, hub: SseHub): Response {
  let client: SseClient;
  let hb: Timer;
  const stream = new ReadableStream<string>({
    start(controller) {
      client = { controller };
      hub.clients.add(client);
      for (const e of recentEvents(db, { limit: 30 }).reverse()) {
        controller.enqueue(`data: ${JSON.stringify(e)}\n\n`);
      }
      hb = setInterval(() => {
        try {
          controller.enqueue(': hb\n\n');
        } catch {
          // connection dead — cancel() will clean up
        }
      }, 25_000);
    },
    cancel() {
      clearInterval(hb);
      hub.clients.delete(client);
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  });
}

// ---- touch / meta ----

async function handleTouch(db: Database, hub: SseHub, id: string, req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  // Accept events for unknown/unscanned ids: a brand-new workdir is a valid event
  // target — the index is rebuilt per request, so the next read picks it up.
  const rec = appendEvent(db, {
    workdir: id,
    kind: typeof body?.kind === 'string' ? body.kind : 'rescanned',
    step: typeof body?.step === 'string' ? body.step : null,
    detail: typeof body?.detail === 'string' ? body.detail : null,
  });
  hub.broadcast(rec);
  return json({ ok: true, id: rec.id });
}

async function handleMeta(
  cfg: WorkdirConfig,
  db: Database,
  hub: SseHub,
  id: string,
  req: Request,
): Promise<Response> {
  const item = findIndexItem(cfg, db, id);
  if (!item) return json({ ok: false, error: 'not found' }, 404);
  const body = (await readJsonBody(req)) ?? {};
  // Same core mutations the CLI uses — one writer implementation, two front-ends.
  const fired: EventRecord[] = [];
  if (typeof body.title === 'string') {
    setTitle(item.dir, body.title);
    fired.push(appendEvent(db, { workdir: id, kind: 'title-changed', detail: body.title }));
  }
  if (Array.isArray(body.addTags)) {
    for (const t of body.addTags) {
      if (typeof t !== 'string') continue;
      addTag(item.dir, t);
      fired.push(appendEvent(db, { workdir: id, kind: 'tags-changed', detail: `add:${t}` }));
    }
  }
  if (Array.isArray(body.rmTags)) {
    for (const t of body.rmTags) {
      if (typeof t !== 'string') continue;
      rmTag(item.dir, t);
      fired.push(appendEvent(db, { workdir: id, kind: 'tags-changed', detail: `rm:${t}` }));
    }
  }
  if (typeof body.archived === 'boolean') {
    setArchived(item.dir, body.archived);
    fired.push(appendEvent(db, { workdir: id, kind: 'archived-changed', detail: String(body.archived) }));
  }
  for (const e of fired) hub.broadcast(e);
  return json({ ok: true, fired: fired.length });
}


const PKG_ROOT = join(dirname(import.meta.dir), '..');
const WEB_ROOT = join(PKG_ROOT, 'src', 'web');
const VENDOR_ROOT = join(PKG_ROOT, 'vendor');

interface Card {
  id: string;
  root: string;
  project?: string;
  title: string;
  tags: string[];
  status: string;
  format: string;
  stepsTotal: number;
  stepsDone: number;
  lastActivity: string | null;
  drift: string[];
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function buildIndex(cfg: WorkdirConfig, db: Database): Array<{ root: string; dir: string; wd: DerivedWorkdir; project?: string }> {
  const latestByWorkdir = latestTsByWorkdir(db);
  return scanRoots(cfg).map((wd) => ({
    root: wd.rootName,
    dir: wd.dir,
    project: wd.project,
    wd: deriveWorkdir(wd.id, wd.parsed, {
      workdirRoot: wd.dir,
      latestEventTs: latestByWorkdir.get(wd.id) ?? latestByWorkdir.get(wd.dirName) ?? null,
      activeDays: cfg.activeDays,
    }),
  }));
}

function toCard(root: string, wd: DerivedWorkdir, project?: string): Card {
  return {
    id: wd.id,
    root,
    project,
    title: wd.title,
    tags: wd.tags,
    status: wd.status,
    format: wd.format,
    stepsTotal: wd.steps.length,
    stepsDone: wd.steps.filter((s) => s.status === 'done').length,
    lastActivity: wd.lastActivity,
    drift: wd.drift,
  };
}


function listWorkdirs(cfg: WorkdirConfig, db: Database, params: URLSearchParams): Card[] {
  const status = params.get('status');
  const tag = params.get('tag');
  const q = params.get('q');
  const since = params.get('since');
  const sinceMs = since ? new Date(since).getTime() : NaN;

  let items = buildIndex(cfg, db);
  if (status) items = items.filter((i) => i.wd.status === status);
  if (tag) items = items.filter((i) => i.wd.tags.includes(tag));
  if (q) {
    const needle = q.toLowerCase();
    items = items.filter((i) =>
      [i.wd.id, i.wd.title, ...i.wd.tags, ...i.wd.steps.map((s) => s.description)]
        .join('\n')
        .toLowerCase()
        .includes(needle),
    );
  }
  if (!Number.isNaN(sinceMs)) {
    items = items.filter(
      (i) => i.wd.lastActivity !== null && new Date(i.wd.lastActivity!).getTime() >= sinceMs,
    );
  }
  return items.map((i) => toCard(i.root, i.wd, i.project));
}

function detailWorkdir(cfg: WorkdirConfig, db: Database, id: string): Record<string, unknown> | null {
  const item = buildIndex(cfg, db).find((i) => i.wd.id === id);
  if (!item) return null;
  const wd = item.wd;
  // Every step output (intermediate + terminal), stat'ed on disk for the batch panel.
  const deliverables = assignBatches(
    wd.steps.flatMap((step) =>
      step.outputs.map((out) => ({
        step: step.id,
        path: out.path,
        kind: out.kind,
        mtime: mtimeFallback(outputAbsPath(item.dir, step.id, out.path)),
      })),
    ),
  );
  return {
    id: wd.id,
    project: item.project,
    title: wd.title,
    tags: wd.tags,
    status: wd.status,
    format: wd.format,
    drift: wd.drift,
    notes: wd.notes,
    steps: wd.steps,
    edges: wd.edges,
    deliverables,
  };
}

// ---- mtime batch clustering (detail deliverables panel) ----

/** consecutive deliverable mtimes further apart than this start a new batch (2h) */
export const BATCH_GAP_MS = 7_200_000;

export interface BatchedEntry {
  step: string;
  path: string;
  kind: DeliverableKind;
  mtime: string | null;
  batch: number;
}

/**
 * Pure clustering: entries with a real mtime are sorted newest-first and split
 * into batches whenever the gap to the previous entry exceeds BATCH_GAP_MS
 * (batch 0 = newest cluster). Entries whose file is missing (mtime null) get
 * batch -1 and sort last.
 */
export function assignBatches(entries: Array<Omit<BatchedEntry, 'batch'>>): BatchedEntry[] {
  const stamped = entries
    .filter((e): e is Omit<BatchedEntry, 'batch'> & { mtime: string } => e.mtime !== null)
    .sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  const out: BatchedEntry[] = [];
  let batch = 0;
  let prevMs = Number.NaN;
  for (const e of stamped) {
    const ms = Date.parse(e.mtime);
    if (!Number.isNaN(prevMs) && prevMs - ms > BATCH_GAP_MS) batch++;
    out.push({ ...e, batch });
    prevMs = ms;
  }
  for (const e of entries) {
    if (e.mtime === null) out.push({ ...e, batch: -1 });
  }
  return out;
}

// ---- deliverables feed ----

interface DeliverableRow {
  workdir: string;
  step: string;
  path: string;
  kind: DeliverableKind;
  terminal: boolean;
  ts: string;
  /** absolute filesystem path, for reveal/open/copy */
  abs: string;
}

const toFwd = (p: string): string => p.replace(/\\/g, '/');

function pathInside(dir: string, abs: string): boolean {
  const d = normalize(resolve(dir)).replace(/\\/g, '/').replace(/\/+$/, '');
  const a = normalize(abs).replace(/\\/g, '/');
  return a === d || a.startsWith(d + '/');
}

function findIndexItem(cfg: WorkdirConfig, db: Database, id: string) {
  return buildIndex(cfg, db).find((i) => i.wd.id === id) ?? null;
}

function outputAbsPath(workdirDir: string, stepId: string, outPath: string): string {
  const p = toFwd(outPath);
  return isAbsolute(p) || /^[a-zA-Z]:/.test(p) ? p : resolve(workdirDir, stepId, p);
}

function mtimeFallback(abs: string): string | null {
  try {
    return statSync(abs).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * Cross-workdir, date-sorted feed of terminal outputs + publish/ artifacts.
 * `kind` semantics: absent/empty -> terminal or report; `all` -> every output
 * (incl. intermediates); a concrete kind -> only that kind.
 */
function deliverablesFeed(cfg: WorkdirConfig, db: Database, params: URLSearchParams): DeliverableRow[] {
  const kind = params.get('kind') ?? '';
  const workdir = params.get('workdir') ?? '';
  const since = params.get('since') ?? '';
  const sinceMs = since ? new Date(since).getTime() : NaN;

  const rows: DeliverableRow[] = [];
  for (const item of buildIndex(cfg, db)) {
    if (workdir && item.wd.id !== workdir) continue;
    for (const step of item.wd.steps) {
      for (const out of step.outputs) {
        const includeAll = kind === 'all';
        const inDefault = out.terminal || out.kind === 'report';
        if (!includeAll && kind === '' && !inDefault) continue;
        if (!includeAll && kind !== '' && out.kind !== kind) continue;

        const abs = outputAbsPath(item.dir, step.id, out.path);
        const ts = step.updated ?? mtimeFallback(abs);
        if (!ts) continue;
        if (!Number.isNaN(sinceMs) && new Date(ts).getTime() < sinceMs) continue;

        rows.push({
          workdir: item.wd.id,
          step: step.id,
          path: out.path,
          kind: out.kind,
          terminal: out.terminal,
          ts,
          abs,
        });
      }
    }
  }
  rows.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
  return rows;
}

// ---- file serving ----

const MIME: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.zip': 'application/zip',
};

function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

function serveFile(cfg: WorkdirConfig, db: Database, id: string, rawPath: string, params: URLSearchParams): Response {
  let decodedId: string;
  try {
    decodedId = decodeURIComponent(id);
  } catch {
    return json({ ok: false, error: 'bad id' }, 400);
  }
  const item = findIndexItem(cfg, db, decodedId);
  if (!item) return json({ ok: false, error: 'workdir not found' }, 404);

  let rel: string;
  try {
    rel = toFwd(decodeURIComponent(rawPath));
  } catch {
    return json({ ok: false, error: 'bad path' }, 400);
  }
  if (rel.startsWith('/') || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    return json({ ok: false, error: 'bad path' }, 400);
  }
  const abs = resolve(item.dir, rel);
  if (!pathInside(item.dir, abs)) {
    return json({ ok: false, error: 'path escapes workdir' }, 400);
  }

  let data: Uint8Array;
  try {
    data = readFileSync(abs);
  } catch {
    return json({ ok: false, error: 'file not found' }, 404);
  }

  const headRaw = params.get('head');
  let body: Uint8Array = data;
  if (headRaw !== null) {
    const n = Number(headRaw);
    if (!Number.isFinite(n)) return json({ ok: false, error: 'bad head' }, 400);
    body = data.subarray(0, Math.min(65_536, Math.max(1, Math.trunc(n))));
  }

  const headers: Record<string, string> = { 'content-type': mimeFor(abs) };
  if (params.get('download') !== null) {
    headers['content-disposition'] = `attachment; filename="${basename(abs)}"`;
  }
  return new Response(body, { headers });
}

// ---- reveal / open teleport ----

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Resolve the target of a reveal/open request to an absolute path confined to a scan root. */
function resolveTeleportPath(cfg: WorkdirConfig, db: Database, body: Record<string, unknown> | null): string | null {
  const rawPath = typeof body?.path === 'string' ? body.path : null;
  if (!rawPath || rawPath.trim() === '') return null;
  const p = toFwd(rawPath.trim());

  const underARoot = (abs: string): string | null => {
    for (const rootPath of Object.values(cfg.roots)) {
      if (pathInside(rootPath, abs)) return abs;
    }
    return null;
  };

  if (isAbsolute(p) || /^[a-zA-Z]:/.test(p)) {
    return underARoot(resolve(p));
  }

  // workdir-relative path (cross-page shape: {workdir, path})
  const workdir = typeof body?.workdir === 'string' ? body.workdir : null;
  if (workdir) {
    const item = findIndexItem(cfg, db, workdir);
    if (!item) return null;
    const abs = resolve(item.dir, p);
    if (!pathInside(item.dir, abs)) return null;
    return underARoot(abs);
  }

  return underARoot(resolve(p));
}

function spawnDetached(cmd: string, args: string[]): void {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

/** OS side-effect seam — tests inject a recorder instead of spawning real windows. */
export type SpawnFn = (cmd: string, args: string[]) => void;

async function handleTeleport(cfg: WorkdirConfig, db: Database, req: Request, mode: 'reveal' | 'open', spawnFn: SpawnFn): Promise<Response> {
  const body = await readJsonBody(req);
  const abs = resolveTeleportPath(cfg, db, body);
  if (!abs) return json({ ok: false, error: 'path must resolve under a configured root' }, 400);
  if (mode === 'reveal') spawnFn('explorer.exe', ['/select,', abs]);
  else spawnFn('cmd', ['/c', 'start', '', abs]);
  return json({ ok: true });
}


const STATIC_ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/workdir.html': { file: 'workdir.html', type: 'text/html; charset=utf-8' },
  '/workdir.js': { file: 'workdir.js', type: 'text/javascript; charset=utf-8' },
  '/deliverables': { file: 'deliverables.html', type: 'text/html; charset=utf-8' },
  '/deliverables.html': { file: 'deliverables.html', type: 'text/html; charset=utf-8' },
  '/deliverables.js': { file: 'deliverables.js', type: 'text/javascript; charset=utf-8' },
};

function serveStatic(pathname: string): Response {
  const asset = STATIC_ASSETS[pathname];
  if (!asset) return new Response('not found', { status: 404 });
  try {
    return new Response(readFileSync(join(WEB_ROOT, asset.file)), {
      headers: { 'content-type': asset.type },
    });
  } catch {
    return new Response('not found', { status: 404 });
  }
}

function serveVendor(pathname: string): Response {
  const name = pathname.slice('/vendor/'.length);
  if (!name || name.includes('..') || name.includes('\\') || name.includes('/')) {
    return new Response('not found', { status: 404 });
  }
  try {
    return new Response(readFileSync(join(VENDOR_ROOT, name)), {
      headers: { 'content-type': 'text/javascript; charset=utf-8' },
    });
  } catch {
    return new Response('not found', { status: 404 });
  }
}


async function handle(req: Request, cfg: WorkdirConfig, db: Database, hub: SseHub, spawnFn: SpawnFn): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/workdirs') {
    return json(listWorkdirs(cfg, db, url.searchParams));
  }
  if (req.method === 'GET' && pathname === '/api/deliverables') {
    return json(deliverablesFeed(cfg, db, url.searchParams));
  }
  if (req.method === 'GET') {
    const detail = /^\/api\/workdirs\/([^/]+)$/.exec(pathname);
    if (detail) {
      const result = detailWorkdir(cfg, db, decodeURIComponent(detail[1]));
      return result ? json(result) : json({ ok: false, error: 'not found' }, 404);
    }
    const file = /^\/api\/workdirs\/([^/]+)\/files\/(.+)$/.exec(pathname);
    if (file) return serveFile(cfg, db, file[1], file[2], url.searchParams);
  }
  if (req.method === 'POST' && pathname === '/api/reveal') {
    return handleTeleport(cfg, db, req, 'reveal', spawnFn);
  }
  if (req.method === 'POST' && pathname === '/api/open') {
    return handleTeleport(cfg, db, req, 'open', spawnFn);
  }
  if (req.method === 'GET' && pathname === '/api/events') {
    const since = url.searchParams.get('since') ?? undefined;
    const limitRaw = Number(url.searchParams.get('limit'));
    return json(recentEvents(db, { since, limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 100 }));
  }
  if (req.method === 'GET' && pathname === '/api/events/stream') {
    return sseStream(db, hub);
  }
  if (req.method === 'POST') {
    const touchM = /^\/api\/workdirs\/([^/]+)\/touch$/.exec(pathname);
    if (touchM) return handleTouch(db, hub, decodeURIComponent(touchM[1]), req);
    const metaM = /^\/api\/workdirs\/([^/]+)\/meta$/.exec(pathname);
    if (metaM) return handleMeta(cfg, db, hub, decodeURIComponent(metaM[1]), req);
  }
  if (pathname.startsWith('/api/')) {
    return json({ ok: false, error: 'not found' }, 404);
  }
  if (pathname.startsWith('/vendor/')) {
    return serveVendor(pathname);
  }
  if (pathname === '/workdir.html' || pathname.startsWith('/w/')) {
    return serveStatic('/workdir.html');
  }
  return serveStatic(pathname);
}

export interface ServeOptions {
  configPath?: string;
  config?: WorkdirConfig;
  eventsDbPath?: string;
  /** OS side-effect seam: tests inject a recorder; production uses the real spawn */
  spawnFn?: SpawnFn;
}

export interface WorkdirServer {
  port: number;
  server: ReturnType<typeof Bun.serve>;
  db: Database;
  stop: () => void;
}

export function startServer(opts: ServeOptions = {}): WorkdirServer {
  const cfg = opts.config ?? loadConfig(opts.configPath);
  const db = openEvents(opts.eventsDbPath ?? join(PKG_ROOT, 'data', 'events.db'));
  const hub = createHub();
  const spawnFn = opts.spawnFn ?? spawnDetached;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: cfg.port,
    fetch: (req) => handle(req, cfg, db, hub, spawnFn),
  });
  return {
    port: server.port,
    server,
    db,
    stop: () => {
      server.stop(true);
      db.close();
    },
  };
}

function main(): void {
  const argv = process.argv.slice(2).filter((a) => a !== 'serve');
  let configPath: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configPath = argv[++i];
    else if (argv[i] === '--port') port = Number(argv[++i]);
  }
  const cfg = loadConfig(configPath);
  if (port !== undefined && !Number.isNaN(port)) cfg.port = port;
  const { port: boundPort } = startServer({ config: cfg });
  console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${boundPort}` }));
}

if (import.meta.main) main();
