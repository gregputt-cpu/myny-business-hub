import { STANDARD_CLASS_PRICE_PENCE_SET } from '../core/classPricing.js';

export interface MonzoTransactionPayload {
  id: string; // "tx_0000..."
  created: string; // ISO-8601
  amount: number; // In pence, positive for inbound credits
  currency: string; // "GBP"
  description: string;
  counterparty?: {
    name?: string;
    account_number?: string;
    sort_code?: string;
  };
}

export interface PayeeMatchSuggestion {
  clientId: string;
  clientName: string;
  confidence: 'EXACT_ALIAS' | 'PARTIAL_NAME' | 'NONE';
  suggestedAllocation: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'UNASSIGNED';
  suggestedReason: string;
}

/**
 * Normalizes text for robust payee alias matching (removes accents, punctuation, lowercase)
 */
export function normalizePayeeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const HONORIFIC_OR_FILLER_TOKENS = new Set([
  'mr',
  'mrs',
  'ms',
  'miss',
  'dr',
  'prof',
  'sir',
  'lady',
  'and',
  'co',
  'ltd',
  'plc',
]);

/**
 * Computes Optimal String Alignment / Damerau-Levenshtein edit distance (treats adjacent
 * character transpositions as a single edit alongside insertions, deletions, substitutions).
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + cost);
      }
      dp[i][j] = val;
    }
  }

  return dp[m][n];
}

function hasFirstNameOrInitialCorroboration(
  firstNames: string[],
  surname: string,
  counterpartyTokens: string[],
  combinedTokens: string[],
  skipToken?: string
): boolean {
  if (firstNames.length === 0) return false;

  for (const fn of firstNames) {
    if (fn.length >= 3 && combinedTokens.includes(fn)) {
      return true;
    }
    if (
      fn.length >= 4 &&
      combinedTokens.some(
        (tok) =>
          tok !== surname &&
          tok !== skipToken &&
          tok.length >= 4 &&
          damerauLevenshtein(tok, fn) <= 1
      )
    ) {
      return true;
    }
  }

  for (const tok of counterpartyTokens) {
    if (
      HONORIFIC_OR_FILLER_TOKENS.has(tok) ||
      tok === surname ||
      tok === skipToken
    ) {
      continue;
    }
    if (
      tok.length >= 1 &&
      tok.length <= 3 &&
      firstNames.some((fn) => fn.length > 0 && tok[0] === fn[0])
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Suggests client matching and allocation category based on counterparty name, aliases, and amount heuristics
 */
