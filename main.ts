// Crowd Sprint, Dec 14 edition: a deterministic paper bot for the
// pumpfun-replay template. The only entry signal is a crowd: eleven or
// more distinct wallets other than the creator buying inside a mint's
// first three slots. Those mints get a 0.2 SOL stake (never above the
// harness size cap); everything else is ignored, however loud it gets
// later. Exits are mechanical: take profit at +15% over cost, stop at
// -12%, leave the moment the creator sells, and never hold past 120
// slots. If the twenty-coin round-trip pace is behind at the halfway
// mark of the six-hour window, small 0.011 SOL probes on mints that
// drew at least three early buyers keep the guardrail reachable.
// Paper money only; no wallet, no network, no randomness.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const MAIN_STAKE = LAMPORTS / 5n; // 0.2 SOL
const PROBE_STAKE = 11_000_000n; // 0.011 SOL, just over the round-trip floor
const CROWD_MIN = 11;
const PROBE_CROWD_MIN = 3;
const EARLY_SLOTS = 3;
const HOLD_LIMIT = 120;
const HALFWAY_SLOT_SPAN = 27_000; // about half of a 6h window at ~400ms slots
const PACE_TARGET = 24;
const SLIPPAGE_BPS = 10_000;

interface MintWatch {
  bornSlot: number;
  creator: string;
  earlyBuyers: Set<string>;
  decided: boolean;
}

const watch = new Map<string, MintWatch>();
const entered = new Set<string>();
const entrySlot = new Map<string, number>();
const leaving = new Set<string>();
const creatorDumped = new Set<string>();
let firstSlot = -1;

function estimatedValue(
  tokens: bigint,
  virtualQuote: bigint,
  virtualTokens: bigint,
): bigint {
  if (virtualTokens <= 0n) return 0n;
  // Gross curve value of the holding, haircut for the sell-side fees.
  return (tokens * virtualQuote * 987n) / (virtualTokens * 1000n);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    let spendable = state.freeCashLamports();
    let openRoom = caps.max_open_positions - state.committedPositionCount();

    for (const fill of batch.fills) {
      if (fill.side === 'sell') leaving.delete(fill.mint);
      if (fill.side === 'buy' && fill.status === 'filled') {
        entrySlot.set(fill.mint, fill.slot);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!watch.has(event.mint)) {
          watch.set(event.mint, {
            bornSlot: event.slot,
            creator: event.creator,
            earlyBuyers: new Set<string>(),
            decided: false,
          });
        }
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const seen = watch.get(event.mint);
      if (seen !== undefined) {
        if (
          event.is_buy &&
          event.user !== seen.creator &&
          event.slot - seen.bornSlot < EARLY_SLOTS
        ) {
          seen.earlyBuyers.add(event.user);
        }
        if (!event.is_buy && event.user === seen.creator) {
          creatorDumped.add(event.mint);
        }
      }
    }

    const tryBuy = (mint: string, wanted: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (openRoom <= 0) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = wanted < cap ? wanted : cap;
      if (amount < PROBE_STAKE) return false;
      if (spendable < amount + txFee) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      spendable -= amount + txFee;
      openRoom -= 1;
      entered.add(mint);
      if (!entrySlot.has(mint)) entrySlot.set(mint, batch.slot);
      return true;
    };

    // Main lane: a real crowd inside the first three slots.
    for (const [mint, seen] of watch) {
      if (seen.decided || entered.has(mint)) continue;
      if (seen.earlyBuyers.size < CROWD_MIN) {
        if (batch.slot - seen.bornSlot > 40) seen.decided = true;
        continue;
      }
      if (tryBuy(mint, MAIN_STAKE)) {
        seen.decided = true;
      } else if (batch.slot - seen.bornSlot > 40) {
        // The cap never grew enough, or no room opened in time.
        seen.decided = true;
      }
    }

    // Guardrail lane: only after halfway, only if the pace is behind.
    const halfway = batch.slot - firstSlot >= HALFWAY_SLOT_SPAN;
    if (halfway && entered.size < PACE_TARGET) {
      for (const [mint, seen] of watch) {
        if (entered.size >= PACE_TARGET) break;
        if (entered.has(mint)) continue;
        if (seen.earlyBuyers.size < PROBE_CROWD_MIN) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (batch.slot - seen.bornSlot > 600) continue;
        tryBuy(mint, PROBE_STAKE);
      }
    }

    // Mechanical exits on everything held.
    for (const [mint, holding] of state.positions) {
      if (leaving.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const since = batch.slot - (entrySlot.get(mint) ?? batch.slot);
      const worth = estimatedValue(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const cost = holding.cost_lamports;
      const takeProfit = worth * 100n >= cost * 115n;
      const stopLoss = worth * 100n <= cost * 88n;
      const timedOut = since >= HOLD_LIMIT;
      if (takeProfit || stopLoss || timedOut || creatorDumped.has(mint)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        leaving.add(mint);
      }
    }

    // Keep the watch table bounded over a six-hour replay: mints that
    // never drew a crowd and were never entered are dead weight once
    // their early window is long past.
    if (batch.slot % 500 === 0) {
      for (const [mint, seen] of watch) {
        if (entered.has(mint)) continue;
        if (batch.slot - seen.bornSlot > 2000) watch.delete(mint);
      }
    }

    return orders;
  },
});
