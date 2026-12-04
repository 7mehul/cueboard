import { test } from 'node:test';
import assert from 'node:assert/strict';
import tldv from '../../connectors/tldv.ts';
import { connectorContext, SourceError } from '../../connectors/kit.ts';
import { checkConnector, fakeApi, reply } from '../../connectors/testing.ts';

const KEY = 'tldv-test-key-not-real';
const alex = { name: 'Alex Rivera', email: 'alex@cueboard.example' };
const maya = { name: 'Maya Chen', email: 'maya@larkspur.example' };
const meetings = [
  {
    id: 'mtg-old-call', name: 'Older planning call', happenedAt: '2026-09-28T15:00:00Z',
  },
  {
    id: 'mtg-maya-call', name: 'Call with Maya (Larkspur)', happenedAt: '2026-10-08T14:00:00Z',
    url: 'https://app.tldv.io/meetings/mtg-maya-call', duration: 1800, organizer: alex, invitees: [alex, maya],
  },
  {
    id: 'mtg-team-sync', name: 'Weekly team sync', happenedAt: '2026-10-19T16:00:00Z',
    url: 'https://app.tldv.io/meetings/mtg-team-sync', duration: 1500, organizer: alex, invitees: [{ name: 'Priya Shah' }],
  },
];

const notes = {
  'mtg-maya-call': {
    markdownContent: '## Key takeaways\n- Maya asked about churn for small teams.',
    structuredNotes: [{ segmentId: 'segment-1', timestamp: 12, text: 'Maya asked about churn.', topicId: 'topic-1' }],
    topics: [{ id: 'topic-1', order: 0, title: 'Key takeaways', summary: 'Churn came up.' }],
  },
  'mtg-team-sync': { markdownContent: '## Team sync\n- Shipped the Today view.', structuredNotes: [], topics: [] },
};
const transcripts = {
  'mtg-maya-call': [
    { speaker: 'Maya Chen', text: 'How does churn look for the small teams?', startTime: 0, endTime: 5 },
    { speaker: 'Alex Rivera', text: 'We’re at 3.1% a month for teams under ten seats.', startTime: 6, endTime: 12 },
    { speaker: 'Speaker 2', text: 'Is that before or after the price change?', startTime: 13, endTime: 18 },
  ],
  'mtg-team-sync': [
    { speaker: 'Speaker 1', text: 'Let’s start with the Today view.', startTime: 0, endTime: 5 },
  ],
};

// Responses follow the v1alpha1 schemas in doc.tldv.io, with made-up people.
const api = () => fakeApi({
  'GET /v1alpha1/meetings': ({ url }) => {
    const page = Number(url.searchParams.get('page') ?? '1');
    return {
      page,
      pages: 3,
      total: 3,
      pageSize: 1,
      results: [meetings[page - 1]],
    };
  },
  'GET /v1alpha1/meetings/:id': ({ params }) => meetings.find(meeting => meeting.id === params.id) ?? reply(404),
  'GET /v1alpha1/meetings/:id/notes': ({ params }) => notes[params.id as keyof typeof notes] ?? reply(404),
  'GET /v1alpha1/meetings/:id/transcript': ({ params }) => {
    const data = transcripts[params.id as keyof typeof transcripts];
    return data ? { id: `transcript-${params.id}`, meetingId: params.id, data } : reply(404);
  },
});

