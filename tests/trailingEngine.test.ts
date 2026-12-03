import { describe, expect, it } from "vitest";
import {
  createInitialTrailingState,
  evaluateTrailingTick,
  runTrailingScenario,
} from "../src/engine/trailingEngine.js";
import {
  buildPolicyDiffSummary,
  getStrategyPreset,
  STRATEGY_PRESETS,
} from "../src/policy/trailingPolicy.js";
import {
  buildAutoDcaSessionPermissions,
  CELO_MAINNET_ROUTERS,
  CELO_MAINNET_TOKENS,
  EXACT_INPUT_SINGLE_SELECTOR,
} from "../src/wallet/index.js";

describe("CapRail v2 Trailing Engine & Policy Switch", () => {
  it("avoids catching a falling knife, buys 2x on bounce, and enforces Dip Cooldown", () => {
    const sim = runTrailingScenario({
      config: {
        orderSizeUsdc: 10,
        dailySpendCapUsdc: 25,
        dipEnabled: true,
        dipTriggerPct: 5,
        dipBounceCallbackPct: 2,
        dipMultiplier: 2,
        dipCooldownSeconds: 86_400,
        takeProfitEnabled: false,
      },
      initialState: createInitialTrailingState({
        trackedCelo: 100,
        avgEntryPrice: 1.0,
      }),
      initialUsdcBalance: 100,
      initialWalletCeloBalance: 100,
      steps: [
        { label: "Dip -5% arms", spotPrice: 0.95, offsetSec: 0 },
        { label: "Crash -10% holds ammo", spotPrice: 0.9, offsetSec: 600 },
        { label: "Crash -15% holds ammo", spotPrice: 0.85, offsetSec: 1200 },
        { label: "Bounce +2.35% fires 2x", spotPrice: 0.87, offsetSec: 1800 },
        { label: "Second dip arms inside 24h", spotPrice: 0.9, offsetSec: 3600 },
        { label: "Second bounce deferred by cooldown", spotPrice: 0.92, offsetSec: 4200 },
      ],
    });

    expect(sim.logs[0]?.result.action).toBe("ARMED_DIP_HOLD");
    expect(sim.logs[1]?.result.action).toBe("ARMED_DIP_HOLD");
    expect(sim.logs[2]?.result.action).toBe("ARMED_DIP_HOLD");
    expect(sim.logs[3]?.result.action).toBe("EXECUTE_DIP_BUY");
    expect(sim.logs[3]?.result.usdcAmount).toBe(20);
    expect(sim.logs[3]?.result.clamped).toBe(false);
    expect(sim.logs[4]?.result.action).toBe("ARMED_DIP_HOLD");
    expect(sim.logs[5]?.result.action).toBe("DEFER_DIP_COOLDOWN");
    expect(sim.finalUsdcBalance).toBe(80);
    expect(sim.finalState.totalDipExecutions).toBe(1);
    expect(sim.finalState.avgEntryPrice!).toBeLessThan(1.0);
  });

  it("clamps Dip Buy to Altana daily hard cap and blocks once exhausted", () => {
    const armedState = createInitialTrailingState({
      trackedCelo: 100,
      avgEntryPrice: 1.0,
      dipArmed: true,
      lowestDipPrice: 0.85,
    });

    // Desired 2x = $20, but only $5 daily cap remaining -> clamped to $5
    const clampedRes = evaluateTrailingTick(
      {
        orderSizeUsdc: 10,
        dailySpendCapUsdc: 25,
        dipEnabled: true,
        dipMultiplier: 2,
        dipBounceCallbackPct: 2,
      },
      armedState,
      {
        spotPriceUsdcPerCelo: 0.87,
        nowSec: 10_000,
        usdcBalanceUsdc: 100,
        walletCeloBalance: 100,
        spentUsdcToday: 20,
        soldCeloToday: 0,
      },
    );

    expect(clampedRes.action).toBe("EXECUTE_DIP_BUY");
    expect(clampedRes.usdcAmount).toBe(5);
    expect(clampedRes.clamped).toBe(true);
    expect(clampedRes.reasonCode).toBe("TRAILING_DIP_BUY_CLAMPED_BY_CAP");

    // Exhausted daily cap -> strictly blocked
    const blockedRes = evaluateTrailingTick(
      {
        orderSizeUsdc: 10,
        dailySpendCapUsdc: 25,
        dipEnabled: true,
        dipMultiplier: 2,
        dipBounceCallbackPct: 2,
      },
      armedState,
      {
        spotPriceUsdcPerCelo: 0.87,
        nowSec: 10_000,
        usdcBalanceUsdc: 100,
        walletCeloBalance: 100,
        spentUsdcToday: 25,
        soldCeloToday: 0,
      },
    );

    expect(blockedRes.action).toBe("BLOCKED_DAILY_CAP");
  });

  it("executes Trailing Take-Profit 50% on pullback and prevents infinite sell loops via lastTpPrice", () => {
    const sim = runTrailingScenario({
      config: {
        dipEnabled: false,
        takeProfitEnabled: true,
        tpTriggerPct: 10,
        tpPullbackCallbackPct: 3,
        tpSellFraction: 0.5,
        tpMinTradeUsdc: 2.0,
        gasFloorCelo: 1.0,
        dailyCeloSellCap: 200,
      },
      initialState: createInitialTrailingState({
        trackedCelo: 100,
        avgEntryPrice: 1.0,
      }),
      initialUsdcBalance: 0,
      initialWalletCeloBalance: 100,
      steps: [
        { label: "Pump +10% arms TP", spotPrice: 1.1, offsetSec: 0 },
        { label: "Rally +25% raises peak", spotPrice: 1.25, offsetSec: 600 },
        { label: "Pullback -3.2% executes 50% TP", spotPrice: 1.21, offsetSec: 1200 },
        { label: "Flat at $1.21 must NOT loop-sell", spotPrice: 1.21, offsetSec: 1800 },
        { label: "New rally +10.7% above $1.21 arms 2nd TP", spotPrice: 1.34, offsetSec: 2400 },
        { label: "Pullback -3.7% executes 2nd 50% TP", spotPrice: 1.29, offsetSec: 3000 },
      ],
    });

    expect(sim.logs[0]?.result.action).toBe("ARMED_TP_HOLD");
    expect(sim.logs[1]?.result.action).toBe("ARMED_TP_HOLD");
    expect(sim.logs[2]?.result.action).toBe("EXECUTE_TAKE_PROFIT");
    expect(sim.logs[2]?.result.celoAmount).toBe(50);
    expect(sim.logs[3]?.result.action).toBe("HOLD");
    expect(sim.logs[4]?.result.action).toBe("ARMED_TP_HOLD");
    expect(sim.logs[5]?.result.action).toBe("EXECUTE_TAKE_PROFIT");
    expect(sim.logs[5]?.result.celoAmount).toBe(25);
    expect(sim.finalState.trackedCelo).toBe(25);
    expect(sim.finalState.lastTpPrice).toBe(1.29);
    expect(sim.finalState.totalTpExecutions).toBe(2);
  });

  it("enforces mandatory 1 CELO Gas Floor Guard and anti-dust filter during Take-Profit", () => {
    const armedTpState = createInitialTrailingState({
      trackedCelo: 2,
      avgEntryPrice: 1.0,
      tpArmed: true,
      highestTpPrice: 1.25,
    });

    // Wallet only has 1.0 CELO -> cannot sell anything below 1.0 CELO gas floor
    const blockedFloor = evaluateTrailingTick(
      {
        takeProfitEnabled: true,
        tpPullbackCallbackPct: 3,
        tpSellFraction: 0.5,
        tpMinTradeUsdc: 2.0,
        gasFloorCelo: 1.0,
        dailyCeloSellCap: 50,
      },
      armedTpState,
      {
        spotPriceUsdcPerCelo: 1.2,
        nowSec: 5_000,
        usdcBalanceUsdc: 10,
        walletCeloBalance: 1.0,
        spentUsdcToday: 0,
        soldCeloToday: 0,
      },
    );

    expect(blockedFloor.action).toBe("BLOCKED_GAS_FLOOR");
    expect(blockedFloor.reasonCode).toBe("GAS_FLOOR_GUARD_TRIGGERED");

    // Wallet has plenty of CELO (50), but 50% of trackedCelo (1.0 CELO = $1.20) is below $2 dust min
    const dustSkip = evaluateTrailingTick(
      {
        takeProfitEnabled: true,
        tpPullbackCallbackPct: 3,
        tpSellFraction: 0.5,
        tpMinTradeUsdc: 2.0,
        gasFloorCelo: 1.0,
        dailyCeloSellCap: 50,
      },
      armedTpState,
      {
        spotPriceUsdcPerCelo: 1.2,
        nowSec: 5_000,
        usdcBalanceUsdc: 10,
        walletCeloBalance: 50,
        spentUsdcToday: 0,
        soldCeloToday: 0,
      },
    );

    expect(dustSkip.action).toBe("SKIP_TP_DUST");
  });

  it("keeps Altana SessionPermissions strictly 1-way by default and expands bounded 2-way on opt-in TP", () => {
    const oneWay = buildAutoDcaSessionPermissions(4_000_000n);
    expect(oneWay.calls).toEqual([
      {
        to: CELO_MAINNET_ROUTERS.UNISWAP_V3_SWAP_ROUTER_02,
        signature: EXACT_INPUT_SINGLE_SELECTOR,
      },
    ]);
    expect(oneWay.spend).toHaveLength(2);
    expect(
      oneWay.spend?.some(
        (s) => s.token?.toLowerCase() === CELO_MAINNET_TOKENS.CELO.toLowerCase(),
      ),
    ).toBe(false);

    const twoWay = buildAutoDcaSessionPermissions(4_000_000n, {
      takeProfitEnabled: true,
      dailyCeloSellCapWei: 50_000_000_000_000_000_000n,
    });
    expect(twoWay.calls).toEqual(oneWay.calls);
    expect(twoWay.spend).toHaveLength(3);
    expect(
      twoWay.spend?.some(
        (s) =>
          s.token?.toLowerCase() === CELO_MAINNET_TOKENS.CELO.toLowerCase() &&
          s.limit === 50_000_000_000_000_000_000n,
      ),
    ).toBe(true);

    expect(STRATEGY_PRESETS).toHaveLength(3);
    const fullCycle = getStrategyPreset("full-cycle-trailing");
    const diff = buildPolicyDiffSummary(fullCycle.config);
    expect(diff.mode).toBe("BOUNDED_2_WAY");
    expect(diff.spendCaps.some((c) => c.asset === "CELO")).toBe(true);
  });
});
