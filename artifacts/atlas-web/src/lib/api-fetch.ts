import { getActiveOwnerEmail } from '@workspace/api-client-react';

const DEFAULT_CLOUD_API_ORIGIN = 'https://digital-twin-suite.onrender.com';

export type AtlasClientRuntime = 'desktop' | 'mobile' | 'web';

export function detectClientRuntime(): AtlasClientRuntime {
  if (typeof window === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  if ((window as any).atlasDesktop || /electron/i.test(ua)) return 'desktop';
  const proto = window.location?.protocol || '';
  if (
    proto === 'capacitor:' ||
    proto === 'ionic:' ||
    (window as any).Capacitor?.isNativePlatform?.() ||
    /android|iphone|ipad|ipod/i.test(ua)
  ) {
    return 'mobile';
  }
  return 'web';
}

/**
 * Resolves the API base origin so the exact same web bundle works seamlessly across:
 * 1. Web Browser (same-origin '')
 * 2. Local Workstation Electron Desktop App (same-origin http://127.0.0.1:<port>)
 * 3. Native Mobile App via Capacitor/WebView (explicit VITE_API_BASE_URL or stored server origin)
 */
export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    const stored = localStorage.getItem('atlas_api_base_url')?.trim();
    if (stored) return stored.replace(/\/+$/, '');
  } catch {}

  const envBase = (import.meta.env?.VITE_API_BASE_URL || '').trim();
  if (envBase) return envBase.replace(/\/+$/, '');

  const proto = window.location?.protocol || '';
  if (proto === 'capacitor:' || proto === 'ionic:' || proto === 'file:') {
    return DEFAULT_CLOUD_API_ORIGIN;
  }
  return '';
}

export function setApiBaseUrl(url: string): void {
  try {
    const cleaned = url.trim().replace(/\/+$/, '');
    if (cleaned) localStorage.setItem('atlas_api_base_url', cleaned);
    else localStorage.removeItem('atlas_api_base_url');
  } catch {}
}

export function resolveApiUrl(input: string): string {
  if (!input || /^https?:\/\//i.test(input)) return input;
  const base = getApiBaseUrl();
  if (!base) return input;
  return `${base}${input.startsWith('/') ? '' : '/'}${input}`;
}

export function getSessionToken(): string | null {
  try {
    return sessionStorage.getItem('atlas_session_token') || localStorage.getItem('atlas_session_token');
  } catch {
    return null;
  }
}

export function setSessionToken(token: string): void {
  try {
    sessionStorage.setItem('atlas_session_token', token);
    // Persist across app restarts for Mobile PWA / Capacitor / Electron Desktop
    localStorage.setItem('atlas_session_token', token);
  } catch (_) {}
}

export function removeSessionToken(): void {
  try {
    sessionStorage.removeItem('atlas_session_token');
    localStorage.removeItem('atlas_session_token');
  } catch (_) {}
}

/**
 * Universal apiFetch guaranteeing X-Owner-Email, X-Atlas-Client, Authorization headers,
 * and Capacitor/Mobile base URL resolution.
 */
export async function apiFetch<T = any>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const activeEmail = getActiveOwnerEmail();

  if (!headers.has('X-Owner-Email') && !headers.has('x-owner-email')) {
    headers.set('X-Owner-Email', activeEmail);
  }

  if (!headers.has('X-Atlas-Client')) {
    headers.set('X-Atlas-Client', detectClientRuntime());
  }

  const token = getSessionToken();
  if (token && !headers.has('Authorization') && !headers.has('authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const resolvedInput = typeof input === 'string' ? resolveApiUrl(input) : input;
  const res = await fetch(resolvedInput, { ...init, headers });
  if (!res.ok) {
    const errorText = await res.text();
    let errJson: any;
    try {
      errJson = JSON.parse(errorText);
    } catch {
      errJson = { error: errorText || `HTTP ${res.status}` };
    }

    if (res.status === 401 && typeof window !== 'undefined') {
      removeSessionToken();
      const code = errJson?.code;
      if (!window.location.pathname.startsWith('/login')) {
        window.location.href = `/login?reason=${code === 'SESSION_SUPERSEDED' ? 'superseded' : 'unauthorized'}`;
      }
    }

    throw new Error(errJson.error || `HTTP ${res.status}`);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text) {
    return undefined as T;
  }

  return JSON.parse(text) as T;
}
