export type StrategyPresetId =
  | "steady-dca"
  | "trailing-dip-hunter"
  | "full-cycle-trailing";

export interface TrailingRailConfig {
  /** Base DCA order size in USDC per cadence tick */
  orderSizeUsdc: number;
  /** Hard daily USDC spend cap enforced on-chain by Altana Session Key */
  dailySpendCapUsdc: number;
  /** Trailing Dip Buy toggle (1-way USDC -> CELO, no extra permissions needed) */
  dipEnabled: boolean;
  /** Arm Dip Buy when spot <= avgEntry * (1 - dipTriggerPct / 100) */
  dipTriggerPct: number;
  /** Execute Dip Buy when spot rebounds >= lowestDipPrice * (1 + dipBounceCallbackPct / 100) */
  dipBounceCallbackPct: number;
  /** Multiplier applied to orderSizeUsdc on confirmed dip bounce (e.g. 2 = 2x) */
  dipMultiplier: number;
  /** Minimum cooldown between Dip Buy executions to prevent rapid capital depletion */
  dipCooldownSeconds: number;
  /** Opt-in Trailing Take-Profit toggle (expands policy to bounded 2-way CELO -> USDC) */
  takeProfitEnabled: boolean;
  /** Arm Take-Profit when spot >= tpAnchor * (1 + tpTriggerPct / 100) */
  tpTriggerPct: number;
  /** Execute Take-Profit when spot pulls back <= highestTpPrice * (1 - tpPullbackCallbackPct / 100) */
  tpPullbackCallbackPct: number;
  /** Fraction of tracked DCA CELO position sold per TP trigger (default 0.5 = 50%) */
  tpSellFraction: number;
  /** Minimum TP trade size in USDC to avoid dust swaps */
  tpMinTradeUsdc: number;
  /** Mandatory native CELO reserve kept in wallet so agent never bricks gas */
  gasFloorCelo: number;
  /** Bounded daily CELO sell cap enforced on-chain when Take-Profit is opted in */
  dailyCeloSellCap: number;
}

export interface StrategyPreset {
  id: StrategyPresetId;
  label: string;
  tagline: string;
  permissionMode: "STRICT_1_WAY" | "BOUNDED_2_WAY";
  config: TrailingRailConfig;
}

export const DEFAULT_TRAILING_RAIL_CONFIG: TrailingRailConfig = {
  orderSizeUsdc: 0.5,
  dailySpendCapUsdc: 4.0,
  dipEnabled: false,
  dipTriggerPct: 5,
  dipBounceCallbackPct: 2,
  dipMultiplier: 2,
  dipCooldownSeconds: 86_400,
  takeProfitEnabled: false,
  tpTriggerPct: 10,
  tpPullbackCallbackPct: 3,
  tpSellFraction: 0.5,
  tpMinTradeUsdc: 2.0,
  gasFloorCelo: 1.0,
  dailyCeloSellCap: 50,
};

export const STRATEGY_PRESETS: readonly StrategyPreset[] = [
  {
    id: "steady-dca",
    label: "Steady DCA",
    tagline: "Strict 1-way USDC -> CELO accumulation with daily spend cap.",
    permissionMode: "STRICT_1_WAY",
    config: {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      orderSizeUsdc: 0.5,
      dailySpendCapUsdc: 4.0,
      dipEnabled: false,
      takeProfitEnabled: false,
    },
  },
  {
    id: "trailing-dip-hunter",
    label: "Trailing Dip Hunter",
    tagline: "Waits for -5% dip & +2% bounce to buy 2x without catching falling knives.",
    permissionMode: "STRICT_1_WAY",
    config: {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      orderSizeUsdc: 1.0,
      dailySpendCapUsdc: 4.0,
      dipEnabled: true,
      dipTriggerPct: 5,
      dipBounceCallbackPct: 2,
      dipMultiplier: 2,
      dipCooldownSeconds: 86_400,
      takeProfitEnabled: false,
    },
  },
  {
    id: "full-cycle-trailing",
    label: "Full Cycle DCA + Trailing TP",
    tagline: "Trailing Dip Buy + opt-in 50% Trailing Take-Profit with mandatory 1 CELO Gas Floor.",
    permissionMode: "BOUNDED_2_WAY",
    config: {
      ...DEFAULT_TRAILING_RAIL_CONFIG,
      orderSizeUsdc: 1.0,
      dailySpendCapUsdc: 4.0,
      dipEnabled: true,
      dipTriggerPct: 5,
      dipBounceCallbackPct: 2,
      dipMultiplier: 2,
      dipCooldownSeconds: 86_400,
      takeProfitEnabled: true,
      tpTriggerPct: 10,
      tpPullbackCallbackPct: 3,
      tpSellFraction: 0.5,
      tpMinTradeUsdc: 2.0,
      gasFloorCelo: 1.0,
      dailyCeloSellCap: 50,
    },
  },
] as const;

