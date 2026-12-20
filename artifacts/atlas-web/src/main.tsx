import { createRoot } from 'react-dom/client';

import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';
import { detectClientRuntime, getSessionToken, resolveApiUrl } from '@/lib/api-fetch';

import './index.css';

// Global API Interceptor ensuring multi-tenant isolation, session headers, and Mobile/Capacitor base URL on EVERY fetch
const originalFetch = window.fetch;
window.fetch = async function (input: RequestInfo | URL, init?: RequestInit) {
  try {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith('/api') || urlStr.includes('/api/')) {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      if (!headers.has('X-Owner-Email') && !headers.has('x-owner-email')) {
        let activeEmail = 'deepak.paranjape@kentplc.com';
        try {
          const stored = localStorage.getItem('atlas_active_owner_email');
          if (stored && stored.trim()) activeEmail = stored.trim();
        } catch (_) {}
        headers.set('X-Owner-Email', activeEmail);
      }
      if (!headers.has('X-Atlas-Client')) {
        headers.set('X-Atlas-Client', detectClientRuntime());
      }
      const token = getSessionToken();
      if (token && !headers.has('Authorization') && !headers.has('authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      const nextInput = typeof input === 'string' && urlStr.startsWith('/api') ? resolveApiUrl(urlStr) : input;
      return originalFetch(nextInput, { ...init, headers });
    }
  } catch (_) {}
  return originalFetch(input, init);
};

// Register PWA Service Worker for Mobile Home Screen installability & offline shell readiness (Web/Mobile only)
if ('serviceWorker' in navigator && window.location.protocol.startsWith('http') && !(window as any).atlasDesktop) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Service worker optional
    });
  });
}

createRoot(document.getElementById('root')!, {
  onCaughtError: (error, errorInfo) => {
    console.error(error, errorInfo);
  },
}).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
