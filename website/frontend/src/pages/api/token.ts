import type { APIRoute } from 'astro';
import { backendMe, getApiFetcher, getSessionToken } from '../../lib/backend';

/**
 * Re-issue the raw session token to JS — but only when the server still considers
 * the session valid. Needed after the tab was closed: the httpOnly cookie survives,
 * while the sessionStorage copy (used as E2E key material) is gone. Without this,
 * the UI would say "logged in" while every encrypted chat request fails.
 */
export const GET: APIRoute = async (Astro) => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const token = getSessionToken(Astro);
  if (!token) return new Response(JSON.stringify({ token: null }), { status: 200, headers });
  const res = await backendMe(token, getApiFetcher(Astro));
  return new Response(JSON.stringify({ token: res.ok ? token : null }), { status: 200, headers });
};
