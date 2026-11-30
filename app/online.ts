// The online demo (the page on GitHub Pages): there's no Cueboard app behind the page, so what
// the page would ask the app on your computer is answered here, in the browser, the way
// `npx cueboard demo` answers it: the demo week, the stand-in for Claude, sample Granola notes and
// the sample calendar. Nothing is sent anywhere; the page's own calls never reach the network.
// test/serve.test.ts checks these answers against the real server's in the demo week.
import { SCHEMAS } from '../src/intel/schemas.ts';
import { LLMError } from '../src/intel/llm.ts';
import type { Found, LLM } from '../src/intel/llm.ts';
import { fakeModel } from '../scenarios/fake-model.ts';
import { demoMemory, demoWorld } from '../scenarios/demo.ts';
import { FAKE_SELF } from '../scenarios/calendar.ts';
import granola, { granolaNotes } from '../connectors/granola.ts';
import { NotesProblem, cleanList, cleanNotes, connectorContext, idMatches, problemFor, sampleConnector } from '../connectors/kit.ts';

export interface Answer { status: number; body: unknown }
// Where the sample calendar remembers it's connected: this browser's storage, as the app's
// cookie would.
export interface Keep { get(k: string): string | null; set(k: string, v: string): void; remove(k: string): void }

const CALENDAR = 'cueboard.online.calendar';
const DAY = 864e5;
const EFFORTS = new Set(['low', 'medium', 'high']);

// What the stand-in says when it's asked to read something that isn't the demo week's.
export const ONLY_DEMO = 'The online demo can only read the demo week’s documents: the buttons under the paste box on Today. To read your own, run Cueboard on your computer with Claude (npx cueboard).';

const ok = (body: unknown): Answer => ({ status: 200, body });
const no = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });

