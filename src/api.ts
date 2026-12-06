export type AuthUser = { id: string; email: string };

export type AutocompleteSession = {
  token: string;
  expires_at: number;
  expires_in: number;
};

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

/** Same-origin fetch that echoes the double-submit CSRF cookie on mutations. */
async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const csrf = readCookie('chat_csrf');
  if (csrf) headers.set('X-CSRF-Token', csrf);
  return fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  });
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

export async function getMe(): Promise<AuthUser | null> {
  const response = await apiFetch('/api/me');
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`me_failed_${response.status}`);
  const body = await readJson<{ user: AuthUser }>(response);
  return body.user;
}

export async function login(email: string, password: string): Promise<AuthUser> {
  const response = await apiFetch('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  if (response.status === 401) throw new Error('invalid_credentials');
  if (!response.ok) throw new Error(`login_failed_${response.status}`);
  const body = await readJson<{ user: AuthUser }>(response);
  return body.user;
}

export async function logout(): Promise<void> {
  await apiFetch('/api/logout', { method: 'POST', body: JSON.stringify({}) });
}

export async function sendChat(message: string): Promise<string> {
  const response = await apiFetch('/api/chat', {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
  if (!response.ok) throw new Error(`chat_failed_${response.status}`);
  const body = await readJson<{ reply: string }>(response);
  return body.reply;
}

/** Used by the SDK as `getSession`; returns only the short-lived browser token. */
export async function fetchAutocompleteSession(): Promise<AutocompleteSession> {
  const response = await apiFetch('/api/autocomplete-session', {
    method: 'POST',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('Autocomplete session unavailable');
  return readJson<AutocompleteSession>(response);
}
