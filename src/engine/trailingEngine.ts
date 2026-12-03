import {
  DEFAULT_TRAILING_RAIL_CONFIG,
  type TrailingRailConfig,
} from "../policy/trailingPolicy.js";

export interface TrailingRailState {
  /** CELO accumulated strictly via CapRail DCA executions (excludes pre-existing wallet CELO) */
  trackedCelo: number;
  /** Weighted average entry price in USDC per 1 CELO */
  avgEntryPrice: number | null;
  /** Trailing Dip Buy state */
  dipArmed: boolean;
  lowestDipPrice: number | null;
  lastDipBuyAtSec: number | null;
  /** Trailing Take-Profit state */
  tpArmed: boolean;
  highestTpPrice: number | null;
  /** Anchor price recorded after last TP fill to eliminate infinite sell loops */
  lastTpPrice: number | null;
  /** Cumulative telemetry */
  realizedProfitUsdc: number;
  totalBaseExecutions: number;
  totalDipExecutions: number;
  totalTpExecutions: number;
}

export interface TrailingMarketSnapshot {
  spotPriceUsdcPerCelo: number;
  nowSec: number;
  usdcBalanceUsdc: number;
  walletCeloBalance: number;
  spentUsdcToday: number;
  soldCeloToday: number;
  /** Whether the regular DCA cadence interval has elapsed for a fallback base buy */
  cadenceElapsed?: boolean | undefined;
}

export type TrailingTickAction =
  | "EXECUTE_TAKE_PROFIT"
  | "EXECUTE_DIP_BUY"
  | "EXECUTE_BASE_DCA"
  | "ARMED_TP_HOLD"
  | "ARMED_DIP_HOLD"
  | "DEFER_DIP_COOLDOWN"
  | "BLOCKED_GAS_FLOOR"
  | "BLOCKED_DAILY_CAP"
  | "SKIP_TP_DUST"
  | "HOLD";

export interface TrailingTickResult {
  action: TrailingTickAction;
  direction: "USDC_TO_CELO" | "CELO_TO_USDC" | "NONE";
  usdcAmount: number;
  celoAmount: number;
  clamped: boolean;
  reasonCode: string;
  reason: string;
  nextState: TrailingRailState;
}

export function createInitialTrailingState(
  overrides?: Partial<TrailingRailState> | undefined,
): TrailingRailState {
  return {
    trackedCelo: 0,
    avgEntryPrice: null,
    dipArmed: false,
    lowestDipPrice: null,
    lastDipBuyAtSec: null,
    tpArmed: false,
    highestTpPrice: null,
    lastTpPrice: null,
    realizedProfitUsdc: 0,
    totalBaseExecutions: 0,
    totalDipExecutions: 0,
    totalTpExecutions: 0,
    ...overrides,
  };
}

