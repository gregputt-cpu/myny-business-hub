export interface GeoCoords {
  lat: number;
  lng: number;
}

export type DriveEstimateSource =
  | 'osrm'
  | 'same_location'
  | 'distance_estimate'
  | 'unavailable';

export interface DriveLegEstimate {
  driveMinutes: number | null;
  distanceMiles: number | null;
  source: DriveEstimateSource;
}

export interface RouteLegInput {
  id: string;
  from: string;
  to: string;
}

const GEOCODE_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const GEOCODE_MISS_TTL_MS = 5 * 60 * 1000;
const ROUTE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const geocodeCache = new Map<string, { coords: GeoCoords | null; expiresAt: number }>();
const routeCache = new Map<string, { payload: DriveLegEstimate; expiresAt: number }>();

const NON_NAVIGABLE_PLACEHOLDERS = new Set([
  'personal training',
  'outdoor park',
  "client's home",
  'clients home',
  'reigate & redhill area',
]);

function normalizeAddressKey(address?: string | null): string {
  return String(address || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function isNonNavigableAddress(address?: string | null): boolean {
  const raw = String(address || '').trim();
  if (!raw) return true;
  const lower = normalizeAddressKey(raw);
  if (NON_NAVIGABLE_PLACEHOLDERS.has(lower)) return true;
  if (/https?:\/\/|zoom\.us/i.test(raw)) return true;
  if (/\b(virtual|online|zoom)\b/i.test(raw)) return true;
  return false;
}

export function extractUkPostcode(address: string): string | null {
  const match = String(address || '').match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i);
  return match ? match[1].replace(/\s+/g, '').toUpperCase() : null;
}

export function buildNominatimCandidates(address: string): string[] {
  let cleaned = String(address || '')
    .trim()
    .replace(/\s*,\s*:/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[,\s:]+|[,\s:]+$/g, '');

  const colonIdx = cleaned.indexOf(':');
  if (colonIdx > 0) {
    const prefix = cleaned.slice(0, colonIdx).trim();
    const rest = cleaned.slice(colonIdx + 1).trim();
    if (prefix && rest && rest.toLowerCase().startsWith(prefix.toLowerCase())) {
      cleaned = rest;
    }
  }

  if (!cleaned) return [];

  const candidates: string[] = [cleaned];
  const splitMatch = cleaned.match(/^([^,:]+)[,:](.+)$/);
  if (splitMatch) {
    const remainder = splitMatch[2].trim();
    if (remainder.length >= 6 && !candidates.some((c) => c.toLowerCase() === remainder.toLowerCase())) {
      candidates.push(remainder);
    }
  }

  return candidates;
}

export function haversineMiles(a: GeoCoords, b: GeoCoords): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusMiles = 3958.7613;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * earthRadiusMiles * Math.asin(Math.min(1, Math.sqrt(h)));
}

export async function geocodeUkAddress(
  address: string,
  fetchImpl: typeof fetch = fetch
): Promise<GeoCoords | null> {
  if (isNonNavigableAddress(address)) return null;

  const key = normalizeAddressKey(address);
  const cached = geocodeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.coords;
  }

  let resolved: GeoCoords | null = null;

  try {
    const postcode = extractUkPostcode(address);
    if (postcode) {
      try {
        const pcRes = await fetchImpl(
          `https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`,
          { signal: AbortSignal.timeout(3000) }
        );
        if (pcRes.ok) {
          const pcJson: any = await pcRes.json();
          const lat = Number(pcJson?.result?.latitude);
          const lng = Number(pcJson?.result?.longitude);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            resolved = { lat, lng };
          }
        }
      } catch {
        // Fall through to Nominatim
      }
    }

    if (!resolved) {
      const candidates = buildNominatimCandidates(address);
      for (const candidate of candidates) {
        try {
          const nomRes = await fetchImpl(
            `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=gb&viewbox=-0.85,51.45,-0.10,51.05&bounded=0&q=${encodeURIComponent(candidate)}`,
            {
              headers: { 'User-Agent': 'MYNY-Business-Hub/1.0' },
              signal: AbortSignal.timeout(3500),
            }
          );
          if (nomRes.ok) {
            const nomJson: any = await nomRes.json();
            const first = Array.isArray(nomJson) ? nomJson[0] : null;
            const lat = Number(first?.lat);
            const lng = Number(first?.lon);
            if (Number.isFinite(lat) && Number.isFinite(lng)) {
              resolved = { lat, lng };
              break;
            }
          }
        } catch {
          // Try next candidate
        }
      }
    }
  } catch {
    resolved = null;
  }

  geocodeCache.set(key, {
    coords: resolved,
    expiresAt: Date.now() + (resolved ? GEOCODE_HIT_TTL_MS : GEOCODE_MISS_TTL_MS),
  });

  return resolved;
}

