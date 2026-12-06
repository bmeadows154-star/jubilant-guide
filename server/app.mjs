import express from 'express';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SESSION_COOKIE = 'chat_sid';
const CSRF_COOKIE = 'chat_csrf';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const SESSION_SWEEP_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 5000;
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const LOGIN_RATE_LIMIT_MAX = 10;
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const AUTocomplete_SESSION_URL = 'https://autocomplete.dev/v1/browser-sessions';

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function createUser(id, email, password) {
  const salt = randomBytes(16).toString('hex');
  return { id, email, salt, passwordHash: scryptSync(password, salt, 64).toString('hex') };
}

function passwordMatches(user, password) {
  const expected = Buffer.from(user.passwordHash, 'hex');
  const actual = scryptSync(password, user.salt, 64);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const raw = part.slice(index + 1).trim();
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // A malformed escape is just a cookie that will not match any session.
      value = raw;
    }
    cookies[name] = value;
  }
  return cookies;
}

const publicUser = (user) => ({ id: user.id, email: user.email });

export function createApp({
  websiteOrigin,
  appOrigins = websiteOrigin,
  apiKey,
  fetchImpl = globalThis.fetch,
  seedEmail = 'demo@jubilant.local',
  seedPassword,
  sessionTtlMs = SESSION_TTL_MS,
} = {}) {
  if (!websiteOrigin) throw new Error('createApp requires websiteOrigin');
  // No built-in password: the seeded account must be given a secret from the
  // server environment, otherwise the demo credentials are public knowledge.
  if (!seedPassword) throw new Error('createApp requires seedPassword');

  // Origins allowed to call this app's own API. The Autocomplete upstream origin
  // stays `websiteOrigin`, which must be the approved one.
  const allowedOrigins = new Set(
    String(appOrigins)
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  );

  const app = express();
  const users = new Map([[seedEmail.toLowerCase(), createUser('usr_1', seedEmail, seedPassword)]]);
  // Verified against for unknown emails so a bad login costs the same work
  // whether or not the account exists.
  const decoyUser = createUser('usr_decoy', 'decoy@invalid', randomBytes(32).toString('hex'));
  const sessions = new Map();
  const rateBuckets = new Map();
  const loginAttempts = new Map();
  const secureCookies = websiteOrigin.startsWith('https:');

  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  const reapExpired = (now = Date.now()) => {
    for (const [sid, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(sid);
    }
    for (const [key, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(key);
    }
    for (const [key, bucket] of loginAttempts) {
      if (bucket.resetAt <= now) loginAttempts.delete(key);
    }
  };

  const sweepTimer = setInterval(reapExpired, SESSION_SWEEP_MS);
  sweepTimer.unref?.();

  const currentUser = (req) => {
    const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!sid) return null;
    const session = sessions.get(sid);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(sid);
      return null;
    }
    for (const user of users.values()) {
      if (user.id === session.userId) return user;
    }
    return null;
  };

  const requireUser = (req, res, next) => {
    const user = currentUser(req);
    if (!user) {
      res.set('Cache-Control', 'no-store');
      return res.status(401).json({ error: 'sign_in_required' });
    }
    req.user = user;
    next();
  };

  const requireSameOrigin = (req, res, next) => {
    if (!allowedOrigins.has(req.get('origin'))) {
      res.set('Cache-Control', 'no-store');
      return res.status(403).json({ error: 'origin_not_allowed' });
    }
    next();
  };

  const requireCsrf = (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[CSRF_COOKIE];
    if (!token || token !== req.get('x-csrf-token')) {
      res.set('Cache-Control', 'no-store');
      return res.status(403).json({ error: 'csrf_failed' });
    }
    next();
  };

  // Counts failed sign-in attempts per client and account so guessing is slow
  // even though the password check itself is deliberately expensive.
  const countLoginAttempt = (key) => {
    const now = Date.now();
    const bucket = loginAttempts.get(key);
    if (!bucket || bucket.resetAt <= now) {
      loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_RATE_LIMIT_WINDOW_MS });
      return false;
    }
    bucket.count += 1;
    return bucket.count > LOGIN_RATE_LIMIT_MAX;
  };

  const startSession = (res, userId) => {
    reapExpired();
    const sid = randomBytes(32).toString('hex');
    const csrf = randomBytes(32).toString('hex');
    sessions.set(sid, { userId, expiresAt: Date.now() + sessionTtlMs });
    res.cookie(SESSION_COOKIE, sid, {
      httpOnly: true,
      sameSite: 'strict',
      secure: secureCookies,
      path: '/',
    });
    res.cookie(CSRF_COOKIE, csrf, {
      httpOnly: false,
      sameSite: 'strict',
      secure: secureCookies,
      path: '/',
    });
  };

  app.get('/api/me', (req, res) => {
    const user = currentUser(req);
    res.set('Cache-Control', 'no-store');
    if (!user) return res.status(401).json({ error: 'sign_in_required' });
    return res.json({ user: publicUser(user) });
  });

  app.post('/api/login', requireSameOrigin, (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const attemptKey = `${req.ip}|${email}`;

    res.set('Cache-Control', 'no-store');
    if (countLoginAttempt(attemptKey)) {
      return res.status(429).json({ error: 'too_many_attempts' });
    }

    const user = users.get(email);
    // Always pay for a full hash comparison, so a miss takes as long as a hit.
    const matched = passwordMatches(user ?? decoyUser, password);
    if (!user || !matched) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    loginAttempts.delete(attemptKey);
    startSession(res, user.id);
    return res.json({ user: publicUser(user) });
  });

  app.post('/api/logout', requireSameOrigin, requireCsrf, (req, res) => {
    const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (sid) sessions.delete(sid);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.clearCookie(CSRF_COOKIE, { path: '/' });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true });
  });

  // The app's own assistant reply. Autocomplete never generates these.
  app.post('/api/chat', requireUser, requireSameOrigin, requireCsrf, (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    res.set('Cache-Control', 'no-store');
    if (!message) return res.status(400).json({ error: 'empty_message' });
    return res.json({ reply: `You said: ${message.slice(0, 500)}` });
  });

  // Session broker: the browser never sees AUTOCOMPLETE_API_KEY.
  app.post(
    '/api/autocomplete-session',
    requireUser,
    requireSameOrigin,
    requireCsrf,
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      if (!apiKey) {
        return res.status(503).json({ error: 'autocomplete_not_configured' });
      }

      const bucket = rateBuckets.get(req.user.id) ?? { count: 0, resetAt: Date.now() + RATE_LIMIT_WINDOW_MS };
      if (bucket.resetAt <= Date.now()) {
        bucket.count = 0;
        bucket.resetAt = Date.now() + RATE_LIMIT_WINDOW_MS;
      }
      bucket.count += 1;
      rateBuckets.set(req.user.id, bucket);
      if (bucket.count > RATE_LIMIT_MAX) {
        return res.status(429).json({ error: 'rate_limited' });
      }

      const opaqueUserId = sha256(req.user.id);
      const startedAt = performance.now();

      try {
        const upstream = await fetchImpl(AUTocomplete_SESSION_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ user_id: opaqueUserId, origin: websiteOrigin }),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          redirect: 'error',
        });

        if (!upstream.ok) {
          return res
            .status(upstream.status === 429 ? 429 : 502)
            .json({ error: 'autocomplete_unavailable' });
        }

        const session = await upstream.json();
        const token = session?.token;
        const expiresAt = session?.expires_at;
        if (
          typeof token !== 'string' ||
          token.length === 0 ||
          !Number.isSafeInteger(expiresAt) ||
          expiresAt <= 0
        ) {
          return res.status(502).json({ error: 'invalid_session_response' });
        }

        let expiresIn;
        if (Object.hasOwn(session, 'expires_in')) {
          const upstreamExpiresIn = session.expires_in;
          if (
            typeof upstreamExpiresIn !== 'number' ||
            !Number.isFinite(upstreamExpiresIn) ||
            upstreamExpiresIn < 0 ||
            upstreamExpiresIn > 900
          ) {
            return res.status(502).json({ error: 'invalid_session_response' });
          }
          // Account for the time spent talking to the upstream service.
          expiresIn = upstreamExpiresIn - Math.max(0, performance.now() - startedAt) / 1000;
        } else {
          expiresIn = Math.min(900, expiresAt - Date.now() / 1000);
        }
        if (expiresIn <= 0) {
          return res.status(502).json({ error: 'invalid_session_response' });
        }

        return res.json({ token, expires_at: expiresAt, expires_in: expiresIn });
      } catch {
        return res.status(503).json({ error: 'autocomplete_unavailable' });
      }
    },
  );

  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

  const distDirectory = path.join(process.cwd(), 'dist');
  if (fs.existsSync(distDirectory)) {
    app.use(express.static(distDirectory));
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      return res.sendFile(path.join(distDirectory, 'index.html'));
    });
  }

  return { app, users, sessions };
}
