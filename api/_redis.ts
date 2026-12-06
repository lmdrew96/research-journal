/**
 * A minimal Upstash Redis client over its REST API: each command is a JSON
 * array POSTed to the database URL. ThreadNotes needs six commands for
 * sessions and rate limits, which doesn't justify the @upstash/redis
 * dependency.
 *
 * Read lazily, so a missing variable fails the request that needs Redis
 * rather than the module load.
 */

type Arg = string | number;

const command = async <T>(...args: Arg[]): Promise<T> => {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set');

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(args),
  });
  let body: { result?: T; error?: string };
  try {
    body = (await res.json()) as { result?: T; error?: string };
  } catch {
    throw new Error(`Redis ${args[0]} failed: HTTP ${res.status}, non-JSON response`);
  }
  if (!res.ok || body.error) throw new Error(`Redis ${args[0]} failed: ${body.error ?? `HTTP ${res.status}`}`);
  return body.result as T;
};

export const redis = {
  get: (key: string) => command<string | null>('GET', key),
  setEx: (key: string, value: string, seconds: number) => command<'OK'>('SET', key, value, 'EX', seconds),
  del: (key: string) => command<number>('DEL', key),
  incr: (key: string) => command<number>('INCR', key),
  expire: (key: string, seconds: number) => command<number>('EXPIRE', key, seconds),
  ttl: (key: string) => command<number>('TTL', key),
};
