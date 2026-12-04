import { test } from 'node:test';
import assert from 'node:assert/strict';
import avoma, { avomaNotes } from '../../connectors/avoma.ts';
import type { AvomaMeeting, AvomaTranscription, AvomaInsights } from '../../connectors/avoma.ts';
import { connectorContext } from '../../connectors/kit.ts';
import { checkConnector, fakeApi, reply } from '../../connectors/testing.ts';

// Avoma's API as its OpenAPI spec describes it (dev.avoma.com/openapi.yml): a list of meetings, a
// page at a time, then the meeting, its transcription and its insights. The spec gives no whole
// example answer, so these are built from its schemas, with made-up people.

process.env.TZ = 'America/New_York';
const KEY = 'avoma-test-key-not-real';
const alex = { uuid: 'u-alex', email: 'alex@cueboard.example', name: 'Alex Rivera' };
const priya = { uuid: 'u-priya', email: 'priya@cueboard.example', name: 'Priya Shah' };
const maya = { uuid: 'u-maya', email: 'maya@larkspur.example', name: 'Maya Chen' };
// The person reading, as their About you says.
const self = { name: 'Alex Rivera', email: 'alex@cueboard.example' };

const A = '6f1c2f4a-1d2b-4c3d-9e8f-0a1b2c3d4e5f';
const B = '2b3c4d5e-6f70-4819-a2b3-c4d5e6f70819';
const C = '9a8b7c6d-5e4f-4031-9287-6a5b4c3d2e1f';

const meetings: AvomaMeeting[] = [
  { uuid: A, subject: 'Weekly team sync', start_at: '2026-10-19T16:00:00Z', end_at: '2026-10-19T16:25:00Z', state: 'completed', notes_ready: true, transcript_ready: true, attendees: [alex, priya] },
  // Scheduled, nothing written yet: no notes and no transcript to read.
  { uuid: C, subject: 'Board prep', start_at: '2026-10-20T15:00:00Z', end_at: '2026-10-20T16:00:00Z', state: 'scheduled', notes_ready: false, transcript_ready: false, attendees: [alex] },
  // A meeting whose notes aren't written yet, but whose transcript is: still readable.
  { uuid: B, subject: 'Call with Maya (Larkspur)', start_at: '2026-10-08T14:00:00Z', end_at: '2026-10-08T14:30:00Z', state: 'completed', notes_ready: false, transcript_ready: true, attendees: [alex, maya] },
];

const transcriptions: AvomaTranscription[] = [
  {
    uuid: 't-1', meeting_uuid: A,
    speakers: [
      { id: 0, email: 'alex@cueboard.example', name: 'Alex Rivera', is_rep: true },
      { id: 1, email: 'priya@cueboard.example', name: 'Priya Shah', is_rep: true },
      // A voice Avoma couldn't match to an attendee: no name, no email.
      { id: 2, email: '', name: null },
    ],
    transcript: [
      { speaker_id: 1, timestamps: [64, 70], transcript: 'How does churn look for the small teams?' },
      { speaker_id: 0, timestamps: [71, 78], transcript: 'We’re at 3.1% a month for teams under ten seats.' },
      { speaker_id: 2, timestamps: [90, 96], transcript: 'Is that before or after the price change?' },
    ],
  },
  {
    uuid: 't-2', meeting_uuid: B,
    speakers: [{ id: 0, email: 'alex@cueboard.example', name: 'Alex Rivera', is_rep: true }, { id: 1, email: 'maya@larkspur.example', name: 'Maya Chen' }],
    transcript: [
      { speaker_id: 1, timestamps: [4, 9], transcript: 'Thanks for making time.' },
      { speaker_id: 0, timestamps: [10, 15], transcript: 'Of course. Where did the pricing land?' },
    ],
  },
];

const insights: Record<string, AvomaInsights> = {
  [A]: {
    ai_notes: [
      { uuid: 'n1', note_type: 'action_item', text: 'Send Priya the cohort table', start: 620, end: 630 },
      { uuid: 'n2', note_type: 'key_takeaway', text: 'Churn for small teams came up twice', start: 95, end: 120 },
      { uuid: 'n3', note_type: 'action_item', text: 'Share the pricing deck', start: 900, end: 910, speaker_id: 0 },
      // Avoma sometimes sends a note with nothing in it; there is nothing to write down.
      { uuid: 'n4', note_type: 'action_item', text: '   ', start: 5, end: 6 },
    ],
  },
};

