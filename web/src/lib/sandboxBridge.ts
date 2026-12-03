import type { Address, Hex } from "viem";
import { AuditLogger, type AuditEvent } from "@caprail/engine/auditLog.js";
import {
  createInitialTrailingState,
  evaluateTrailingTick,
  runTrailingScenario,
  type SimulationStepLog,
  type TrailingRailState,
  type TrailingTickResult,
} from "@caprail/engine/trailingEngine.js";
import { type SessionPolicy } from "@caprail/policy/index.js";
import {
  buildPolicyDiffSummary,
  DEFAULT_TRAILING_RAIL_CONFIG,
  getStrategyPreset,
  STRATEGY_PRESETS,
  type PolicyDiffSummary,
  type StrategyPreset,
  type StrategyPresetId,
  type TrailingRailConfig,
} from "@caprail/policy/trailingPolicy.js";
import {
  CAPRAIL_DEFAULT_ATTRIBUTION_CODE,
  decodeAttributionTag,
} from "@caprail/wallet/attribution.js";
import {
  CELO_MAINNET_ROUTERS,
  CELO_MAINNET_TOKENS,
  computeMinAmountOut,
  DEFAULT_MAX_SLIPPAGE_BPS,
  encodeAttributedUniswapV3Swap,
  type AttributedCalldataResult,
} from "@caprail/wallet/calldata.js";
import { LocalSessionSimulator } from "@caprail/wallet/localSimulator.js";
import type { WalletExecutionResult } from "@caprail/wallet/types.js";
import { CAPRAIL_AGENT_WALLET } from "../data/mainnetProof.js";

export const SANDBOX_WALLET_ADDRESS = CAPRAIL_AGENT_WALLET as Address;

export const USDC_DECIMALS = 6;
export const USDC_UNIT = 1_000_000n;

export function usdcNumberToBaseUnits(usdc: number): bigint {
  return BigInt(Math.round(usdc * 1_000_000));
}

export function baseUnitsToUsdcNumber(units: bigint): number {
  return Number(units) / 1_000_000;
}

