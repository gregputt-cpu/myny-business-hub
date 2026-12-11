export const KIOSK_LOCK_STORAGE_KEY = 'myny_kiosk_lock';
export const KIOSK_LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function clearKioskLock(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(KIOSK_LOCK_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures
  }
}

export function writeKioskLock(classId: string, nowMs = Date.now()): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        KIOSK_LOCK_STORAGE_KEY,
        JSON.stringify({ classId, lockedAt: nowMs })
      );
    }
  } catch {
    // Ignore storage failures so kiosk can still open
  }
}

/**
 * Reads an active Tablet Check-In Kiosk lock from localStorage.
 * Automatically clears stale locks older than 6 hours (or missing/corrupt timestamps)
 * and supports a `?exitKiosk=1` / `?unlockKiosk=1` URL escape hatch.
 */
export function readKioskLockClassId(nowMs = Date.now()): string | null {
  try {
    if (typeof window !== 'undefined' && typeof window.location?.search === 'string') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('exitKiosk') === '1' || params.get('unlockKiosk') === '1') {
        clearKioskLock();
        params.delete('exitKiosk');
        params.delete('unlockKiosk');
        const qs = params.toString();
        const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}`;
        window.history.replaceState({}, '', cleanUrl);
        return null;
      }
    }

    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(KIOSK_LOCK_STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as { classId?: unknown; lockedAt?: unknown } | null;
    const classId =
      typeof parsed?.classId === 'string' && parsed.classId.trim().length > 0
        ? parsed.classId
        : null;
    const lockedAt = typeof parsed?.lockedAt === 'number' ? parsed.lockedAt : NaN;

    if (
      !classId ||
      !Number.isFinite(lockedAt) ||
      nowMs - lockedAt > KIOSK_LOCK_MAX_AGE_MS ||
      lockedAt - nowMs > MAX_FUTURE_SKEW_MS
    ) {
      clearKioskLock();
      return null;
    }

    return classId;
  } catch {
    clearKioskLock();
    return null;
  }
}
