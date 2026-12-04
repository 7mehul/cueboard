import { SourceError } from './kit.ts';
import type { Ctx, MeetingNotes, NotesConnector, SaidLine } from './kit.ts';

// tl;dv, read-only, through the Public API v1alpha1 (https://doc.tldv.io). This is an alpha API
// and may change. The reference requires x-api-key and a descriptive User-Agent. Not yet tried
// with a real tl;dv account.

const API = 'https://pasta.tldv.io/v1alpha1';
const USER_AGENT = 'Cueboard-tldv-connector/1.0';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const invalid = (endpoint: string): never => {
  throw new SourceError(502, `tl;dv returned an invalid ${endpoint} response.`);
};

const requiredString = (object: JsonObject, key: string, endpoint: string): string => {
  const value = object[key];
  if (typeof value !== 'string' || !value.trim()) return invalid(endpoint);
  return value.trim();
};

const optionalString = (object: JsonObject, key: string, endpoint: string): string | undefined => {
  const value = object[key];
  if (value == null) return undefined;
  if (typeof value !== 'string') return invalid(endpoint);
  return value.trim() || undefined;
};

const meetingTime = (object: JsonObject, endpoint: string): string => {
  const value = requiredString(object, 'happenedAt', endpoint);
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(value))) return invalid(endpoint);
  return value;
};

const validHttpsUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch { return false; }
};

const apiKey = (ctx: Ctx): string => {
  const key = ctx.env.TLDV_API_KEY?.trim();
  if (!key) throw new SourceError(401, 'Set TLDV_API_KEY in Cueboard’s settings to connect tl;dv.');
  return key;
};

const headers = (key: string) => ({
  'x-api-key': key,
  'User-Agent': USER_AGENT,
});

const request = async <T>(ctx: Ctx, key: string, url: string): Promise<T> => {
  try {
    return await ctx.http<T>(url, { headers: headers(key) });
  } catch (error) {
    if (error instanceof SourceError && error.status === 403) {
      throw new SourceError(403, 'tl;dv denied API access. Check the API key and the meeting organizer’s plan.');
    }
    throw error;
  }
};

interface TldvMeeting {
  id: string;
  name: string;
  happenedAt: string;
  url?: string;
  duration?: number;
  organizer?: TldvPerson;
  invitees: TldvPerson[];
}

interface TldvPerson { name?: string; email?: string }
interface TldvPage { page: number; pages: number; results: TldvMeeting[] }
interface TldvNotes { markdownContent?: string; structuredNotes: { text: string }[]; topics: { title: string; summary: string }[] }
interface TldvTranscript { data: { speaker: string; text: string }[] }

const parsePerson = (value: unknown, endpoint: string): TldvPerson => {
  if (!isObject(value)) return invalid(endpoint);
  const name = optionalString(value, 'name', endpoint);
  const email = optionalString(value, 'email', endpoint);
  if (!name && !email) return invalid(endpoint);
  if (email && !/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(email)) return invalid(endpoint);
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
};

const parseMeeting = (value: unknown, endpoint: string): TldvMeeting => {
  if (!isObject(value)) return invalid(endpoint);
  const id = requiredString(value, 'id', endpoint);
  if (!ID.test(id)) return invalid(endpoint);
  const url = optionalString(value, 'url', endpoint);
  if (url && !validHttpsUrl(url)) return invalid(endpoint);

  const duration = value.duration;
  if (duration != null && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) return invalid(endpoint);
  const organizer = value.organizer == null ? undefined : parsePerson(value.organizer, endpoint);
  const invitees = value.invitees == null
    ? []
    : Array.isArray(value.invitees) ? value.invitees.map(person => parsePerson(person, endpoint)) : invalid(endpoint);

  return {
    id,
    name: requiredString(value, 'name', endpoint),
    happenedAt: meetingTime(value, endpoint),
    ...(url ? { url } : {}),
    ...(duration != null ? { duration } : {}),
    ...(organizer ? { organizer } : {}),
    invitees,
  };
};

const parsePage = (value: unknown, expectedPage: number): TldvPage => {
  const endpoint = 'meetings list';
  if (!isObject(value) || !Array.isArray(value.results)) return invalid(endpoint);
  const page = value.page, pages = value.pages;
  if (typeof page !== 'number' || !Number.isInteger(page)
    || typeof pages !== 'number' || !Number.isInteger(pages) || pages < 0) return invalid(endpoint);
  const results = value.results.map(meeting => parseMeeting(meeting, endpoint));
  const emptyResultPage = pages === 0 && results.length === 0 && (page === 0 || page === expectedPage);
  if (!emptyResultPage && page !== expectedPage) return invalid(endpoint);
  if (pages === 0 && results.length > 0) return invalid(endpoint);
  if (pages > expectedPage && results.length === 0) return invalid(endpoint);
  return { page, pages, results };
};

