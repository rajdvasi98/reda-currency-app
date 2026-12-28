/**
 * Exchange rate service.
 * Primary source: open.er-api.com (free tier, no key needed).
 * Fallback: exchangerate.host (in case primary is down).
 * Rates are stored per-shop so each merchant can override individual pairs manually.
 */
import { dbGet, dbAll, dbRun, parseDbTime, onDbWrite } from '../database/init.js';

const EXCHANGE_RATE_API = process.env.EXCHANGE_RATE_API_URL || 'https://open.er-api.com/v6/latest';

export async function fetchAndStoreRates(shopId, baseCurrency, { keepManual = false } = {}) {
  let data;
  try {
    const res = await fetch(`${EXCHANGE_RATE_API}/${baseCurrency}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    if (!data.rates) throw new Error('No rates in response');
  } catch (err) {
    console.warn('Primary rate API failed, trying fallback:', err.message);
    try {
      const res = await fetch(`https://api.exchangerate.host/latest?base=${baseCurrency}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (e2) {
      return { success: false, error: e2.message };
    }
  }

  // One statement for all pairs: a round trip per row is slow against a remote database.
  const entries = Object.entries(data.rates).filter(([code, rate]) => /^[A-Z]{3}$/.test(code) && Number(rate) > 0);
  if (!entries.length) return { success: false, error: 'No valid rates in response' };
  const params = [shopId, baseCurrency];
  const rows = entries.map(([toCurrency, rate]) => {
    params.push(toCurrency, Number(rate));
    return `($1, $2, $${params.length - 1}, $${params.length}, 'auto', NOW())`;
  });
  await dbRun(`
    INSERT INTO exchange_rates (shop_id, from_currency, to_currency, rate, source, fetched_at)
    VALUES ${rows.join(', ')}
    ON CONFLICT(shop_id, from_currency, to_currency) DO UPDATE SET
      rate = excluded.rate, source = 'auto', fetched_at = NOW()
    ${keepManual ? "WHERE exchange_rates.source <> 'manual'" : ''}
  `, params);

  return { success: true, count: entries.length, base: baseCurrency };
}

// Returns when the next shop is due, so the scheduler can sleep until then instead of
// querying (and waking the serverless database) every hour.
async function refreshDueShops() {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let nextDue = Date.now() + DAY_MS;
  const shops = await dbAll(`
    SELECT s.id, s.default_currency, st.rate_update_interval
    FROM shops s
    JOIN settings st ON st.shop_id = s.id
    LEFT JOIN subscriptions sub ON sub.shop_id = s.id
    WHERE s.is_active = 1 AND st.auto_update_rates = 1
      AND (sub.status = 'active' OR s.installed_at > $1)
  `, [new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')]);
  for (const shop of shops) {
    const last = await dbGet(
      "SELECT MAX(fetched_at) AS last FROM exchange_rates WHERE shop_id = $1 AND source = 'auto'",
      [shop.id]
    );
    const intervalMs = Math.max(1, shop.rate_update_interval || 24) * 60 * 60 * 1000;
    const lastFetch = parseDbTime(last?.last);
    if (lastFetch && Date.now() - lastFetch.getTime() < intervalMs) {
      nextDue = Math.min(nextDue, lastFetch.getTime() + intervalMs);
      continue;
    }
    const result = await fetchAndStoreRates(shop.id, shop.default_currency, { keepManual: true });
    if (!result.success) console.warn(`[Rates] Scheduled refresh failed for shop ${shop.id}:`, result.error);
    // Retry a failed fetch in an hour rather than waiting a full interval.
    nextDue = Math.min(nextDue, Date.now() + (result.success ? intervalMs : 60 * 60 * 1000));
  }
  return nextDue;
}

let nextCheckAt = 0;
let running = false;

export function startRateScheduler() {
  // A saved change (new install, plan, settings) may make a shop due sooner: check on the next
  // tick. Writes made by the refresh itself don't count.
  onDbWrite(() => { if (!running) nextCheckAt = 0; });
  const tick = async () => {
    if (running || Date.now() < nextCheckAt) return;
    running = true;
    try {
      nextCheckAt = await refreshDueShops();
    } catch (err) {
      console.error('[Rates] Scheduler error:', err.message);
      nextCheckAt = Date.now() + 60 * 60 * 1000;
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 10 * 60 * 1000); // cheap: no database access until a shop is due
}

export async function getRate(shopId, fromCurrency, toCurrency) {
  if (fromCurrency === toCurrency) return 1;
  const row = await dbGet(
    'SELECT rate FROM exchange_rates WHERE shop_id = $1 AND from_currency = $2 AND to_currency = $3',
    [shopId, fromCurrency, toCurrency]
  );
  return row?.rate ?? null;
}

export async function setManualRate(shopId, fromCurrency, toCurrency, rate) {
  await dbRun(`
    INSERT INTO exchange_rates (shop_id, from_currency, to_currency, rate, source, fetched_at)
    VALUES ($1, $2, $3, $4, 'manual', NOW())
    ON CONFLICT(shop_id, from_currency, to_currency) DO UPDATE SET
      rate = excluded.rate, source = 'manual', fetched_at = NOW()
  `, [shopId, fromCurrency, toCurrency, rate]);
}

export async function getRatesForShop(shopId) {
  return await dbAll('SELECT * FROM exchange_rates WHERE shop_id = $1 ORDER BY to_currency', [shopId]);
}
