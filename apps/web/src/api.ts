import { z } from 'zod';
import { userSchema } from '@lessonboard/shared';
import type { publicSettings } from '@lessonboard/shared/settings';
import type { QueryClient } from '@tanstack/react-query';
let csrf = '';
export class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
export async function api<T>(path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST'): Promise<T> {
  const requestCsrf = csrf;
  // A request without a body (GET, DELETE) must not claim to carry JSON: the server rejects an empty JSON body.
  let response: Response;
  try { response = await fetch(`/api${path}`, { method, credentials: 'same-origin', headers: { ...(data === undefined || data instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: data === undefined ? undefined : data instanceof FormData ? data : JSON.stringify(data) }); }
  catch (error) { if (error instanceof Error && error.name === 'AbortError') throw error; throw new ApiError('Unable to connect. Check your internet connection and try again.', 0); }
  let body: unknown;
  try { body = response.status === 204 ? undefined : await response.json(); }
  catch { if (response.ok) throw new ApiError('The server returned an unreadable response. Please try again.', response.status); }
  const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (!response.ok) {
    // An old request must not sign out a newer login that completed meanwhile.
    if (requestCsrf === csrf && !path.startsWith('/auth/')) {
      if (response.status === 401) { csrf = ''; if (path !== '/me') window.dispatchEvent(new Event('signed-out')); }
      else if (response.status === 428) window.dispatchEvent(new Event('auth-changed'));
    }
    const fallback = response.status === 401 ? 'Your session has ended. Sign in again to continue.' : response.status === 429 ? 'Too many requests. Please wait a moment and try again.' : 'Unable to complete your request. Please try again.';
    throw new ApiError(typeof fields.error === 'string' && fields.error.trim() ? fields.error : fallback, response.status);
  }
  if (typeof fields.csrf === 'string') csrf = fields.csrf;
  return body as T;
}
export const sessionSchema = z.object({ user: userSchema, csrf: z.string(), needsConsent: z.boolean().default(false) });
export type Session = z.infer<typeof sessionSchema>;
/** WebSocket address on the server the page came from: `/sync` for whiteboards, `/livekit` for calls. */
export const socketUrl = (path: string) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
export type PublicSettings = ReturnType<typeof publicSettings> & { setupNeeded: boolean };
export async function session() { try { return sessionSchema.parse(await api('/me')); } catch (error) { if (error instanceof ApiError && error.status === 401) return null; throw error; } }
export async function forgetPrivateData(query: QueryClient) {
  await query.cancelQueries(); query.removeQueries({ predicate: entry => !['session', 'settings'].includes(String(entry.queryKey[0])) }); query.setQueryData(['session'], null);
}