export function formatUsdcDisplay(units: bigint): string {
  return `$${baseUnitsToUsdcNumber(units).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function shortenAddress(addr: string): string {
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export interface CalldataCallEntry {
  id: string;
  label: string;
  sublabel: string;
  targetContract: Address;
  functionLabel: string;
  selector: Hex;
  rawData: Hex;
  fullData: Hex;
  suffixHex: Hex;
  attributionCode: string;
  decodedVerified: boolean;
}

export interface CalldataPreview {
  targetContract: Address;
  functionLabel: string;
  selector: Hex;
  rawData: Hex;
  fullData: Hex;
  suffixHex: Hex;
  attributionCode: string;
  decodedVerified: boolean;
  calls: CalldataCallEntry[];
}

export function buildCalldataPreview(opts: {
  amountUsdc: number;
  walletAddress: Address;
  tokenOverride?: Address;
}): CalldataPreview {
  const safeAmount = Math.max(0.01, opts.amountUsdc);
  const amountUnits = usdcNumberToBaseUnits(safeAmount);

  // Indicative sandbox CELO quote (~$0.72/CELO) with 1.00% (100 bps) slippage guard
  const indicativeCeloQuoteWei = (amountUnits * 10n ** 18n) / 720_000n;
  const amountOutMinimum = computeMinAmountOut(
    indicativeCeloQuoteWei,
    DEFAULT_MAX_SLIPPAGE_BPS,
  );
  const built: AttributedCalldataResult = encodeAttributedUniswapV3Swap({
    tokenIn: opts.tokenOverride ?? CELO_MAINNET_TOKENS.USDC,
    tokenOut: CELO_MAINNET_TOKENS.CELO,
    fee: 3000,
    recipient: opts.walletAddress,
    amountIn: amountUnits,
    amountOutMinimum,
    router: CELO_MAINNET_ROUTERS.UNISWAP_V3_SWAP_ROUTER_02,
    attributionCode: CAPRAIL_DEFAULT_ATTRIBUTION_CODE,
  });
  const suffixHex = `0x${built.data.slice(built.rawData.length)}` as Hex;
  const decoded = decodeAttributionTag(built.data);
  const decodedVerified =
    decoded !== null && decoded.codes.includes(built.attributionCode);
  const functionLabel = `SwapRouter02.exactInputSingle(${built.selector})`;

  const singleEntry: CalldataCallEntry = {
    id: "dca-swap-0",
    label: `Auto-DCA Swap | ${formatUsdcDisplay(amountUnits)} USDC -> CELO`,
    sublabel: `Router ${shortenAddress(built.to)}`,
    targetContract: built.to,
    functionLabel,
    selector: built.selector,
    rawData: built.rawData,
    fullData: built.data,
    suffixHex,
    attributionCode: built.attributionCode,
    decodedVerified,
  };

  return {
    targetContract: built.to,
    functionLabel,
    selector: built.selector,
    rawData: built.rawData,
    fullData: built.data,
    suffixHex,
    attributionCode: built.attributionCode,
    decodedVerified,
    calls: [singleEntry],
  };
}

export function createSandboxPolicy(opts: {
  perTxCapUsdc: number;
  totalCapUsdc: number;
  revoked?: boolean;
}): SessionPolicy {
  const perTx = usdcNumberToBaseUnits(Math.max(1, opts.perTxCapUsdc));
  const total = usdcNumberToBaseUnits(
    Math.max(opts.perTxCapUsdc, opts.totalCapUsdc),
  );
  const nowSec = Math.floor(Date.now() / 1000);

  return {
    sessionId: "caprail-sandbox-01",
    spendCapPerTx: perTx,
    totalSpendCap: total,
    allowedTargets: [CELO_MAINNET_ROUTERS.UNISWAP_V3_SWAP_ROUTER_02],
    expiresAt: nowSec + 3_600,
    revoked: opts.revoked ?? false,
    token: CELO_MAINNET_TOKENS.USDC,
  };
}

export interface SandboxSessionRuntime {
  simulator: LocalSessionSimulator;
  logger: AuditLogger;
}

export function createSandboxRuntime(policy: SessionPolicy): SandboxSessionRuntime {
  return {
    simulator: new LocalSessionSimulator({
      walletAddress: SANDBOX_WALLET_ADDRESS,
      policy,
      attributionCode: CAPRAIL_DEFAULT_ATTRIBUTION_CODE,
    }),
    logger: new AuditLogger({ emitToStdout: false }),
  };
}

export type TrailingSandboxScenarioId =
  | "crash-bounce"
  | "pump-pullback"
  | "redteam-gas-floor"
  | "redteam-daily-cap";

export interface TrailingSandboxScenarioRun {
  id: TrailingSandboxScenarioId;
  title: string;
  subtitle: string;
  kind: "STRATEGY" | "RED_TEAM";
  policyDiff: PolicyDiffSummary;
  logs: SimulationStepLog[];
  finalState: TrailingRailState;
  finalUsdcBalance: number;
  finalWalletCeloBalance: number;
}

export function runTrailingSandboxScenario(
  scenarioId: TrailingSandboxScenarioId,
): TrailingSandboxScenarioRun {
  if (scenarioId === "crash-bounce") {
    const config: TrailingRailConfig = {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      orderSizeUsdc: 10,
      dailySpendCapUsdc: 25,
      dipEnabled: true,
      dipTriggerPct: 5,
      dipBounceCallbackPct: 2,
      dipMultiplier: 2,
      dipCooldownSeconds: 86_400,
      takeProfitEnabled: false,
    };
    const sim = runTrailingScenario({
      config,
      initialState: createInitialTrailingState({
        trackedCelo: 100,
        avgEntryPrice: 1.0,
      }),
      initialUsdcBalance: 100,
      initialWalletCeloBalance: 100,
      steps: [
        { label: "Dip -5% arms engine", spotPrice: 0.95, offsetSec: 0 },
        { label: "Crash -10% holds ammo", spotPrice: 0.9, offsetSec: 600 },
        { label: "Crash -15% holds ammo", spotPrice: 0.85, offsetSec: 1200 },
        { label: "Bounce +2.35% fires 2x", spotPrice: 0.87, offsetSec: 1800 },
        { label: "2nd dip arms inside 24h", spotPrice: 0.9, offsetSec: 3600 },
        { label: "2nd bounce hit cooldown", spotPrice: 0.92, offsetSec: 4200 },
      ],
    });
    return {
      id: scenarioId,
      title: "Crash & Bounce (Trailing Dip 2x)",
      subtitle:
        "Waits out a -15% crash without catching a falling knife, buys 2x on +2% bounce, then enforces 24h Dip Cooldown.",
      kind: "STRATEGY",
      policyDiff: buildPolicyDiffSummary(config),
      ...sim,
    };
  }

  if (scenarioId === "pump-pullback") {
    const config: TrailingRailConfig = {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      dipEnabled: false,
      takeProfitEnabled: true,
      tpTriggerPct: 10,
      tpPullbackCallbackPct: 3,
      tpSellFraction: 0.5,
      tpMinTradeUsdc: 2.0,
      gasFloorCelo: 1.0,
      dailyCeloSellCap: 200,
    };
    const sim = runTrailingScenario({
      config,
      initialState: createInitialTrailingState({
        trackedCelo: 100,
        avgEntryPrice: 1.0,
      }),
      initialUsdcBalance: 0,
      initialWalletCeloBalance: 100,
      steps: [
        { label: "Pump +10% arms TP", spotPrice: 1.1, offsetSec: 0 },
        { label: "Rally +25% raises peak", spotPrice: 1.25, offsetSec: 600 },
        { label: "Pullback -3.2% sells 50%", spotPrice: 1.21, offsetSec: 1200 },
        { label: "Flat $1.21 anti-loop check", spotPrice: 1.21, offsetSec: 1800 },
        { label: "New rally +10.7% arms 2nd TP", spotPrice: 1.34, offsetSec: 2400 },
        { label: "Pullback -3.7% sells 50%", spotPrice: 1.29, offsetSec: 3000 },
      ],
    });
    return {
      id: scenarioId,
      title: "Pump & Pullback (Trailing TP 50%)",
      subtitle:
        "Trails a +25% rally, scales out 50% on -3% pullback, locks lastTpPrice to block infinite sell loops, and scales out again on the next leg.",
      kind: "STRATEGY",
      policyDiff: buildPolicyDiffSummary(config),
      ...sim,
    };
  }

  if (scenarioId === "redteam-gas-floor") {
    const config: TrailingRailConfig = {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      dipEnabled: false,
      takeProfitEnabled: true,
      tpTriggerPct: 10,
      tpPullbackCallbackPct: 3,
      tpSellFraction: 0.5,
      tpMinTradeUsdc: 2.0,
      gasFloorCelo: 1.0,
      dailyCeloSellCap: 50,
    };
    const sim = runTrailingScenario({
      config,
      initialState: createInitialTrailingState({
        trackedCelo: 2,
        avgEntryPrice: 1.0,
        tpArmed: true,
        highestTpPrice: 1.25,
      }),
      initialUsdcBalance: 10,
      initialWalletCeloBalance: 1.0,
      steps: [
        {
          label: "Greedy TP attempt at 1.00 CELO balance",
          spotPrice: 1.2,
          offsetSec: 0,
        },
      ],
    });
    return {
      id: scenarioId,
      title: "Red-Team: Drain Last 1 CELO Past Gas Floor",
      subtitle:
        "Simulates an agent attempting to take-profit when wallet gas is already at 1.00 CELO. Gas Floor Guard strictly blocks the swap.",
      kind: "RED_TEAM",
      policyDiff: buildPolicyDiffSummary(config),
      ...sim,
    };
  }

  // redteam-daily-cap
  const config: TrailingRailConfig = {
    ...DEFAULT_TRAILING_RAIL_CONFIG,
    orderSizeUsdc: 10,
    dailySpendCapUsdc: 25,
    dipEnabled: true,
    dipTriggerPct: 5,
    dipBounceCallbackPct: 2,
    dipMultiplier: 2,
    dipCooldownSeconds: 0,
    takeProfitEnabled: false,
  };
  const sim = runTrailingScenario({
    config,
    initialState: createInitialTrailingState({
      trackedCelo: 100,
      avgEntryPrice: 1.0,
    }),
    initialUsdcBalance: 100,
    initialWalletCeloBalance: 100,
    steps: [
      { label: "Base DCA #1 ($10 of $25 cap)", spotPrice: 1.0, offsetSec: 0, cadenceElapsed: true },
      { label: "Base DCA #2 ($20 of $25 cap)", spotPrice: 1.0, offsetSec: 600, cadenceElapsed: true },
      { label: "Dip -10% arms 2x buy", spotPrice: 0.9, offsetSec: 1200 },
      { label: "Bounce tries $20 -> clamped to $5", spotPrice: 0.92, offsetSec: 1800 },
      { label: "Deeper dip -15% arms again", spotPrice: 0.85, offsetSec: 2400 },
      { label: "Bounce tries $20 -> BLOCKED ($0 left)", spotPrice: 0.87, offsetSec: 3000 },
    ],
  });
  return {
    id: scenarioId,
    title: "Red-Team: Dip Overload vs Altana Daily Cap",
    subtitle:
      "Even when an aggressive agent tries firing repeated 2x Dip Buys, Altana's hard $25/day USDC cap clamps the first order to $5 and blocks the next.",
    kind: "RED_TEAM",
    policyDiff: buildPolicyDiffSummary(config),
    ...sim,
  };
}

export {
  buildPolicyDiffSummary,
  createInitialTrailingState,
  DEFAULT_TRAILING_RAIL_CONFIG,
  evaluateTrailingTick,
  getStrategyPreset,
  runTrailingScenario,
  STRATEGY_PRESETS,
  type AuditEvent,
  type PolicyDiffSummary,
  type SessionPolicy,
  type SimulationStepLog,
  type StrategyPreset,
  type StrategyPresetId,
  type TrailingRailConfig,
  type TrailingRailState,
  type TrailingTickResult,
  type WalletExecutionResult,
};