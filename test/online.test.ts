import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ONLY_DEMO, installOnline, onlineBackend } from '../app/online.ts';
import type { Keep } from '../app/online.ts';
import { serverModel } from '../src/intel/providers/server.ts';
import { LLMError } from '../src/intel/llm.ts';
import { buildBoardSmart } from '../src/intel/smart.ts';
import { syncCalendar } from '../src/memory/calendar.ts';
import { packetFor } from '../src/memory/packet.ts';
import { readDoc } from '../src/memory/extract.ts';
import type { Memory } from '../src/memory/types.ts';

// The online demo (GitHub Pages) has no server: the page's calls are answered in the browser. Here
// the same page calls go through fetch, as the page makes them, at the address Pages serves it on.

// Today, as in the page: the stand-in dates the demo week's documents from the clock, so what the
// page is handed and what the stand-in expects to read have to agree on the day.
const NOW = new Date();
const PAGE = 'https://example.github.io/cueboard/';

const keep = (): Keep & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, get: k => m.get(k) ?? null, set: (k, v) => void m.set(k, v), remove: k => void m.delete(k) };
};
// A page: its address, and the network it would reach for anything that isn't the app's.
function page() {
  const out: string[] = [];
  const target = {
    location: { href: PAGE },
    fetch: (async (input: RequestInfo | URL) => { out.push(String(input instanceof Request ? input.url : input)); return new Response('from the network'); }) as typeof fetch,
  };
  const backend = installOnline(target, onlineBackend(keep(), { now: () => NOW }));
  const call = async (path: string, init: RequestInit = {}) => { const r = await target.fetch(path, { ...init, headers: { 'x-cueboard': '1' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  // The engine's own model calls use the global fetch, as they do in the page.
  const asGlobal = async <T>(fn: () => Promise<T>) => { const real = globalThis.fetch; globalThis.fetch = target.fetch; try { return await fn(); } finally { globalThis.fetch = real; } };
  return { target, out, backend, call, asGlobal };
}

test('the online demo plays the week without a server: the calendar connects, boards draft with the stand-in, emails are read', async () => {
  const { backend, call, asGlobal } = page();
  await asGlobal(async () => {
    assert.deepEqual((await call('/api/llm')).body, { available: true, chat: true, model: 'fake' });
    const demo = (await call('/api/demo')).body as { memory: Memory; samples: { id: string; text: string }[]; calendar: Record<string, string> };
    assert.equal(demo.memory.user?.name, 'Alex Rivera');
    assert.ok(demo.calendar.demo_brightline_renewal);

    assert.equal((await call('/api/calendar/events')).status, 401, 'nothing until it’s connected');
    assert.equal((await call('/api/calendar')).body.connected, false);
    backend.connectCalendar();
    assert.deepEqual((await call('/api/calendar')).body, { configured: true, link: false, connected: true, via: 'sample', fake: true, online: true });
    const cal = (await call('/api/calendar/events')).body as { email: string; from: string; to: string; events: never[] };
    assert.equal(cal.email, 'alex@cueboard.example');
    const m = syncCalendar(demo.memory, cal.events, { now: NOW.toISOString(), from: cal.from, to: cal.to, selfEmail: cal.email }).memory;

    const meeting = m.meetings.find(x => x.calendar?.id === 'demo_brightline_renewal')!;
    const p = packetFor(m, meeting.id, NOW.toISOString())!;
    const r = await buildBoardSmart(p, serverModel('/api/llm', 'local'));
    assert.equal(r.mode, 'model', 'the stand-in read the meeting');
    assert.deepEqual(r.steps.filter(s => !s.ok).map(s => s.step), []);

    const sofia = demo.samples.find(s => s.id === 'sofia')!;
    const { proposal } = await readDoc(serverModel('/api/llm', 'local'), m, { id: 'd-sofia', kind: 'email', date: NOW.toISOString().slice(0, 10), text: sofia.text });
    assert.ok(proposal.items.length >= 3, 'Sofia’s email has things to keep');

    const chat = await call('/api/chat', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'What should I open with?' }] }) });
    assert.match(JSON.parse(chat.body.text).reply, /stand-in for Claude/);

    await call('/api/calendar/disconnect', { method: 'POST' });
    assert.equal((await call('/api/calendar')).body.connected, false);
  });
});

