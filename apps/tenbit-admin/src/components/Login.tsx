import { useState } from 'react';
import { motion } from 'framer-motion';
import { FilmIcon } from './Icons';

export default function Login({
  onLogin,
  googleAuth,
}: {
  onLogin: (token: string) => Promise<void>;
  googleAuth: boolean;
}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onLogin(token.trim());
    } catch {
      setError('Invalid token — check TENBIT_ADMIN_TOKEN on the server.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-6">
      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-sm"
      >
        <div className="card p-8">
          <div className="mb-6 text-center">
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-3xl border border-accent/25 bg-accent/10 text-accent-light shadow-[0_0_40px_rgba(200,148,92,0.15)]">
              <FilmIcon className="h-8 w-8" />
            </div>
            <h1 className="font-display text-2xl text-warm">Tenbit Admin</h1>
            <p className="mt-1 text-sm text-warm-subtle">
              Library management console
            </p>
          </div>

          {googleAuth && (
            <>
              <a
                href="/api/auth/login"
                className="btn-primary flex w-full items-center justify-center gap-3"
              >
                <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#FFC107"
                    d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.5 29.4 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"
                  />
                  <path
                    fill="#FF3D00"
                    d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.5 29.4 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
                  />
                  <path
                    fill="#4CAF50"
                    d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"
                  />
                  <path
                    fill="#1976D2"
                    d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 40.4 44 35 44 24c0-1.3-.1-2.6-.4-3.9z"
                  />
                </svg>
                Sign in with Google
              </a>

              <div className="my-5 flex items-center gap-3">
                <span className="h-px flex-1 bg-warm-faint" />
                <span className="text-xs uppercase tracking-widest text-warm-subtle">
                  or use access token
                </span>
                <span className="h-px flex-1 bg-warm-faint" />
              </div>
            </>
          )}

          <form onSubmit={submit}>
            <label className="label">Access token</label>
            <input
              type="password"
              className="input"
              placeholder="Paste TENBIT_ADMIN_TOKEN"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoFocus={!googleAuth}
            />
            {error && <p className="mt-3 text-sm text-red-300">{error}</p>}
            <button type="submit" className="btn-primary mt-5 w-full" disabled={busy || !token.trim()}>
              {busy ? 'Signing in…' : 'Enter'}
            </button>
          </form>
        </div>
      </motion.div>
    </div>
  );
}
