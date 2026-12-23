import { FormEvent, ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { supabase } from "./supabase";

type MailboxState = "empty" | "mail" | "written";

type Tone = "cream" | "red" | "green" | "gold" | "blue";

type Person = {
  id: string;
  name: string;
  state: MailboxState;
  count?: number;
};

type Note = {
  id: string;
  message: string;
  from: string;
  date: string;
  tone: Tone;
};

// Rows as they come from Supabase
type PersonRecord = { id: string; name: string };
type MessageRecord = {
  id: string;
  text: string;
  from_name: string | null;
  tone: Tone;
  created_at: string;
  parent_id: string | null;
};

const MESSAGE_COLUMNS = "id, text, from_name, tone, created_at, parent_id";
const REPLY_MAX_LENGTH = 200;
// "Up the Chimney": notes for no one in particular (saved with an empty person_id).
const CHIMNEY_ID = "chimney";
// Mailboxes are closed: notes can be read but not written. "Up the Chimney" stays open.
// Set to false to reopen. Also run supabase/close-mailboxes.sql (or its undo) in Supabase.
const MAILBOXES_CLOSED = false;
const FEED_SEEN_STORAGE_KEY = "mf-mailboxes-feed-seen";
const FEED_REFRESH_MS = 60_000;

// One line in the activity panel. It never contains the text of a note.
type FeedEvent = {
  id: string;
  personId: string | null; // null = the chimney
  isReply: boolean;
  createdAt: string;
};
const NOTE_MAX_WORDS = 200;
const NOTE_MAX_CHARACTERS = 1500; // safety cap, 200 normal words fit easily

function countWords(text: string) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}
const WRITTEN_STORAGE_KEY = "mf-mailboxes-written";
const SOUND_STORAGE_KEY = "mf-mailboxes-sound";

// ---------------------------------------------------------------------------
// Sounds: soft bells made in the browser (no audio files needed)
// ---------------------------------------------------------------------------

let audioContext: AudioContext | null = null;

function playBells(frequencies: number[], gap: number, volume: number) {
  try {
    const AudioContextClass =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    audioContext ??= new AudioContextClass();
    const context = audioContext;
    if (context.state === "suspended") void context.resume();

    const start = context.currentTime + 0.03;
    frequencies.forEach((frequency, noteIndex) => {
      const noteStart = start + noteIndex * gap;
      // A bell is a few "overtones" that fade out at different speeds.
      [1, 2.76, 5.4].forEach((ratio, overtone) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency * ratio;
        const length = 1.4 / (overtone + 1);
        gain.gain.setValueAtTime(0.0001, noteStart);
        gain.gain.exponentialRampToValueAtTime(volume / (overtone * 2 + 1), noteStart + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + length);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(noteStart);
        oscillator.stop(noteStart + length + 0.05);
      });
    });
  } catch {
    // Sound is a bonus: if the browser blocks it, nothing else breaks.
  }
}

function playDeliveredSound() {
  playBells([659.25, 783.99, 1046.5], 0.11, 0.09);
}

function playReplySound() {
  playBells([783.99, 1046.5], 0.1, 0.07);
}

function playCelebrationSound() {
  playBells([523.25, 659.25, 783.99, 1046.5, 1318.5], 0.1, 0.09);
}

