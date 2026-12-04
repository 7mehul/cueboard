import type { NotesConnector } from './kit.ts';
import granola from './granola.ts';
import fathom from './fathom.ts';
import avoma from './avoma.ts';
import tldv from './tldv.ts';

// Every notes app Cueboard can read from. Add yours here, in the order people should see them.
export const NOTES_APPS: NotesConnector[] = [granola, fathom, avoma, tldv];
