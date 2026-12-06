import { createApp } from './app.mjs';

const websiteOrigin = process.env.AUTOCOMPLETE_WEBSITE_ORIGIN;
if (!websiteOrigin) {
  throw new Error('Set AUTOCOMPLETE_WEBSITE_ORIGIN (server-side) before starting the API.');
}

const apiKey = process.env.AUTOCOMPLETE_API_KEY;
if (!apiKey) {
  console.warn('[server] AUTOCOMPLETE_API_KEY is not set; autocomplete sessions will return 503.');
}

// No fallback password: a built-in default would sign anyone in on a deploy.
const seedPassword = process.env.SEED_PASSWORD;
if (!seedPassword) {
  throw new Error('Set SEED_PASSWORD (server-side) before starting the API.');
}

const { app } = createApp({
  websiteOrigin,
  appOrigins: process.env.APP_ORIGINS || websiteOrigin,
  apiKey,
  seedEmail: process.env.SEED_EMAIL || 'demo@jubilant.local',
  seedPassword,
});

const port = Number(process.env.PORT || 3001);
app.listen(port, '127.0.0.1', () => {
  console.log(`[server] api listening on http://127.0.0.1:${port} (origin ${websiteOrigin})`);
});
