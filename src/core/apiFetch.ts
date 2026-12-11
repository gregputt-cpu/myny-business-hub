export const APP_SESSION_STORAGE_KEY = 'myny_app_session_token';

let installed = false;

/**
 * Wraps window.fetch so every same-origin /api/* request automatically carries
 * the admin session Bearer token and triggers the Obsidian Aurora login gate on 401.
 */
export function installApiAuthFetchInterceptor(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return;
  }
  installed = true;

  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let isSameOriginApi = false;
    try {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.toString()
          : input.url;
      const parsed = new URL(rawUrl, window.location.origin);
      isSameOriginApi =
        parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
    } catch {
      isSameOriginApi = false;
    }

    if (!isSameOriginApi) {
      return originalFetch(input, init);
    }

    const token = localStorage.getItem(APP_SESSION_STORAGE_KEY);
    const headers = new Headers(
      init?.headers || (input instanceof Request ? input.headers : undefined)
    );

    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const response = await originalFetch(input, {
      ...init,
      headers,
    });

    if (response.status === 401) {
      window.dispatchEvent(new CustomEvent('myny-auth-required'));
    }

    return response;
  };
}