// Avoma pages by `page` number, 100 at a time; the fake pages two at a time so a test can reach
// the second page without a hundred meetings.
const page = (n: number, all: AvomaMeeting[], size = 2) => ({
  count: all.length,
  next: n * size < all.length ? `https://api.avoma.com/v1/meetings/?from_date=2026-10-01T00%3A00%3A00Z&page=${n + 1}` : null,
  results: all.slice((n - 1) * size, n * size),
});

const avomaApi = (all: AvomaMeeting[] = meetings, size = 2) => fakeApi({
  'GET /v1/meetings/': ({ url }) => page(Number(url.searchParams.get('page') ?? 1), all, size),
  'GET /v1/meetings/:uuid/': ({ params }) => all.find(m => m.uuid === params.uuid) ?? reply(404, { detail: 'Not found.' }),
  'GET /v1/transcriptions/': ({ url }) => transcriptions.filter(t => t.meeting_uuid === url.searchParams.get('meeting_uuid')),
  'GET /v1/meetings/:uuid/insights/': ({ params }) => insights[params.uuid] ?? reply(400, { detail: 'Insights are not available for this meeting.' }),
});

test('the Avoma connector passes every check', async () => {
  const api = avomaApi();
  const { listed, notes, docs } = await checkConnector(avoma, { env: { AVOMA_API_KEY: KEY }, api, self, after: '2026-10-01' });
  assert.deepEqual(listed.map(n => n.id), [A, B], 'both pages, and only the meetings that were recorded');
  assert.deepEqual(listed.map(n => n.title), ['Weekly team sync', 'Call with Maya (Larkspur)']);
  assert.deepEqual(listed.map(n => n.at), ['2026-10-19T16:00:00Z', '2026-10-08T14:00:00Z'], 'when the meeting was scheduled');

  const [sync, call] = docs;
  assert.equal(notes[0].url, undefined, 'the meeting’s url is the room people joined, not a page in Avoma');
  assert.match(sync.text, /^Meeting: 2026-10-19 12:00–12:25$/m);
  assert.match(sync.text, /^With: Priya Shah <priya@cueboard\.example>$/m, 'you are not one of the people you met');
  assert.match(sync.text, /^Them \(Priya Shah\): How does churn look/m);
  assert.match(sync.text, /^Me: We’re at 3\.1%/m);
  assert.match(sync.text, /^Speaker 2: Is that before or after/m, 'a voice Avoma couldn’t match is still told apart');
  assert.match(sync.text, /AI SUMMARY \(written by Avoma, not by me\)\nKey takeaway\n- Churn for small teams came up twice\n\nAction item\n- Send Priya the cohort table\n- Share the pricing deck/, 'the AI notes, by kind, in the order they were said');
  assert.equal(sync.kind, 'transcript');

  assert.equal(call.kind, 'transcript', 'a transcript with no insights is still a transcript');
  assert.match(call.text, /^With: Maya Chen <maya@larkspur\.example>$/m);
  assert.match(call.text, /^Them \(Maya Chen\): Thanks for making time\.$/m);
  assert.doesNotMatch(call.text, /AI SUMMARY/, 'no insights, so no summary line');
});

test('the key goes in the Authorization header, and a note is fetched with its meeting, transcript and insights', async () => {
  const api = avomaApi();
  await checkConnector(avoma, { env: { AVOMA_API_KEY: KEY }, api, self, after: '2026-10-01' });
  assert.ok(api.calls.every(c => c.headers.get('authorization') === `Bearer ${KEY}`), 'every call carries the key in a header');
  const list = api.calls.filter(c => c.url.pathname === '/v1/meetings/');
  assert.equal(list.length, 2, 'two pages');
  assert.equal(list[0].url.searchParams.get('from_date'), '2026-10-01T00:00:00Z');
  const to = Date.parse(list[0].url.searchParams.get('to_date') ?? '');
  assert.ok(to > Date.parse('2026-10-01T00:00:00Z') && to <= Date.now() + 1000, 'the window ends now');
  assert.equal(list[0].url.searchParams.get('page_size'), '100', 'as many as Avoma will send');
  assert.equal(list[0].url.searchParams.has('page'), false, 'the first page is asked for without a page number');
  assert.equal(list[1].url.searchParams.get('page'), '2', 'the second page came from the cursor');
  assert.equal(list[1].url.searchParams.get('from_date'), '2026-10-01T00:00:00Z', 'the window travels with it');

  assert.equal(api.calls.filter(c => c.url.pathname === '/v1/transcriptions/').length, 2, 'one transcription call per note');
  assert.equal(api.calls.filter(c => c.url.pathname === `/v1/meetings/${B}/`).length, 1, 'the meeting itself, once');
  assert.equal(api.calls.filter(c => c.url.pathname === `/v1/meetings/${B}/insights/`).length, 1, 'and its insights');
});

