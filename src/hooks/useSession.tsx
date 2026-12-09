import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

/**
 * Who is signed in, from the server's HttpOnly session cookie (api/auth.ts).
 * Replaces Clerk. The cookie rides along on every same-origin fetch by
 * itself, so nothing else in the app handles a token.
 */

export interface Account {
  id: string;
  email: string;
}

type Status = 'loading' | 'signed-in' | 'signed-out';

interface SessionValue {
  status: Status;
  account: Account | null;
  /** Resolves to an error message, or null on success. */
  signIn: (email: string, password: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  /**
   * The server stopped recognising the session mid-use. Goes to sign-in like
   * signing out, but keeps this device's data and unsent edits, which are
   * pushed once the same account signs back in.
   */
  sessionExpired: () => void;
}

// The last account the server confirmed. Used only when the server can't be
// reached at all (offline, a deploy in flight), so the cached library still
// opens instead of a sign-in form that couldn't work anyway. A 200 saying
// "nobody" always wins over it.
const ACCOUNT_CACHE_KEY = 'threadnotes-account';

const readCachedAccount = (): Account | null => {
  try {
    const raw = localStorage.getItem(ACCOUNT_CACHE_KEY);
    return raw ? (JSON.parse(raw) as Account) : null;
  } catch {
    return null;
  }
};

const writeCachedAccount = (account: Account | null): void => {
  if (account) localStorage.setItem(ACCOUNT_CACHE_KEY, JSON.stringify(account));
  else localStorage.removeItem(ACCOUNT_CACHE_KEY);
};

const postAuth = async (body: object): Promise<{ status: number; data: Record<string, unknown> }> => {
  const res = await fetch('/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
};

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [account, setAccount] = useState<Account | null>(null);

  const settle = useCallback((next: Account | null) => {
    writeCachedAccount(next);
    setAccount(next);
    setStatus(next ? 'signed-in' : 'signed-out');
  }, []);

  useEffect(() => {
    let cancelled = false;
    postAuth({ action: 'me' })
      .then(({ data }) => {
        if (!cancelled) settle((data.account as Account | null) ?? null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.warn('[session] Could not reach /api/auth; using the cached account if any.', err);
        const cached = readCachedAccount();
        setAccount(cached);
        setStatus(cached ? 'signed-in' : 'signed-out');
      });
    return () => {
      cancelled = true;
    };
  }, [settle]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<string | null> => {
      try {
        const { status: code, data } = await postAuth({ action: 'login', email, password });
        if (code !== 200) return (data.error as string) ?? 'Could not sign in.';
        settle(data.account as Account);
        return null;
      } catch (err) {
        console.error('[session] Sign-in request failed', err);
        return "Couldn't reach ThreadNotes. Check your connection and try again.";
      }
    },
    [settle],
  );

  const signOut = useCallback(async () => {
    try {
      await postAuth({ action: 'logout' });
    } catch (err) {
      // The local state still clears: a stale server session expires on its
      // own, and leaving the UI signed in would be worse.
      console.error('[session] Sign-out request failed', err);
    }
    settle(null);
  }, [settle]);

  const sessionExpired = useCallback(() => {
    console.warn('[session] The server no longer recognises this session; asking to sign in again.');
    settle(null);
  }, [settle]);

  return (
    <SessionContext.Provider value={{ status, account, signIn, signOut, sessionExpired }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside <SessionProvider>');
  return ctx;
}
