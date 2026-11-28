export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "X-Requested-With": "filer", ...(init?.headers as Record<string, string>) },
  });
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("Authentication required.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Error ${res.status}`);
  return data as T;
}