export async function computeDriveEstimateFromCoords(
  from: GeoCoords,
  to: GeoCoords,
  fetchImpl: typeof fetch = fetch
): Promise<DriveLegEstimate> {
  const straightMiles = haversineMiles(from, to);
  if (straightMiles < 0.1) {
    return { driveMinutes: 0, distanceMiles: 0, source: 'same_location' };
  }

  const cacheKey = `${from.lat.toFixed(4)},${from.lng.toFixed(4)}->${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const cached = routeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.payload;
  }

  try {
    const osrmRes = await fetchImpl(
      `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`,
      { signal: AbortSignal.timeout(3500) }
    );
    if (osrmRes.ok) {
      const osrmJson: any = await osrmRes.json();
      const route = osrmJson?.routes?.[0];
      if (route && Number.isFinite(route.duration)) {
        const driveMinutes = Math.max(1, Math.round(route.duration / 60));
        const distanceMiles = Number.isFinite(route.distance)
          ? Number((route.distance / 1609.344).toFixed(1))
          : Number((straightMiles * 1.35).toFixed(1));
        const payload: DriveLegEstimate = {
          driveMinutes,
          distanceMiles,
          source: 'osrm',
        };
        routeCache.set(cacheKey, {
          payload,
          expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
        });
        return payload;
      }
    }
  } catch {
    // Fall through to coordinate distance estimate
  }

  const estimatedRoadMiles = Number((straightMiles * 1.35).toFixed(1));
  return {
    driveMinutes: Math.max(2, Math.round((estimatedRoadMiles / 24) * 60)),
    distanceMiles: estimatedRoadMiles,
    source: 'distance_estimate',
  };
}

export async function computeEtaFromCoordsToAddress(
  origin: GeoCoords,
  destination: string,
  fetchImpl: typeof fetch = fetch
): Promise<DriveLegEstimate> {
  const destCoords = await geocodeUkAddress(destination, fetchImpl);
  if (!destCoords) {
    return { driveMinutes: null, distanceMiles: null, source: 'unavailable' };
  }
  return computeDriveEstimateFromCoords(origin, destCoords, fetchImpl);
}

export async function computeRouteLegs(
  legs: RouteLegInput[],
  fetchImpl: typeof fetch = fetch
): Promise<Record<string, DriveLegEstimate>> {
  const cappedLegs = legs.slice(0, 25);
  const results: Record<string, DriveLegEstimate> = {};
  const pendingLegs: RouteLegInput[] = [];
  const addressMap = new Map<string, string>();

  for (const leg of cappedLegs) {
    if (!leg.id) continue;
    const fromRaw = String(leg.from || '').trim();
    const toRaw = String(leg.to || '').trim();

    if (isNonNavigableAddress(fromRaw) || isNonNavigableAddress(toRaw)) {
      results[leg.id] = { driveMinutes: null, distanceMiles: null, source: 'unavailable' };
      continue;
    }

    const fromKey = normalizeAddressKey(fromRaw);
    const toKey = normalizeAddressKey(toRaw);
    if (fromKey === toKey) {
      results[leg.id] = { driveMinutes: 0, distanceMiles: 0, source: 'same_location' };
      continue;
    }

    pendingLegs.push({ id: leg.id, from: fromRaw, to: toRaw });
    if (!addressMap.has(fromKey)) addressMap.set(fromKey, fromRaw);
    if (!addressMap.has(toKey)) addressMap.set(toKey, toRaw);
  }

  if (pendingLegs.length === 0) {
    return results;
  }

  const postcodeEntries: Array<[string, string]> = [];
  const nominatimEntries: Array<[string, string]> = [];

  for (const [key, raw] of addressMap.entries()) {
    if (extractUkPostcode(raw)) {
      postcodeEntries.push([key, raw]);
    } else {
      nominatimEntries.push([key, raw]);
    }
  }

  const resolvedCoords = new Map<string, GeoCoords | null>();

  await Promise.all(
    postcodeEntries.map(async ([key, raw]) => {
      resolvedCoords.set(key, await geocodeUkAddress(raw, fetchImpl));
    })
  );

  for (const [key, raw] of nominatimEntries) {
    resolvedCoords.set(key, await geocodeUkAddress(raw, fetchImpl));
  }

  await Promise.all(
    pendingLegs.map(async (leg) => {
      const fromCoords = resolvedCoords.get(normalizeAddressKey(leg.from)) ?? null;
      const toCoords = resolvedCoords.get(normalizeAddressKey(leg.to)) ?? null;
      if (!fromCoords || !toCoords) {
        results[leg.id] = { driveMinutes: null, distanceMiles: null, source: 'unavailable' };
        return;
      }
      results[leg.id] = await computeDriveEstimateFromCoords(fromCoords, toCoords, fetchImpl);
    })
  );

  return results;
}

export function clearNavigationCaches(): void {
  geocodeCache.clear();
  routeCache.clear();
}
