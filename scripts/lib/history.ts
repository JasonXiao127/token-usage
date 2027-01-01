import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ModelRow } from '../../shared/types.ts';
import type { HistoryDayFile, HistoryDayModel, HistoryIndex } from '../../shared/history.ts';

export const HISTORY_ROOT = 'public/data/history';
export const HISTORY_INDEX_PATH = `${HISTORY_ROOT}/index.json`;

const OC_SOURCE = { name: 'OpenCode Data', url: 'https://opencode.ai/data/' };
const OR_SOURCE = { name: 'OpenRouter rankings', url: 'https://openrouter.ai/rankings' };

export function historyFilePath(date: string, kind: 'combined' | 'oc' | 'or', root = HISTORY_ROOT): string {
  const [y, m] = date.split('-');
  const suffix = kind === 'combined' ? '' : `.${kind}`;
  return `${root}/${y}/${m}/${date}${suffix}.json`;
}

export function historyDateFromPath(file: string): string | null {
  const m = file.match(/(\d{4}-\d{2}-\d{2})(?:\.(?:oc|or))?\.json$/);
  return m?.[1] ?? null;
}

export function historyFileKind(file: string): 'combined' | 'oc' | 'or' {
  if (file.endsWith('.oc.json')) return 'oc';
  if (file.endsWith('.or.json')) return 'or';
  return 'combined';
}

