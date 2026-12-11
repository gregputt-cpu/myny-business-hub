export interface AdminTabConfig {
  clientStatuses: string[];
  classTitles: string[];
  paymentMethods: string[];
  bundleTariffs: { title: string; pricePence: number }[];
  lastRefreshedAt: string;
}

export const DEFAULT_ADMIN_CONFIG: AdminTabConfig = {
  clientStatuses: ['Active', 'Paused', 'Archived'],
  classTitles: ['MetaFit', 'MetaPWR', 'Bootcamp'],
  paymentMethods: ['MONZO_TRANSFER', 'CASH'],
  bundleTariffs: [
    { title: 'Tue/Thu/Sat Weekly Pass', pricePence: 1500 },
    { title: 'Single Class Fee', pricePence: 750 },
  ],
  lastRefreshedAt: new Date().toISOString(),
};

export interface SheetQueueItem {
  tab: 'Clients' | 'PT Sessions' | 'Class Attendance' | 'Payments' | 'Monzo Transactions';
  rowId: string;
  values: any[];
}

/**
 * 5-Second Debounce Queue for non-blocking Google Sheet Live Mirror synchronization
 */
export class GoogleSheetsBatchQueue {
  private queue: Map<string, SheetQueueItem> = new Map();
  private timer: any = null;
  private debounceMs: number;
  private onFlushCallback?: (items: SheetQueueItem[]) => Promise<void>;

  constructor(debounceMs = 5000, onFlushCallback?: (items: SheetQueueItem[]) => Promise<void>) {
    this.debounceMs = debounceMs;
    this.onFlushCallback = onFlushCallback;
  }

  enqueue(item: SheetQueueItem) {
    // Unique key: tab + rowId to coalesce repeated edits to the same row
    const key = `${item.tab}:${item.rowId}`;
    this.queue.set(key, item);

    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.debounceMs);
    }
  }

  async flush(): Promise<SheetQueueItem[]> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const items = Array.from(this.queue.values());
    this.queue.clear();

    if (items.length > 0 && this.onFlushCallback) {
      await this.onFlushCallback(items);
    }

    return items;
  }

  getPendingCount(): number {
    return this.queue.size;
  }
}
