import type { Suggestion } from '../../api/suggestions';

export type { Suggestion };

async function call<T>(method: 'GET' | 'POST' | 'PATCH', body?: object, query?: string): Promise<T> {
  const res = await fetch(`/api/suggestions${query ? `?${query}` : ''}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? `Suggestions request failed (${res.status})`);
  return json as T;
}

/** What was already suggested for this thread. No Claude call, so it's instant. */
export const cachedSuggestions = (projectId: string, threadId: string): Promise<{ suggestions: Suggestion[] }> =>
  call('GET', undefined, new URLSearchParams({ projectId, threadId }).toString());

/** Check what's new or edited since the thread's last check. `more` means a later call has more to check. */
export const checkSuggestions = (
  projectId: string,
  threadId: string,
): Promise<{ suggestions: Suggestion[]; more: boolean }> => call('POST', { projectId, threadId });

/** Nae's verdict on one suggestion: dismissed never comes back; accepted means she drew the line. */
export const markSuggestion = (
  projectId: string,
  threadId: string,
  itemType: Suggestion['itemType'],
  itemId: string,
  status: 'dismissed' | 'accepted',
): Promise<{ ok: true }> => call('PATCH', { projectId, threadId, itemType, itemId, status });