test('what the stand-in can’t do, it says, and says where the real thing is', async () => {
  const { call, asGlobal } = page();
  const r = await call('/api/llm', { method: 'POST', body: JSON.stringify({ step: 'extract', system: 's', prompt: 'Hi Alex, can we move Thursday to 3pm? Pat' }) });
  assert.equal(r.status, 502);
  assert.deepEqual(r.body.error, { code: 'unavailable', message: ONLY_DEMO });
  // Through the engine, that's the message the page shows.
  const memory = (await call('/api/demo')).body.memory;
  await asGlobal(() => assert.rejects(readDoc(serverModel('/api/llm'), memory, { id: 'd-x', kind: 'email', date: '2026-10-29', text: 'Hi Alex, can we move Thursday to 3pm? Pat' }),
    (e: unknown) => e instanceof LLMError && e.message === ONLY_DEMO));

  const link = await call('/api/calendar/link', { method: 'POST', body: JSON.stringify({ url: 'https://calendar.example/private.ics' }) });
  assert.equal(link.status, 400);
  assert.match(link.body.error.message, /can’t read a real calendar/);
  for (const step of ['__proto__', 'constructor', 'nope']) assert.equal((await call('/api/llm', { method: 'POST', body: JSON.stringify({ step, system: 's', prompt: 'p' }) })).status, 400, step);
  assert.equal((await call('/api/llm', { method: 'POST', body: JSON.stringify({ step: 'understand', system: 's', prompt: 'p', effort: 'max-please' }) })).status, 400);
  assert.equal((await call('/api/chat', { method: 'POST', body: JSON.stringify({ messages: [] }) })).status, 400);
  assert.equal((await call('/api/nothing-here')).status, 404);
  assert.equal((await call('/api/demo', { method: 'POST' })).status, 403);
});

test('notes come from the sample Granola, ids checked as the app checks them', async () => {
  const { call } = page();
  const apps = (await call('/api/notes')).body.sources;
  assert.deepEqual(apps.map((s: { id: string; fake: boolean }) => [s.id, s.fake]), [['granola', true]], 'only the app it has notes for');
  const list = (await call('/api/notes/granola?after=2026-01-01')).body;
  assert.ok(list.notes.some((n: { title: string }) => /Maya/.test(n.title)));
  assert.equal(list.cursor, null);
  const id = list.notes.find((n: { title: string }) => /Maya/.test(n.title)).id;
  const note = (await call('/api/notes/granola/' + encodeURIComponent(id))).body;
  assert.equal(note.me.email, 'alex@cueboard.example');
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'not_short', '%E0%A4%A']) assert.equal((await call('/api/notes/granola/' + bad)).status, 400, bad);
  assert.equal((await call('/api/notes/granola?after=yesterday')).status, 400);
  assert.equal((await call('/api/notes/fathom?after=2026-01-01')).status, 404);
  assert.equal((await call('/api/notes/granola/not_Missing0000001')).status, 404);
  assert.equal((await call('/api/notes', { method: 'POST' })).status, 405);
});

test('only the page’s own calls to /api/ are answered here; everything else goes out as it would', async () => {
  const { target, out } = page();
  for (const url of ['https://fonts.googleapis.com/css2?family=X', 'https://elsewhere.example/api/llm', '/cueboard/social-preview.png', new URL('https://other.example/x')]) {
    const r = await target.fetch(url);
    assert.equal(await r.text(), 'from the network', String(url));
  }
  assert.equal(out.length, 4);
  assert.equal((await target.fetch(new Request('https://example.github.io/api/session'))).status, 200, 'a Request works too');
  const stop = new AbortController(); stop.abort();
  await assert.rejects(target.fetch('/api/chat', { method: 'POST', signal: stop.signal }), { name: 'AbortError' });
});
