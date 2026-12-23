/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/rules-of-hooks, react-hooks/exhaustive-deps, react-hooks/immutability, react-hooks/purity, react-hooks/refs, react-hooks/set-state-in-effect */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  addDoc,
  collection,
  doc,
  getDocs,
  getDoc,
  query,
  where,
  setDoc,
  updateDoc,
  serverTimestamp,
  orderBy,
  deleteDoc,
  writeBatch,
  runTransaction,
  limit,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import { toDate } from './utils';
import { convertAmount } from './currencyUtils';

export type AssetClass = 'equities' | 'fixed_income' | 'real_estate' | 'commodities' | 'crypto' | 'cash';

export type TransactionType = 'buy' | 'sell' | 'dividend' | 'deposit' | 'withdrawal';

export interface Holding {
  id: string;
  userId: string;
  portfolioId?: string;
  symbol: string;
  name: string;
  assetClass: AssetClass;
  quantity: number;
  avgCost: number;
  currentPrice: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
}

export interface Transaction {
  id: string;
  userId: string;
  portfolioId?: string;
  holdingId: string;
  symbol: string;
  type: TransactionType;
  quantity: number;
  price: number;
  fees: number;
  notes?: string;
  date: string;
  createdAt: string;
}

export interface Portfolio {
  id: string;
  userId: string;
  name: string;
  description?: string;
  holdings: Holding[];
  transactions: Transaction[];
  createdAt: string;
  updatedAt: string;
}

export interface AssetAllocation {
  assetClass: AssetClass;
  value: number;
  percentage: number;
}

export interface PerformanceMetrics {
  totalValue: number;
  totalCost: number;
  totalProfitLoss: number;
  totalProfitLossPercent: number;
  dayChange: number;
  dayChangePercent: number;
  bestPerformer: { symbol: string; returnPercent: number } | null;
  worstPerformer: { symbol: string; returnPercent: number } | null;
}

export interface PortfolioSummary extends PerformanceMetrics {
  holdingsCount: number;
  transactionsCount: number;
  allocation: AssetAllocation[];
  topHoldings: Array<{ symbol: string; name: string; value: number; weight: number }>;
}

export interface HoldingInput {
  symbol: string;
  name: string;
  assetClass: AssetClass;
  quantity: number;
  avgCost: number;
  currentPrice: number;
  currency?: string;
  portfolioId?: string;
}

export interface TransactionInput {
  holdingId: string;
  symbol: string;
  portfolioId: string;
  type: TransactionType;
  quantity: number;
  price: number;
  fees: number;
  notes?: string;
  date: string;
  /** Optional asset class for the new holding created by a first buy. When
   * omitted, addTransaction infers it from the symbol. (Issue #1030) */
  assetClass?: AssetClass;
  /** Optional currency for the holding created by a first buy. When omitted,
   * addTransaction falls back to the user's base currency, then 'USD'.
   * (Issue #1217) */
  currency?: string;
}

// Well-known symbols that are not equities. Anything unrecognized defaults to
// 'equities' so stock buys keep working without an explicit asset class.
const CRYPTO_SYMBOLS = new Set([
  'BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'DOGE', 'DOT', 'LINK', 'AVAX', 'MATIC',
  'LTC', 'BNB', 'USDT', 'USDC', 'UNI', 'AAVE', 'SHIB', 'XLM', 'TRX', 'TON',
  'XNO',
]);

/** Infers an asset class for a symbol (e.g. BTC → crypto) when a transaction
 * does not provide one. Defaults to 'equities'. (Issue #1030) */
export function inferAssetClass(symbol: string): AssetClass {
  const upper = (symbol || '').trim().toUpperCase();
  if (CRYPTO_SYMBOLS.has(upper)) return 'crypto';
  return 'equities';
}

export const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  equities: 'Equities',
  fixed_income: 'Fixed Income',
  real_estate: 'Real Estate',
  commodities: 'Commodities',
  crypto: 'Crypto',
  cash: 'Cash',
};