function round(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function applyBuyToState(
  state: TrailingRailState,
  usdcSpent: number,
  spotPrice: number,
  isDip: boolean,
  nowSec: number,
): { nextState: TrailingRailState; celoBought: number } {
  const celoBought = round(usdcSpent / spotPrice, 6);
  const prevCost =
    state.trackedCelo > 0 && state.avgEntryPrice !== null
      ? state.trackedCelo * state.avgEntryPrice
      : 0;
  const newTrackedCelo = round(state.trackedCelo + celoBought, 6);
  const newAvgEntry =
    newTrackedCelo > 0 ? round((prevCost + usdcSpent) / newTrackedCelo, 6) : null;

  return {
    celoBought,
    nextState: {
      ...state,
      trackedCelo: newTrackedCelo,
      avgEntryPrice: newAvgEntry,
      dipArmed: false,
      lowestDipPrice: null,
      lastDipBuyAtSec: isDip ? nowSec : state.lastDipBuyAtSec,
      totalDipExecutions: isDip
        ? state.totalDipExecutions + 1
        : state.totalDipExecutions,
      totalBaseExecutions: isDip
        ? state.totalBaseExecutions
        : state.totalBaseExecutions + 1,
    },
  };
}

/**
 * Pure, deterministic state-machine evaluator for CapRail v2:
 * 1. Opt-in Trailing Take-Profit (50% scale-out + lastTpPrice anti-loop + anti-dust + Gas Floor Guard)
 * 2. Trailing Dip Buy (anchored to avgEntry + lowestDipPrice bounce + cooldown + daily hard cap clamp)
 * 3. Steady Base DCA fallback (bounded by daily hard cap)
 */
export function evaluateTrailingTick(
  rawConfig: Partial<TrailingRailConfig>,
  state: TrailingRailState,
  market: TrailingMarketSnapshot,
): TrailingTickResult {
  const config: TrailingRailConfig = {
    ...DEFAULT_TRAILING_RAIL_CONFIG,
    ...rawConfig,
  };
  const spot = market.spotPriceUsdcPerCelo;

  if (!Number.isFinite(spot) || spot <= 0) {
    return {
      action: "HOLD",
      direction: "NONE",
      usdcAmount: 0,
      celoAmount: 0,
      clamped: false,
      reasonCode: "INVALID_SPOT_PRICE",
      reason: "Invalid spot price received; holding position.",
      nextState: { ...state },
    };
  }

  let workingState: TrailingRailState = { ...state };

  // =========================================================================
  // 1) OPT-IN TRAILING TAKE-PROFIT (CELO -> USDC)
  // =========================================================================
  if (config.takeProfitEnabled && workingState.trackedCelo > 0) {
    const tpAnchor = workingState.lastTpPrice ?? workingState.avgEntryPrice;

    if (tpAnchor !== null && tpAnchor > 0) {
      const tpTriggerPrice = tpAnchor * (1 + config.tpTriggerPct / 100);

      if (!workingState.tpArmed) {
        if (spot >= tpTriggerPrice) {
          return {
            action: "ARMED_TP_HOLD",
            direction: "NONE",
            usdcAmount: 0,
            celoAmount: 0,
            clamped: false,
            reasonCode: "TP_ARMED",
            reason: `Take-Profit armed at $${spot.toFixed(4)} (>= +${config.tpTriggerPct}% above anchor $${tpAnchor.toFixed(4)}). Trailing peak to avoid selling early.`,
            nextState: {
              ...workingState,
              tpArmed: true,
              highestTpPrice: spot,
            },
          };
        }
      } else {
        const peak = workingState.highestTpPrice ?? spot;

        if (spot > peak) {
          return {
            action: "ARMED_TP_HOLD",
            direction: "NONE",
            usdcAmount: 0,
            celoAmount: 0,
            clamped: false,
            reasonCode: "TP_TRAILING_PEAK_RAISED",
            reason: `CELO still rallying: raised TP peak from $${peak.toFixed(4)} to $${spot.toFixed(4)}. Holding position.`,
            nextState: {
              ...workingState,
              highestTpPrice: spot,
            },
          };
        }

        if (spot <= tpAnchor) {
          // Disarm if price retraced all the way to/below anchor (never sell at a loss)
          workingState = {
            ...workingState,
            tpArmed: false,
            highestTpPrice: null,
          };
        } else {
          const pullbackTriggerPrice =
            peak * (1 - config.tpPullbackCallbackPct / 100);

          if (spot <= pullbackTriggerPrice) {
            const rawSellCelo = round(
              workingState.trackedCelo * config.tpSellFraction,
              6,
            );
            const maxSellableAboveGasFloor = round(
              Math.max(0, market.walletCeloBalance - config.gasFloorCelo),
              6,
            );

            if (maxSellableAboveGasFloor <= 0) {
              return {
                action: "BLOCKED_GAS_FLOOR",
                direction: "NONE",
                usdcAmount: 0,
                celoAmount: 0,
                clamped: true,
                reasonCode: "GAS_FLOOR_GUARD_TRIGGERED",
                reason: `Blocked Take-Profit: wallet has ${market.walletCeloBalance.toFixed(4)} CELO <= mandatory Gas Floor (${config.gasFloorCelo.toFixed(2)} CELO).`,
                nextState: {
                  ...workingState,
                  tpArmed: false,
                  highestTpPrice: null,
                },
              };
            }

            const remainingDailyCeloCap = round(
              Math.max(0, config.dailyCeloSellCap - market.soldCeloToday),
              6,
            );

            if (remainingDailyCeloCap <= 0) {
              return {
                action: "BLOCKED_DAILY_CAP",
                direction: "NONE",
                usdcAmount: 0,
                celoAmount: 0,
                clamped: true,
                reasonCode: "DAILY_CELO_SELL_CAP_EXHAUSTED",
                reason: `Blocked Take-Profit: daily CELO sell cap (${config.dailyCeloSellCap} CELO) exhausted.`,
                nextState: {
                  ...workingState,
                  tpArmed: false,
                  highestTpPrice: null,
                },
              };
            }

            const effectiveSellCelo = round(
              Math.min(
                rawSellCelo,
                workingState.trackedCelo,
                maxSellableAboveGasFloor,
                remainingDailyCeloCap,
              ),
              6,
            );
            const expectedUsdcOut = round(effectiveSellCelo * spot, 4);
            const clamped = effectiveSellCelo < rawSellCelo;

            if (expectedUsdcOut < config.tpMinTradeUsdc) {
              const gasFloorCausedDust =
                maxSellableAboveGasFloor < rawSellCelo &&
                maxSellableAboveGasFloor * spot < config.tpMinTradeUsdc;

              if (gasFloorCausedDust) {
                return {
                  action: "BLOCKED_GAS_FLOOR",
                  direction: "NONE",
                  usdcAmount: 0,
                  celoAmount: 0,
                  clamped: true,
                  reasonCode: "GAS_FLOOR_GUARD_TRIGGERED",
                  reason: `Blocked Take-Profit: only ${maxSellableAboveGasFloor.toFixed(4)} CELO ($${expectedUsdcOut.toFixed(2)}) available above ${config.gasFloorCelo.toFixed(2)} CELO Gas Floor (below $${config.tpMinTradeUsdc.toFixed(2)} minimum).`,
                  nextState: {
                    ...workingState,
                    tpArmed: false,
                    highestTpPrice: null,
                  },
                };
              }

              return {
                action: "SKIP_TP_DUST",
                direction: "NONE",
                usdcAmount: expectedUsdcOut,
                celoAmount: effectiveSellCelo,
                clamped,
                reasonCode: "TP_DUST_FILTER",
                reason: `Skipped Take-Profit dust trade: ${effectiveSellCelo.toFixed(4)} CELO ($${expectedUsdcOut.toFixed(2)}) < min $${config.tpMinTradeUsdc.toFixed(2)} USDC.`,
                nextState: {
                  ...workingState,
                  tpArmed: false,
                  highestTpPrice: null,
                },
              };
            }

            const entryBasis = workingState.avgEntryPrice ?? spot;
            const realizedGain = round(
              (spot - entryBasis) * effectiveSellCelo,
              4,
            );
            const remainingTrackedCelo = round(
              Math.max(0, workingState.trackedCelo - effectiveSellCelo),
              6,
            );

            return {
              action: "EXECUTE_TAKE_PROFIT",
              direction: "CELO_TO_USDC",
              usdcAmount: expectedUsdcOut,
              celoAmount: effectiveSellCelo,
              clamped,
              reasonCode: "TRAILING_TP_CONFIRMED",
              reason: `Executed Trailing Take-Profit: pulled back -${config.tpPullbackCallbackPct}% from peak $${peak.toFixed(4)} to $${spot.toFixed(4)}. Sold ${effectiveSellCelo.toFixed(4)} CELO -> $${expectedUsdcOut.toFixed(2)} USDC (Gas Floor ${config.gasFloorCelo.toFixed(2)} CELO intact; next TP anchor locked at $${spot.toFixed(4)}).`,
              nextState: {
                ...workingState,
                trackedCelo: remainingTrackedCelo,
                tpArmed: false,
                highestTpPrice: null,
                lastTpPrice: spot,
                realizedProfitUsdc: round(
                  workingState.realizedProfitUsdc + realizedGain,
                  4,
                ),
                totalTpExecutions: workingState.totalTpExecutions + 1,
              },
            };
          }

          return {
            action: "ARMED_TP_HOLD",
            direction: "NONE",
            usdcAmount: 0,
            celoAmount: 0,
            clamped: false,
            reasonCode: "TP_AWAITING_PULLBACK",
            reason: `Take-Profit armed (peak $${peak.toFixed(4)}, spot $${spot.toFixed(4)}). Waiting for pullback <= $${pullbackTriggerPrice.toFixed(4)}.`,
            nextState: workingState,
          };
        }
      }
    }
  }

  // =========================================================================
  // 2) TRAILING DIP BUY (USDC -> CELO, ANCHORED TO AVG ENTRY)
  // =========================================================================
  if (
    config.dipEnabled &&
    workingState.trackedCelo > 0 &&
    workingState.avgEntryPrice !== null &&
    workingState.avgEntryPrice > 0
  ) {
    const avgEntry = workingState.avgEntryPrice;
    const dipTriggerPrice = avgEntry * (1 - config.dipTriggerPct / 100);

    if (!workingState.dipArmed) {
      if (spot <= dipTriggerPrice) {
        return {
          action: "ARMED_DIP_HOLD",
          direction: "NONE",
          usdcAmount: 0,
          celoAmount: 0,
          clamped: false,
          reasonCode: "DIP_ARMED",
          reason: `Trailing Dip Buy armed at $${spot.toFixed(4)} (<= -${config.dipTriggerPct}% below avg entry $${avgEntry.toFixed(4)}). Waiting for +${config.dipBounceCallbackPct}% bounce before buying.`,
          nextState: {
            ...workingState,
            dipArmed: true,
            lowestDipPrice: spot,
          },
        };
      }
    } else {
      const trough = workingState.lowestDipPrice ?? spot;

      if (spot < trough) {
        return {
          action: "ARMED_DIP_HOLD",
          direction: "NONE",
          usdcAmount: 0,
          celoAmount: 0,
          clamped: false,
          reasonCode: "DIP_TRAILING_LOW_UPDATED",
          reason: `Falling knife avoided: lowered dip trough from $${trough.toFixed(4)} to $${spot.toFixed(4)}. Preserving USDC ammo.`,
          nextState: {
            ...workingState,
            lowestDipPrice: spot,
          },
        };
      }

      if (spot >= avgEntry) {
        // Rebounded back above average entry; no longer a dip
        workingState = {
          ...workingState,
          dipArmed: false,
          lowestDipPrice: null,
        };
      } else {
        const bounceTriggerPrice =
          trough * (1 + config.dipBounceCallbackPct / 100);

        if (spot >= bounceTriggerPrice) {
          if (
            workingState.lastDipBuyAtSec !== null &&
            market.nowSec - workingState.lastDipBuyAtSec <
              config.dipCooldownSeconds
          ) {
            const remainingMin = Math.ceil(
              (config.dipCooldownSeconds -
                (market.nowSec - workingState.lastDipBuyAtSec)) /
                60,
            );
            return {
              action: "DEFER_DIP_COOLDOWN",
              direction: "NONE",
              usdcAmount: 0,
              celoAmount: 0,
              clamped: false,
              reasonCode: "DIP_COOLDOWN_ACTIVE",
              reason: `Dip bounce detected at $${spot.toFixed(4)}, but Dip Cooldown active (${remainingMin}m remaining) to prevent rapid capital depletion.`,
              nextState: {
                ...workingState,
                dipArmed: false,
                lowestDipPrice: null,
              },
            };
          }

          const desiredUsdc = round(
            config.orderSizeUsdc * config.dipMultiplier,
            4,
          );
          const remainingDailyCap = round(
            Math.max(0, config.dailySpendCapUsdc - market.spentUsdcToday),
            4,
          );

          if (remainingDailyCap <= 0) {
            return {
              action: "BLOCKED_DAILY_CAP",
              direction: "NONE",
              usdcAmount: 0,
              celoAmount: 0,
              clamped: true,
              reasonCode: "ALTANA_DAILY_USDC_CAP_EXHAUSTED",
              reason: `Blocked ${config.dipMultiplier}x Dip Buy ($${desiredUsdc.toFixed(2)}): Altana daily USDC hard cap ($${config.dailySpendCapUsdc.toFixed(2)}/day) exhausted.`,
              nextState: {
                ...workingState,
                dipArmed: false,
                lowestDipPrice: null,
              },
            };
          }

          const effectiveUsdc = round(
            Math.min(desiredUsdc, remainingDailyCap, market.usdcBalanceUsdc),
            4,
          );

          if (effectiveUsdc <= 0) {
            return {
              action: "HOLD",
              direction: "NONE",
              usdcAmount: 0,
              celoAmount: 0,
              clamped: false,
              reasonCode: "INSUFFICIENT_USDC_BALANCE",
              reason: "Dip bounce confirmed, but USDC balance is zero.",
              nextState: {
                ...workingState,
                dipArmed: false,
                lowestDipPrice: null,
              },
            };
          }

          const clamped = effectiveUsdc < desiredUsdc;
          const { nextState, celoBought } = applyBuyToState(
            workingState,
            effectiveUsdc,
            spot,
            true,
            market.nowSec,
          );

          return {
            action: "EXECUTE_DIP_BUY",
            direction: "USDC_TO_CELO",
            usdcAmount: effectiveUsdc,
            celoAmount: celoBought,
            clamped,
            reasonCode: clamped
              ? "TRAILING_DIP_BUY_CLAMPED_BY_CAP"
              : "TRAILING_DIP_BUY_CONFIRMED",
            reason: clamped
              ? `Executed clamped Trailing Dip Buy: bounced +${config.dipBounceCallbackPct}% from $${trough.toFixed(4)} to $${spot.toFixed(4)}. Desired $${desiredUsdc.toFixed(2)} clamped to $${effectiveUsdc.toFixed(2)} by Altana daily cap/balance.`
              : `Executed ${config.dipMultiplier}x Trailing Dip Buy: bounced +${config.dipBounceCallbackPct}% from $${trough.toFixed(4)} to $${spot.toFixed(4)}. Swapped $${effectiveUsdc.toFixed(2)} USDC -> ${celoBought.toFixed(4)} CELO (new avg entry $${nextState.avgEntryPrice?.toFixed(4)}).`,
            nextState,
          };
        }

        return {
          action: "ARMED_DIP_HOLD",
          direction: "NONE",
          usdcAmount: 0,
          celoAmount: 0,
          clamped: false,
          reasonCode: "DIP_AWAITING_BOUNCE",
          reason: `Dip armed (trough $${trough.toFixed(4)}, spot $${spot.toFixed(4)}). Waiting for bounce >= $${bounceTriggerPrice.toFixed(4)}.`,
          nextState: workingState,
        };
      }
    }
  }

  // =========================================================================
  // 3) STEADY BASE DCA FALLBACK (USDC -> CELO)
  // =========================================================================
  if (market.cadenceElapsed === false) {
    return {
      action: "HOLD",
      direction: "NONE",
      usdcAmount: 0,
      celoAmount: 0,
      clamped: false,
      reasonCode: "CADENCE_NOT_ELAPSED",
      reason: "Regular DCA cadence not elapsed and no trailing trigger fired.",
      nextState: workingState,
    };
  }

  const remainingDailyCap = round(
    Math.max(0, config.dailySpendCapUsdc - market.spentUsdcToday),
    4,
  );

  if (remainingDailyCap <= 0) {
    return {
      action: "BLOCKED_DAILY_CAP",
      direction: "NONE",
      usdcAmount: 0,
      celoAmount: 0,
      clamped: true,
      reasonCode: "ALTANA_DAILY_USDC_CAP_EXHAUSTED",
      reason: `Blocked Base DCA: Altana daily USDC hard cap ($${config.dailySpendCapUsdc.toFixed(2)}/day) reached.`,
      nextState: workingState,
    };
  }

  const effectiveUsdc = round(
    Math.min(config.orderSizeUsdc, remainingDailyCap, market.usdcBalanceUsdc),
    4,
  );

  if (effectiveUsdc <= 0) {
    return {
      action: "HOLD",
      direction: "NONE",
      usdcAmount: 0,
      celoAmount: 0,
      clamped: false,
      reasonCode: "INSUFFICIENT_USDC_BALANCE",
      reason: "Base DCA skipped: insufficient USDC balance.",
      nextState: workingState,
    };
  }

  const clamped = effectiveUsdc < config.orderSizeUsdc;
  const { nextState, celoBought } = applyBuyToState(
    workingState,
    effectiveUsdc,
    spot,
    false,
    market.nowSec,
  );

  return {
    action: "EXECUTE_BASE_DCA",
    direction: "USDC_TO_CELO",
    usdcAmount: effectiveUsdc,
    celoAmount: celoBought,
    clamped,
    reasonCode: clamped ? "BASE_DCA_CLAMPED_BY_CAP" : "BASE_DCA_EXECUTED",
    reason: `Executed Base DCA: swapped $${effectiveUsdc.toFixed(2)} USDC -> ${celoBought.toFixed(4)} CELO at $${spot.toFixed(4)} (avg entry $${nextState.avgEntryPrice?.toFixed(4)}).`,
    nextState,
  };
}

export interface SimulationStepLog {
  tickIndex: number;
  label: string;
  spotPrice: number;
  result: TrailingTickResult;
}

/**
 * Multi-tick simulator helper shared by both Vitest and the interactive web Sandbox.
 */
export function runTrailingScenario(opts: {
  config: Partial<TrailingRailConfig>;
  initialState: TrailingRailState;
  initialUsdcBalance: number;
  initialWalletCeloBalance: number;
  steps: readonly {
    label: string;
    spotPrice: number;
    offsetSec: number;
    cadenceElapsed?: boolean | undefined;
  }[];
  startSec?: number | undefined;
}): {
  logs: SimulationStepLog[];
  finalState: TrailingRailState;
  finalUsdcBalance: number;
  finalWalletCeloBalance: number;
} {
  const startSec = opts.startSec ?? 1_764_720_000;
  let state = { ...opts.initialState };
  let usdcBalance = opts.initialUsdcBalance;
  let walletCeloBalance = opts.initialWalletCeloBalance;
  let spentUsdcToday = 0;
  let soldCeloToday = 0;
  let currentDayBucket = Math.floor(startSec / 86_400);
  const logs: SimulationStepLog[] = [];

  for (const [idx, step] of opts.steps.entries()) {
    const nowSec = startSec + step.offsetSec;
    const dayBucket = Math.floor(nowSec / 86_400);
    if (dayBucket !== currentDayBucket) {
      spentUsdcToday = 0;
      soldCeloToday = 0;
      currentDayBucket = dayBucket;
    }

    const result = evaluateTrailingTick(opts.config, state, {
      spotPriceUsdcPerCelo: step.spotPrice,
      nowSec,
      usdcBalanceUsdc: usdcBalance,
      walletCeloBalance,
      spentUsdcToday,
      soldCeloToday,
      cadenceElapsed: step.cadenceElapsed ?? false,
    });

    state = result.nextState;
    if (
      result.action === "EXECUTE_BASE_DCA" ||
      result.action === "EXECUTE_DIP_BUY"
    ) {
      usdcBalance = round(Math.max(0, usdcBalance - result.usdcAmount), 4);
      walletCeloBalance = round(walletCeloBalance + result.celoAmount, 6);
      spentUsdcToday = round(spentUsdcToday + result.usdcAmount, 4);
    } else if (result.action === "EXECUTE_TAKE_PROFIT") {
      usdcBalance = round(usdcBalance + result.usdcAmount, 4);
      walletCeloBalance = round(
        Math.max(0, walletCeloBalance - result.celoAmount),
        6,
      );
      soldCeloToday = round(soldCeloToday + result.celoAmount, 6);
    }

    logs.push({
      tickIndex: idx + 1,
      label: step.label,
      spotPrice: step.spotPrice,
      result,
    });
  }

  return {
    logs,
    finalState: state,
    finalUsdcBalance: usdcBalance,
    finalWalletCeloBalance: walletCeloBalance,
  };
}