function loadSoundOn(): boolean {
  try {
    return localStorage.getItem(SOUND_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function toNote(row: MessageRecord): Note {
  return {
    id: row.id,
    message: row.text,
    from: row.from_name?.trim() || "Anonymous",
    date: new Date(row.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
    tone: row.tone,
  };
}

function loadWrittenIds(): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(WRITTEN_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function saveWrittenIds(ids: Set<string>) {
  try {
    localStorage.setItem(WRITTEN_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Private browsing or full storage: the checkmarks just won't be remembered.
  }
}

async function fetchMailboxes() {
  const { data: peopleData, error: peopleError } = await supabase.from("people").select("id, name");
  if (peopleError) throw peopleError;

  const people = ((peopleData ?? []) as PersonRecord[]).sort((a, b) => a.name.localeCompare(b.name, "sv"));

  // Supabase returns at most 1000 rows per request, so count notes page by page.
  // Replies (rows with a parent_id) are not counted.
  const counts: Record<string, number> = {};
  const pageSize = 1000;
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await supabase
      .from("messages")
      .select("person_id")
      .is("parent_id", null)
      .order("id")
      .range(start, start + pageSize - 1);
    if (error) throw error;
    for (const row of (data ?? []) as { person_id: string | null }[]) {
      const key = row.person_id ?? CHIMNEY_ID; // no mailbox = a chimney note
      counts[key] = (counts[key] ?? 0) + 1;
    }
    if (!data || data.length < pageSize) break;
  }

  return { people, counts };
}

// The latest activity (who got something, never what it says).
async function fetchFeed(): Promise<FeedEvent[]> {
  const { data, error } = await supabase
    .from("messages")
    .select("id, person_id, parent_id, created_at")
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) throw error;
  return ((data ?? []) as { id: string; person_id: string | null; parent_id: string | null; created_at: string }[]).map(
    (row) => ({ id: row.id, personId: row.person_id, isReply: row.parent_id !== null, createdAt: row.created_at }),
  );
}

function timeAgo(isoDate: string): string {
  const minutes = Math.floor((Date.now() - new Date(isoDate).getTime()) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ${days === 1 ? "day" : "days"} ago`;
  return new Date(isoDate).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function loadFeedSeenAt(): number {
  try {
    const saved = Number(localStorage.getItem(FEED_SEEN_STORAGE_KEY));
    if (Number.isFinite(saved) && saved > 0) return saved;
  } catch {
    // Fall through: treat this as the first visit.
  }
  return Date.now(); // first visit: nothing counts as new yet
}

function saveFeedSeenAt(time: number) {
  try {
    localStorage.setItem(FEED_SEEN_STORAGE_KEY, String(time));
  } catch {
    // Not remembered, the panel still works for this visit.
  }
}

function Icon({
  children,
  size = 20,
  className = "",
}: {
  children: ReactNode;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
    >
      {children}
    </svg>
  );
}

function SearchIcon() {
  return (
    <Icon size={19}>
      <circle cx="11" cy="11" r="6.5" stroke="currentColor" strokeWidth="2" />
      <path d="m16 16 4 4" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
    </Icon>
  );
}

function ChevronIcon() {
  return (
    <Icon size={18}>
      <path
        d="m9 5 7 7-7 7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.5"
      />
    </Icon>
  );
}

function EnvelopeIcon() {
  return (
    <Icon size={19}>
      <rect height="14" rx="2" stroke="currentColor" strokeWidth="2" width="19" x="2.5" y="5" />
      <path d="m4 7 8 6 8-6" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
    </Icon>
  );
}

function SoundIcon({ on }: { on: boolean }) {
  return (
    <Icon size={18}>
      <path
        d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"
        fill="currentColor"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      {on ? (
        <path
          d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="2"
        />
      ) : (
        <path d="m16 9.5 5 5m0-5-5 5" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
      )}
    </Icon>
  );
}

function BellIcon() {
  return (
    <Icon size={19}>
      <path
        d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15L6 16.5Z"
        fill="currentColor"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      <path d="M10 20.5a2.2 2.2 0 0 0 4 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
    </Icon>
  );
}

function ActivityPanel({
  events,
  nameOf,
  highlightAfter,
  onOpen,
  onClose,
}: {
  events: FeedEvent[];
  nameOf: (personId: string) => string;
  highlightAfter: number;
  onOpen: (personId: string | null) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function describe(event: FeedEvent) {
    if (event.personId === null) {
      return event.isReply ? "Someone replied under a chimney note" : "A new note went up the chimney";
    }
    const name = nameOf(event.personId);
    return event.isReply ? `${name}’s mailbox got a reply` : `${name} got a new note`;
  }

  return (
    <>
      <button aria-label="Close activity" className="activity-backdrop" onClick={onClose} type="button" />
      <section aria-label="Recent activity" className="activity-panel">
        <header>
          <h2>What’s new</h2>
          <span>Tap a line to open the mailbox</span>
        </header>
        {events.length === 0 ? (
          <p className="activity-empty">Nothing yet. Be the first to write a note! 🎄</p>
        ) : (
          <ul>
            {events.map((event) => (
              <li key={event.id}>
                <button
                  className={new Date(event.createdAt).getTime() > highlightAfter ? "activity-item is-new" : "activity-item"}
                  onClick={() => onOpen(event.personId)}
                  type="button"
                >
                  <span aria-hidden="true" className="activity-icon">
                    {event.personId === null ? "🔥" : event.isReply ? "💬" : "💌"}
                  </span>
                  <span className="activity-text">
                    <strong>{describe(event)}</strong>
                    <small>{timeAgo(event.createdAt)}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function SearchBar({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="search-bar">
      <span className="sr-only">Search for a name</span>
      <SearchIcon />
      <input
        onChange={(event) => onChange(event.target.value)}
        placeholder="Search for a name"
        type="search"
        value={value}
      />
      {value && (
        <button aria-label="Clear search" onClick={() => onChange("")} type="button">
          ×
        </button>
      )}
    </label>
  );
}

function MailboxIllustration({
  state = "empty",
  count,
  large = false,
}: {
  state?: MailboxState;
  count?: number;
  large?: boolean;
}) {
  return (
    <div className={`mailbox-art mailbox-${state} ${large ? "mailbox-large" : ""}`} aria-hidden="true">
      <svg fill="none" viewBox="0 0 100 88">
        <path
          className="mailbox-post"
          d="M50 55v28M39 83h22"
          stroke="#7E492D"
          strokeLinecap="round"
          strokeWidth="9"
        />
        <path
          className="mailbox-body"
          d="M16 52V33C16 18 27 10 41 10h23c12 0 21 10 21 22v30H26c-6 0-10-4-10-10Z"
          fill="#B3202A"
          stroke="#7E1720"
          strokeLinejoin="round"
          strokeWidth="3"
        />
        <path
          d="M59 11c14 1 24 10 25 23v28H58V11Z"
          fill="#981B24"
          opacity=".55"
        />
        <path
          d="M15 30c7-5 13-1 18-5 5-3 6-9 12-9 6 1 8 4 14 3 8-2 12-1 17 3"
          stroke="#FFF6E5"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="9"
        />
        <path d="M28 42h28" stroke="#7E1720" strokeLinecap="round" strokeWidth="3" />
        <path
          className="mailbox-flag"
          d="M74 42V15h14"
          stroke="#E8B84A"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="5"
        />
        <path
          d="M20 61c7 3 14 2 20 0M64 62h20"
          stroke="#FFF6E5"
          strokeLinecap="round"
          strokeWidth="4"
        />
      </svg>
      {state === "mail" && count && <span className="mail-count">{count}</span>}
      {state === "written" && (
        <span className="written-check">
          <svg fill="none" viewBox="0 0 20 20">
            <path d="m5 10 3 3 7-7" stroke="currentColor" strokeLinecap="round" strokeWidth="2.5" />
          </svg>
        </span>
      )}
    </div>
  );
}

function ChimneyIllustration({ large = false }: { large?: boolean }) {
  return (
    <div className={`mailbox-art chimney-art ${large ? "mailbox-large" : ""}`} aria-hidden="true">
      <svg fill="none" viewBox="0 0 100 88">
        {/* smoke */}
        <circle className="chimney-smoke" cx="58" cy="15" fill="#FFF6E5" opacity=".55" r="6" />
        <circle className="chimney-smoke chimney-smoke-2" cx="67" cy="7" fill="#FFF6E5" opacity=".4" r="4.5" />
        {/* chimney body */}
        <path d="M30 34h40v50H30Z" fill="#A8432F" stroke="#6E2A1E" strokeLinejoin="round" strokeWidth="3" />
        <path d="M50 34v12M40 46v12M60 46v12M50 58v12M40 70v12M60 70v12M31 46h38M31 58h38M31 70h38" stroke="#6E2A1E" strokeLinecap="round" strokeWidth="2" opacity=".6" />
        {/* cap */}
        <path d="M24 26h52v10H24Z" fill="#8C3A28" stroke="#6E2A1E" strokeLinejoin="round" strokeWidth="3" />
        {/* snow */}
        <path d="M23 26c6-4 11 0 16-3 5-3 9-2 13 1 5 2 9-1 14-2 5 0 8 2 11 4" stroke="#FFF6E5" strokeLinecap="round" strokeLinejoin="round" strokeWidth="7" />
      </svg>
    </div>
  );
}

function ChimneyCard({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button className="chimney-card" onClick={onClick} type="button">
      <ChimneyIllustration />
      <span className="name-tag">
        <strong>Up the Chimney</strong>
        <small>
          Not for anyone in particular? Toss a note up for everyone.
          {count > 0 && ` ${count} ${count === 1 ? "note" : "notes"} so far.`}
        </small>
      </span>
      <span className="row-chevron">
        <ChevronIcon />
      </span>
    </button>
  );
}

function HighlightedName({ name, query }: { name: string; query: string }) {
  if (!query.trim()) return <>{name}</>;
  const start = name.toLowerCase().indexOf(query.trim().toLowerCase());
  if (start < 0) return <>{name}</>;

  return (
    <>
      {name.slice(0, start)}
      <mark>{name.slice(start, start + query.trim().length)}</mark>
      {name.slice(start + query.trim().length)}
    </>
  );
}

function PersonRow({
  person,
  query,
  onClick,
}: {
  person: Person;
  query: string;
  onClick: () => void;
}) {
  const stateLabel =
    person.state === "written"
      ? "Already written to"
      : person.state === "mail"
        ? `${person.count} ${person.count === 1 ? "note" : "notes"} waiting`
        : "Mailbox waiting";

  return (
    <button className="person-row" onClick={onClick} type="button">
      <MailboxIllustration count={person.count} state={person.state} />
      <span className="name-tag">
        <strong>
          <HighlightedName name={person.name} query={query} />
        </strong>
        <small>{stateLabel}</small>
      </span>
      <span className="row-chevron">
        <ChevronIcon />
      </span>
    </button>
  );
}

function LetterHeading({ letter }: { letter: string }) {
  return (
    <div className="letter-heading">
      <span>{letter}</span>
      <i />
    </div>
  );
}

function ReplyIcon() {
  return (
    <Icon size={16}>
      <path
        d="M9 6 4 11l5 5M4.5 11H14a6 6 0 0 1 6 6v1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
    </Icon>
  );
}

function NoteCard({
  note,
  index,
  replies,
  canReply,
  onReply,
}: {
  note: Note;
  index: number;
  replies: Note[];
  canReply: boolean;
  onReply: (parentId: string, text: string, from: string) => Promise<boolean>;
}) {
  const [showReplies, setShowReplies] = useState(false);
  const [writing, setWriting] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [replyFrom, setReplyFrom] = useState("");
  const [sending, setSending] = useState(false);
  const [replyError, setReplyError] = useState("");

  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);

  const replyCount = replies.length;
  const repliesId = `replies-${note.id}`;

  // Long notes are cut after 7 lines. Measure whether this one is cut, so
  // "Show more" only appears when there is actually more to show.
  useLayoutEffect(() => {
    const element = textRef.current;
    if (!element || expanded) return;
    const check = () => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(element);
    void document.fonts?.ready.then(check); // the handwriting font can change the height
    return () => observer.disconnect();
  }, [expanded, note.message]);

  function openReplyForm() {
    setWriting(true);
    setShowReplies(true);
    setReplyError("");
  }

  function closeReplyForm() {
    setWriting(false);
    setReplyText("");
    setReplyFrom("");
    setReplyError("");
  }

  async function handleReply(event: FormEvent) {
    event.preventDefault();
    const text = replyText.trim();
    if (!text || sending) return;

    setSending(true);
    setReplyError("");
    const ok = await onReply(note.id, text, replyFrom.trim());
    setSending(false);

    if (!ok) {
      setReplyError("Your reply could not be sent. Please wait a moment and try again.");
      return;
    }
    closeReplyForm();
  }

  return (
    <article className={`note-card note-${note.tone}`} style={{ "--note-index": index } as React.CSSProperties}>
      <span className="tape" />
      <p className={expanded ? "note-text" : "note-text clamped"} ref={textRef}>
        {note.message}
      </p>
      {overflowing && (
        <button aria-expanded={expanded} className="show-more" onClick={() => setExpanded((current) => !current)} type="button">
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
      <footer>
        <span>— {note.from}</span>
        <time>{note.date}</time>
      </footer>

      <div className="note-thread">
        {replyCount > 0 && (
          <button
            aria-controls={repliesId}
            aria-expanded={showReplies}
            className="thread-toggle"
            onClick={() => setShowReplies((current) => !current)}
            type="button"
          >
            <span className="thread-dots" aria-hidden="true">
              <i />
              <i />
            </span>
            {showReplies ? "Hide" : "View"} {replyCount} {replyCount === 1 ? "reply" : "replies"}
            <span className={showReplies ? "thread-chevron open" : "thread-chevron"} aria-hidden="true">
              <ChevronIcon />
            </span>
          </button>
        )}

        {showReplies && replyCount > 0 && (
          <ol className="reply-list" id={repliesId}>
            {replies.map((reply) => (
              <li className="reply-slip" key={reply.id}>
                <p>{reply.message}</p>
                <footer>
                  <span>— {reply.from}</span>
                  <time>{reply.date}</time>
                </footer>
              </li>
            ))}
          </ol>
        )}

        {!canReply ? null : writing ? (
          <form className="reply-form" onSubmit={handleReply}>
            <label>
              <span className="sr-only">Your reply</span>
              <textarea
                autoFocus
                maxLength={REPLY_MAX_LENGTH}
                onChange={(event) => setReplyText(event.target.value)}
                placeholder="Write a reply..."
                required
                rows={3}
                value={replyText}
              />
              {replyText.length > REPLY_MAX_LENGTH - 40 && (
                <small className="reply-counter">
                  {replyText.length} / {REPLY_MAX_LENGTH}
                </small>
              )}
            </label>
            <label>
              <span className="sr-only">From (optional)</span>
              <input
                maxLength={40}
                onChange={(event) => setReplyFrom(event.target.value)}
                placeholder="From (optional)"
                type="text"
                value={replyFrom}
              />
            </label>
            {replyError && (
              <p className="reply-error" role="alert">
                {replyError}
              </p>
            )}
            <div className="reply-actions">
              <button className="reply-cancel" onClick={closeReplyForm} type="button">
                Cancel
              </button>
              <button className="reply-submit" disabled={!replyText.trim() || sending} type="submit">
                {sending ? "Sending…" : "Reply"}
              </button>
            </div>
          </form>
        ) : (
          <button className="reply-button" onClick={openReplyForm} type="button">
            <ReplyIcon />
            Reply
          </button>
        )}
      </div>
    </article>
  );
}

function Snowman() {
  return (
    <div className="snowman" aria-hidden="true">
      <span className="snowman-hat" />
      <span className="snowman-head">
        <i />
        <i />
        <b />
      </span>
      <span className="snowman-body">
        <i />
        <i />
      </span>
    </div>
  );
}

function EmptySearch({
  title = "No one with that name",
  text = "Try another name from the server.",
}: {
  title?: string;
  text?: string;
}) {
  return (
    <div className="empty-search">
      <Snowman />
      <h2>{title}</h2>
      <p>{text}</p>
    </div>
  );
}

function Celebration() {
  const colors = ["red", "gold", "green", "cream"];
  return (
    <div className="celebration" aria-live="polite" role="status">
      <div className="confetti" aria-hidden="true">
        {Array.from({ length: 48 }, (_, index) => (
          <i
            className={`confetti-${colors[index % colors.length]}`}
            key={index}
            style={
              {
                "--x": `${(index * 41) % 100}%`,
                "--delay": `${(index % 12) * 0.08}s`,
                "--duration": `${2.6 + (index % 5) * 0.35}s`,
                "--spin": `${(index % 2 ? 1 : -1) * (360 + (index % 4) * 180)}deg`,
                "--drift": `${(index % 2 ? 1 : -1) * (20 + (index % 6) * 12)}px`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>
      <div className="celebration-toast">
        <span aria-hidden="true">🎉</span>
        <strong>You’ve written to everyone!</strong>
        <small>Every mailbox on the server has a note from you.</small>
      </div>
    </div>
  );
}

function MailboxSheet({
  person,
  soundOn,
  onClose,
  onSent,
}: {
  person: Person;
  soundOn: boolean;
  onClose: () => void;
  onSent: (personId: string) => void;
}) {
  const [message, setMessage] = useState("");
  const [from, setFrom] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [replies, setReplies] = useState<Record<string, Note[]>>({});
  const [notesStatus, setNotesStatus] = useState<"loading" | "ready" | "error">("loading");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [delivered, setDelivered] = useState(false);
  const [postcardColor, setPostcardColor] = useState<Tone>("cream");
  const wordCount = countWords(message);
  const tooManyWords = wordCount > NOTE_MAX_WORDS;
  const isChimney = person.id === CHIMNEY_ID;
  // Closed mailboxes can be read but not written to (the chimney stays open).
  const readOnly = MAILBOXES_CLOSED && !isChimney;
  // Chimney notes are saved without a mailbox (empty person_id).
  const targetPersonId = isChimney ? null : person.id;

  useEffect(() => {
    let cancelled = false;
    const query = supabase.from("messages").select(MESSAGE_COLUMNS);
    (isChimney ? query.is("person_id", null) : query.eq("person_id", person.id))
      .order("created_at", { ascending: false })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          setNotesStatus("error");
          return;
        }
        const rows = (data ?? []) as MessageRecord[];
        // Notes: newest first. Replies: grouped under their note, oldest first.
        const grouped: Record<string, Note[]> = {};
        for (const row of [...rows].reverse()) {
          if (row.parent_id) (grouped[row.parent_id] ??= []).push(toNote(row));
        }
        setNotes(rows.filter((row) => !row.parent_id).map(toNote));
        setReplies(grouped);
        setNotesStatus("ready");
      });
    return () => {
      cancelled = true;
    };
  }, [person.id, isChimney]);

  async function handleReply(parentId: string, text: string, fromName: string) {
    const { data, error } = await supabase
      .from("messages")
      .insert({
        person_id: targetPersonId,
        parent_id: parentId,
        text,
        from_name: fromName || null,
        tone: "cream",
      })
      .select(MESSAGE_COLUMNS)
      .single();

    if (error || !data) return false;

    const reply = { ...toNote(data as MessageRecord), date: "Just now" };
    setReplies((current) => ({ ...current, [parentId]: [...(current[parentId] ?? []), reply] }));
    if (soundOn) playReplySound();
    return true;
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const text = message.trim();
    if (!text || sending || delivered || countWords(text) > NOTE_MAX_WORDS) return;

    setSending(true);
    setSendError("");
    const { data, error } = await supabase
      .from("messages")
      .insert({
        person_id: targetPersonId,
        text,
        from_name: from.trim() || null,
        tone: postcardColor,
      })
      .select(MESSAGE_COLUMNS)
      .single();
    setSending(false);

    if (error || !data) {
      setSendError("Your note could not be sent. Please wait a moment and try again.");
      return;
    }

    const newNote = { ...toNote(data as MessageRecord), date: "Just now" };
    setDelivered(true);
    if (soundOn) playDeliveredSound();
    window.setTimeout(() => {
      setNotes((current) => [newNote, ...current]);
      onSent(person.id);
    }, 850);
    window.setTimeout(() => {
      setDelivered(false);
      setMessage("");
      setFrom("");
    }, 1900);
  }

  return (
    <div
      className="sheet-layer"
      role="dialog"
      aria-label={isChimney ? "Up the Chimney" : `${person.name}'s mailbox`}
      aria-modal="true"
    >
      <button aria-label="Close mailbox" className="sheet-backdrop" onClick={onClose} type="button" />
      <section className="mailbox-sheet">
        <div className="sheet-handle" />
        <button aria-label="Close" className="close-button" onClick={onClose} type="button">
          ×
        </button>

        <div className="sheet-scroll">
          <header className="sheet-header">
            {isChimney ? (
              <>
                <div>
                  <p className="eyebrow">You’ve climbed up to</p>
                  <h2>The Chimney</h2>
                  <span>Notes for no one in particular, read by everyone</span>
                </div>
                <ChimneyIllustration large />
              </>
            ) : (
              <>
                <div>
                  <p className="eyebrow">You’ve opened</p>
                  <h2>{person.name}’s Mailbox</h2>
                  <span>{readOnly ? "Read the notes waiting for you" : "Leave a little holiday cheer"}</span>
                </div>
                <MailboxIllustration count={person.count} large state={person.state} />
              </>
            )}
          </header>

          <div className="notes-heading">
            <h3>Holiday notes</h3>
            <span>Newest first</span>
          </div>
          <div className="notes-stack">
            {notesStatus === "loading" && (
              <p className="py-4 text-center text-sm opacity-70">
                {isChimney ? "Peeking up the chimney…" : "Opening the mailbox…"}
              </p>
            )}
            {notesStatus === "error" && (
              <p className="py-4 text-center text-sm opacity-70" role="alert">
                Could not load the notes. Please refresh the page.
              </p>
            )}
            {notesStatus === "ready" && notes.length === 0 && (
              <p className="py-4 text-center text-sm opacity-70">
                {readOnly ? "No notes in this mailbox." : "No notes yet. Be the first!"}
              </p>
            )}
            {notes.map((note, index) => (
              <NoteCard
                index={index}
                key={note.id}
                note={note}
                canReply={!readOnly}
                onReply={handleReply}
                replies={replies[note.id] ?? []}
              />
            ))}
          </div>

          {readOnly ? (
            <div className="closed-form-note" role="status">
              <span aria-hidden="true">🎄</span>
              <strong>The mailboxes are now closed</strong>
              <p>Thank you for taking part! You can still read every note here. Up the Chimney is still open.</p>
            </div>
          ) : (
          <form className="message-form" onSubmit={handleSubmit}>
            <div className="form-title">
              <EnvelopeIcon />
              <h3>Write a note</h3>
            </div>
            <label>
              <span>Your message</span>
              <textarea
                maxLength={NOTE_MAX_CHARACTERS}
                onChange={(event) => setMessage(event.target.value)}
                placeholder={
                  isChimney ? "Write something for everyone on the server..." : `Write something kind for ${person.name}...`
                }
                required
                rows={5}
                value={message}
              />
              <small className={wordCount > NOTE_MAX_WORDS - 20 ? "counter near-limit" : "counter"}>
                {wordCount} / {NOTE_MAX_WORDS} words
              </small>
            </label>
            <label>
              <span>From <em>optional</em></span>
              <input
                maxLength={40}
                onChange={(event) => setFrom(event.target.value)}
                placeholder="Leave empty to stay anonymous"
                type="text"
                value={from}
              />
            </label>
            <fieldset className="color-picker">
              <legend>Postcard color</legend>
              <div className="color-options">
                {(
                  [
                    ["cream", "Cream"],
                    ["red", "Cranberry red"],
                    ["green", "Evergreen"],
                    ["gold", "Warm gold"],
                    ["blue", "Midnight blue"],
                  ] as const
                ).map(([color, label]) => (
                  <label className={`color-option color-option-${color}`} key={color}>
                    <input
                      checked={postcardColor === color}
                      name="postcard-color"
                      onChange={() => setPostcardColor(color)}
                      type="radio"
                      value={color}
                    />
                    <span className="color-swatch" aria-hidden="true">
                      {postcardColor === color && (
                        <svg fill="none" viewBox="0 0 20 20">
                          <path
                            d="m5 10 3 3 7-7"
                            stroke="currentColor"
                            strokeLinecap="round"
                            strokeWidth="2.5"
                          />
                        </svg>
                      )}
                    </span>
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            {tooManyWords && (
              <p className="text-center text-sm font-semibold text-red-700" role="alert">
                That’s {wordCount} words. Please keep it to {NOTE_MAX_WORDS} words.
              </p>
            )}
            {sendError && (
              <p className="text-center text-sm font-semibold text-red-700" role="alert">
                {sendError}
              </p>
            )}
            <button
              className="send-button"
              disabled={!message.trim() || tooManyWords || delivered || sending}
              type="submit"
            >
              <EnvelopeIcon />
              {sending ? "Sending…" : isChimney ? "Send up the chimney" : `Send to ${person.name}`}
            </button>
          </form>
          )}
        </div>

        {delivered && (
          <div className="delivered-state" role="status">
            <div className="sparkles">
              <span>✦</span>
              <span>✧</span>
              <span>✦</span>
            </div>
            <div className="delivery-mail">
              <EnvelopeIcon />
            </div>
            {isChimney ? (
              <>
                <ChimneyIllustration large />
                <h3>Up it goes!</h3>
                <p>Your note floated up the chimney for everyone to read.</p>
              </>
            ) : (
              <>
                <MailboxIllustration large state="mail" />
                <h3>Delivered!</h3>
                <p>Your note is tucked safely inside.</p>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function StringLights() {
  const colors = ["red", "gold", "green", "gold", "red", "green", "gold", "red", "gold", "green", "red"];
  return (
    <div className="string-lights" aria-hidden="true">
      <svg preserveAspectRatio="none" viewBox="0 0 100 20">
        <path d="M-5 1Q12 17 27 5T57 7T84 4T105 10" />
      </svg>
      <div className="bulbs">
        {colors.map((color, index) => (
          <span className={`bulb bulb-${color}`} key={index} />
        ))}
      </div>
    </div>
  );
}

function Snowfall() {
  return (
    <div className="snowfall" aria-hidden="true">
      {Array.from({ length: 28 }, (_, index) => (
        <i
          key={index}
          style={
            {
              "--x": `${(index * 37) % 100}%`,
              "--delay": `${-(index % 9)}s`,
              "--duration": `${8 + (index % 7)}s`,
              "--size": `${3 + (index % 4)}px`,
              "--drift": `${(index % 2 ? 1 : -1) * (18 + (index % 5) * 4)}px`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// "Closed" notice. Set to true to show a full-screen "website down" message to
// everyone. Visiting the site with ?open at the end of the address still opens
// the real site (for you), e.g. https://mf-holiday-mailboxes.vercel.app/?open
// ---------------------------------------------------------------------------
const SITE_CLOSED = false;

function ClosingNotice({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="notice-layer">
      <button aria-label="Close" className="notice-backdrop" onClick={onClose} type="button" />
      <section
        aria-labelledby="closing-title"
        aria-modal="true"
        autoFocus
        className="closed-card notice-card"
        role="dialog"
        tabIndex={-1}
      >
        <Snowman />
        <p className="eyebrow">Happy holidays</p>
        <h2 id="closing-title">Thank you for joining in!</h2>
        <p className="closed-text">
          That’s a wrap on this year’s mailboxes. Thank you to everyone who took part and shared a little holiday cheer. 🎄
        </p>
        <p className="closed-text">
          Notes are now closed, so no new ones can be sent to mailboxes. You can still open your mailbox and read
          everything you received. Up the Chimney stays open a little while longer.
        </p>
        <button className="notice-button" onClick={onClose} type="button">
          Read my notes
        </button>
      </section>
    </div>
  );
}

function ClosedNotice() {
  return (
    <main className="app-shell">
      <Snowfall />
      <div className="closed-layer">
        <section aria-labelledby="closed-title" className="closed-card" role="alertdialog">
          <Snowman />
          <p className="eyebrow">Notice</p>
          <h1 id="closed-title">Mailboxes closed</h1>
          <p className="closed-text">
            This website has been taken down due to inactivity. Thank you to everyone who sent a little holiday cheer. 🎄
          </p>
          <small>Error 503 · Service unavailable</small>
        </section>
      </div>
    </main>
  );
}

export default function App() {
  const [query, setQuery] = useState("");
  const [onlyUnwritten, setOnlyUnwritten] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [records, setRecords] = useState<PersonRecord[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [writtenIds, setWrittenIds] = useState<Set<string>>(loadWrittenIds);
  const [soundOn, setSoundOn] = useState(loadSoundOn);
  const [celebrating, setCelebrating] = useState(false);
  // The thank-you popup shows on every page load while the mailboxes are closed.
  const [noticeOpen, setNoticeOpen] = useState(MAILBOXES_CLOSED);

  function closeNotice() {
    setNoticeOpen(false);
  }
  const lastSurpriseId = useRef<string | null>(null);
  const [feed, setFeed] = useState<FeedEvent[]>([]);
  const [feedOpen, setFeedOpen] = useState(false);
  const [feedSeenAt, setFeedSeenAt] = useState(loadFeedSeenAt);
  const [highlightAfter, setHighlightAfter] = useState(0);

  // The activity panel: load once, then refresh every minute while the page is visible.
  useEffect(() => {
    const load = () => {
      if (document.hidden) return;
      fetchFeed()
        .then(setFeed)
        .catch(() => {
          // The panel is a bonus: if it fails, the rest of the site keeps working.
        });
    };
    load();
    const timer = window.setInterval(load, FEED_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  const unseenCount = feed.filter((event) => new Date(event.createdAt).getTime() > feedSeenAt).length;

  function openFeed() {
    if (feedOpen) {
      setFeedOpen(false);
      return;
    }
    // Remember what was new before opening, so those lines can be highlighted.
    setHighlightAfter(feedSeenAt);
    const now = Date.now();
    setFeedSeenAt(now);
    saveFeedSeenAt(now);
    setFeedOpen(true);
    fetchFeed()
      .then(setFeed)
      .catch(() => {});
  }

  function openFromFeed(personId: string | null) {
    setFeedOpen(false);
    setSelectedId(personId ?? CHIMNEY_ID);
  }

  useEffect(() => {
    let cancelled = false;
    fetchMailboxes()
      .then((result) => {
        if (cancelled) return;
        setRecords(result.people);
        setCounts(result.counts);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!celebrating) return;
    const timer = window.setTimeout(() => setCelebrating(false), 5200);
    return () => window.clearTimeout(timer);
  }, [celebrating]);

  const people = useMemo<Person[]>(
    () =>
      records.map((record) => {
        const count = counts[record.id] ?? 0;
        const state: MailboxState = writtenIds.has(record.id) ? "written" : count > 0 ? "mail" : "empty";
        return { ...record, state, count: count || undefined };
      }),
    [records, counts, writtenIds],
  );

  const writtenCount = people.filter((person) => person.state === "written").length;
  const allWritten = people.length > 0 && writtenCount === people.length;
  const chimneyCount = counts[CHIMNEY_ID] ?? 0;
  const selected: Person | null =
    selectedId === CHIMNEY_ID
      ? { id: CHIMNEY_ID, name: "The Chimney", state: "empty", count: chimneyCount || undefined }
      : (people.find((person) => person.id === selectedId) ?? null);

  const visiblePeople = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return people.filter(
      (person) =>
        (!normalized || person.name.toLowerCase().includes(normalized)) &&
        (!onlyUnwritten || person.state !== "written"),
    );
  }, [people, query, onlyUnwritten]);

  const groups = useMemo(() => {
    const result = new Map<string, Person[]>();
    for (const person of visiblePeople) {
      const letter = person.name.charAt(0).toLocaleUpperCase("sv");
      result.set(letter, [...(result.get(letter) ?? []), person]);
    }
    return [...result.entries()];
  }, [visiblePeople]);

  function handleSent(personId: string) {
    setCounts((current) => ({ ...current, [personId]: (current[personId] ?? 0) + 1 }));
    // Refresh the activity panel, and don't count your own note as "new" on the bell.
    fetchFeed()
      .then((events) => {
        setFeed(events);
        const now = Date.now();
        setFeedSeenAt(now);
        saveFeedSeenAt(now);
      })
      .catch(() => {});

    // Chimney notes don't give a checkmark and don't count towards "written to everyone".
    if (personId === CHIMNEY_ID) return;

    const next = new Set(writtenIds);
    next.add(personId);
    setWrittenIds(next);
    saveWrittenIds(next);

    const wasDone = people.length > 0 && people.every((person) => writtenIds.has(person.id));
    const isDone = people.length > 0 && people.every((person) => next.has(person.id));
    if (isDone && !wasDone) {
      setCelebrating(true);
      if (soundOn) window.setTimeout(playCelebrationSound, 700);
    }
  }

  // Opens a random mailbox among the people you haven't written to.
  // Emptier mailboxes come up a bit more often, and never the same one twice in a row.
  function handleSurprise() {
    if (people.length === 0) return;
    const notWritten = people.filter((person) => person.state !== "written");
    let candidates = notWritten.length > 0 ? notWritten : people;
    if (candidates.length > 1) {
      candidates = candidates.filter((person) => person.id !== lastSurpriseId.current);
    }

    const weights = candidates.map((person) => 1 / (1 + (person.count ?? 0)));
    let ticket = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
    const picked = candidates.find((_, index) => (ticket -= weights[index]) <= 0) ?? candidates[candidates.length - 1];

    lastSurpriseId.current = picked.id;
    setSelectedId(picked.id);
  }

  function toggleSound() {
    const next = !soundOn;
    setSoundOn(next);
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, next ? "on" : "off");
    } catch {
      // Not saved, but the button still works for this visit.
    }
  }

  const listLabel = query ? "Search results" : onlyUnwritten ? "Not written to yet" : "Everyone, A–Z";
  const listTitle = query
    ? `${visiblePeople.length} ${visiblePeople.length === 1 ? "person" : "people"} found`
    : onlyUnwritten
      ? `${visiblePeople.length} left to write to`
      : "Choose a mailbox";

  // Visitors see the closed notice, unless the address ends with ?open
  if (SITE_CLOSED && !new URLSearchParams(window.location.search).has("open")) {
    return <ClosedNotice />;
  }

  return (
    <main className="app-shell">
      <Snowfall />
      <StringLights />

      <button
        aria-expanded={feedOpen}
        aria-label={unseenCount > 0 ? `What’s new, ${unseenCount} new` : "What’s new"}
        className="activity-toggle"
        onClick={openFeed}
        title="What’s new"
        type="button"
      >
        <BellIcon />
        {unseenCount > 0 && <span className="activity-badge">{unseenCount > 9 ? "9+" : unseenCount}</span>}
      </button>

      {feedOpen && (
        <ActivityPanel
          events={feed}
          highlightAfter={highlightAfter}
          nameOf={(personId) => records.find((record) => record.id === personId)?.name ?? "Someone"}
          onClose={() => setFeedOpen(false)}
          onOpen={openFromFeed}
        />
      )}

      <button
        aria-label={soundOn ? "Turn sound off" : "Turn sound on"}
        aria-pressed={soundOn}
        className="sound-toggle"
        onClick={toggleSound}
        title={soundOn ? "Sound on" : "Sound off"}
        type="button"
      >
        <SoundIcon on={soundOn} />
      </button>

      <div className="page-content">
        <header className="hero">
          <div className="ornament ornament-left" aria-hidden="true">✦</div>
          <p className="kicker">
            <span>✦</span> MF’s holiday post <span>✦</span>
          </p>
          <h1>MF Mailboxes</h1>
          <p className="subtitle">
            {MAILBOXES_CLOSED
              ? "The mailboxes are closed, but you can still read your notes"
              : "Leave a note for someone this holiday season"}
          </p>

          <div className="search-wrap">
            <SearchBar onChange={setQuery} value={query} />
            <div className="progress-copy">
              {allWritten ? (
                <span>
                  🎉 You have written to <strong>everyone</strong>!
                </span>
              ) : (
                <span>
                  You have written to <strong>{writtenCount}</strong> of {people.length}
                </span>
              )}
              <span className="holly" aria-hidden="true">❧</span>
            </div>
            <div className="progress-track" aria-hidden="true">
              <span style={{ width: `${people.length ? (writtenCount / people.length) * 100 : 0}%` }} />
            </div>
          </div>
        </header>

        <section className="directory" aria-label="Server members">
          <div className="directory-top">
            <div>
              <p>{listLabel}</p>
              <h2>{listTitle}</h2>
            </div>
            {!query && !onlyUnwritten && status === "ready" && (
              <span className="member-count">{people.length} friends</span>
            )}
          </div>

          {status === "ready" && people.length > 0 && !MAILBOXES_CLOSED && (
            <div className="directory-tools">
              <button
                aria-pressed={onlyUnwritten}
                className={onlyUnwritten ? "filter-chip active" : "filter-chip"}
                onClick={() => setOnlyUnwritten((current) => !current)}
                type="button"
              >
                <span className="filter-dot" aria-hidden="true" />
                Not written to yet
              </button>
              <button className="surprise-button" onClick={handleSurprise} type="button">
                <span aria-hidden="true">🎁</span>
                Surprise me
              </button>
            </div>
          )}

          {status === "ready" && !query && !onlyUnwritten && (
            <ChimneyCard count={chimneyCount} onClick={() => setSelectedId(CHIMNEY_ID)} />
          )}

          {status === "loading" ? (
            <EmptySearch text="Fetching everyone from the server." title="Opening the mailboxes…" />
          ) : status === "error" ? (
            <EmptySearch text="Check your connection and refresh the page." title="Could not load the mailboxes" />
          ) : visiblePeople.length === 0 ? (
            onlyUnwritten && !query ? (
              <EmptySearch text="Every mailbox has a note from you. 🎄" title="You’ve written to everyone!" />
            ) : (
              <EmptySearch />
            )
          ) : (
            <div className="people-list">
              {groups.map(([letter, members]) => (
                <section className="letter-group" key={letter}>
                  <LetterHeading letter={letter} />
                  <div className="rows">
                    {members.map((person) => (
                      <PersonRow
                        key={person.id}
                        onClick={() => setSelectedId(person.id)}
                        person={person}
                        query={query}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </section>

        <footer className="page-footer">
          <span>No stamps needed, just kind words</span>
          <i>✦</i>
        </footer>
      </div>

      {selected && (
        <MailboxSheet
          key={selected.id}
          onClose={() => setSelectedId(null)}
          onSent={handleSent}
          person={selected}
          soundOn={soundOn}
        />
      )}

      {celebrating && <Celebration />}

      {noticeOpen && <ClosingNotice onClose={closeNotice} />}
    </main>
  );
}