export function getAssetClassColor(assetClass: AssetClass): string {
  const colors: Record<AssetClass, string> = {
    equities: '#6366f1',
    fixed_income: '#8b5cf6',
    real_estate: '#14b8a6',
    commodities: '#f59e0b',
    crypto: '#ec4899',
    cash: '#64748b',
  };
  return colors[assetClass];
}

export function calculateTotalValue(holdings: Holding[]): number {
  return holdings.reduce((sum, h) => sum + h.quantity * h.currentPrice, 0);
}

/**
 * Value of a single holding expressed in the user's base currency. When
 * `rates` and `baseCurrency` are supplied each holding is converted via
 * `convertAmount` (USD-base FX table) before it is summed, so multi-currency
 * portfolios no longer treat every local-currency amount as if it were the
 * base currency. When a rate is genuinely missing or non-positive,
 * `convertAmount` returns `null` and we surface that (log a warning and return
 * `null`) instead of silently folding the foreign amount in at 1:1 parity, so
 * totals, allocations and performance are not overstated.
 */
function holdingBaseValue(
  holding: Holding,
  rates?: Record<string, number>,
  baseCurrency?: string,
): number | null {
  const local = holding.quantity * holding.currentPrice;
  if (!rates || !baseCurrency || !holding.currency || holding.currency === baseCurrency) {
    return local;
  }
  const converted = convertAmount(local, holding.currency, baseCurrency, rates);
  if (converted == null) {
    console.warn(
      `Skipping holding ${holding.symbol}: FX rate unavailable for ${holding.currency} → ${baseCurrency}.`,
    );
    return null;
  }
  return converted;
}

export function calculateTotalValue(
  holdings: Holding[],
  rates?: Record<string, number>,
  baseCurrency?: string,
): number {
  return holdings.reduce((sum, h) => {
    const v = holdingBaseValue(h, rates, baseCurrency);
    return sum + (v == null ? 0 : v);
  }, 0);
}

export function calculateProfitLoss(
  holding: Holding,
  rates?: Record<string, number>,
  baseCurrency?: string,
): { value: number; percent: number } {
  const localValue = (holding.currentPrice - holding.avgCost) * holding.quantity;
  const value =
    !rates || !holding.currency || holding.currency === baseCurrency
      ? localValue
      : (convertAmount(localValue, holding.currency, baseCurrency, rates) ?? localValue);
  const percent = holding.avgCost > 0 ? ((holding.currentPrice - holding.avgCost) / holding.avgCost) * 100 : 0;
  return { value, percent };
}

export function calculateAllocation(
  holdings: Holding[],
  rates?: Record<string, number>,
  baseCurrency?: string,
): AssetAllocation[] {
  const totalValue = calculateTotalValue(holdings, rates, baseCurrency);
  if (totalValue === 0) return [];

  const classMap = new Map<AssetClass, number>();
  holdings.forEach((h) => {
    const value = holdingBaseValue(h, rates, baseCurrency);
    if (value == null) return;
    classMap.set(h.assetClass, (classMap.get(h.assetClass) || 0) + value);
  });

  return Array.from(classMap.entries())
    .map(([assetClass, value]) => ({
      assetClass,
      value,
      percentage: (value / totalValue) * 100,
    }))
    .sort((a, b) => b.value - a.value);
}

export function calculatePerformance(
  holdings: Holding[],
  rates?: Record<string, number>,
  baseCurrency?: string,
): PerformanceMetrics {
  const totalValue = calculateTotalValue(holdings, rates, baseCurrency);
  const totalCost = holdings.reduce((sum, h) => {
    const v = holdingBaseValue({ ...h, currentPrice: h.avgCost }, rates, baseCurrency);
    return sum + (v == null ? 0 : v);
  }, 0);
  const totalProfitLoss = totalValue - totalCost;
  const totalProfitLossPercent = totalCost > 0 ? (totalProfitLoss / totalCost) * 100 : 0;

  let bestPerformer: { symbol: string; returnPercent: number } | null = null;
  let worstPerformer: { symbol: string; returnPercent: number } | null = null;

  holdings.forEach((h) => {
    const returnPercent = h.avgCost > 0 ? ((h.currentPrice - h.avgCost) / h.avgCost) * 100 : 0;
    if (!bestPerformer || returnPercent > bestPerformer.returnPercent) {
      bestPerformer = { symbol: h.symbol, returnPercent };
    }
    if (!worstPerformer || returnPercent < worstPerformer.returnPercent) {
      worstPerformer = { symbol: h.symbol, returnPercent };
    }
  });

  return {
    totalValue,
    totalCost,
    totalProfitLoss,
    totalProfitLossPercent,
    dayChange: 0,
    dayChangePercent: 0,
    bestPerformer,
    worstPerformer,
  };
}

