import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  KIOSK_LOCK_MAX_AGE_MS,
  KIOSK_LOCK_STORAGE_KEY,
  clearKioskLock,
  readKioskLockClassId,
  writeKioskLock,
} from '../core/kioskLock.js';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
}

describe('Tablet Check-In Kiosk Lock & Exit Safety', () => {
  const originalLocalStorage = (globalThis as any).localStorage;
  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;

  beforeEach(() => {
    (globalThis as any).localStorage = createMemoryStorage();
  });

  afterEach(() => {
    (globalThis as any).localStorage = originalLocalStorage;
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    vi.restoreAllMocks();
  });

  it('returns active classId when kiosk lock is fresh (< 6 hours)', () => {
    const now = Date.UTC(2026, 10, 26, 10, 0, 0);
    writeKioskLock('class_thu_26', now);

    expect(readKioskLockClassId(now + 30 * 60 * 1000)).toBe('class_thu_26');
  });

  it('auto-expires and clears stale kiosk locks older than 6 hours (e.g. from last week)', () => {
    const lastWeek = Date.UTC(2026, 10, 19, 10, 0, 0);
    const today = Date.UTC(2026, 10, 26, 10, 45, 0);
    writeKioskLock('class_thu_19', lastWeek);

    expect(today - lastWeek).toBeGreaterThan(KIOSK_LOCK_MAX_AGE_MS);
    expect(readKioskLockClassId(today)).toBeNull();
    expect((globalThis as any).localStorage.getItem(KIOSK_LOCK_STORAGE_KEY)).toBeNull();
  });

  it('clears legacy or corrupt kiosk lock entries missing lockedAt', () => {
    (globalThis as any).localStorage.setItem(
      KIOSK_LOCK_STORAGE_KEY,
      JSON.stringify({ classId: 'class_legacy' })
    );
    expect(readKioskLockClassId()).toBeNull();
    expect((globalThis as any).localStorage.getItem(KIOSK_LOCK_STORAGE_KEY)).toBeNull();

    (globalThis as any).localStorage.setItem(KIOSK_LOCK_STORAGE_KEY, 'not-json');
    expect(readKioskLockClassId()).toBeNull();
  });

  it('clears kiosk lock via ?exitKiosk=1 URL escape hatch', () => {
    const now = Date.UTC(2026, 10, 26, 10, 0, 0);
    writeKioskLock('class_thu_26', now);

    const replaceState = vi.fn();
    (globalThis as any).window = {
      location: {
        search: '?exitKiosk=1&foo=bar',
        pathname: '/',
        hash: '',
      },
      history: { replaceState },
    };

    expect(readKioskLockClassId(now + 1000)).toBeNull();
    expect((globalThis as any).localStorage.getItem(KIOSK_LOCK_STORAGE_KEY)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/?foo=bar');
  });

  it('clearKioskLock removes stored lock cleanly', () => {
    writeKioskLock('class_123');
    clearKioskLock();
    expect((globalThis as any).localStorage.getItem(KIOSK_LOCK_STORAGE_KEY)).toBeNull();
  });

  it('renders TabletCheckInKiosk Coach Exit button with touch-callout/context-menu suppression', async () => {
    (globalThis as any).document = { body: {} };
    vi.doMock('react-dom', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react-dom')>();
      return {
        ...actual,
        createPortal: (node: React.ReactNode) => node,
      };
    });

    const { TabletCheckInKiosk } = await import('../components/schedule/TabletCheckInKiosk.js');
    const html = renderToString(
      React.createElement(TabletCheckInKiosk, {
        isOpen: true,
        classTitle: 'Fall Prevention & Mobility',
        classDateLabel: 'Thursday 26 November',
        attendees: [{ clientId: 'c1', clientName: 'Lucy Gange', attended: false }],
        onToggleAttendance: async () => {},
        onExit: () => {},
      })
    );

    expect(html).toContain('Coach Exit (Hold 1.5s)');
    expect(html).toContain('Hold for 1.5 seconds or tap 3 times to exit kiosk mode');
    expect(html).toContain('-webkit-touch-callout:none');
    expect(html).toContain('touch-action:none');
  });
});