export function onlineBackend(keep: Keep, opts: { now?: () => Date; llm?: LLM } = {}) {
  const now = opts.now ?? (() => new Date());
  const llm = opts.llm ?? fakeModel();
  const notes = sampleConnector(granola, () => demoWorld(now()).granola.map(granolaNotes));
  const ctx = connectorContext(notes, {});
  const connected = () => keep.get(CALENDAR) === '1';

  async function model(body: { step?: unknown; system?: unknown; prompt?: unknown; effort?: unknown; maxTokens?: unknown } | null): Promise<Answer> {
    const step = typeof body?.step === 'string' && Object.hasOwn(SCHEMAS, body.step) ? body.step as keyof typeof SCHEMAS : null;
    if (!body || !step || typeof body.system !== 'string' || typeof body.prompt !== 'string') return no(400, 'other', 'Unknown step or missing prompt');
    if (body.effort !== undefined && !EFFORTS.has(body.effort as string)) return no(400, 'other', 'Unknown effort');
    const q = { step, system: body.system, prompt: body.prompt, schema: SCHEMAS[step] as never };
    try {
      if (step === 'research' && !llm.research) throw new LLMError('unavailable', 'This model can’t search the web');
      const r: { value: unknown; found?: Found[] } = step === 'research' ? await llm.research!(q) : await llm.json(q);
      return ok({ value: r.value, ...(r.found ? { found: r.found } : {}) });
    } catch (e) {
      const err = e instanceof LLMError ? { code: e.code, message: e.message } : { code: 'other', message: (e as Error).message };
      if (step === 'extract' && err.code === 'unavailable') err.message = ONLY_DEMO;
      return { status: 502, body: { error: err } };
    }
  }

  async function notesAnswer(path: string, query: URLSearchParams): Promise<Answer> {
    if (path === '/api/notes') {
      return ok({ sources: [{ id: notes.id, name: notes.name, available: true, fake: true, env: notes.env, setup: notes.setup }] });
    }
    const m = /^\/api\/notes\/([a-z0-9-]+)(?:\/([^/]+))?$/.exec(path);
    if (!m || m[1] !== notes.id) return no(404, 'other', 'No such notes app');
    try {
      if (!m[2]) {
        const after = query.get('after') ?? '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(after)) return no(400, 'other', 'after must be a date');
        return ok(cleanList(notes, await notes.list(ctx, { after })));
      }
      let id = '';
      try { id = decodeURIComponent(m[2]); } catch { }
      if (!idMatches(notes.noteId, id)) return no(400, 'other', `That isn’t a ${notes.name} note.`);
      return ok(cleanNotes(notes, await notes.fetch(ctx, id)));
    } catch (e) {
      if (e instanceof NotesProblem) return no(502, 'other', `${notes.name} sent a note Cueboard couldn’t read.`);
      const p = problemFor(notes, e);
      return no(p.status, p.code, p.message);
    }
  }

  function calendarAnswer(method: string, path: string): Answer {
    if (path === '/api/calendar' && method === 'GET') {
      return ok({ configured: true, link: false, connected: connected(), ...(connected() ? { via: 'sample' } : {}), fake: true, online: true });
    }
    if (path === '/api/calendar/link' && method === 'POST') {
      return no(400, 'bad_link', 'The online demo can’t read a real calendar. Yours connects in Cueboard on your computer (npx cueboard).');
    }
    if (path === '/api/calendar/disconnect' && method === 'POST') { keep.remove(CALENDAR); return ok({ ok: true }); }
    if (path === '/api/calendar/events' && method === 'GET') {
      if (!connected()) return no(401, 'reconnect', 'Connect the sample calendar first.');
      const t = now(), from = new Date(t.getTime() - 14 * DAY).toISOString(), to = new Date(t.getTime() + 14 * DAY).toISOString();
      return ok({ email: FAKE_SELF, from, to, events: demoWorld(t).events });
    }
    return no(404, 'other', 'Unknown calendar route');
  }

  return {
    // Connecting the sample calendar, which the app does by sending you through /oauth/google/start.
    connectCalendar() { keep.set(CALENDAR, '1'); },

    // One call from the page, answered as the app would; null for anything that isn't the app's.
    async answer(method: string, url: URL, body: unknown): Promise<Answer | null> {
      const path = url.pathname;
      if (!path.startsWith('/api/')) return null;
      method = method.toUpperCase();
      if (path === '/api/session') return method === 'GET' ? ok({ locked: false }) : no(405, 'other', 'Use GET');
      if (path === '/api/llm') {
        if (method === 'GET') return ok({ available: true, chat: !!llm.text, model: llm.name });
        if (method !== 'POST') return no(405, 'other', 'Use POST');
        return model(body as never);
      }
      if (path === '/api/chat') {
        if (method !== 'POST') return no(405, 'other', 'Use POST');
        const b = body as { messages?: { role: string; content: unknown }[]; effort?: string } | null;
        const msgs = b?.messages;
        if (!Array.isArray(msgs) || !msgs.length || !msgs.every(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')) return no(400, 'other', 'Missing messages');
        if (!llm.text) return no(503, 'unavailable', 'No model for the assistant');
        const r = await llm.text({ messages: msgs as never, effort: EFFORTS.has(b!.effort as string) ? b!.effort as never : 'medium' });
        return ok({ text: r.text });
      }
      if (path === '/api/notes' || path.startsWith('/api/notes/')) return method === 'GET' ? notesAnswer(path, url.searchParams) : no(405, 'other', 'Read-only');
      if (path === '/api/calendar' || path.startsWith('/api/calendar/')) return calendarAnswer(method, path);
      if (path === '/api/demo') {
        if (method !== 'GET') return no(403, 'other', 'Not allowed');
        const t = now(), w = demoWorld(t);
        return ok({ memory: demoMemory(t), samples: w.samples, calendar: Object.fromEntries(w.events.map(e => [e.id, e.title])) });
      }
      return no(404, 'other', 'Not in the online demo');
    },
  };
}

// The page's own storage, which may be off (a private window); then the calendar is connected
// only until the page is closed.
function pageStorage(): Keep {
  const mem = new Map<string, string>();
  const ls = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
  return {
    get: k => { try { return ls()?.getItem(k) ?? mem.get(k) ?? null; } catch { return mem.get(k) ?? null; } },
    set: (k, v) => { mem.set(k, v); try { ls()?.setItem(k, v); } catch { } },
    remove: k => { mem.delete(k); try { ls()?.removeItem(k); } catch { } },
  };
}

// The page's calls to /api/… on its own address are answered by the backend; everything else
// (the fonts, a link's page) goes out as usual.
export function installOnline(target: { fetch: typeof fetch; location?: { href: string } } = globalThis as never, backend = onlineBackend(pageStorage())) {
  const real = target.fetch.bind(target);
  const base = () => target.location?.href ?? 'http://localhost/';
  target.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try { url = new URL(href, base()); } catch { return real(input, init); }
    if (url.origin !== new URL(base()).origin || !url.pathname.startsWith('/api/')) return real(input, init);
    if (init?.signal?.aborted) throw new DOMException('The call was stopped', 'AbortError');
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    let body: unknown = null;
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : null; } catch { body = null; }
    const a = await backend.answer(method, url, body) ?? { status: 404, body: { error: { code: 'other', message: 'not found' } } };
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  };
  return backend;
}
