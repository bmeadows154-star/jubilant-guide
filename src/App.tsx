import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '@hyperwrite/autocomplete';
import { getMe, login, logout, sendChat } from './api';
import type { AuthUser } from './api';
import { Composer } from './Composer';

type ChatEntry = ChatMessage & { id: string };

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let active = true;
    getMe()
      .then((found) => {
        if (active) setUser(found);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const signOut = useCallback(async () => {
    try {
      await logout();
    } finally {
      setUser(null);
    }
  }, []);

  if (checking) {
    return <main className="app app--centered">Loading…</main>;
  }

  if (!user) {
    return <LoginScreen onSignedIn={setUser} />;
  }

  // key={user.id} clears the draft and unmounts the composer on account changes.
  return <ChatScreen key={user.id} user={user} onSignOut={signOut} />;
}

function LoginScreen({ onSignedIn }: { onSignedIn: (user: AuthUser) => void }) {
  const [email, setEmail] = useState('demo@jubilant.local');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await login(email, password));
    } catch {
      setError('That email and password did not match.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="app app--centered">
      <form className="card login" onSubmit={submit}>
        <h1>Jubilant Guide</h1>
        <p className="muted">Sign in to continue.</p>
        <label htmlFor="email">Email</label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <label htmlFor="password">Password</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="muted hint">Demo account: demo@jubilant.local / jubilant-demo-pass</p>
      </form>
    </main>
  );
}

function ChatScreen({ user, onSignOut }: { user: AuthUser; onSignOut: () => void }) {
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const conversationId = 'main';

  const contextMessages = useMemo<ChatMessage[]>(
    () => entries.map(({ role, content }) => ({ role, content })),
    [entries],
  );

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft('');
    setSending(true);
    setError(null);
    setEntries((previous) => [...previous, { id: newId(), role: 'user', content: text }]);
    try {
      const reply = await sendChat(text);
      setEntries((previous) => [
        ...previous,
        { id: newId(), role: 'assistant', content: reply },
      ]);
    } catch {
      setError('Message could not be sent.');
    } finally {
      setSending(false);
    }
  };

  return (
    <main className="app">
      <header className="topbar">
        <div>
          <strong>Jubilant Guide</strong>
          <span className="muted"> · {user.email}</span>
        </div>
        <button type="button" className="link" onClick={onSignOut}>
          Sign out
        </button>
      </header>

      <section className="messages" aria-live="polite">
        {entries.length === 0 ? (
          <p className="muted">No messages yet. Start typing to see inline suggestions.</p>
        ) : (
          entries.map((entry) => (
            <article key={entry.id} className={`bubble bubble--${entry.role}`}>
              {entry.content}
            </article>
          ))
        )}
        {error ? <p className="error">{error}</p> : null}
      </section>

      <footer className="composer">
        <Composer
          userId={user.id}
          conversationId={conversationId}
          messages={contextMessages}
          draft={draft}
          onDraftChange={setDraft}
          onSend={send}
          sending={sending}
        />
        <button type="button" className="send" onClick={send} disabled={!draft.trim() || sending}>
          Send
        </button>
      </footer>
    </main>
  );
}