function addOpt(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

function priceOf(m: ModelRow): { priceIn: number | null; priceOut: number | null; priceCached: number | null } {
  return {
    priceIn: m.meta.pricing?.input ?? m.meta.orPricing?.input ?? null,
    priceOut: m.meta.pricing?.output ?? m.meta.orPricing?.output ?? null,
    priceCached: m.meta.pricing?.cachedInput ?? m.meta.orPricing?.cachedInput ?? null,
  };
}

function ocSideFor(m: ModelRow, ocDate: string): HistoryDayModel['oc'] {
  if (!m.opencode) return null;
  const tokens = m.opencode.tokens.day;
  if (tokens == null || tokens <= 0) return null;
  const day = m.opencode.daily.find((d) => d.date === ocDate);
  return {
    tokens,
    users: day?.users ?? null,
    sessions: day?.sessions ?? null,
    costUsd: day?.costUsd ?? null,
    ids: (m.opencode.variants || []).map((v) => v.id),
  };
}

function orSideFor(m: ModelRow): HistoryDayModel['or'] {
  if (!m.openrouter) return null;
  const tokens = m.openrouter.tokens.day;
  if (tokens == null || tokens <= 0) return null;
  return {
    tokens,
    requests: m.openrouter.requests.day,
    prompt: m.openrouter.promptTokens.day,
    completion: m.openrouter.completionTokens.day,
    byok: m.openrouter.byokTokens.day,
    permas: (m.openrouter.variants || []).map((v) => v.permaslug),
  };
}

function toHistoryModel(m: ModelRow, ocDate: string, includeOc: boolean, includeOr: boolean): HistoryDayModel | null {
  const oc = includeOc ? ocSideFor(m, ocDate) : null;
  const or = includeOr ? orSideFor(m) : null;
  if (!oc && !or) return null;
  const price = priceOf(m);
  return {
    key: m.key,
    name: m.name,
    lab: m.lab,
    labName: m.labName,
    status: m.status,
    oc,
    or,
    combined: addOpt(oc?.tokens, or?.tokens),
    priceIn: price.priceIn,
    priceOut: price.priceOut,
    priceCached: price.priceCached,
  };
}

export interface RunHistoryInput {
  ocDate: string;
  orDate: string;
  generatedAt: string;
  opencodeAsOf: string;
  openrouterAsOf: string;
  ocDayTotal: number;
  orDayTotal: number;
  models: ModelRow[];
  match: {
    matched: number;
    opencodeOnly: number;
    openrouterOnly: number;
    opencodeCoverage: number | null;
    openrouterCoverage: number | null;
  };
}

function sourcesFor(input: RunHistoryInput) {
  return {
    opencode: {
      ...OC_SOURCE,
      asOf: input.opencodeAsOf,
      citation: `OpenCode Data (opencode.ai/data), as of ${input.opencodeAsOf}`,
    },
    openrouter: {
      ...OR_SOURCE,
      asOf: input.openrouterAsOf,
      license: 'CC BY 4.0',
    },
  };
}

/** Build the history file(s) for one collector run. One combined file when both
 * sources cover the same UTC day, else one source-only file per source date. */
export function buildHistoryForRun(input: RunHistoryInput): Array<{ kind: 'combined' | 'oc' | 'or'; file: HistoryDayFile }> {
  const sources = sourcesFor(input);
  if (input.ocDate === input.orDate) {
    const models: HistoryDayModel[] = [];
    for (const m of input.models) {
      const h = toHistoryModel(m, input.ocDate, true, true);
      if (h) models.push(h);
    }
    models.sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
    return [{
      kind: 'combined',
      file: {
        schemaVersion: 1,
        date: input.ocDate,
        ocDate: input.ocDate,
        orDate: input.orDate,
        archivedAt: input.generatedAt,
        partial: false,
        sources,
        totals: {
          opencode: input.ocDayTotal,
          openrouter: input.orDayTotal,
          combined: input.ocDayTotal + input.orDayTotal,
        },
        match: {
          matched: input.match.matched,
          opencodeOnly: input.match.opencodeOnly,
          openrouterOnly: input.match.openrouterOnly,
          opencodeCoverage: input.match.opencodeCoverage,
          openrouterCoverage: input.match.openrouterCoverage,
        },
        models,
      },
    }];
  }
  // Dates differ: write one source-only file per source date so no file
  // mislabels one source's day as the other's.
  const ocModels: HistoryDayModel[] = [];
  for (const m of input.models) {
    const h = toHistoryModel(m, input.ocDate, true, false);
    if (h) ocModels.push(h);
  }
  ocModels.sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
  const orModels: HistoryDayModel[] = [];
  for (const m of input.models) {
    const h = toHistoryModel(m, input.orDate, false, true);
    if (h) orModels.push(h);
  }
  orModels.sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
  return [
    {
      kind: 'oc',
      file: {
        schemaVersion: 1,
        date: input.ocDate,
        ocDate: input.ocDate,
        orDate: input.ocDate,
        archivedAt: input.generatedAt,
        partial: true,
        sources,
        totals: { opencode: input.ocDayTotal, openrouter: null, combined: input.ocDayTotal },
        match: {
          matched: 0,
          opencodeOnly: ocModels.length,
          openrouterOnly: 0,
          opencodeCoverage: input.match.opencodeCoverage,
          openrouterCoverage: null,
        },
        models: ocModels,
      },
    },
    {
      kind: 'or',
      file: {
        schemaVersion: 1,
        date: input.orDate,
        ocDate: input.orDate,
        orDate: input.orDate,
        archivedAt: input.generatedAt,
        partial: true,
        sources,
        totals: { opencode: null, openrouter: input.orDayTotal, combined: input.orDayTotal },
        match: {
          matched: 0,
          opencodeOnly: 0,
          openrouterOnly: orModels.length,
          opencodeCoverage: null,
          openrouterCoverage: input.match.openrouterCoverage,
        },
        models: orModels,
      },
    },
  ];
}

/** Backfill OC-only day files from detail daily arrays + index day totals.
 * Skips dates that already exist, dates after `maxDate` (the collector's
 * complete-day estimate), and today/future UTC days (partial data must
 * never be locked into an immutable file). Always marks partial
 * because only detail-backed models are included. */
export function buildOcBackfill(
  models: ModelRow[],
  indexDaily: Array<{ date: string; total: number }>,
  ctx: { generatedAt: string; opencodeAsOf: string; openrouterAsOf: string },
  skipDates: Set<string>,
  maxDate?: string,
): Array<{ kind: 'oc'; file: HistoryDayFile }> {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const totalByDate = new Map(indexDaily.map((d) => [d.date, d.total]));
  const dates = [...new Set(models.flatMap((m) => (m.opencode?.daily || []).map((d) => d.date)))].sort();
  const out: Array<{ kind: 'oc'; file: HistoryDayFile }> = [];
  for (const date of dates) {
    if (date >= todayUtc) continue;
    if (maxDate && date > maxDate) continue;
    if (skipDates.has(date)) continue;
    if (skipDates.has(`${date}.oc`)) continue;
    if (skipDates.has(`${date}.or`)) continue;
    const dayModels: HistoryDayModel[] = [];
    for (const m of models) {
      if (!m.opencode) continue;
      const pt = m.opencode.daily.find((d) => d.date === date);
      if (!pt || pt.tokens <= 0) continue;
      const price = priceOf(m);
      dayModels.push({
        key: m.key,
        name: m.name,
        lab: m.lab,
        labName: m.labName,
        status: m.status,
        oc: {
          tokens: pt.tokens,
          users: pt.users ?? null,
          sessions: pt.sessions ?? null,
          costUsd: pt.costUsd ?? null,
          ids: (m.opencode.variants || []).map((v) => v.id),
        },
        or: null,
        combined: pt.tokens,
        priceIn: price.priceIn,
        priceOut: price.priceOut,
        priceCached: price.priceCached,
      });
    }
    if (!dayModels.length) continue;
    dayModels.sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
    const total = totalByDate.get(date) ?? dayModels.reduce((s, m) => s + (m.combined ?? 0), 0);
    out.push({
      kind: 'oc',
      file: {
        schemaVersion: 1,
        date,
        ocDate: date,
        orDate: date,
        archivedAt: ctx.generatedAt,
        partial: true,
        sources: {
          opencode: { ...OC_SOURCE, asOf: ctx.opencodeAsOf, citation: `OpenCode Data (opencode.ai/data), as of ${ctx.opencodeAsOf}` },
          openrouter: { ...OR_SOURCE, asOf: ctx.openrouterAsOf, license: 'CC BY 4.0' },
        },
        totals: { opencode: total, openrouter: null, combined: total },
        match: { matched: 0, opencodeOnly: dayModels.length, openrouterOnly: 0, opencodeCoverage: null, openrouterCoverage: null },
        models: dayModels,
      },
    });
  }
  return out;
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Create `rel` atomically, failing instead of overwriting if it already exists.
 * A temp file is written in the same directory and hard-linked into place:
 * link(2) is an atomic exclusive create, unlike rename(2) which clobbers. */
async function writeExclusive(rel: string, data: string): Promise<boolean> {
  await fs.mkdir(path.dirname(rel), { recursive: true });
  const tmp = `${rel}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, data, { flag: 'wx' });
  try {
    await fs.link(tmp, rel);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function listHistoryFiles(root = HISTORY_ROOT): Promise<string[]> {
  const out: string[] = [];
  const index = `${root}/index.json`;
  async function walk(dir: string): Promise<void> {
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = (await fs.readdir(dir, { withFileTypes: true })) as Array<{ name: string; isDirectory(): boolean }>;
    } catch {
      return;
    }
    for (const e of entries) {
      const full = `${dir}/${e.name}`;
      if (e.isDirectory()) await walk(full);
      else if (e.name.endsWith('.json') && full !== index) out.push(full);
    }
  }
  await walk(root);
  return out.sort();
}

/** Every date that already has ANY history file on disk (combined, .oc or .or). */
export async function historyDatesOnDisk(root = HISTORY_ROOT): Promise<Set<string>> {
  const dates = new Set<string>();
  for (const f of await listHistoryFiles(root)) {
    const date = historyDateFromPath(f);
    if (date) dates.add(date);
  }
  return dates;
}

/** Cross-process per-date lock so two writers cannot both pass the "date is
 * free" check and create different kinds for the same date. */
async function acquireDateLock(root: string, date: string): Promise<() => Promise<void>> {
  const hash = crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 12);
  const lockPath = path.join(os.tmpdir(), `token-usage-history-${hash}-${date}.lock`);
  const started = Date.now();
  for (;;) {
    try {
      const fh = await fs.open(lockPath, 'wx');
      await fh.writeFile(`${process.pid}\n`);
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > 30_000) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > 5_000) {
        await fs.rm(lockPath, { force: true });
        continue;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  return async () => {
    await fs.rm(lockPath, { force: true });
  };
}

/** Write history files atomically; never overwrite or add a second file for a
 * date that already has any day file (the write-once rule is per date). */
export async function writeHistoryFiles(
  files: Array<{ kind: 'combined' | 'oc' | 'or'; file: HistoryDayFile }>,
  root = HISTORY_ROOT,
): Promise<Array<{ path: string; written: boolean }>> {
  const existingDates = await historyDatesOnDisk(root);
  const results: Array<{ path: string; written: boolean }> = [];
  for (const { kind, file } of files) {
    const rel = historyFilePath(file.date, kind, root);
    if (existingDates.has(file.date)) {
      results.push({ path: rel, written: false });
      continue;
    }
    const release = await acquireDateLock(root, file.date);
    try {
      const onDisk = await historyDatesOnDisk(root);
      if (onDisk.has(file.date)) {
        existingDates.add(file.date);
        results.push({ path: rel, written: false });
        continue;
      }
      const written = await writeExclusive(rel, JSON.stringify(file));
      existingDates.add(file.date);
      results.push({ path: rel, written });
    } finally {
      await release();
    }
  }
  return results;
}

/** Rebuild index.json from the day files on disk. */
export async function rebuildHistoryIndex(root = HISTORY_ROOT): Promise<{ entries: number }> {
  const indexPath = `${root}/index.json`;
  const files = await listHistoryFiles(root);
  const days = [];
  for (const f of files) {
    try {
      const raw = await fs.readFile(f, 'utf8');
      const d = JSON.parse(raw) as HistoryDayFile;
      if (d.schemaVersion !== 1 || !d.date || !Array.isArray(d.models)) continue;
      const rel = f.slice(root.length + 1);
      const hasOc = d.totals.opencode != null;
      const hasOr = d.totals.openrouter != null;
      days.push({
        date: d.date,
        file: `data/history/${rel}`,
        sources: [...(hasOc ? ['opencode' as const] : []), ...(hasOr ? ['openrouter' as const] : [])],
        partial: d.partial,
        totals: d.totals,
        modelCount: d.models.length,
      });
    } catch {
      continue;
    }
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  let previous: HistoryIndex | null = null;
  try {
    previous = JSON.parse(await fs.readFile(indexPath, 'utf8')) as HistoryIndex;
  } catch {
    /* first build */
  }
  const unchanged = previous?.schemaVersion === 1 && JSON.stringify(previous.days) === JSON.stringify(days);
  const index: HistoryIndex = {
    schemaVersion: 1,
    updatedAt: unchanged && previous?.updatedAt ? previous.updatedAt : new Date().toISOString(),
    days,
  };
  await fs.mkdir(root, { recursive: true });
  const tmp = `${indexPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(index));
  await fs.rename(tmp, indexPath);
  return { entries: days.length };
}

export async function historyDirBytes(root = HISTORY_ROOT): Promise<number> {
  let total = 0;
  for (const f of await listHistoryFiles(root)) {
    try {
      const st = await fs.stat(f);
      total += st.size;
    } catch {
      continue;
    }
  }
  try {
    total += (await fs.stat(`${root}/index.json`)).size;
  } catch {
    /* index may not exist yet */
  }
  return total;
}

/** Merge an OC-only and an OR-only file for the same date into one combined
 * day file. Both source files are trusted (they passed verify's schema checks
 * or came from the collector); model rows are joined on `key`. */
export function mergePartialDayFiles(oc: HistoryDayFile, or: HistoryDayFile): HistoryDayFile {
  const byKey = new Map<string, HistoryDayModel>();
  for (const m of oc.models) {
    byKey.set(m.key, { ...m, or: null, status: m.oc ? 'opencode-only' : m.status, combined: m.oc?.tokens ?? null });
  }
  for (const m of or.models) {
    const cur = byKey.get(m.key);
    if (!cur) {
      byKey.set(m.key, { ...m, oc: null, status: m.or ? 'openrouter-only' : m.status, combined: m.or?.tokens ?? null });
      continue;
    }
    const o = cur.oc;
    const r = m.or;
    cur.or = r;
    cur.combined = addOpt(o?.tokens ?? null, r?.tokens ?? null);
    cur.status = o && r ? 'matched' : o ? 'opencode-only' : 'openrouter-only';
    if (cur.priceIn == null) cur.priceIn = m.priceIn;
    if (cur.priceOut == null) cur.priceOut = m.priceOut;
    if (cur.priceCached == null) cur.priceCached = m.priceCached;
  }
  const models = [...byKey.values()].sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
  const opencode = oc.totals.opencode;
  const openrouter = or.totals.openrouter;
  const matched = models.filter((m) => m.oc && m.or).length;
  const opencodeOnly = models.filter((m) => m.oc && !m.or).length;
  const openrouterOnly = models.filter((m) => !m.oc && m.or).length;
  return {
    schemaVersion: 1,
    date: oc.date,
    ocDate: oc.ocDate,
    orDate: or.orDate,
    archivedAt: new Date().toISOString(),
    partial: false,
    sources: { opencode: oc.sources.opencode, openrouter: or.sources.openrouter },
    totals: { opencode, openrouter, combined: addOpt(opencode, openrouter) },
    match: {
      matched,
      opencodeOnly,
      openrouterOnly,
      opencodeCoverage: oc.match.opencodeCoverage,
      openrouterCoverage: or.match.openrouterCoverage,
    },
    models,
  };
}

export interface DedupeAction {
  date: string;
  /** files (relative to root) that will be kept (possibly a new combined file). */
  keep: string[];
  /** files (relative to root) that will be removed. */
  remove: string[];
  /** true when an .oc + .or pair is merged into a new combined file. */
  merged: boolean;
}

/** Find (and optionally repair) dates with more than one history file.
 * Repair policy: a combined file wins over any source-only file; an OC-only +
 * OR-only pair is merged into a combined file; otherwise the larger file wins.
 * In apply mode removed files are deleted (git history is the backup) and the
 * index is rebuilt. Dry run changes nothing. */
export async function dedupeHistory(
  opts: { apply?: boolean; root?: string } = {},
): Promise<{ actions: DedupeAction[]; removed: number; merged: number }> {
  const root = opts.root ?? HISTORY_ROOT;
  const files = await listHistoryFiles(root);
  const byDate = new Map<string, string[]>();
  for (const f of files) {
    const date = historyDateFromPath(f);
    if (!date) continue;
    const arr = byDate.get(date);
    if (arr) arr.push(f);
    else byDate.set(date, [f]);
  }
  const actions: DedupeAction[] = [];
  let removed = 0;
  let merged = 0;
  for (const date of [...byDate.keys()].sort()) {
    const group = byDate.get(date)!;
    if (group.length < 2) continue;
    const rel = (f: string) => f.slice(root.length + 1);
    const combined = group.filter((f) => historyFileKind(f) === 'combined');
    const ocs = group.filter((f) => historyFileKind(f) === 'oc');
    const ors = group.filter((f) => historyFileKind(f) === 'or');
    if (combined.length) {
      // Prefer the first combined file (there should only be one); drop the rest.
      const keep = combined.sort()[0]!;
      const drop = group.filter((f) => f !== keep);
      actions.push({ date, keep: [rel(keep)], remove: drop.map(rel), merged: false });
      if (opts.apply) {
        for (const f of drop) await fs.rm(f, { force: true });
        removed += drop.length;
      }
      continue;
    }
    if (ocs.length === 1 && ors.length === 1) {
      const [ocFile] = ocs;
      const [orFile] = ors;
      const oc = JSON.parse(await fs.readFile(ocFile!, 'utf8')) as HistoryDayFile;
      const or = JSON.parse(await fs.readFile(orFile!, 'utf8')) as HistoryDayFile;
      const target = historyFilePath(date, 'combined', root);
      actions.push({ date, keep: [rel(target)], remove: [rel(ocFile!), rel(orFile!)], merged: true });
      if (opts.apply) {
        const mergedFile = mergePartialDayFiles(oc, or);
        const written = await writeExclusive(target, JSON.stringify(mergedFile));
        if (!written) continue;
        await fs.rm(ocFile!, { force: true });
        await fs.rm(orFile!, { force: true });
        merged += 1;
        removed += 2;
      }
      continue;
    }
    // Same-kind or otherwise odd duplicates: keep the largest, remove the rest.
    const sized: Array<{ f: string; size: number }> = [];
    for (const f of group) {
      try {
        sized.push({ f, size: (await fs.stat(f)).size });
      } catch {
        sized.push({ f, size: 0 });
      }
    }
    sized.sort((a, b) => b.size - a.size || a.f.localeCompare(b.f));
    const keep = sized[0]!.f;
    const drop = group.filter((f) => f !== keep);
    actions.push({ date, keep: [rel(keep)], remove: drop.map(rel), merged: false });
    if (opts.apply) {
      for (const f of drop) await fs.rm(f, { force: true });
      removed += drop.length;
    }
  }
  if (opts.apply && actions.length) await rebuildHistoryIndex(root);
  return { actions, removed, merged };
}

export interface HistoryIssue {
  level: 'error' | 'warning';
  message: string;
}

/** Validate history files + index. Size guard: warn >200MB, fail >500MB. */
export async function verifyHistory(root = HISTORY_ROOT): Promise<{ issues: HistoryIssue[]; files: number; bytes: number }> {
  const issues: HistoryIssue[] = [];
  const files = await listHistoryFiles(root);
  const seenDates = new Map<string, string>();
  const today = new Date().toISOString().slice(0, 10);
  for (const f of files) {
    let d: HistoryDayFile;
    try {
      d = JSON.parse(await fs.readFile(f, 'utf8')) as HistoryDayFile;
    } catch (e) {
      issues.push({ level: 'error', message: `${f}: unreadable (${e instanceof Error ? e.message : String(e)})` });
      continue;
    }
    if (d.schemaVersion !== 1) issues.push({ level: 'error', message: `${f}: schemaVersion != 1` });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) issues.push({ level: 'error', message: `${f}: bad date ${d.date}` });
    if (d.date > today) issues.push({ level: 'error', message: `${f}: date in the future` });
    const expected = historyFilePath(d.date, historyFileKind(f), root);
    if (expected !== f) issues.push({ level: 'error', message: `${f}: filename does not match date/kind (expected ${expected})` });
    const prev = seenDates.get(d.date);
    if (prev) issues.push({ level: 'error', message: `${f}: duplicate date ${d.date} (also ${prev})` });
    else seenDates.set(d.date, f);
    if (!Array.isArray(d.models) || d.models.length === 0) {
      issues.push({ level: 'error', message: `${f}: no models` });
      continue;
    }
    for (const m of d.models) {
      if (!m.key || !m.name || !m.lab) {
        issues.push({ level: 'error', message: `${f}: model missing key/name/lab` });
        break;
      }
      const oc = m.oc?.tokens ?? null;
      const or = m.or?.tokens ?? null;
      if (oc == null && or == null) {
        issues.push({ level: 'error', message: `${f}: ${m.key} has neither OC nor OR tokens` });
        break;
      }
      if ((oc != null && oc < 0) || (or != null && or < 0)) {
        issues.push({ level: 'error', message: `${f}: ${m.key} negative tokens` });
        break;
      }
      const expectCombined = addOpt(oc, or);
      if (m.combined !== expectCombined) {
        issues.push({ level: 'error', message: `${f}: ${m.key} combined ${m.combined} != oc+or ${expectCombined}` });
        break;
      }
    }
  }
  // index consistency
  try {
    const index = JSON.parse(await fs.readFile(`${root}/index.json`, 'utf8')) as HistoryIndex;
    const indexed = new Set(index.days.map((e) => `${root}/${e.file.replace(/^data\/history\//, '')}`));
    const indexDates = new Map<string, string>();
    for (const f of files) {
      if (!indexed.has(f)) issues.push({ level: 'error', message: `${f}: missing from index.json (run rebuild)` });
    }
    for (const e of index.days) {
      const full = `${root}/${e.file.replace(/^data\/history\//, '')}`;
      if (!files.includes(full)) issues.push({ level: 'error', message: `index entry ${e.date} points at missing ${e.file}` });
      if (indexDates.has(e.date)) issues.push({ level: 'error', message: `index.json: duplicate entries for date ${e.date}` });
      else indexDates.set(e.date, e.file);
    }
    const sorted = [...index.days].sort((a, b) => a.date.localeCompare(b.date));
    if (JSON.stringify(sorted) !== JSON.stringify(index.days)) {
      issues.push({ level: 'error', message: `index.json days not sorted by date` });
    }
  } catch {
    if (files.length > 0) issues.push({ level: 'error', message: `index.json missing but ${files.length} day files exist` });
  }
  const bytes = await historyDirBytes(root);
  if (bytes > 500 * 1048576) issues.push({ level: 'error', message: `history ${(bytes / 1048576).toFixed(1)}MB exceeds 500MB budget` });
  else if (bytes > 200 * 1048576) issues.push({ level: 'warning', message: `history ${(bytes / 1048576).toFixed(1)}MB exceeds 200MB warning threshold` });
  return { issues, files: files.length, bytes };
}
