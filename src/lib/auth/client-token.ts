export const STEWARD_API_TOKEN_STORAGE_KEY = "steward.apiToken";

export function getStoredApiToken(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const legacy = window.localStorage.getItem(STEWARD_API_TOKEN_STORAGE_KEY);
  const value = window.sessionStorage.getItem(STEWARD_API_TOKEN_STORAGE_KEY) ?? legacy;
  if (legacy) persistApiToken(value);
  return value && value.trim().length > 0 ? value.trim() : null;
}

export function persistApiToken(token: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.removeItem(STEWARD_API_TOKEN_STORAGE_KEY);
  if (!token) {
    window.sessionStorage.removeItem(STEWARD_API_TOKEN_STORAGE_KEY);
    return;
  }
  window.sessionStorage.setItem(STEWARD_API_TOKEN_STORAGE_KEY, token);
}

export function withClientApiToken(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers ?? {});
  const token = getStoredApiToken();
  if (token && !headers.has("authorization") && !headers.has("x-steward-token")) {
    headers.set("authorization", `Bearer ${token}`);
  }
  return {
    ...init,
    headers,
  };
}
