import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { and, eq, inArray } from 'drizzle-orm';
import { formatInTimeZone } from 'date-fns-tz';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  getScheduleEvents,
  syncRecurringGroupClassesForWindow,
  type ScheduleEvent,
} from '../../db/scheduleQueries.js';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import { getClassCashPricePence, isVirtualHiitClass } from '../../core/classPricing.js';
import { getGoogleMapsDestinationUrl } from '../../core/navigation.js';
import { sendJson } from '../utils.js';

export const WIDGET_TOKEN_KEY = 'widget_api_token';
export const DEFAULT_APK_RELEASE_URL =
  'https://github.com/gregputt-cpu/myny-business-hub/releases/tag/android-widget-latest';

export interface WidgetEnrichedEvent {
  id: string;
  type: 'PT_SESSION' | 'GROUP_CLASS';
  title: string;
  startDatetime: string;
  endDatetime: string;
  status: string;
  ukDateLabel: string;
  ukTimeRange: string;
  isInProgress: boolean;
  minutesUntilStart: number;
  countdownLabel: string;
  location: string | null;
  destination: string | null;
  isVirtual: boolean;
  mapsUrl: string | null;
  zoomUrl: string | null;
  appDeepLink: string;
  clientId: string | null;
  clientName: string | null;
  phone: string | null;
  whatsappUrl: string | null;
  telUrl: string | null;
  medicalPartner: string | null;
  parqStatus: string | null;
  balancePence: number | null;
  balanceLabel: string | null;
  headcount: number | null;
  priceLabel: string | null;
}

export interface WidgetNextUpPayload {
  generatedAt: string;
  next: WidgetEnrichedEvent | null;
  following: WidgetEnrichedEvent | null;
  todaySummary: {
    totalToday: number;
    completedToday: number;
    remainingToday: number;
    unassignedMonzoCount: number;
  };
}

function timingSafeMatch(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export async function ensureWidgetApiToken(database: typeof db = db): Promise<string> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  let token = (await getSyncStateValue(WIDGET_TOKEN_KEY, database).catch(() => null)) || '';
  if (!token.trim()) {
    token = crypto.randomBytes(32).toString('hex');
    await setSyncStateValue(WIDGET_TOKEN_KEY, token, database);
  }
  return token.trim();
}

export async function rotateWidgetApiToken(database: typeof db = db): Promise<string> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  const token = crypto.randomBytes(32).toString('hex');
  await setSyncStateValue(WIDGET_TOKEN_KEY, token, database);
  return token;
}

export function normalizeUkPhoneToWhatsappUrl(phone?: string | null): string | null {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  let digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = `44${digits.slice(1)}`;
  }
  if (digits.length < 10) return null;
  return `https://wa.me/${digits}`;
}

export function buildTelUrl(phone?: string | null): string | null {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  const cleaned = raw.replace(/[^\d+]/g, '');
  if (cleaned.replace(/\D/g, '').length < 7) return null;
  return `tel:${cleaned}`;
}

export function extractZoomUrl(location?: string | null): string | null {
  const match = String(location || '').match(/zoom\s+(\d{9,11})/i);
  if (!match) return null;
  return `https://us02web.zoom.us/j/${match[1]}`;
}

export function formatCountdownLabel(
  startMs: number,
  endMs: number,
  nowMs: number,
  ukDateLabel: string,
  startHHmm: string
): string {
  if (startMs <= nowMs && endMs > nowMs) {
    return 'IN PROGRESS';
  }
  const minutesUntilStart = Math.max(0, Math.round((startMs - nowMs) / 60_000));
  if (minutesUntilStart < 60) {
    return `In ${Math.max(1, minutesUntilStart)}m`;
  }
  if (ukDateLabel === 'Today') {
    const hours = Math.floor(minutesUntilStart / 60);
    const mins = minutesUntilStart % 60;
    return mins > 0 ? `In ${hours}h ${mins}m` : `In ${hours}h`;
  }
  return `${ukDateLabel} · ${startHHmm}`;
}

export function getRequestPublicOrigin(req: IncomingMessage): string {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : host.includes('localhost') || host.startsWith('127.0.0.1')
      ? 'http'
      : 'https';
  return `${proto}://${host}`;
}

function buildConfigResponse(origin: string, token: string) {
  const feedUrl = `${origin}/api/widget/next-up`;
  const setupDeepLink = `mynyglance://configure?url=${encodeURIComponent(origin)}&token=${encodeURIComponent(token)}`;
  return {
    token,
    appOrigin: origin,
    feedUrl,
    setupDeepLink,
    apkReleaseUrl: DEFAULT_APK_RELEASE_URL,
  };
}

