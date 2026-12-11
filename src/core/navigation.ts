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

/**
 * Surrey regional heuristic drive time calculation
 * Typically 10-15 minutes between local stops (Reigate, Redhill, Banstead, Dorking)
 */
export function estimateSurreyDriveTimeMinutes(
  _fromAddress?: string | null,
  _toAddress?: string | null
): number {
  return 12;
}
