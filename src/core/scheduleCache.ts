import type { ScheduleEvent } from '../db/scheduleQueries';

let cachedScheduleEvents: ScheduleEvent[] | null = null;
let cachedAtMs = 0;

export function getCachedScheduleEvents(): ScheduleEvent[] | null {
  return cachedScheduleEvents;
}

export function primeScheduleCache(events: ScheduleEvent[]): void {
  cachedScheduleEvents = events;
  cachedAtMs = Date.now();
}

export function getScheduleCacheAgeMs(): number {
  return cachedAtMs > 0 ? Date.now() - cachedAtMs : Infinity;
}
