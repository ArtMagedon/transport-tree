const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

export async function api(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Ошибка API: HTTP ${response.status}`);
  return body;
}
