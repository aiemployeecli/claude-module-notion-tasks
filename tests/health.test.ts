import { describe, expect, it } from 'vitest';
import { setup } from '../src/index.js';
import { FakeNotion, makeCtx } from './helpers.js';

const health = (o: Parameters<typeof makeCtx>[0], n = new FakeNotion()) => {
  const ctx = makeCtx(o);
  setup(ctx, { fetch: n.fetch, startTimer: false, sleep: async () => {} });
  return ctx.checks[0]!();
};

describe('health check', () => {
  it('healthy when the token works and the board is shared', async () => {
    expect(await health({})).toBeNull();
  });
  it('names the missing secret and config', async () => {
    expect(await health({ secrets: {} })).toMatch(/NOTION_TOKEN is not set/);
    expect(await health({ config: {} })).toMatch(/config notion-tasks data_source_id/);
  });
  it('reports a rejected token and an unshared board', async () => {
    const bad = new FakeNotion();
    bad.unauthorized = true;
    expect(await health({}, bad)).toMatch(/rejected NOTION_TOKEN/);
    const unshared = new FakeNotion();
    unshared.sharedDataSource = false;
    expect(await health({}, unshared)).toMatch(/not shared/);
  });
  it('reports wrong property config', async () => {
    expect(await health({ config: { data_source_id: '11111111-1111-1111-1111-111111111111', assignee_property: 'Owner' } })).toMatch(/no "Owner" property/);
    expect(await health({ config: { data_source_id: '11111111-1111-1111-1111-111111111111', status_property: 'Due' } })).toMatch(/"Due" is a date property/);
  });
  it('does not start the poller without a token', () => {
    const ctx = makeCtx({ secrets: {} });
    const rt = setup(ctx, { startTimer: false });
    expect(rt.poller).toBeNull();
  });
});
