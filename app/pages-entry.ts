// The online demo's engine (node scripts/build-app.ts --pages): the same engine as the app's,
// with the app on your computer stood in for by app/online.ts. It's installed as this runs, before
// the page's own script makes its first call.
import { installOnline } from './online.ts';

export * from './engine-entry.ts';

const backend = installOnline();

// The page asks for these by name: it's the online demo, and the sample calendar connects here
// rather than through the app's sign-in page.
export const online = true;
export function connectSampleCalendar() { backend.connectCalendar(); }
