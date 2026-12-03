import { buildApp } from './app.js';
import { settings } from './config.js';

/** Starts the HTTP API; the returned function stops it. */
export async function startApi() {
  const app = await buildApp();
  await app.listen({ host: '0.0.0.0', port: settings.API_PORT });
  return () => app.close();
}
