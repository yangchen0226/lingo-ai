import React from 'react';

const RELOAD_MARKER_KEY = 'lingo_chunk_reload_attempted';
let reloadInFlight = false;

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
        ? error
        : String(error || '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError|Loading chunk [\w-]+ failed/i.test(
    message
  );
}

function getBuildEntryFingerprint(): string {
  try {
    const scripts = Array.from(document.querySelectorAll('script[type="module"][src]'));
    const entrySrc = scripts.map((s) => s.getAttribute('src') || '').find((src) => src.includes('/assets/'));
    return entrySrc || window.location.pathname || '/';
  } catch {
    return '/';
  }
}

export function clearChunkReloadMarker(): void {
  try {
    window.sessionStorage.removeItem(RELOAD_MARKER_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * Triggers at most one guarded page reload per failing build/entry when a stale
 * tab tries to import a hashed JS/CSS chunk replaced by a newer deployment.
 * Cleared only after a lazy module successfully loads, preventing slow-network loops.
 */
export function tryRecoverFromChunkError(error: unknown): boolean {
  if (typeof window === 'undefined' || !isChunkLoadError(error)) return false;
  if (reloadInFlight) return true;
  const fingerprint = getBuildEntryFingerprint();
  try {
    if (window.sessionStorage.getItem(RELOAD_MARKER_KEY) === fingerprint) {
      return false;
    }
    window.sessionStorage.setItem(RELOAD_MARKER_KEY, fingerprint);
  } catch {
    // sessionStorage unavailable (e.g. strict privacy mode) — do not loop blindly
    return false;
  }
  reloadInFlight = true;
  window.location.reload();
  return true;
}

export function installChunkErrorRecovery(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('vite:preloadError', (event: Event) => {
    const payload = (event as CustomEvent)?.detail ?? (event as { payload?: unknown }).payload ?? event;
    // Do NOT call event.preventDefault(): Vite 5.4 resolves undefined when prevented,
    // which would hide the original chunk error from React.lazy error handlers.
    tryRecoverFromChunkError(payload || 'Failed to fetch dynamically imported module');
  });
}

export function lazyWithChunkRecovery<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return React.lazy(() =>
    factory()
      .then((mod) => {
        clearChunkReloadMarker();
        return mod;
      })
      .catch((error: unknown) => {
        if (reloadInFlight || tryRecoverFromChunkError(error)) {
          // Keep Suspense fallback visible until the browser finishes reloading
          return new Promise<{ default: T }>(() => {});
        }
        throw error;
      })
  );
}