const parseNotes = (value: unknown): TldvNotes => {
  const endpoint = 'meeting notes';
  if (!isObject(value)) return invalid(endpoint);
  const markdownContent = optionalString(value, 'markdownContent', endpoint);
  const structuredNotes = value.structuredNotes == null
    ? []
    : Array.isArray(value.structuredNotes)
      ? value.structuredNotes.map(item => {
        if (!isObject(item)) return invalid(endpoint);
        return { text: requiredString(item, 'text', endpoint) };
      })
      : invalid(endpoint);
  const topics = value.topics == null
    ? []
    : Array.isArray(value.topics)
      ? value.topics.map(topic => {
        if (!isObject(topic)) return invalid(endpoint);
        return { title: requiredString(topic, 'title', endpoint), summary: requiredString(topic, 'summary', endpoint) };
      })
      : invalid(endpoint);
  return { ...(markdownContent ? { markdownContent } : {}), structuredNotes, topics };
};

const parseTranscript = (value: unknown): TldvTranscript => {
  const endpoint = 'meeting transcript';
  if (!isObject(value) || !Array.isArray(value.data)) return invalid(endpoint);
  const data = value.data.map(line => {
    if (!isObject(line)) return invalid(endpoint);
    return {
      speaker: requiredString(line, 'speaker', endpoint),
      text: requiredString(line, 'text', endpoint),
    };
  });
  return { data };
};

const optionalEndpoint = async <T>(run: () => Promise<T>): Promise<T | null> => {
  try { return await run(); } catch (error) {
    if (error instanceof SourceError && error.status === 404) return null;
    throw error;
  }
};

const saidLine = ({ speaker, text }: { speaker: string; text: string }): SaidLine =>
  /^speaker\s+\d+$/i.test(speaker)
    ? { text, label: speaker }
    : { text, name: speaker };

const tldv: NotesConnector = {
  id: 'tldv',
  name: 'tl;dv',
  env: ['TLDV_API_KEY'],
  hosts: ['pasta.tldv.io'],
  setup: [
    'In tl;dv, open Personal settings → API keys and create a key.',
    'The meeting organizer needs a Pro, Business or Enterprise plan; Free does not include API access. Organization-wide automation requires Enterprise.',
  ],
  noteId: ID,

  async list(ctx, { after, cursor }) {
    const key = apiKey(ctx);
    const cutoff = Date.parse(`${after}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(after) || Number.isNaN(cutoff)
      || new Date(cutoff).toISOString().slice(0, 10) !== after) {
      throw new SourceError(400, 'Cueboard supplied tl;dv an invalid start date.');
    }
    const page = cursor == null ? 1 : Number(cursor);
    if (!Number.isSafeInteger(page) || page < 1) throw new SourceError(400, 'tl;dv received an invalid page cursor.');

    const q = new URLSearchParams({ from: after, limit: '100', page: String(page) });
    const body = await request<unknown>(ctx, key, `${API}/meetings?${q}`);
    const result = parsePage(body, page);
    return {
      notes: result.results
        .filter(meeting => Date.parse(meeting.happenedAt) >= cutoff)
        .map(meeting => ({ id: meeting.id, title: meeting.name, at: meeting.happenedAt })),
      cursor: result.page < result.pages ? String(result.page + 1) : null,
    };
  },

  async fetch(ctx, id) {
    const key = apiKey(ctx);
    if (!ID.test(id)) throw new SourceError(400, 'tl;dv received an invalid meeting id.');

    let meeting: TldvMeeting;
    try {
      meeting = parseMeeting(await request<unknown>(ctx, key, `${API}/meetings/${encodeURIComponent(id)}`), 'meeting details');
    } catch (error) {
      if (error instanceof SourceError && error.status === 404) {
        throw new SourceError(404, 'tl;dv does not have this meeting, or your plan does not allow access to it.');
      }
      throw error;
    }
    if (meeting.id !== id) return invalid('meeting details');

    const [notes, transcript] = await Promise.all([
      optionalEndpoint(async () => parseNotes(await request<unknown>(ctx, key, `${API}/meetings/${encodeURIComponent(id)}/notes`))),
      optionalEndpoint(async () => parseTranscript(await request<unknown>(ctx, key, `${API}/meetings/${encodeURIComponent(id)}/transcript`))),
    ]);

    const summary = notes?.markdownContent
      || (notes?.topics.length ? notes.topics.map(topic => `## ${topic.title}\n${topic.summary}`).join('\n\n') : '')
      || notes?.structuredNotes.map(note => note.text).join('\n')
      || '';
    const transcriptLines = transcript?.data.map(saidLine) ?? [];
    if (!summary && !transcriptLines.length) {
      throw new SourceError(404, 'tl;dv has no finished notes or transcript for this meeting yet.');
    }

    const people = [meeting.organizer, ...meeting.invitees].filter((person): person is TldvPerson => Boolean(person));
    const seen = new Set<string>();
    const attendees = people.filter(person => {
      const key = (person.email || person.name || '').toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const endAt = meeting.duration == null ? undefined : Date.parse(meeting.happenedAt) + meeting.duration * 1000;
    if (endAt != null && (!Number.isFinite(endAt) || Math.abs(endAt) > 8.64e15)) return invalid('meeting details');
    const end = endAt == null ? undefined : new Date(endAt).toISOString();
    return {
      id: meeting.id,
      title: meeting.name,
      start: meeting.happenedAt,
      ...(end ? { end } : {}),
      ...(meeting.url ? { url: meeting.url } : {}),
      people: attendees,
      ...(summary ? { summary } : {}),
      ...(transcriptLines.length ? { transcript: transcriptLines } : {}),
    } satisfies MeetingNotes;
  },
};

export default tldv;