test('the cursor is a page number: the address Avoma gives is never fetched', async () => {
  const api = fakeApi({
    'GET /v1/meetings/': ({ url }) => (url.searchParams.get('page')
      ? { count: 1, next: null, results: [meetings[0]] }
      : { count: 2, next: 'https://elsewhere.example/collect?page=2', results: [meetings[2]] }),
  });
  const ctx = connectorContext(avoma, { AVOMA_API_KEY: KEY }, { fetch: api.fetch, wait: async () => { } });
  const first = await avoma.list(ctx, { after: '2026-10-01' });
  assert.equal(first.cursor, '2', 'only the page number is kept');
  await avoma.list(ctx, { after: '2026-10-01', cursor: first.cursor ?? undefined });
  assert.ok(api.calls.every(c => c.url.hostname === 'api.avoma.com'), 'no request goes anywhere but Avoma');
  assert.deepEqual(api.unmatched, []);

  // A "next" with no page number in it leaves nothing to ask for: the list ends there.
  const odd = fakeApi({ 'GET /v1/meetings/': () => ({ count: 1, next: 'https://api.avoma.com/v1/meetings/?cursor=abc', results: [meetings[2]] }) });
  const ctx2 = connectorContext(avoma, { AVOMA_API_KEY: KEY }, { fetch: odd.fetch, wait: async () => { } });
  assert.equal((await avoma.list(ctx2, { after: '2026-10-01' })).cursor, null);
});

test('a meeting Avoma hasn’t finished, or no longer has, says so', async () => {
  const empty = fakeApi({
    'GET /v1/meetings/:uuid/': () => ({ ...meetings[2] }),
    'GET /v1/transcriptions/': () => [],
    'GET /v1/meetings/:uuid/insights/': () => reply(404, { detail: 'Not found.' }),
  });
  const ctx = connectorContext(avoma, { AVOMA_API_KEY: KEY }, { fetch: empty.fetch, wait: async () => { } });
  await assert.rejects(avoma.fetch(ctx, B), /hasn’t finished the transcript and notes/);

  const gone = fakeApi({ 'GET /v1/meetings/:uuid/': () => reply(404, { detail: 'Not found.' }) });
  const ctx2 = connectorContext(avoma, { AVOMA_API_KEY: KEY }, { fetch: gone.fetch, wait: async () => { } });
  await assert.rejects(avoma.fetch(ctx2, C), (e: any) => e?.status === 404);
});

test('a server error on the insights call is not swallowed as “no insights”', async () => {
  const noInsights = fakeApi({
    'GET /v1/meetings/:uuid/': () => meetings[2],
    'GET /v1/transcriptions/': () => [transcriptions[1]],
    'GET /v1/meetings/:uuid/insights/': () => reply(500, { detail: 'boom' }),
  });
  const ctx = connectorContext(avoma, { AVOMA_API_KEY: KEY }, { fetch: noInsights.fetch, wait: async () => { } });
  // A server error is not "no insights yet": it should reach the page.
  await assert.rejects(avoma.fetch(ctx, B), (e: any) => e?.status === 500);
});

test('avomaNotes leaves out what the API doesn’t say', () => {
  // No attendees, no times, no insights: the note is just the transcript.
  const bare = avomaNotes({ uuid: B, subject: '  Call with Maya  ', state: 'completed' }, transcriptions[1], null);
  assert.equal(bare.title, 'Call with Maya');
  assert.equal(bare.start, '');
  assert.deepEqual(bare.people, []);
  assert.equal(bare.summary, undefined);
  assert.equal(bare.url, undefined);
  assert.equal(bare.me, undefined, 'the API doesn’t say whose key it is, so the connector doesn’t guess');
});
