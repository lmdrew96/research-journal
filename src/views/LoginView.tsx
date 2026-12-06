import { useState, type FormEvent } from 'react';
import { useSession } from '../hooks/useSession';

export default function LoginView() {
  const { signIn } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const failure = await signIn(email, password);
    if (failure) {
      setError(failure);
      setBusy(false);
      return;
    }
    // A full load rather than a state change: the app reads its starting
    // path once, at module load.
    window.location.replace('/dashboard');
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <h1 className="login-title">Sign in to ThreadNotes</h1>
        <label className="manage-form-label" htmlFor="login-email">Email</label>
        <input
          id="login-email"
          className="text-input"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <label className="manage-form-label" htmlFor="login-password">Password</label>
        <input
          id="login-password"
          className="text-input"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && (
          <p className="login-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary login-submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