export function generatePortfolioSummary(
  holdings: Holding[],
  transactions: Transaction[],
  rates?: Record<string, number>,
  baseCurrency?: string,
): PortfolioSummary {
  const metrics = calculatePerformance(holdings, rates, baseCurrency);
  const allocation = calculateAllocation(holdings, rates, baseCurrency);

  const topHoldings = holdings
    .map((h) => {
      const value = holdingBaseValue(h, rates, baseCurrency);
      const safeValue = value == null ? 0 : value;
      return {
        symbol: h.symbol,
        name: h.name,
        value: safeValue,
        weight: metrics.totalValue > 0 ? safeValue / metrics.totalValue : 0,
      };
    })
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);

  return {
    ...metrics,
    holdingsCount: holdings.length,
    transactionsCount: transactions.length,
    allocation,
    topHoldings,
  };
}

export async function addTransaction(userId: string, input: TransactionInput): Promise<Transaction | null> {
  try {
    const transactionRef = doc(collection(db, 'portfolioTransactions'));
    const holdings = collection(db, 'portfolioHoldings');
    const symbol = input.symbol.trim().toUpperCase();
    const now = new Date().toISOString();

    // Resolve the user's base currency so a new holding created by a first buy
    // is persisted in the correct currency rather than hard-coded 'USD'.
    // (Issue #1217)
    let userBaseCurrency = 'USD';
    try {
      const settingsDoc = await getDoc(doc(db, 'currencies', userId));
      if (settingsDoc.exists()) {
        const data = settingsDoc.data() as { baseCurrency?: string };
        userBaseCurrency = data.baseCurrency || 'USD';
      }
    } catch {
      userBaseCurrency = 'USD';
    }
    const holdingCurrency = input.currency || userBaseCurrency;

    // Queries are not allowed inside client transactions — resolve the holding
    // document ref first, then lock/update it atomically with the ledger write.
    let holdingRef = input.holdingId ? doc(db, 'portfolioHoldings', input.holdingId) : null;
let legacyHoldingRef: ReturnType<typeof doc> | null = null;
if (!holdingRef && (input.type === 'buy' || input.type === 'sell')) {
  // ...unchanged...
  if (!input.holdingId && (input.type === 'buy' || input.type === 'sell')) {
    // ...unchanged...
  }
}   // <- add this

const transaction = await runTransaction(db, async (tx) => {
    // Best-effort lookup for a *legacy* holding created under a non-stable id
    // (e.g. via addHolding). This is only a hint: the authoritative existence
    // check for a brand-new symbol happens inside runTransaction below, so two
    // concurrent buys of the same new symbol cannot each mint a duplicate
    // holding (TOCTOU outside the transaction).
    let legacyHoldingRef: ReturnType<typeof doc> | null = null;
    if (!input.holdingId && (input.type === 'buy' || input.type === 'sell')) {
      const holdingsSnap = await getDocs(
        query(
          holdings,
          where('userId', '==', userId),
          where('symbol', '==', symbol),
          where('deleted', '==', false),
        ),
      );
      if (!holdingsSnap.empty) {
        legacyHoldingRef = holdingsSnap.docs[0].ref;
      }
    }

    const transaction = await runTransaction(db, async (tx) => {
      let resolvedHoldingId = input.holdingId || '';

      if (input.type === 'buy' || input.type === 'sell') {
        // Resolve the holding ref deterministically from userId+symbol so
        // Firestore guards the create against concurrent transactions. The
        // existence read happens inside the transaction, keeping the ledger
        // write atomic with the holding resolution.
        let holdingRef = input.holdingId
          ? doc(db, 'portfolioHoldings', input.holdingId)
          : doc(db, 'portfolioHoldings', `${userId}_${symbol.toUpperCase()}`);

        const holdingSnap = await tx.get(holdingRef);
        let existing = holdingSnap.data();

        // Fall back to a legacy holding found outside the transaction only if
        // the stable id does not yet exist, so existing non-stable holdings are
        // still updated rather than duplicated.
        if (!existing && legacyHoldingRef && legacyHoldingRef.id !== holdingRef.id) {
          holdingRef = legacyHoldingRef;
          existing = (await tx.get(holdingRef)).data();
        }

        if (!existing) {
          if (input.type === 'sell') {
            throw new Error(`Cannot sell ${input.quantity} shares: no holding exists for ${symbol}`);
          }
          const quantity = input.quantity;
          const avgCost =
            quantity > 0 ? (input.quantity * input.price + input.fees) / quantity : input.price;
          tx.set(holdingRef, {
            userId,
            portfolioId: input.portfolioId,
            symbol,
            name: symbol,
            assetClass: input.assetClass || inferAssetClass(symbol),
            quantity,
            avgCost,
            currentPrice: input.price,
            currency: holdingCurrency,
            deleted: false,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const currentQty = existing.quantity || 0;
          if (input.type === 'sell' && input.quantity > currentQty) {
            throw new Error(
              `Cannot sell ${input.quantity} shares: only ${currentQty} are held for ${symbol}`,
            );
          }

          const quantity =
            input.type === 'buy' ? currentQty + input.quantity : currentQty - input.quantity;
          const avgCost =
            input.type === 'buy' && quantity > 0
              ? (currentQty * (existing.avgCost || 0) +
                  input.quantity * input.price +
                  input.fees) /
                quantity
              : existing.avgCost || 0;

          const update: Record<string, unknown> = {
            deleted: false,
            quantity,
            avgCost,
            portfolioId: input.portfolioId,
            ...(input.type === 'buy' ? { currentPrice: input.price } : {}),
            updatedAt: serverTimestamp(),
          };
          if (input.type === "buy") update.currentPrice = input.price;
          tx.update(holdingRef, update);
        }

        resolvedHoldingId = holdingRef.id;
      }

      const ledgerTransaction: Omit<Transaction, 'id'> = {
        userId,
        portfolioId: input.portfolioId,
        holdingId: resolvedHoldingId,
        symbol,
        type: input.type,
        quantity: input.quantity,
        price: input.price,
        fees: input.fees,
        notes: input.notes?.trim() || '',
        date: input.date,
        createdAt: now,
      };
      tx.set(transactionRef, { ...ledgerTransaction, createdAt: serverTimestamp() });
      return { ...ledgerTransaction, id: transactionRef.id };
    });

    return transaction;
  } catch (error) {
    console.error('Error adding transaction:', error);
    handleFirestoreError(error, OperationType.CREATE, 'portfolioTransactions');
    return null;
  }
}

export async function addHolding(userId: string, input: HoldingInput): Promise<Holding | null> {
  try {
    const id = doc(collection(db, 'portfolioHoldings')).id;
    const now = new Date().toISOString();
    const holding: Omit<Holding, 'id'> = {
      userId,
      portfolioId: input.portfolioId,
      symbol: input.symbol.trim().toUpperCase(),
      name: input.name.trim() || input.symbol.trim().toUpperCase(),
      assetClass: input.assetClass,
      quantity: input.quantity,
      avgCost: input.avgCost,
      currentPrice: input.currentPrice,
      currency: input.currency || 'USD',
      createdAt: now,
      updatedAt: now,
    };
    await setDoc(doc(db, 'portfolioHoldings', id), {
      ...holding,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { ...holding, id };
  } catch (error) {
    console.error('Error adding holding:', error);
    handleFirestoreError(error, OperationType.CREATE, 'portfolioHoldings');
    return null;
  }
}

export async function removeHolding(userId: string, holdingId: string): Promise<boolean> {
  try {
    await updateDoc(doc(db, 'portfolioHoldings', holdingId), {
      deleted: true,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    console.error('Error removing holding:', error);
    handleFirestoreError(error, OperationType.UPDATE, 'portfolioHoldings');
    return false;
  }
}

function mapHoldingData(id: string, data: Record<string, unknown>, fallbackUserId = ''): Holding {
  return {
    id,
    userId: (data.userId as string) || fallbackUserId,
    portfolioId: (data.portfolioId as string) || '',
    symbol: (data.symbol as string) || '',
    name: (data.name as string) || '',
    assetClass: (data.assetClass as AssetClass) || 'equities',
    quantity: (data.quantity as number) || 0,
    avgCost: (data.avgCost as number) || 0,
    currentPrice: (data.currentPrice as number) || 0,
    currency: (data.currency as string) || 'USD',
    // Holdings store createdAt/updatedAt as Firestore serverTimestamp(). Normalize
    // via toDate() so both Timestamp and legacy ISO-string values parse to a
    // consistent ISO string. (Issue #1031)
    createdAt: toDate(data.createdAt)?.toISOString() || '',
    updatedAt: toDate(data.updatedAt)?.toISOString() || '',
  };
}

/** Prefer collection holdings; keep embedded ones that are not already present. */
export function mergeCollectionAndEmbeddedHoldings(
  collectionHoldings: Holding[],
  embeddedHoldings: Holding[],
): Holding[] {
  const byId = new Map<string, Holding>();
  const symbols = new Set<string>();

  for (const h of collectionHoldings) {
    byId.set(h.id, h);
    if (h.symbol) symbols.add(h.symbol.toUpperCase());
  }

  for (const h of embeddedHoldings) {
    if (!h.id || byId.has(h.id)) continue;
    const symbolKey = (h.symbol || '').toUpperCase();
    if (symbolKey && symbols.has(symbolKey)) continue;
    byId.set(h.id, h);
    if (symbolKey) symbols.add(symbolKey);
  }

  return Array.from(byId.values());
}

export async function fetchUserHoldings(userId: string): Promise<Holding[]> {
  try {
    const holdingsRef = collection(db, 'portfolioHoldings');
    const q = query(
      holdingsRef,
      where('userId', '==', userId),
      orderBy('createdAt', 'desc')
    );
    const snapshot = await getDocs(q);
    const holdings: Holding[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      if (data.deleted) return;
      holdings.push(mapHoldingData(docSnap.id, data, userId));
    });
    return holdings;
  } catch (error) {
    console.error('Error fetching holdings:', error);
    handleFirestoreError(error, OperationType.LIST, 'portfolioHoldings');
    return [];
  }
}

/**
 * Copy legacy portfolio.holdings[] into portfolioHoldings, then clear the
 * embedded arrays so add/fetch/delete share one persistence model.
 */
export async function migrateEmbeddedHoldings(userId: string): Promise<number> {
  try {
    const portfolios = await fetchUserPortfolios(userId);
    const existing = await fetchUserHoldings(userId);
    const existingIds = new Set(existing.map((h) => h.id));
    let migrated = 0;

    for (const portfolio of portfolios) {
      const embedded = Array.isArray(portfolio.holdings) ? portfolio.holdings : [];
      if (embedded.length === 0) continue;

      for (const raw of embedded) {
        const holding = mapHoldingData(
          raw.id || doc(collection(db, 'portfolioHoldings')).id,
          raw as unknown as Record<string, unknown>,
          userId,
        );
        // Dedupe only by stable id, not symbol. Two portfolios that merely
        // share a ticker (e.g. the same stock in "Retirement" and "Taxable")
        // are distinct positions and must both survive; symbol dedup
        // permanently lost the non-first portfolios' holdings after clearing
        // the embedded arrays (issue #1356).
        if (existingIds.has(holding.id)) continue;

        await setDoc(doc(db, 'portfolioHoldings', holding.id), {
          ...holding,
          userId,
          createdAt: holding.createdAt || serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        existingIds.add(holding.id);
        migrated += 1;
      }

      await updateDoc(doc(db, 'portfolios', portfolio.id), {
        holdings: [],
        updatedAt: serverTimestamp(),
      });
    }

    return migrated;
  } catch (error) {
    console.error('Error migrating embedded holdings:', error);
    handleFirestoreError(error, OperationType.UPDATE, 'portfolios');
    return 0;
  }
}

export async function fetchUserTransactions(userId: string): Promise<Transaction[]> {
  try {
    const transactionsRef = collection(db, 'portfolioTransactions');
    const q = query(
      transactionsRef,
      where('userId', '==', userId),
      orderBy('date', 'desc')
    );
    const snapshot = await getDocs(q);
    const transactions: Transaction[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      transactions.push({
        id: docSnap.id,
        userId: data.userId || '',
        portfolioId: data.portfolioId || '',
        holdingId: data.holdingId || '',
        symbol: data.symbol || '',
        type: data.type || 'buy',
        quantity: data.quantity || 0,
        price: data.price || 0,
        fees: data.fees || 0,
        notes: data.notes || '',
        date: data.date || '',
        createdAt: data.createdAt || '',
      });
    });
    return transactions;
  } catch (error) {
    console.error('Error fetching transactions:', error);
    handleFirestoreError(error, OperationType.LIST, 'portfolioTransactions');
    return [];
  }
}

export async function createPortfolio(userId: string, name: string, description?: string): Promise<Portfolio | null> {
  try {
    const id = doc(collection(db, 'portfolios')).id;
    const portfolio: Omit<Portfolio, 'id'> = {
      userId,
      name: name.trim(),
      description: description?.trim() || '',
      holdings: [],
      transactions: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'portfolios', id), {
      ...portfolio,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { ...portfolio, id };
  } catch (error) {
    console.error('Error creating portfolio:', error);
    handleFirestoreError(error, OperationType.CREATE, 'portfolios');
    return null;
  }
}

export async function fetchUserPortfolios(userId: string): Promise<Portfolio[]> {
  try {
    const portfoliosRef = collection(db, 'portfolios');
    const q = query(
      portfoliosRef,
      where('userId', '==', userId),
      orderBy('updatedAt', 'desc')
    );
    const snapshot = await getDocs(q);
    const portfolios: Portfolio[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      portfolios.push({
        id: docSnap.id,
        userId: data.userId || '',
        name: data.name || '',
        description: data.description || '',
        holdings: data.holdings || [],
        transactions: data.transactions || [],
        createdAt: data.createdAt || '',
        updatedAt: data.updatedAt || '',
      });
    });
    return portfolios;
  } catch (error) {
    console.error('Error fetching portfolios:', error);
    handleFirestoreError(error, OperationType.LIST, 'portfolios');
    return [];
  }
}

export async function updatePortfolio(userId: string, portfolioId: string, updates: Partial<Portfolio>): Promise<boolean> {
  try {
    await updateDoc(doc(db, 'portfolios', portfolioId), {
      ...updates,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    console.error('Error updating portfolio:', error);
    handleFirestoreError(error, OperationType.UPDATE, 'portfolios');
    return false;
  }
}

export async function deletePortfolio(userId: string, portfolioId: string): Promise<boolean> {
  try {
    const portfolioRef = doc(db, 'portfolios', portfolioId);
    const batch = writeBatch(db);

    // Cascade-delete every holding and transaction that belongs to this
    // portfolio, keyed by the portfolioId stamped on each document.
    const holdingsSnap = await getDocs(
      query(
        collection(db, 'portfolioHoldings'),
        where('userId', '==', userId),
        where('portfolioId', '==', portfolioId),
      ),
    );
    holdingsSnap.forEach((d) => batch.delete(d.ref));

    const transactionsSnap = await getDocs(
      query(
        collection(db, 'portfolioTransactions'),
        where('userId', '==', userId),
        where('portfolioId', '==', portfolioId),
      ),
    );
    transactionsSnap.forEach((d) => batch.delete(d.ref));

    // Backstop for legacy docs that predate the portfolioId field: delete any
    // holding/transaction ids still referenced by the portfolio's own arrays.
    const portfolioSnap = await getDoc(portfolioRef);
    const portfolioData = (portfolioSnap.data() || {}) as Record<string, unknown>;
    const embeddedHoldings = Array.isArray(portfolioData.holdings) ? portfolioData.holdings : [];
    embeddedHoldings.forEach((h: unknown) => {
      const hid = (h as Record<string, unknown>)?.id;
      if (hid) batch.delete(doc(db, 'portfolioHoldings', String(hid)));
    });
    const embeddedTransactions = Array.isArray(portfolioData.transactions)
      ? portfolioData.transactions
      : [];
    embeddedTransactions.forEach((t: unknown) => {
      const tid = (t as Record<string, unknown>)?.id;
      if (tid) batch.delete(doc(db, 'portfolioTransactions', String(tid)));
    });

    batch.delete(portfolioRef);
    await batch.commit();
    return true;
  } catch (error) {
    console.error('Error deleting portfolio:', error);
    handleFirestoreError(error, OperationType.DELETE, 'portfolios');
    return false;
  }
}

export interface PortfolioSnapshot {
  id?: string;
  userId: string;
  portfolioId: string;
  totalValue: number;
  totalCost: number;
  profitLoss: number;
  profitLossPercent: number;
  snapshotDate: string;
  createdAt: string;
}

export async function savePortfolioSnapshot(
  userId: string,
  portfolioId: string,
  holdings: Holding[],
  rates?: Record<string, number>,
  baseCurrency?: string,
): Promise<boolean> {
  try {
    const totalValue = calculateTotalValue(holdings, rates, baseCurrency);
    const totalCost = holdings.reduce((sum, h) => {
      const local = h.avgCost * h.quantity;
      if (!rates || !baseCurrency || !h.currency || h.currency === baseCurrency)
        return sum + local;
      const converted = convertAmount(local, h.currency, baseCurrency, rates);
      return sum + (converted == null ? local : converted);
    }, 0);
    const profitLoss = totalValue - totalCost;
    const profitLossPercent = totalCost > 0 ? (profitLoss / totalCost) * 100 : 0;

    await addDoc(collection(db, 'portfolioSnapshots'), {
      userId,
      portfolioId,
      totalValue,
      totalCost,
      profitLoss,
      profitLossPercent,
      snapshotDate: new Date().toISOString(),
      createdAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    console.error('Error saving portfolio snapshot:', error);
    handleFirestoreError(error, OperationType.CREATE, 'portfolioSnapshots');
    return false;
  }
}

export async function fetchPortfolioHistory(
  userId: string,
  portfolioId: string,
  limitCount = 30,
): Promise<PortfolioSnapshot[]> {
  try {
    const snapshotsRef = collection(db, 'portfolioSnapshots');
    const q = query(
      snapshotsRef,
      where('userId', '==', userId),
      where('portfolioId', '==', portfolioId),
      orderBy('snapshotDate', 'desc'),
      limit(limitCount),
    );
    const snapshot = await getDocs(q);
    const snapshots: PortfolioSnapshot[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      snapshots.push({
        id: docSnap.id,
        userId: data.userId || '',
        portfolioId: data.portfolioId || '',
        totalValue: data.totalValue || 0,
        totalCost: data.totalCost || 0,
        profitLoss: data.profitLoss || 0,
        profitLossPercent: data.profitLossPercent || 0,
        snapshotDate: data.snapshotDate || '',
        createdAt: data.createdAt || '',
      });
    });
    return snapshots;
  } catch (error) {
    console.error('Error fetching portfolio history:', error);
    handleFirestoreError(error, OperationType.LIST, 'portfolioSnapshots');
    return [];
  }
}
