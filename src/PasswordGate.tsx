import { useEffect, useState } from 'react';

const STORAGE_KEY = 'gate-unlocked';
// SHA-256 of the default password. Change it here, or set VITE_SITE_PASSWORD_HASH on Build.
const DEFAULT_HASH = '6ea7f720a822d94a1ff286a026553031d726d280380aaddaf3b5bb65df45bd7b';
const PASSWORD_HASH = (import.meta.env.VITE_SITE_PASSWORD_HASH || DEFAULT_HASH).trim().toLowerCase();
const PASSWORD_PLAIN = (import.meta.env.VITE_SITE_PASSWORD ?? '').trim();

async function hashText(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const gateEnabled = PASSWORD_HASH.length > 0 || PASSWORD_PLAIN.length > 0;

export default function PasswordGate({ children }: { children: React.ReactNode }) {
  const [unlocked, setUnlocked] = useState(!gateEnabled);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!gateEnabled) return;
    if (sessionStorage.getItem(STORAGE_KEY) === 'yes') setUnlocked(true);
  }, []);

  if (unlocked) return <>{children}</>;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecking(true);
    setError('');
    try {
      const ok = PASSWORD_HASH
        ? (await hashText(value)) === PASSWORD_HASH
        : value === PASSWORD_PLAIN;
      if (ok) {
        sessionStorage.setItem(STORAGE_KEY, 'yes');
        setUnlocked(true);
      } else {
        setError('Неверный пароль.');
      }
    } catch {
      setError('Не удалось проверить пароль. Обновите страницу.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={submit}>
        <h1>Вход</h1>
        <p className="hint">Введите пароль, чтобы открыть редактор.</p>
        <input
          type="password"
          autoFocus
          autoComplete="current-password"
          value={value}
          placeholder="Пароль"
          onChange={(e) => setValue(e.target.value)}
        />
        {error && <div className="error">{error}</div>}
        <button type="submit" disabled={checking || value.length === 0}>
          {checking ? 'Проверяем…' : 'Войти'}
        </button>
      </form>
    </div>
  );
}
