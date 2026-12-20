/**
 * Synthetic-only data for scenarios and the no-keys demo.
 * Every number is in the 555-01xx range, every email uses a reserved example domain,
 * and every person is invented. Nothing here maps to a real contact or account.
 */
import type { Intent, LocalCommand } from "../src/contracts";

export const OWNER_SENDER = "+15550000001";
export const OTHER_SENDER = "+15550000009";
/** Tuesday, 2027-01-05, 10:00 Pacific. Friday is 2027-01-08, Thursday is 2027-01-07. */
export const START_ISO = "2027-01-05T10:00:00-08:00";
export const TIME_ZONE = "America/Los_Angeles";

export interface SeedPerson {
  id: string;
  name: string;
  email?: string;
  context?: string;
}

export const SEED_PEOPLE: SeedPerson[] = [
  { id: "att_p_001", name: "Maya Chen", email: "maya.chen@example.com", context: "AI meetup" },
  { id: "att_p_002", name: "Maya Rao", email: "maya.rao@example.org", context: "evals startup" },
  { id: "att_p_003", name: "Jordan Lee", email: "jordan.lee@example.net", context: "book club" },
];

/** Synthetic inbound texts. Keep these stable: the extraction script is keyed by exact text. */
export const TEXT = {
  ping: "ping",
  yes: "yes",
  cancel: "cancel",
  pickSecond: "2",
  pickNine: "9",
  meetMayaChen: "Met Maya Chen at the Stanford AI meetup. She works on evals. Send her my repo Friday.",
  meetMayaDeadlineMoved: "Met Maya Chen at the Stanford AI meetup. Repo deadline moved to Monday.",
  meetMayaAmbiguous: "Met Maya from the evals startup.",
  meetSam: "Met Sam at the climbing gym.",
  meetPriya: "Met Priya Natarajan at the book club.",
  meetJordanNoCommitment: "Had a good talk with Jordan Lee about books.",
  callJordanFriday: "Call with Jordan Friday.",
  callJordanAt3: "3pm",
  dinnerThursday: "Dinner with Maya Thursday at 7 pm at Tamarine.",
  moveDinner: "Actually, move dinner with Maya to 7:30 pm.",
  coffeeSometime: "Maybe coffee with Jordan sometime.",
  typedDinner: "event Dinner with Maya | 2027-01-07 | 19:00 | 90m | Tamarine",
  typedDinnerLate: "event Dinner with Maya | 2027-01-07 | 20:00 | 90m | Tamarine",
  typedNote: "note Maya Chen | Met at the AI meetup | follow-up=Send repo | due=2027-01-08",
  typedCallNoDuration: "event Call with Jordan | 2027-01-08 | 10:00 | | ",
} as const;

export type Extraction = Intent | LocalCommand | Error;

/**
 * Scripted stand-in for the model. Each entry is what a schema-valid extraction would return.
 * Dates are already resolved to ISO here; the contract has no field for a raw relative phrase
 * (see the gap list in the QA report).
 */
export const EXTRACTIONS: ReadonlyMap<string, Extraction> = new Map<string, Extraction>([
  [
    TEXT.meetMayaChen,
    {
      type: "note",
      personName: "Maya Chen",
      context: "Stanford AI meetup",
      noteText: "Met at Stanford AI meetup. Works on evals.",
      followUp: { task: "Send Maya the repo", dueDate: "2027-01-08" },
    },
  ],
  [
    TEXT.meetMayaDeadlineMoved,
    {
      type: "note",
      personName: "Maya Chen",
      context: "Stanford AI meetup",
      noteText: "Repo deadline moved.",
      followUp: { task: "Send Maya the repo", dueDate: "2027-01-11" },
    },
  ],
  [
    TEXT.meetMayaAmbiguous,
    { type: "note", personName: "Maya", context: "evals startup", noteText: "Met through the evals startup." },
  ],
  [TEXT.meetSam, { type: "note", personName: "Sam", context: "climbing gym", noteText: "Met at the climbing gym." }],
  [
    TEXT.meetPriya,
    { type: "note", personName: "Priya Natarajan", context: "book club", noteText: "Met at the book club." },
  ],
  [
    TEXT.meetJordanNoCommitment,
    { type: "note", personName: "Jordan Lee", context: "book club", noteText: "Good conversation about books." },
  ],
  [
    TEXT.callJordanFriday,
    { type: "event", title: "Call with Jordan", date: "2027-01-08", kind: "call" },
  ],
  [
    TEXT.callJordanAt3,
    { type: "event", title: "Call with Jordan", date: "2027-01-08", time: "15:00", kind: "call" },
  ],
  [
    TEXT.dinnerThursday,
    {
      type: "event",
      title: "Dinner with Maya",
      date: "2027-01-07",
      time: "19:00",
      location: "Tamarine",
      kind: "dinner",
    },
  ],
  [TEXT.moveDinner, { type: "reschedule", eventHint: "dinner with Maya", time: "19:30" }],
  [
    TEXT.coffeeSometime,
    { type: "clarify", question: "Do you want a follow-up reminder for coffee with Jordan?" },
  ],
]);

/** Free-text commands the typed parser should own. Listed so the demo can show they need no model. */
export const TYPED_EXAMPLES: readonly string[] = [TEXT.typedDinner, TEXT.typedNote];