export function getStrategyPreset(id: StrategyPresetId): StrategyPreset {
  const found = STRATEGY_PRESETS.find((preset) => preset.id === id);
  if (!found) {
    throw new Error(`Unknown strategy preset: ${id}`);
  }
  return found;
}

export interface PolicyDiffSummary {
  mode: "STRICT_1_WAY" | "BOUNDED_2_WAY";
  badge: string;
  targetContract: string;
  allowedSelector: string;
  excludedSelectors: readonly string[];
  spendCaps: readonly {
    asset: "USDC" | "CELO" | "NATIVE_GAS";
    limitLabel: string;
    period: "day";
  }[];
  safetyInvariants: readonly string[];
}

/**
 * Generates a human- and judge-readable EIP-7702 Session Key permission diff
 * showing exact least-privilege scope changes when Opt-in Take-Profit is toggled.
 */
export function buildPolicyDiffSummary(
  config: TrailingRailConfig,
): PolicyDiffSummary {
  const spendCaps: PolicyDiffSummary["spendCaps"][number][] = [
    {
      asset: "USDC",
      limitLabel: `${config.dailySpendCapUsdc.toFixed(2)} USDC`,
      period: "day",
    },
    {
      asset: "NATIVE_GAS",
      limitLabel: "1.00 CELO (relay fee cap)",
      period: "day",
    },
  ];

  const safetyInvariants: string[] = [
    "Only Uniswap V3 SwapRouter02 exactInputSingle (0x04e45aaf) is permitted.",
    "USDC.approve (0x095ea7b3) and ERC-20 transfer (0xa9059cbb) remain permanently blocked.",
    `Hard daily USDC spend cap (${config.dailySpendCapUsdc.toFixed(2)} USDC/day) clamps all DCA & Dip Buy orders.`,
  ];

  if (config.dipEnabled) {
    safetyInvariants.push(
      `Trailing Dip Buy (${config.dipMultiplier}x) arms at -${config.dipTriggerPct}% below avg entry, requires +${config.dipBounceCallbackPct}% bounce, and enforces ${Math.round(config.dipCooldownSeconds / 3600)}h cooldown.`,
    );
  }

  if (config.takeProfitEnabled) {
    spendCaps.push({
      asset: "CELO",
      limitLabel: `${config.dailyCeloSellCap.toFixed(2)} CELO (bounded TP sell cap)`,
      period: "day",
    });
    safetyInvariants.push(
      `Opt-in Trailing Take-Profit sells ${Math.round(config.tpSellFraction * 100)}% of tracked DCA position only (never untouched wallet CELO).`,
    );
    safetyInvariants.push(
      `Gas Floor Guard enforces >= ${config.gasFloorCelo.toFixed(2)} CELO reserve so the agent can never brick wallet gas.`,
    );
  }

  return {
    mode: config.takeProfitEnabled ? "BOUNDED_2_WAY" : "STRICT_1_WAY",
    badge: config.takeProfitEnabled
      ? "Expanded Policy: Bounded 2-Way (USDC <-> CELO) + Gas Floor"
      : "Strict Least-Privilege: 1-Way Only (USDC -> CELO)",
    targetContract: "0x5615CDAb10dc425a742d643d949a7F474C01abc4",
    allowedSelector: "0x04e45aaf (exactInputSingle)",
    excludedSelectors: [
      "0x095ea7b3 (ERC20.approve)",
      "0xa9059cbb (ERC20.transfer)",
      "0xac9650d8 (multicall)",
      "0xdf2ab5bb (sweepToken)",
    ],
    spendCaps,
    safetyInvariants,
  };
}