test('the tl;dv connector filters by date, follows pages, and maps notes and transcript speakers', async () => {
  const a = api();
  const { listed, notes: fetched, docs } = await checkConnector(tldv, {
    env: { TLDV_API_KEY: KEY },
    api: a,
    after: '2026-10-01',
  });
  assert.deepEqual(listed.map(note => note.id), ['mtg-maya-call', 'mtg-team-sync']);
  const listCalls = a.calls.filter(call => call.url.pathname === '/v1alpha1/meetings');
  assert.deepEqual(listCalls.map(call => call.url.searchParams.get('page')), ['1', '2', '3']);
  assert.ok(listCalls.every(call =>
    call.url.searchParams.get('from') === '2026-10-01'
      && call.url.searchParams.get('limit') === '100',
  ), 'uses the API date filter and a supported page size');
  assert.ok(a.calls.every(call => call.headers.get('x-api-key') === KEY));
  assert.ok(a.calls.every(call => call.headers.get('user-agent') === 'Cueboard-tldv-connector/1.0'));

  assert.equal(fetched[0].url, 'https://app.tldv.io/meetings/mtg-maya-call');
  assert.equal(fetched[0].end, '2026-10-08T14:30:00.000Z');
  assert.deepEqual(fetched[0].people, [alex, maya], 'the organizer appears only once');
  assert.match(docs[0].text, /^Them \(Maya Chen\): How does churn look/m);
  assert.match(docs[0].text, /^Them \(Alex Rivera\): We’re at 3\.1%/m, 'speaker names do not prove who owns the account');
  assert.match(docs[0].text, /^Speaker 2: Is that before or after/m, 'anonymous speaker labels are preserved');
  assert.match(docs[0].text, /AI SUMMARY \(written by tl;dv, not by me\)\n## Key takeaways/);
  assert.equal(docs[1].kind, 'transcript');
});

test('missing keys and API authorization failures are explicit', async () => {
  const missing = connectorContext(tldv, {}, { fetch: (async () => { throw new Error('unexpected network call'); }) as typeof fetch });
  const isMissingKey = (error: unknown) => error instanceof SourceError && error.status === 401 && /Set TLDV_API_KEY/.test(error.message);
  await assert.rejects(tldv.list(missing, { after: '2026-10-01' }), isMissingKey);
  await assert.rejects(tldv.fetch(missing, 'mtg-maya-call'), isMissingKey);

  const denied = fakeApi({
    'GET /v1alpha1/meetings': () => reply(401),
    'GET /v1alpha1/meetings/:id': () => reply(403),
  });
  const ctx = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: denied.fetch });
  await assert.rejects(tldv.list(ctx, { after: '2026-10-01' }), e => e instanceof SourceError && e.status === 401);
  await assert.rejects(tldv.fetch(ctx, 'mtg-maya-call'), /tl;dv denied API access/);
});

test('malformed responses and meetings without completed notes or transcript fail clearly', async () => {
  const emptyList = fakeApi({
    'GET /v1alpha1/meetings': () => ({ page: 1, pages: 0, results: [] }),
  });
  const emptyListContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: emptyList.fetch });
  assert.deepEqual(await tldv.list(emptyListContext, { after: '2026-10-01' }), { notes: [], cursor: null });

  const badList = fakeApi({
    'GET /v1alpha1/meetings': () => ({ page: 1, pages: 1, results: [{ id: 'bad/id', name: '', happenedAt: 'not-a-date' }] }),
  });
  const badListContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: badList.fetch });
  await assert.rejects(tldv.list(badListContext, { after: '2026-10-01' }), e =>
    e instanceof SourceError && e.status === 502 && /invalid meetings list/.test(e.message),
  );

  const badTranscript = fakeApi({
    'GET /v1alpha1/meetings/:id': () => meetings[1],
    'GET /v1alpha1/meetings/:id/notes': () => notes['mtg-maya-call'],
    'GET /v1alpha1/meetings/:id/transcript': () => ({ data: [{ speaker: 'Maya Chen' }] }),
  });
  const badTranscriptContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: badTranscript.fetch });
  await assert.rejects(tldv.fetch(badTranscriptContext, 'mtg-maya-call'), e =>
    e instanceof SourceError && e.status === 502 && /invalid meeting transcript/.test(e.message),
  );

  const badNotes = fakeApi({
    'GET /v1alpha1/meetings/:id': () => meetings[1],
    'GET /v1alpha1/meetings/:id/notes': () => ({ markdownContent: 7 }),
    'GET /v1alpha1/meetings/:id/transcript': () => reply(404),
  });
  const badNotesContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: badNotes.fetch });
  await assert.rejects(tldv.fetch(badNotesContext, 'mtg-maya-call'), e =>
    e instanceof SourceError && e.status === 502 && /invalid meeting notes/.test(e.message),
  );

  const unfinished = fakeApi({
    'GET /v1alpha1/meetings/:id': () => meetings[1],
    'GET /v1alpha1/meetings/:id/notes': () => reply(404),
    'GET /v1alpha1/meetings/:id/transcript': () => reply(404),
  });
  const unfinishedContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: unfinished.fetch });
  await assert.rejects(tldv.fetch(unfinishedContext, 'mtg-maya-call'), e =>
    e instanceof SourceError && e.status === 404 && /no finished notes or transcript/.test(e.message),
  );

  const serverError = fakeApi({
    'GET /v1alpha1/meetings': () => reply(503),
  });
  const serverErrorContext = connectorContext(tldv, { TLDV_API_KEY: KEY }, { fetch: serverError.fetch });
  await assert.rejects(tldv.list(serverErrorContext, { after: '2026-10-01' }), e =>
    e instanceof SourceError && e.status === 503,
  );
});
