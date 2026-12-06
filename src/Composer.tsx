import { useEffect, useMemo } from 'react';
import { createAutocompleteClient } from '@hyperwrite/autocomplete';
import type { ChatMessage } from '@hyperwrite/autocomplete';
import { Autocomplete } from '@hyperwrite/autocomplete/react';
import { fetchAutocompleteSession } from './api';

const MAX_CONTEXT_MESSAGES = 12;

type ComposerProps = {
  userId: string;
  conversationId: string;
  messages: ChatMessage[];
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  sending: boolean;
};

export function Composer({
  userId,
  conversationId,
  messages,
  draft,
  onDraftChange,
  onSend,
  sending,
}: ComposerProps) {
  // One client per signed-in user/composer. The key never leaves the server.
  const client = useMemo(
    () =>
      createAutocompleteClient({
        baseUrl: 'https://autocomplete.dev',
        getSession: fetchAutocompleteSession,
      }),
    [userId],
  );

  useEffect(() => {
    void client.warmSession().catch(() => {});
    // resetSession (not dispose) so React StrictMode's cleanup stays safe.
    return () => client.resetSession();
  }, [client]);

  const recent = useMemo(() => messages.slice(-MAX_CONTEXT_MESSAGES), [messages]);

  return (
    <Autocomplete
      value={draft}
      onValueChange={onDraftChange}
      messages={recent}
      contextKey={`${userId}:${conversationId}`}
      getSuggestions={client.getSuggestions}
      getAvailability={client.getAvailability}
      enabled={!sending}
    >
      <textarea
        id="composer-input"
        name="message"
        aria-label="Your message"
        className="composer__input"
        placeholder="Type a message…"
        value={draft}
        rows={1}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          // The app's handler runs first; Enter sends instead of the SDK using it.
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            onSend();
          }
        }}
      />
    </Autocomplete>
  );
}
