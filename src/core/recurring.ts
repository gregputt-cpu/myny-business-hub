import { matchesFortnightlyParity } from './dates.js';

export interface RecurringRuleConfig {
  id: string;
  clientId: string;
  frequency: 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY';
  daysOfWeek: number[]; // [1=Mon ... 7=Sun]
  startTime: string; // "HH:mm" in Europe/London clock time
  durationMinutes: number;
  anchorDate: string; // "YYYY-MM-DD"
  active: boolean;
}

export interface GeneratedSessionSlot {
  ruleId: string;
  clientId: string;
  startDatetime: string; // ISO-8601 UTC string
  endDatetime: string;   // ISO-8601 UTC string
  dateString: string;    // "YYYY-MM-DD"
}

/**
 * Generates session slots for recurring rules across a specified date range.
 * Evaluates day-of-week and fortnightly parity based on anchorDate.
 */
export function generateSessionsForDateRange(
  rules: RecurringRuleConfig[],
  startDate: Date | string,
  endDate: Date | string
): GeneratedSessionSlot[] {
  const start = typeof startDate === 'string' ? new Date(startDate) : new Date(startDate.getTime());
  const end = typeof endDate === 'string' ? new Date(endDate) : new Date(endDate.getTime());
  
  const generated: GeneratedSessionSlot[] = [];

  // Iterate day by day from start to end
  const current = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const finalDate = new Date(end.getFullYear(), end.getMonth(), end.getDate());

  while (current <= finalDate) {
    // JavaScript day: 0=Sun, 1=Mon, ..., 6=Sat
    // Schema day convention: 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat, 7=Sun
    const jsDay = current.getDay();
    const schemaDay = jsDay === 0 ? 7 : jsDay;

    const dateStr = current.toISOString().slice(0, 10); // "YYYY-MM-DD"

    for (const rule of rules) {
      if (!rule.active) continue;

      if (rule.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(rule.anchorDate) && dateStr < rule.anchorDate) {
        continue;
      }

      // Check if day matches
      if (!rule.daysOfWeek.includes(schemaDay)) {
        continue;
      }

      // Check fortnightly parity if applicable
      if (rule.frequency === 'FORTNIGHTLY') {
        const matchesParity = matchesFortnightlyParity(current, rule.anchorDate);
        if (!matchesParity) {
          continue;
        }
      }

      // Construct start and end datetimes
      const [hours, minutes] = rule.startTime.split(':').map(Number);
      const sessionStart = new Date(current.getFullYear(), current.getMonth(), current.getDate(), hours, minutes, 0);
      const sessionEnd = new Date(sessionStart.getTime() + rule.durationMinutes * 60000);

      generated.push({
        ruleId: rule.id,
        clientId: rule.clientId,
        startDatetime: sessionStart.toISOString(),
        endDatetime: sessionEnd.toISOString(),
        dateString: dateStr,
      });
    }

    // Advance 1 day
    current.setDate(current.getDate() + 1);
  }

  return generated;
}
