/**
 * Navigation and Google Maps utilities for the Me You New You Business Hub
 */

export interface GeoCoords {
  lat: number;
  lng: number;
}

/**
 * Returns 1-tap Google Maps turn-by-turn navigation URL starting from the user's current location
 */
export function getGoogleMapsDestinationUrl(
  address: string,
  originCoords?: GeoCoords | null
): string {
  if (!address || !address.trim()) return 'https://maps.google.com';
  const originParam = originCoords
    ? `${originCoords.lat},${originCoords.lng}`
    : 'My+Location';
  return `https://www.google.com/maps/dir/?api=1&origin=${originParam}&destination=${encodeURIComponent(
    address.trim()
  )}&travelmode=driving&dir_action=navigate`;
}

/**
 * Returns multi-destination driving itinerary URL for Google Maps App starting from current location
 */
export function getGoogleMapsMultiStopRouteUrl(
  addresses: string[],
  originCoords?: GeoCoords | null
): string {
  const validStops = addresses.filter((a) => a && a.trim().length > 0);
  if (validStops.length === 0) return 'https://maps.google.com';
  const originSegment = originCoords
    ? `${originCoords.lat},${originCoords.lng}`
    : 'Current+Location';
  return `https://www.google.com/maps/dir/${originSegment}/${validStops
    .map((a) => encodeURIComponent(a.trim()))
    .join('/')}`;
}

export function isVirtualNavigationEvent(
  title?: string | null,
  location?: string | null,
  locationAddress?: string | null
): boolean {
  const combined = `${title || ''} ${location || ''} ${locationAddress || ''}`;
  return /\b(virtual|online|zoom)\b|zoom\.us/i.test(combined);
}

export function formatGapDuration(minutes: number): string {
  if (minutes < 0) {
    return `Overlaps by ${Math.abs(minutes)}m`;
  }
  if (minutes < 60) {
    return `${minutes}m gap`;
  }
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return `${hours}h${rem > 0 ? ` ${rem}m` : ''} gap`;
}

export function formatStopLocationDisplay(
  locationName?: string | null,
  address?: string | null
): string {
  const cleanName = String(locationName || '')
    .trim()
    .replace(/[,\s:]+$/g, '');
  const cleanAddr = String(address || '')
    .trim()
    .replace(/\s*,\s*:/g, ', ')
    .replace(/^[,\s:]+|[,\s:]+$/g, '');

  if (!cleanName && !cleanAddr) return 'Location TBC';
  if (!cleanAddr) return cleanName;
  if (!cleanName) return cleanAddr;

  const lowerName = cleanName.toLowerCase();
  const lowerAddr = cleanAddr.toLowerCase();

  if (lowerAddr === lowerName || lowerAddr.startsWith(lowerName)) {
    return cleanAddr;
  }
  if (lowerName.startsWith(lowerAddr)) {
    return cleanName;
  }
  return `${cleanName}: ${cleanAddr}`;
}