export function matchPayeeAndSuggestAllocation(
  counterpartyName: string | undefined,
  description: string,
  amountPence: number,
  clients: Array<{
    id: string;
    fullName: string;
    ptRatePence: number;
    serviceType?: string | null;
    monzoPayeeAliases: string[] | null;
  }>,
  weeklyBundlePricePence: number = 2000,
  singleClassPricePence: number = 750
): PayeeMatchSuggestion | null {
  const normalizedCounterparty = normalizePayeeName(counterpartyName || '');
  const normalizedDesc = normalizePayeeName(description || '');
  const combinedText = `${normalizedCounterparty} ${normalizedDesc}`.trim();
  const counterpartyTokens = normalizedCounterparty.split(' ').filter(Boolean);
  const combinedTokens = combinedText.split(' ').filter(Boolean);

  let matchedClient: (typeof clients)[0] | null = null;
  let confidence: 'EXACT_ALIAS' | 'PARTIAL_NAME' | 'NONE' = 'NONE';

  // 1. Check exact match in monzo_payee_aliases (counterparty first, then unique description match)
  if (normalizedCounterparty) {
    const counterpartyAliasMatches = clients.filter((client) => {
      const aliases = (client.monzoPayeeAliases || []).map(normalizePayeeName).filter(Boolean);
      return aliases.includes(normalizedCounterparty);
    });
    if (counterpartyAliasMatches.length === 1) {
      matchedClient = counterpartyAliasMatches[0];
      confidence = 'EXACT_ALIAS';
    }
  }

  if (!matchedClient && normalizedDesc.length >= 4) {
    const descAliasMatches = clients.filter((client) => {
      const aliases = (client.monzoPayeeAliases || []).map(normalizePayeeName).filter(Boolean);
      return aliases.includes(normalizedDesc);
    });
    if (descAliasMatches.length === 1) {
      matchedClient = descAliasMatches[0];
      confidence = 'EXACT_ALIAS';
    }
  }

  const parsedClients = clients.map((client) => {
    const clientNormalized = normalizePayeeName(client.fullName);
    const tokens = clientNormalized.split(' ').filter(Boolean);
    const surname = tokens.length > 0 ? tokens[tokens.length - 1] : '';
    const firstNames = tokens.slice(0, -1).filter((t) => t !== 'and');
    return { client, clientNormalized, surname, firstNames };
  });

  // 2. Full name match across ALL clients before any surname check
  if (!matchedClient && (normalizedCounterparty || normalizedDesc)) {
    for (const entry of parsedClients) {
      if (!entry.clientNormalized) continue;
      const counterpartyFullMatch =
        Boolean(normalizedCounterparty) &&
        (normalizedCounterparty.includes(entry.clientNormalized) ||
          (normalizedCounterparty.length >= 4 &&
            entry.clientNormalized.includes(normalizedCounterparty)));
      const descFullMatch =
        Boolean(normalizedDesc) && normalizedDesc.includes(entry.clientNormalized);
      if (counterpartyFullMatch || descFullMatch) {
        matchedClient = entry.client;
        confidence = 'PARTIAL_NAME';
        break;
      }
    }
  }

  // 3. Exact surname match with first-name / initial disambiguation when multiple clients share a surname
  if (!matchedClient && (normalizedCounterparty || normalizedDesc)) {
    const exactSurnameMatches = parsedClients.filter(
      (entry) =>
        entry.surname.length > 3 &&
        ((normalizedCounterparty && normalizedCounterparty.includes(entry.surname)) ||
          combinedTokens.includes(entry.surname))
    );

    if (exactSurnameMatches.length === 1) {
      matchedClient = exactSurnameMatches[0].client;
      confidence = 'PARTIAL_NAME';
    } else if (exactSurnameMatches.length > 1) {
      const corroborated = exactSurnameMatches.filter((entry) =>
        hasFirstNameOrInitialCorroboration(
          entry.firstNames,
          entry.surname,
          counterpartyTokens,
          combinedTokens
        )
      );
      if (corroborated.length === 1) {
        matchedClient = corroborated[0].client;
        confidence = 'PARTIAL_NAME';
      }
    }
  }

  // 4. Safe 1-edit fuzzy surname match (e.g. "tomkins" -> "tomlins") with mandatory first-name / initial corroboration
  if (!matchedClient && combinedTokens.length > 0) {
    const fuzzyCandidates = parsedClients.filter((entry) => {
      if (entry.surname.length < 5) return false;
      const matchingTok = combinedTokens.find(
        (tok) =>
          tok.length >= 5 &&
          tok[0] === entry.surname[0] &&
          damerauLevenshtein(tok, entry.surname) === 1
      );
      if (!matchingTok) return false;
      return hasFirstNameOrInitialCorroboration(
        entry.firstNames,
        entry.surname,
        counterpartyTokens,
        combinedTokens,
        matchingTok
      );
    });

    if (fuzzyCandidates.length === 1) {
      matchedClient = fuzzyCandidates[0].client;
      confidence = 'PARTIAL_NAME';
    }
  }

  if (!matchedClient) return null;

  // Amount-based allocation heuristics
  let suggestedAllocation: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'UNASSIGNED' = 'PT_CREDIT_OR_SESSION';
  let suggestedReason = 'Matched payee';

  const rate = matchedClient.ptRatePence > 0 ? matchedClient.ptRatePence : 3000;

  if (matchedClient.serviceType === 'CLASSES_ONLY') {
    if (amountPence === weeklyBundlePricePence) {
      suggestedAllocation = 'WEEKLY_CLASS_BUNDLE';
      suggestedReason = `Exact match for Tue/Thu/Sat Weekly Bundle (£${(weeklyBundlePricePence / 100).toFixed(2)})`;
    } else if (
      amountPence === singleClassPricePence ||
      STANDARD_CLASS_PRICE_PENCE_SET.has(amountPence)
    ) {
      suggestedAllocation = 'SINGLE_CLASS';
      suggestedReason = `Exact match for Single Group Class (£${(amountPence / 100).toFixed(2)})`;
    } else if (amountPence > 800 && amountPence % 800 === 0) {
      const classes = amountPence / 800;
      suggestedAllocation = 'SINGLE_CLASS';
      suggestedReason = `Exact multiple of Group Class (£8.00) — ${classes} classes`;
    } else if (amountPence > 600 && amountPence % 600 === 0) {
      const classes = amountPence / 600;
      suggestedAllocation = 'SINGLE_CLASS';
      suggestedReason = `Exact multiple of Stay Steady Class (£6.00) — ${classes} classes`;
    } else {
      suggestedAllocation = 'SINGLE_CLASS';
      suggestedReason = 'Class payment / multi-class settlement';
    }
  } else if (amountPence === weeklyBundlePricePence) {
    suggestedAllocation = 'WEEKLY_CLASS_BUNDLE';
    suggestedReason = `Exact match for Tue/Thu/Sat Weekly Bundle (£${(weeklyBundlePricePence / 100).toFixed(2)})`;
  } else if (
    amountPence === singleClassPricePence ||
    STANDARD_CLASS_PRICE_PENCE_SET.has(amountPence)
  ) {
    suggestedAllocation = 'SINGLE_CLASS';
    suggestedReason = `Exact match for Single Group Class (£${(amountPence / 100).toFixed(2)})`;
  } else if (amountPence % rate === 0) {
    const sessions = amountPence / rate;
    suggestedAllocation = 'PT_CREDIT_OR_SESSION';
    suggestedReason = `Exact multiple of PT rate (£${(rate / 100).toFixed(2)}) — ${sessions} session${sessions === 1 ? '' : 's'}`;
  } else if (
    matchedClient.serviceType === 'BOTH' &&
    amountPence > 800 &&
    amountPence % 800 === 0
  ) {
    const classes = amountPence / 800;
    suggestedAllocation = 'SINGLE_CLASS';
    suggestedReason = `Exact multiple of Group Class (£8.00) — ${classes} classes`;
  } else {
    suggestedAllocation = 'PT_CREDIT_OR_SESSION';
    suggestedReason = 'Standard PT account credit';
  }

  return {
    clientId: matchedClient.id,
    clientName: matchedClient.fullName,
    confidence,
    suggestedAllocation,
    suggestedReason,
  };
}