export async function buildWidgetNextUpPayload(options: {
  origin: string;
  nowMs?: number;
  database?: typeof db;
}): Promise<WidgetNextUpPayload> {
  const database = options.database ?? db;
  const nowMs = options.nowMs ?? Date.now();
  const origin = options.origin.replace(/\/+$/, '');

  const windowStartIso = new Date(nowMs - 6 * 3600_000).toISOString();
  const windowEndIso = new Date(nowMs + 14 * 86400_000).toISOString();
  const windowStartYmd = formatInTimeZone(nowMs - 86400_000, 'Europe/London', 'yyyy-MM-dd');
  const windowEndYmd = formatInTimeZone(nowMs + 14 * 86400_000, 'Europe/London', 'yyyy-MM-dd');

  await syncRecurringGroupClassesForWindow(windowStartYmd, windowEndYmd, database).catch(() => 0);

  const events = await getScheduleEvents(windowStartIso, windowEndIso, database);
  const nonCancelled = events.filter(
    (e) => e.status !== 'CANCELLED_WAIVED' && e.status !== 'CANCELLED_CHARGED'
  );

  const todayYmd = formatInTimeZone(nowMs, 'Europe/London', 'yyyy-MM-dd');
  const tomorrowYmd = formatInTimeZone(nowMs + 86400_000, 'Europe/London', 'yyyy-MM-dd');

  const todayEvents = nonCancelled.filter(
    (e) => formatInTimeZone(e.startDatetime, 'Europe/London', 'yyyy-MM-dd') === todayYmd
  );
  const completedToday = todayEvents.filter(
    (e) => e.status === 'COMPLETED' || Date.parse(e.endDatetime) <= nowMs
  ).length;

  let unassignedMonzoCount = 0;
  try {
    const unassignedRows = await database
      .select({ id: schema.payments.id })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.allocationCategory, 'UNASSIGNED'),
          eq(schema.payments.method, 'MONZO_TRANSFER')
        )
      );
    unassignedMonzoCount = unassignedRows.length;
  } catch {
    unassignedMonzoCount = 0;
  }

  const activeAndUpcoming = nonCancelled.filter((e) => {
    const endMs = Date.parse(e.endDatetime);
    return Number.isFinite(endMs) && endMs > nowMs;
  });

  const nextRaw = activeAndUpcoming[0] ?? null;
  const followingRaw = activeAndUpcoming[1] ?? null;

  const clientIds = Array.from(
    new Set(
      [nextRaw, followingRaw]
        .filter((e): e is ScheduleEvent => Boolean(e && e.type === 'PT_SESSION' && e.clientId))
        .map((e) => e.clientId!)
    )
  );

  const clientMap = new Map<
    string,
    {
      id: string;
      phone: string | null;
      address: string | null;
      parqStatus: string;
      medicalPartner: string;
    }
  >();

  if (clientIds.length > 0) {
    try {
      const rows = await database
        .select({
          id: schema.clients.id,
          phone: schema.clients.phone,
          address: schema.clients.address,
          parqStatus: schema.clients.parqStatus,
          medicalPartner: schema.clients.medicalPartner,
        })
        .from(schema.clients)
        .where(inArray(schema.clients.id, clientIds));
      for (const r of rows) {
        clientMap.set(r.id, r);
      }
    } catch {
      // ignore client enrichment error on lightweight schemas
    }
  }

  const enrichEvent = (ev: ScheduleEvent | null): WidgetEnrichedEvent | null => {
    if (!ev) return null;
    const startMs = Date.parse(ev.startDatetime);
    const endMs = Date.parse(ev.endDatetime);
    const eventYmd = formatInTimeZone(startMs, 'Europe/London', 'yyyy-MM-dd');
    const ukDateLabel =
      eventYmd === todayYmd
        ? 'Today'
        : eventYmd === tomorrowYmd
        ? 'Tomorrow'
        : formatInTimeZone(startMs, 'Europe/London', 'EEE d MMM');
    const startHHmm = formatInTimeZone(startMs, 'Europe/London', 'HH:mm');
    const endHHmm = formatInTimeZone(endMs, 'Europe/London', 'HH:mm');
    const ukTimeRange = `${startHHmm} – ${endHHmm}`;
    const isInProgress = startMs <= nowMs && endMs > nowMs;
    const minutesUntilStart = Math.max(0, Math.round((startMs - nowMs) / 60_000));
    const countdownLabel = formatCountdownLabel(
      startMs,
      endMs,
      nowMs,
      ukDateLabel,
      startHHmm
    );

    const client = ev.clientId ? clientMap.get(ev.clientId) ?? null : null;
    const isVirtual = ev.type === 'GROUP_CLASS' && isVirtualHiitClass(ev.title);
    const rawDestination = (
      ev.locationAddress ||
      ev.location ||
      client?.address ||
      ''
    ).trim();
    const destination =
      !isVirtual && rawDestination.length > 0 ? rawDestination : null;
    const mapsUrl = destination ? getGoogleMapsDestinationUrl(destination) : null;
    const zoomUrl = isVirtual ? extractZoomUrl(ev.location) : null;

    const appDeepLink =
      ev.type === 'GROUP_CLASS'
        ? `${origin}/?openClass=${encodeURIComponent(ev.id)}`
        : ev.clientId
        ? `${origin}/?openClient=${encodeURIComponent(ev.clientId)}`
        : origin;

    if (ev.type === 'PT_SESSION') {
      const balancePence = ev.clientRunningBalancePence ?? 0;
      const balanceLabel =
        balancePence < 0
          ? `Owes £${(Math.abs(balancePence) / 100).toFixed(0)}`
          : balancePence > 0
          ? `£${(balancePence / 100).toFixed(0)} Credit`
          : null;
      const phone = client?.phone ?? null;

      return {
        id: ev.id,
        type: 'PT_SESSION',
        title: ev.title,
        startDatetime: ev.startDatetime,
        endDatetime: ev.endDatetime,
        status: ev.status,
        ukDateLabel,
        ukTimeRange,
        isInProgress,
        minutesUntilStart,
        countdownLabel,
        location: ev.location ?? client?.address ?? null,
        destination,
        isVirtual: false,
        mapsUrl,
        zoomUrl: null,
        appDeepLink,
        clientId: ev.clientId ?? null,
        clientName: ev.clientName ?? null,
        phone,
        whatsappUrl: normalizeUkPhoneToWhatsappUrl(phone),
        telUrl: buildTelUrl(phone),
        medicalPartner: ev.medicalPartner ?? client?.medicalPartner ?? null,
        parqStatus: client?.parqStatus ?? null,
        balancePence,
        balanceLabel,
        headcount: null,
        priceLabel: null,
      };
    }

    const cashPricePence = getClassCashPricePence(ev.title, ev.singleClassPricePence ?? 800);
    const priceLabel =
      cashPricePence <= 0
        ? 'Partner'
        : `£${(cashPricePence / 100).toFixed(2)}`;

    return {
      id: ev.id,
      type: 'GROUP_CLASS',
      title: ev.title,
      startDatetime: ev.startDatetime,
      endDatetime: ev.endDatetime,
      status: ev.status,
      ukDateLabel,
      ukTimeRange,
      isInProgress,
      minutesUntilStart,
      countdownLabel,
      location: ev.location ?? null,
      destination,
      isVirtual,
      mapsUrl,
      zoomUrl,
      appDeepLink,
      clientId: null,
      clientName: null,
      phone: null,
      whatsappUrl: null,
      telUrl: null,
      medicalPartner: null,
      parqStatus: null,
      balancePence: null,
      balanceLabel: null,
      headcount: ev.headcount ?? 0,
      priceLabel,
    };
  };

  return {
    generatedAt: new Date(nowMs).toISOString(),
    next: enrichEvent(nextRaw),
    following: enrichEvent(followingRaw),
    todaySummary: {
      totalToday: todayEvents.length,
      completedToday,
      remainingToday: Math.max(0, todayEvents.length - completedToday),
      unassignedMonzoCount,
    },
  };
}

