import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { LiveConnectModal, type LiveSyncStatus } from '../components/sync/LiveConnectModal.js';

describe('LiveConnectModal Component', () => {
  const mockStatusConnected: LiveSyncStatus = {
    connected: true,
    liveUrl: 'https://meyoufitness-gvnumdpq.manus.space',
    lastPullAt: '2026-11-14T17:30:00.000Z',
    lastPushAt: '2026-11-14T17:40:00.000Z',
    dataVersion: '1.4',
    pendingOutboxCount: 2,
    syncInProgress: false,
    lastError: null,
    publicHostAuthRequired: false,
    authenticated: true,
  };

  const mockStatusDisconnected: LiveSyncStatus = {
    connected: false,
    liveUrl: 'https://meyoufitness-gvnumdpq.manus.space',
    lastPullAt: null,
    lastPushAt: null,
    dataVersion: '1.0',
    pendingOutboxCount: 0,
    syncInProgress: false,
    lastError: 'Connection refused',
    publicHostAuthRequired: true,
    authenticated: false,
  };

  it('renders null when !isOpen and !isLockedGate', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: false,
        isLockedGate: false,
        status: mockStatusConnected,
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );
    expect(html).toBe('');
  });

  it('renders full-screen security gate when isLockedGate is true even if isOpen is false', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: false,
        isLockedGate: true,
        status: mockStatusDisconnected,
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('z-[100]');
    expect(html).toContain('MYNY Admin Security Gate');
    expect(html).toContain('https://meyoufitness-gvnumdpq.manus.space');
    expect(html).toContain('Safe Live Mode');
    expect(html).toContain('Two-way live data sync active');
    expect(html).toContain('Website Admin Password');
    expect(html).toContain('Unlock MYNY Admin Access');
    // Cannot be dismissed: no close button
    expect(html).not.toContain('aria-label="Close modal"');
  });

  it('renders standard modal with Close button when isOpen is true and !isLockedGate', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: true,
        isLockedGate: false,
        status: mockStatusDisconnected,
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('z-50');
    expect(html).toContain('Live Two-Way Website Sync');
    expect(html).toContain('aria-label="Close modal"');
    expect(html).toContain('Connect Live Website');
    expect(html).toContain('Authenticate &amp; Connect Live Sync');
  });

  it('renders status summary, Sync Now, and Disconnect buttons when connected', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: true,
        isLockedGate: false,
        status: mockStatusConnected,
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('Sync Status Summary');
    expect(html).toContain('Last Pull');
    expect(html).toContain('Last Push');
    expect(html).toContain('Pending Outbox');
    expect(html).toContain('Sync Now');
    expect(html).toContain('Disconnect Live Sync');
    expect(html).toContain('Re-authenticate or Update Credentials');
  });

  it('renders lastError if present in status', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: true,
        isLockedGate: false,
        status: { ...mockStatusConnected, lastError: 'Remote Manus rate limit exceeded' },
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('Remote Manus rate limit exceeded');
  });

  it('contains proper accessibility and Obsidian Aurora CSS class attributes', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: true,
        isLockedGate: false,
        status: mockStatusConnected,
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('aurora-card');
    expect(html).toContain('aurora-subcard');
    expect(html).toContain('aurora-pill-active');
    expect(html).toContain('tabular-nums');
  });

  it('renders standalone MYNY Admin Password lock gate without Manus references when localAuthConfigured is true', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: false,
        isLockedGate: true,
        status: {
          ...mockStatusDisconnected,
          localAuthConfigured: true,
          localAuthSource: 'database',
        },
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('MYNY Admin Security Gate');
    expect(html).toContain('MYNY Admin Password');
    expect(html).toContain('Unlock MYNY Admin Access');
    expect(html).not.toContain('Live Target:');
    expect(html).not.toContain('Safe Live Mode');
    expect(html).not.toContain('myny_admin_token');
  });

  it('renders Standalone MYNY Admin Login card and Google Calendar Reconnect CTA when token expired', () => {
    const html = renderToString(
      React.createElement(LiveConnectModal, {
        isOpen: true,
        isLockedGate: false,
        status: {
          ...mockStatusConnected,
          localAuthConfigured: true,
          localAuthSource: 'env',
          googleCalendar: {
            connected: true,
            configured: true,
            configuredViaEnv: false,
            needsReconnect: true,
            accountEmail: 'greg@example.com',
            calendarId: 'primary',
            calendarSummary: 'PT Diary',
            lastSyncAt: '2026-12-03T17:54:54.573Z',
            lastSyncError: 'Google Calendar authorization expired (invalid_grant)',
            lastSyncSummary: { rescheduledCount: 0, cancelledCount: 0, createdCount: 0 },
            redirectUri: 'https://myny-hub-production.up.railway.app/api/google-calendar/callback',
          },
        },
        onClose: vi.fn(),
        onConnected: vi.fn(),
        onDisconnected: vi.fn(),
      })
    );

    expect(html).toContain('Standalone MYNY Admin Login');
    expect(html).toContain('Independent of Manus');
    expect(html).toContain('Reconnect Required');
    expect(html).toContain('Reconnect Google Calendar');
  });
});
