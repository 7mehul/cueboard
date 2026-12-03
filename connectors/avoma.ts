import { SourceError } from './kit.ts';
import type { Ctx, MeetingNotes, NotesConnector, SaidLine } from './kit.ts';

// Avoma, read-only, through its public API (https://dev.avoma.com), with an API key from Avoma's
// settings. Written from Avoma's OpenAPI spec (https://dev.avoma.com/openapi.yml); not yet tried
// with a real Avoma account.
//
// Avoma splits a meeting over three calls: the meeting (title, times, attendees), its transcription
// and its insights (the AI notes). fetch() makes all three. The meeting's `url` is the room people
// joined (Google Meet, Zoom), not a page in Avoma, so it isn't passed on as the note's link.
//
// Nothing in the API says whose key this is, and "is_rep" only means someone from the same
// organization, so the connector doesn't say who "me" is: Cueboard goes by the person's About you.
//
// A new key is shown once, as "CLIENT_KEY:CLIENT_SECRET", and Avoma's docs say to send "your API
// key" as the Bearer token without saying which half, so the whole string is sent as it comes.

const API = 'https://api.avoma.com';

// What Avoma's API sends, as far as this connector reads it (its OpenAPI spec).
export interface AvomaAttendee { uuid: string; email: string; name?: string | null; response_status?: string }
export interface AvomaMeeting {
  uuid: string;
  subject: string;
  start_at?: string;
  end_at?: string;
  state: 'scheduled' | 'in_progress' | 'completed' | 'not_recorded' | 'cancelled';
  notes_ready?: boolean;
  transcript_ready?: boolean;
  attendees?: AvomaAttendee[];
}
interface AvomaMeetingPage { count?: number; next: string | null; results: AvomaMeeting[] }
export interface AvomaSpeaker { id: number; email: string; name?: string | null; is_rep?: boolean }
export interface AvomaTranscription {
  uuid: string;
  meeting_uuid: string;
  speakers: AvomaSpeaker[];
  transcript: { speaker_id: number; timestamps?: number[]; transcript: string }[];
}
export interface AvomaInsights { ai_notes?: { uuid: string; note_type: string; text: string; start: number; end: number; speaker_id?: number }[] }

const auth = (ctx: Ctx) => ({ authorization: `Bearer ${ctx.env.AVOMA_API_KEY}` });

// Avoma's "next" is the address of the next page. Only its page number is kept, so the address
// itself is never fetched: the next page is asked for the same way as the first.
const nextPageNumber = (u: string | null | undefined) => {
  if (!u) return null;
  try {
    const n = Number(new URL(u).searchParams.get('page'));
    if (Number.isInteger(n) && n > 1) return String(n);
  } catch { /* not a URL: no next page */ }
  return null;
};

// "action_item" → "Action item".
const heading = (t: string) => { const s = t.replace(/_/g, ' ').trim(); return s ? s[0].toUpperCase() + s.slice(1) : 'Notes'; };

export function avomaNotes(m: AvomaMeeting, t: AvomaTranscription | null, i: AvomaInsights | null): MeetingNotes {
  const speakers = new Map((t?.speakers ?? []).map(s => [s.id, s]));
  const said = (line: AvomaTranscription['transcript'][number]): SaidLine => {
    const s = speakers.get(line.speaker_id);
    return {
      text: line.transcript,
      ...(s?.name ? { name: s.name } : { label: `Speaker ${line.speaker_id}` }),
      ...(s?.email ? { email: s.email } : {}),
    };
  };
  // The AI notes, grouped by what kind of note each is, in the order Avoma found them.
  const notes = [...(i?.ai_notes ?? [])].filter(n => n.text?.trim()).sort((a, b) => a.start - b.start);
  const kinds = [...new Set(notes.map(n => n.note_type))];
  const summary = kinds.map(k => `${heading(k)}\n${notes.filter(n => n.note_type === k).map(n => `- ${n.text.trim()}`).join('\n')}`).join('\n\n');
  return {
    id: m.uuid,
    title: (m.subject || '').trim(),
    start: m.start_at ?? '',
    ...(m.end_at ? { end: m.end_at } : {}),
    people: (m.attendees ?? []).filter(p => p.name || p.email).map(p => ({ ...(p.name ? { name: p.name } : {}), ...(p.email ? { email: p.email } : {}) })),
    ...(summary ? { summary } : {}),
    ...(t?.transcript?.length ? { transcript: t.transcript.map(said) } : {}),
  };
}

const avoma: NotesConnector = {
  id: 'avoma',
  name: 'Avoma',
  env: ['AVOMA_API_KEY'],
  hosts: ['api.avoma.com'],
  setup: [
    'In Avoma, open Settings → Organization → Developer → Add API Key. Only an admin can make one, and the API is on some plans only.',
    'Choose the "User – limited access" scope: it covers that one person’s meetings and nothing private. Copy the key somewhere safe; Avoma shows it once.',
  ],
  noteId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,

  async list(ctx, { after, cursor }) {
    // Avoma wants both ends of the window, and refuses one without the other: from the day asked
    // for, to now. Newest first, as it sends them.
    const q = new URLSearchParams({ from_date: `${after}T00:00:00Z`, to_date: new Date().toISOString(), page_size: '100' });
    if (cursor) q.set('page', cursor);
    const b: AvomaMeetingPage = await ctx.http(`${API}/v1/meetings/?${q}`, { headers: auth(ctx) });
    return {
      // A meeting with neither notes nor a transcript has nothing to read yet.
      notes: b.results
        .filter(m => m.start_at && (m.notes_ready || m.transcript_ready))
        .map(m => ({ id: m.uuid, title: (m.subject || '').trim(), at: m.start_at as string })),
      cursor: nextPageNumber(b.next),
    };
  },

  async fetch(ctx, id) {
    const m: AvomaMeeting = await ctx.http(`${API}/v1/meetings/${id}/`, { headers: auth(ctx) });
    // Avoma answers with a list when asked for one meeting's transcription.
    const tr = await ctx.http(`${API}/v1/transcriptions/?${new URLSearchParams({ meeting_uuid: id })}`, { headers: auth(ctx) });
    const t: AvomaTranscription | null = (Array.isArray(tr) ? tr[0] : tr) ?? null;
    // Insights only exist once the meeting is completed; without them the transcript still reads.
    const i: AvomaInsights | null = await ctx.http(`${API}/v1/meetings/${id}/insights/`, { headers: auth(ctx) }).catch(e => {
      if (e instanceof SourceError && (e.status === 400 || e.status === 404)) return null;
      throw e;
    });
    const n = avomaNotes(m, t, i);
    if (!n.summary && !n.transcript) throw new SourceError(404, 'Avoma hasn’t finished the transcript and notes for this meeting yet.');
    return n;
  },
};

export default avoma;
