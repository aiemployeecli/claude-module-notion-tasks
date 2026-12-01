import { describe, expect, it } from 'vitest';
import { NotionClient } from '../src/client.js';
import { FakeNotion, TOKEN } from './helpers.js';

const make = (n: FakeNotion, sleeps: number[] = []) => new NotionClient({ token: TOKEN, fetch: n.fetch, sleep: async (ms) => { sleeps.push(ms); } });

describe('NotionClient', () => {
  it('sends the token and Notion-Version', async () => {
    const n = new FakeNotion();
    expect((await make(n).me()).name).toBe('Ava Reed');
  });

  it('retries 429 honouring Retry-After, and GET 5xx with backoff', async () => {
    const n = new FakeNotion();
    const sleeps: number[] = [];
    n.failures.push({ method: 'GET', prefix: '/v1/users/me', status: 429, headers: { 'Retry-After': '2' } });
    n.failures.push({ method: 'GET', prefix: '/v1/users/me', status: 502 });
    expect((await make(n, sleeps).me()).id).toBeTruthy();
    expect(sleeps).toEqual([2000, 2000]);
  });

  it('never retries a comment POST that failed with a 5xx (it may have been saved)', async () => {
    const n = new FakeNotion();
    const page = n.addTask({ title: 'T' });
    n.failures.push({ method: 'POST', prefix: '/v1/comments', status: 500 });
    await expect(make(n).createComment(page, [])).rejects.toThrow(/500/);
    expect(n.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('gives up after 3 retries and reports status and code', async () => {
    const n = new FakeNotion();
    for (let i = 0; i < 4; i++) n.failures.push({ method: 'GET', prefix: '/v1/users', status: 503 });
    await expect(make(n).listUsers()).rejects.toThrow(/503 injected/);
  });

  it('redacts the token from network errors', async () => {
    const c = new NotionClient({ token: TOKEN, fetch: (async () => { throw new Error(`boom ${TOKEN}`); }) as unknown as typeof fetch });
    const err = await c.me().catch((e: Error) => e);
    expect(String(err)).not.toContain(TOKEN);
    expect(String(err)).toContain('***');
  });

  it('follows pagination', async () => {
    const n = new FakeNotion();
    for (let i = 0; i < 5; i++) n.addTask({ title: `T${i}` });
    const c = make(n);
    const all = await c.queryDataSource('11111111-1111-1111-1111-111111111111', { page_size: 2 });
    expect(all).toHaveLength(5);
    const some = await c.queryDataSource('11111111-1111-1111-1111-111111111111', {}, 3);
    expect(some).toHaveLength(3);
  });
});
