import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApp } from '../server/app.mjs';

const ORIGIN = 'http://localhost:3000';
const KEY = 'test-server-only-key';
const PASSWORD = 'test-seed-password';

const okSession = () =>
  new Response(
    JSON.stringify({
      token: 'browser-token',
      expires_at: Math.floor(Date.now() / 1000) + 600,
      expires_in: 600,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

function createJar() {
  const jar = new Map();
  return {
    store(response) {
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const index = pair.indexOf('=');
        jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
      }
    },
    header() {
      return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    },
    get(name) {
      return jar.get(name);
    },
  };
}

async function startServer(options = {}) {
  const calls = [];
  const fetchImpl =
    options.fetchImpl ??
    (async (url, init) => {
      calls.push({ url, init });
      return okSession();
    });
  const { app } = createApp({
    websiteOrigin: ORIGIN,
    apiKey: KEY,
    fetchImpl,
    seedPassword: PASSWORD,
    ...options.appOptions,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  return {
    calls,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function signIn(base, { email = 'demo@jubilant.local', password = PASSWORD } = {}) {
  const jar = createJar();
  const response = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  jar.store(response);
  return jar;
}

function sessionRequest(base, jar, { origin = ORIGIN, csrf = true } = {}) {
  const headers = { Origin: origin };
  if (jar) headers.Cookie = jar.header();
  if (csrf && jar) headers['X-CSRF-Token'] = jar.get('chat_csrf');
  return fetch(`${base}/api/autocomplete-session`, { method: 'POST', headers });
}

test('refuses to start without a seed password', () => {
  assert.throws(() => createApp({ websiteOrigin: ORIGIN, apiKey: KEY }), /seedPassword/);
});

test('rejects a signed-out caller with 401', async () => {
  const server = await startServer();
  try {
    const response = await sessionRequest(server.base, null);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'sign_in_required' });
    assert.equal(server.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('rejects a mismatched browser Origin with 403', async () => {
  const server = await startServer();
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar, { origin: 'http://127.0.0.1:3000' });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'origin_not_allowed' });
    assert.equal(server.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('accepts an extra configured app origin but keeps using the upstream origin', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return okSession();
  };
  const { app } = createApp({
    websiteOrigin: ORIGIN,
    appOrigins: `${ORIGIN},https://preview.example.test`,
    apiKey: KEY,
    seedPassword: PASSWORD,
    fetchImpl,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const jar = await signIn(base);
    const response = await sessionRequest(base, jar, { origin: 'https://preview.example.test' });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(calls[0].init.body).origin, ORIGIN);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('rejects a mutation without the CSRF token', async () => {
  const server = await startServer();
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar, { csrf: false });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'csrf_failed' });
    assert.equal(server.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('returns only a short-lived token for a signed-in user and never leaks the key', async () => {
  const server = await startServer();
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['expires_at', 'expires_in', 'token']);
    assert.equal(body.token, 'browser-token');
    assert.ok(body.expires_in > 0 && body.expires_in <= 600);
    assert.equal(JSON.stringify(body).includes(KEY), false);

    assert.equal(server.calls.length, 1);
    const [{ url, init }] = server.calls;
    assert.equal(url, 'https://autocomplete.dev/v1/browser-sessions');
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Cookie, undefined);
    const upstreamBody = JSON.parse(init.body);
    assert.equal(upstreamBody.origin, ORIGIN);
    assert.match(upstreamBody.user_id, /^[0-9a-f]{64}$/);
    assert.equal(upstreamBody.user_id.includes('@'), false);
    assert.equal(upstreamBody.user_id, createHash('sha256').update('usr_1').digest('hex'));
  } finally {
    await server.close();
  }
});

test('maps an upstream 429 to a temporary failure', async () => {
  const server = await startServer({
    fetchImpl: async () => new Response('{}', { status: 429 }),
  });
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally {
    await server.close();
  }
});

test('returns 503 when the upstream request throws', async () => {
  const server = await startServer({
    fetchImpl: async () => {
      throw new DOMException('timed out', 'TimeoutError');
    },
  });
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar);
    assert.equal(response.status, 503);
  } finally {
    await server.close();
  }
});

test('rejects an invalid upstream payload with 502', async () => {
  const server = await startServer({
    fetchImpl: async () =>
      new Response(JSON.stringify({ token: '', expires_at: -1 }), { status: 200 }),
  });
  try {
    const jar = await signIn(server.base);
    const response = await sessionRequest(server.base, jar);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'invalid_session_response' });
  } finally {
    await server.close();
  }
});

test('session route reports 503 when no server key is configured', async () => {
  const { app } = createApp({ websiteOrigin: ORIGIN, apiKey: undefined, seedPassword: PASSWORD });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const jar = await signIn(base);
    const response = await sessionRequest(base, jar);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'autocomplete_not_configured' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('chat requires a session and answers the signed-in user', async () => {
  const server = await startServer();
  try {
    const denied = await fetch(`${server.base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ message: 'Hello ' }),
    });
    assert.equal(denied.status, 401);

    const jar = await signIn(server.base);
    const allowed = await fetch(`${server.base}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        Cookie: jar.header(),
        'X-CSRF-Token': jar.get('chat_csrf'),
      },
      body: JSON.stringify({ message: 'Hello ' }),
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { reply: 'You said: Hello' });
    assert.equal(await allowed.headers.get('cache-control'), 'no-store');
  } finally {
    await server.close();
  }
});

test('throttles repeated failed sign-ins', async () => {
  const server = await startServer();
  try {
    const statuses = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await fetch(`${server.base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ email: 'demo@jubilant.local', password: `guess-${attempt}` }),
      });
      statuses.push(response.status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.deepEqual(statuses.slice(10), [429, 429]);

    // The throttle also stops a correct password until the window resets.
    const throttled = await fetch(`${server.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email: 'demo@jubilant.local', password: PASSWORD }),
    });
    assert.equal(throttled.status, 429);
    assert.deepEqual(await throttled.json(), { error: 'too_many_attempts' });
  } finally {
    await server.close();
  }
});

test('answers unknown accounts as slowly as known ones', async () => {
  const server = await startServer();
  const attempt = async (email) => {
    const startedAt = process.hrtime.bigint();
    const response = await fetch(`${server.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: 'wrong-password' }),
    });
    assert.equal(response.status, 401);
    return Number(process.hrtime.bigint() - startedAt) / 1e6;
  };
  try {
    const known = [];
    const unknown = [];
    for (let i = 0; i < 3; i += 1) {
      known.push(await attempt(`demo+${i}@jubilant.local`));
      unknown.push(await attempt(`nobody+${i}@jubilant.local`));
    }
    const average = (samples) => samples.reduce((sum, value) => sum + value, 0) / samples.length;
    // Both paths run one scrypt comparison, so the unknown account cannot be
    // spotted by being an order of magnitude faster (it used to be ~24x faster).
    assert.ok(
      average(unknown) >= average(known) * 0.5,
      `unknown ${average(unknown).toFixed(1)}ms vs known ${average(known).toFixed(1)}ms`,
    );
  } finally {
    await server.close();
  }
});

test('reaps expired sessions when a new one starts', async () => {
  const { app, sessions } = createApp({
    websiteOrigin: ORIGIN,
    apiKey: KEY,
    seedPassword: PASSWORD,
    sessionTtlMs: 25,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await signIn(base);
    const firstSid = first.get('chat_sid');
    assert.equal(sessions.size, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await signIn(base);
    assert.equal(sessions.size, 1);
    assert.equal(sessions.has(firstSid), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('treats a malformed cookie as signed out instead of failing', async () => {
  const server = await startServer();
  try {
    for (const cookie of ['chat_sid=%zz', 'chat_sid=%', 'chat_sid=%E0%A4%A; chat_csrf=ok']) {
      const response = await fetch(`${server.base}/api/me`, { headers: { Cookie: cookie } });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('content-type')?.includes('application/json'), true);
      assert.deepEqual(await response.json(), { error: 'sign_in_required' });
    }
  } finally {
    await server.close();
  }
});
