import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  clearNavigationCaches,
  computeRouteLegs,
  buildNominatimCandidates,
} from '../server/navigationService.js';
import { handleApiRequest } from '../server/apiHandler.js';
import {
  formatGapDuration,
  formatStopLocationDisplay,
  isVirtualNavigationEvent,
} from '../core/navigation.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;

  constructor(
    url: string,
    method = 'GET',
    headers: Record<string, string> = { host: 'localhost:3000' },
    body?: unknown
  ) {
    super();
    this.url = url;
    this.method = method;
    this.headers = headers;
    if (body !== undefined) {
      this.body = body;
    }
  }
}

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';

  setHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  writeHead(status: number, headers?: Record<string, string>) {
    this.statusCode = status;
    if (headers) {
      Object.assign(this.headers, headers);
    }
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit('finish');
  }
}

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => payload,
  } as unknown as Response;
}

describe('Navigation Geocoding, OSRM Routing & Route Legs API', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearNavigationCaches();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('computes real OSRM road duration & distance via postcodes.io when UK postcodes are present', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.postcodes.io/postcodes/GU229NA')) {
        return jsonResponse({ result: { latitude: 51.3024, longitude: -0.5581 } });
      }
      if (url.includes('api.postcodes.io/postcodes/GU213BP')) {
        return jsonResponse({ result: { latitude: 51.3177, longitude: -0.5815 } });
      }
      if (url.includes('router.project-osrm.org/route/v1/driving/')) {
        return jsonResponse({
          routes: [{ duration: 300, distance: 3380 }], // 5 mins, ~2.1 miles
        });
      }
      return jsonResponse({}, false, 404);
    });

    const legs = await computeRouteLegs(
      [
        {
          id: 'stop1->stop2',
          from: 'St Marks Church, 37 Westfield Road, Woking GU22 9NA',
          to: '17 Eastmead, Woking GU21 3BP',
        },
      ],
      mockFetch as unknown as typeof fetch
    );

    expect(legs['stop1->stop2']).toEqual({
      driveMinutes: 5,
      distanceMiles: 2.1,
      source: 'osrm',
    });
  });

  it('uses Surrey-biased Nominatim fallback with venue-prefix stripping when full venue query returns empty', async () => {
    const nominatimCalls: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('nominatim.openstreetmap.org/search')) {
        nominatimCalls.push(url);
        const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
        if (q === 'Weybridge Park, Weybridge') {
          return jsonResponse([{ lat: '51.367001', lon: '-0.456284' }]);
        }
        if (q === 'St Marks Church, 37 Westfield Road, Woking') {
          return jsonResponse([]); // triggers candidate 2 retry
        }
        if (q === '37 Westfield Road, Woking') {
          return jsonResponse([{ lat: '51.302435', lon: '-0.558105' }]);
        }
        if (q === 'Xcel Leisure Centre') {
          return jsonResponse([{ lat: '51.398368', lon: '-0.413154' }]);
        }
        return jsonResponse([]);
      }
      if (url.includes('router.project-osrm.org/route/v1/driving/')) {
        if (url.includes('-0.456284,51.367001;-0.558105,51.302435')) {
          return jsonResponse({ routes: [{ duration: 1140, distance: 12713.8 }] }); // 19 mins, 7.9 mi
        }
        if (url.includes('-0.558105,51.302435;-0.413154,51.398368')) {
          return jsonResponse({ routes: [{ duration: 1560, distance: 19151.2 }] }); // 26 mins, 11.9 mi
        }
      }
      return jsonResponse({}, false, 500);
    });

    expect(buildNominatimCandidates('St Marks Church,: 37 Westfield Road, Woking')).toEqual([
      'St Marks Church, 37 Westfield Road, Woking',
      '37 Westfield Road, Woking',
    ]);

    const legs = await computeRouteLegs(
      [
        {
          id: 'leg-1',
          from: 'Weybridge Park, Weybridge',
          to: 'St Marks Church,: 37 Westfield Road, Woking',
        },
        {
          id: 'leg-2',
          from: 'St Marks Church,: 37 Westfield Road, Woking',
          to: 'Xcel Leisure Centre',
        },
      ],
      mockFetch as unknown as typeof fetch
    );

    expect(nominatimCalls.every((u) => u.includes('viewbox=-0.85,51.45,-0.10,51.05'))).toBe(true);
    expect(legs['leg-1']).toEqual({ driveMinutes: 19, distanceMiles: 7.9, source: 'osrm' });
    expect(legs['leg-2']).toEqual({ driveMinutes: 26, distanceMiles: 11.9, source: 'osrm' });
  });

  it('detects same location, falls back to coordinate distance estimate when OSRM fails, and rejects virtual/blank addresses', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.postcodes.io/postcodes/KT138SH')) {
        return jsonResponse({ result: { latitude: 51.367, longitude: -0.456 } });
      }
      if (url.includes('api.postcodes.io/postcodes/KT122JG')) {
        return jsonResponse({ result: { latitude: 51.398, longitude: -0.413 } });
      }
      if (url.includes('router.project-osrm.org')) {
        return jsonResponse({}, false, 503);
      }
      return jsonResponse([], true, 200);
    });

    const legs = await computeRouteLegs(
      [
        {
          id: 'same-loc',
          from: 'Weybridge Park, Weybridge',
          to: '  weybridge park,  weybridge ',
        },
        {
          id: 'osrm-down',
          from: 'Weybridge Park, KT13 8SH',
          to: 'Xcel Leisure Centre, KT12 2JG',
        },
        {
          id: 'virtual-leg',
          from: 'Weybridge Park, KT13 8SH',
          to: 'https://us02web.zoom.us/j/82180452748',
        },
        {
          id: 'unresolved-leg',
          from: 'Unknown Mystery Barn Nowhere',
          to: 'Xcel Leisure Centre, KT12 2JG',
        },
      ],
      mockFetch as unknown as typeof fetch
    );

    expect(legs['same-loc']).toEqual({
      driveMinutes: 0,
      distanceMiles: 0,
      source: 'same_location',
    });

    expect(legs['osrm-down'].source).toBe('distance_estimate');
    expect(legs['osrm-down'].distanceMiles).toBeGreaterThan(3);
    expect(legs['osrm-down'].driveMinutes).not.toBe(12);

    expect(legs['virtual-leg']).toEqual({
      driveMinutes: null,
      distanceMiles: null,
      source: 'unavailable',
    });
    expect(legs['unresolved-leg']).toEqual({
      driveMinutes: null,
      distanceMiles: null,
      source: 'unavailable',
    });
  });

  it('handles POST /api/navigation/route-legs and GET /api/navigation/eta validation and responses via handleApiRequest', async () => {
    const badRouteReq = new MockRequest(
      '/api/navigation/route-legs',
      'POST',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      { invalid: true }
    );
    const badRouteRes = new MockResponse();
    expect(await handleApiRequest(badRouteReq as any, badRouteRes as any)).toBe(true);
    expect(badRouteRes.statusCode).toBe(400);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.postcodes.io/postcodes/KT138SH')) {
        return jsonResponse({ result: { latitude: 51.367, longitude: -0.456 } });
      }
      if (url.includes('api.postcodes.io/postcodes/KT122JG')) {
        return jsonResponse({ result: { latitude: 51.398, longitude: -0.413 } });
      }
      if (url.includes('router.project-osrm.org/route/v1/driving/')) {
        return jsonResponse({ routes: [{ duration: 540, distance: 5150 }] }); // 9 mins, 3.2 mi
      }
      return jsonResponse([], true, 200);
    }) as unknown as typeof fetch;

    const validRouteReq = new MockRequest(
      '/api/navigation/route-legs',
      'POST',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      {
        legs: [
          {
            id: 'a->b',
            from: 'Weybridge Park KT13 8SH',
            to: 'Xcel KT12 2JG',
          },
        ],
      }
    );
    const validRouteRes = new MockResponse();
    expect(await handleApiRequest(validRouteReq as any, validRouteRes as any)).toBe(true);
    expect(validRouteRes.statusCode).toBe(200);
    expect(JSON.parse(validRouteRes.body)).toEqual({
      legs: {
        'a->b': { driveMinutes: 9, distanceMiles: 3.2, source: 'osrm' },
      },
    });

    const etaReq = new MockRequest(
      '/api/navigation/eta?originLat=51.367&originLng=-0.456&destination=Xcel%20KT12%202JG',
      'GET',
      { host: 'localhost:3000' }
    );
    const etaRes = new MockResponse();
    expect(await handleApiRequest(etaReq as any, etaRes as any)).toBe(true);
    expect(etaRes.statusCode).toBe(200);
    expect(JSON.parse(etaRes.body)).toEqual({
      driveMinutes: 9,
      distanceMiles: 3.2,
      source: 'osrm',
    });
  });

  it('formats gap durations, virtual classes, and stop location labels cleanly', () => {
    expect(isVirtualNavigationEvent('Virtual HIIT', 'Zoom', '')).toBe(true);
    expect(isVirtualNavigationEvent('MetaPWR', 'Weybridge Park', 'Weybridge Park, Weybridge')).toBe(false);

    expect(formatGapDuration(180)).toBe('3h gap');
    expect(formatGapDuration(75)).toBe('1h 15m gap');
    expect(formatGapDuration(45)).toBe('45m gap');
    expect(formatGapDuration(-15)).toBe('Overlaps by 15m');

    expect(formatStopLocationDisplay('Weybridge Park', 'Weybridge Park, Weybridge')).toBe(
      'Weybridge Park, Weybridge'
    );
    expect(formatStopLocationDisplay('Xcel Leisure Centre', 'Xcel Leisure Centre')).toBe(
      'Xcel Leisure Centre'
    );
    expect(formatStopLocationDisplay('St Marks Church,', '37 Westfield Road, Woking')).toBe(
      'St Marks Church: 37 Westfield Road, Woking'
    );
  });
});