function extractPresentedWidgetToken(req: IncomingMessage, url: URL): string {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const queryToken = String(url.searchParams.get('token') || '').trim();
  if (queryToken) return queryToken;
  const headerToken = String(req.headers['x-widget-token'] || '').trim();
  return headerToken;
}

export async function handleWidgetPublicRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL,
  database: typeof db = db
): Promise<boolean> {
  if (pathname !== '/api/widget/next-up' || method !== 'GET') {
    return false;
  }

  const presented = extractPresentedWidgetToken(req, url);
  const expected = await ensureWidgetApiToken(database);
  if (!presented || !timingSafeMatch(presented, expected)) {
    return sendJson(res, 401, { error: 'Valid widget token required' });
  }

  const origin = getRequestPublicOrigin(req);
  const payload = await buildWidgetNextUpPayload({ origin, database });
  return sendJson(res, 200, payload);
}

export async function handleWidgetAdminRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  database: typeof db = db
): Promise<boolean> {
  if (pathname === '/api/widget/config' && method === 'GET') {
    const token = await ensureWidgetApiToken(database);
    const origin = getRequestPublicOrigin(req);
    return sendJson(res, 200, buildConfigResponse(origin, token));
  }

  if (pathname === '/api/widget/rotate-token' && method === 'POST') {
    const token = await rotateWidgetApiToken(database);
    const origin = getRequestPublicOrigin(req);
    return sendJson(res, 200, buildConfigResponse(origin, token));
  }

  return false;
}
