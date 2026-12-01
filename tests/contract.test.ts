// The built bundle against the real claude-core: manifest validation, loading dist/index.js through
// core's loader (real ctx.db guard, real ActionRegistry), and one action call end to end.
// Needs a claude-core checkout with node_modules: CLAUDE_CORE_DIR, default ../Claude. Skipped without one.
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DS, FakeNotion, SAM, AVA, TOKEN } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..');
const CORE = resolve(process.env.CLAUDE_CORE_DIR ?? join(ROOT, '..', 'Claude'));
const hasCore = existsSync(join(CORE, 'src', 'modules', 'loader.ts')) && existsSync(join(CORE, 'node_modules', 'zod'));

describe.skipIf(!hasCore)('contract with claude-core', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('module.json passes core\'s manifest check and fits this core\'s API', async () => {
    const { parseManifest, satisfiesCoreApi, validateModuleConfig } = await import(join(CORE, 'src/modules/manifest.ts'));
    const m = parseManifest(JSON.parse(readFileSync(join(ROOT, 'module.json'), 'utf8')));
    expect(satisfiesCoreApi(m.coreApi)).toBe(true);
    expect(validateModuleConfig(m, { data_source_id: DS, user_id: AVA, poll_seconds: 60, done_statuses: ['Done'] })).toBeNull();
    expect(validateModuleConfig(m, {})).toBeNull();
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(m.version).toBe(pkg.version);
  });

  it('dist/index.js is up to date with src/', () => {
    const out = mkdtempSync(join(tmpdir(), 'nt-build-'));
    execFileSync(process.execPath, ['-e', `
      const { build } = require(${JSON.stringify(join(ROOT, 'node_modules/esbuild'))});
      build({ entryPoints: [${JSON.stringify(join(ROOT, 'src/index.ts'))}], outfile: ${JSON.stringify(join(out, 'index.js'))}, bundle: true, format: 'esm',
        platform: 'node', target: 'node22', legalComments: 'none', banner: { js: '// Built from src/ by \`npm run build\`. Do not edit by hand.' }, logLevel: 'silent' });
    `]);
    expect(readFileSync(join(out, 'index.js'), 'utf8')).toBe(readFileSync(join(ROOT, 'dist/index.js'), 'utf8'));
  });

  it('core loads dist/index.js, registers the actions, and an action runs through core\'s registry', async () => {
    const { loadModules } = await import(join(CORE, 'src/modules/loader.ts'));
    const { ActionRegistry } = await import(join(CORE, 'src/actions/registry.ts'));
    const { openDb } = await import(join(CORE, 'src/db.ts'));

    const sha = 'a'.repeat(40);
    const modulesDir = mkdtempSync(join(tmpdir(), 'nt-mods-'));
    chmodSync(modulesDir, 0o755);
    const dir = join(modulesDir, `notion-tasks@${sha}`);
    mkdirSync(join(dir, 'dist'), { recursive: true, mode: 0o755 });
    for (const f of ['module.json', 'package.json', 'dist/index.js']) {
      cpSync(join(ROOT, f), join(dir, f));
      chmodSync(join(dir, f), 0o644);
    }
    chmodSync(dir, 0o755);
    chmodSync(join(dir, 'dist'), 0o755);

    const n = new FakeNotion();
    globalThis.fetch = n.fetch;
    const task = n.addTask({ title: 'Contract' });
    n.addComment(task, SAM, 'hi', [AVA]);

    const db = openDb(join(mkdtempSync(join(tmpdir(), 'nt-db-')), 'state.db'));
    const registry = new ActionRegistry();
    const alerts: string[] = [];
    const events: unknown[] = [];
    const res = await loadModules(
      { modules: [{ name: 'notion-tasks', tag: 'v0.1.0', sha, config: { data_source_id: DS, poll_seconds: 3600 } }] },
      { modulesDir, registry, env: { NOTION_TOKEN: TOKEN }, db, alert: (m: string) => { alerts.push(m); }, emit: (e: unknown) => events.push(e) },
    );
    expect(alerts).toEqual([]);
    expect(res.loaded).toEqual(['notion-tasks']);
    expect(res.egress).toEqual(['api.notion.com']);
    expect(res.fragments[0].claudeMd).toMatch(/Questions about tasks need the board/);
    expect(await res.healthChecks[0].check()).toBeNull();

    const def = registry.get('notion-tasks.get_task');
    expect(def.jobTypes).toEqual(['task', 'event']);
    expect(registry.getByMcpName('notion-tasks_comment')).toBeTruthy();
    const logs: string[] = [];
    const actx = { job: { id: 'j', type: 'task' }, log: (s: string) => logs.push(s), isLive: () => true };
    const out = await def.handler(def.input.parse({ task }), actx);
    expect(out.title).toBe('Contract');
    expect(out.comments).toHaveLength(1);
    const c = registry.get('notion-tasks.comment');
    await c.handler(c.input.parse({ task, text: 'Thanks', mention: ['Sam Lee'] }), actx);
    // The store wrote through core's guarded ctx.db (mod_notion__tasks_* tables only).
    const rows = db.prepare('SELECT COUNT(*) AS n FROM mod_notion__tasks_comments WHERE own = 1').get() as { n: number };
    expect(rows.n).toBe(1);
  });

  it('every poller statement passes core\'s ctx.db guard', async () => {
    const { createModuleDb } = await import(join(CORE, 'src/modules/loader.ts'));
    const { openDb } = await import(join(CORE, 'src/db.ts'));
    const { setup } = await import('../src/index.js');
    const { makeCtx } = await import('./helpers.js');
    const db = createModuleDb(openDb(join(mkdtempSync(join(tmpdir(), 'nt-db-')), 'state.db')), 'notion-tasks');
    const n = new FakeNotion();
    let clock = 1;
    const boot = () => {
      const ctx = makeCtx({ db });
      return { ctx, rt: setup(ctx, { fetch: n.fetch, startTimer: false, now: () => clock, sleep: async () => {} }) };
    };
    let { ctx, rt } = boot();
    await rt.poller!.tick();
    const t = n.addTask({ title: 'Guarded' });
    await rt.poller!.tick();
    n.addComment(t, SAM, 'x', [AVA]);
    clock += 4_000_000;
    await rt.poller!.tick();
    n.setProp(t, 'Status', 'Done');
    await rt.poller!.tick();
    n.setProp(t, 'Status', 'In progress');
    ({ ctx, rt } = boot());
    await rt.poller!.tick();
    expect(rt.poller!.failures).toBe(0);
    expect(ctx.logs.filter((l) => l.startsWith('warn'))).toEqual([]);
    expect(await rt.health()).toBeNull();
  });
});
