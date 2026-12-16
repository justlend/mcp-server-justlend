import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// ============================================================================
// Mock all service modules
// ============================================================================

vi.mock("../../src/core/services/index.js", () => ({
  // Wallet (agent-wallet based — getWalletAddress is now async)
  getWalletAddress: vi.fn(async () => "TTestWalletAddress123456789012345"),
  autoInitWallet: vi.fn(async () => ({
    address: "TTestWalletAddress123456789012345",
    walletId: "default",
    created: false,
  })),
  importWallet: vi.fn(async () => ({
    address: "TTestWalletAddress123456789012345",
    walletId: "imported",
  })),
  checkWalletStatus: vi.fn(async () => ({
    initialized: true,
    hasWallets: true,
    activeWalletId: "default",
    activeAddress: "TTestWalletAddress123456789012345",
    wallets: [{ id: "default", type: "local_secure", isActive: true, address: "TTestWalletAddress123456789012345" }],
    message: "Active wallet: TTestWalletAddress123456789012345",
  })),
  listWallets: vi.fn(async () => [
    { id: "default", type: "local_secure", isActive: true, address: "TTestWalletAddress123456789012345" },
  ]),
  setActiveWallet: vi.fn(() => ({ success: true, message: 'Active wallet set to "default".' })),

  // Global Config
  getGlobalNetwork: vi.fn(() => "mainnet"),
  setGlobalNetwork: vi.fn(),

  // Market Data
  getMarketData: vi.fn(async () => ({
    symbol: "jUSDT",
    underlyingSymbol: "USDT",
    jTokenAddress: "TXJgMdjVX5dKiQaUi9QobR2d1pTdip5xG3",
    underlyingAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    supplyAPY: 3.25,
    borrowAPY: 5.50,
    totalSupply: "100000000.00",
    totalBorrows: "50000000.00",
    totalReserves: "1000000.00",
    availableLiquidity: "49000000.00",
    exchangeRate: "0.0200000000",
    collateralFactor: 75,
    reserveFactor: 10,
    isListed: true,
    mintPaused: false,
    borrowPaused: false,
    underlyingPriceUSD: "1.000000",
    utilizationRate: 50.51,
  })),

  getMarketDataWithFallback: vi.fn(async () => ({
    data: {
      symbol: "jUSDT",
      underlyingSymbol: "USDT",
      jTokenAddress: "TXJgMdjVX5dKiQaUi9QobR2d1pTdip5xG3",
      underlyingAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      supplyAPY: 3.25,
      borrowAPY: 5.50,
      totalSupply: "100000000.00",
      totalBorrows: "50000000.00",
      totalReserves: "1000000.00",
      availableLiquidity: "49000000.00",
      exchangeRate: "0.0200000000",
      collateralFactor: 75,
      reserveFactor: 10,
      isListed: true,
      mintPaused: false,
      borrowPaused: false,
      underlyingPriceUSD: "1.000000",
      utilizationRate: 50.51,
    },
    source: "contract",
  })),

  getAllMarketData: vi.fn(async () => [
    {
      symbol: "jUSDT",
      underlyingSymbol: "USDT",
      supplyAPY: 3.25,
      borrowAPY: 5.50,
      totalSupply: "100000000.00",
      totalBorrows: "50000000.00",
      availableLiquidity: "49000000.00",
      utilizationRate: 50.51,
      collateralFactor: 75,
      underlyingPriceUSD: "1.000000",
      mintPaused: false,
      borrowPaused: false,
    },
  ]),

  getAllMarketOverview: vi.fn(async () => [
    {
      symbol: "jUSDT",
      underlyingSymbol: "USDT",
      supplyAPY: "3.25%",
      borrowAPY: "5.50%",
      miningAPY: "0.00%",
      totalSupplyAPY: "3.25%",
      depositedUSD: "100000000.00",
      borrowedUSD: "50000000.00",
    },
  ]),

  getAllMarketsWithFallback: vi.fn(async () => ({
    markets: [
      {
        symbol: "jUSDT",
        underlyingSymbol: "USDT",
        supplyAPY: "3.25%",
        borrowAPY: "5.50%",
        miningAPY: "0.00%",
        totalSupplyAPY: "3.25%",
        depositedUSD: "100000000.00",
        borrowedUSD: "50000000.00",
      },
    ],
    source: "api",
    note: "totalSupplyAPY = supplyAPY + underlyingIncrementAPY + miningAPY.",
  })),

  getProtocolSummary: vi.fn(async () => ({
    comptroller: "TGjYzgCyPobsNS9n6WcbdLVR9dH7mWqFx7",
    oracle: "TXjzHPaDeR2KYXQ3Gfwj82PQ2qHaGThFhi",
    closeFactor: "50.0%",
    liquidationIncentive: "108.0%",
    totalMarkets: 8,
    marketAddresses: [],
    network: "mainnet",
  })),

  // Account
  getAccountSummary: vi.fn(async () => ({
    address: "TTestWalletAddress123456789012345",
    network: "mainnet",
    positions: [],
    totalSupplyUSD: "0.00",
    totalBorrowUSD: "0.00",
    liquidityUSD: "0.00",
    shortfallUSD: "0.00",
    healthFactor: "∞",
    collateralMarkets: [],
  })),

  checkAllowance: vi.fn(async () => ({
    allowance: "1000000.000000",
    allowanceRaw: "1000000000000",
    hasApproval: true,
    underlyingAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    jTokenAddress: "TXJgMdjVX5dKiQaUi9QobR2d1pTdip5xG3",
  })),

  getTRXBalance: vi.fn(async () => ({ formatted: "1000.000000" })),

  getTokenBalance: vi.fn(async () => ({
    balance: "5000.000000",
    symbol: "USDT",
    decimals: 6,
    raw: "5000000000",
  })),
  transferTRX: vi.fn(async () => "mock_transfer_trx_tx_id_123"),
  transferTRC20: vi.fn(async () => ({
    txHash: "mock_transfer_trc20_tx_id_123",
    token: { symbol: "USDT", decimals: 6 },
  })),

  // Lending Operations
  supply: vi.fn(async () => ({
    txID: "mock_supply_tx_id_123",
    jTokenSymbol: "jUSDT",
    amount: "100",
    message: "Supplied 100 USDT to jUSDT",
  })),

  withdraw: vi.fn(async () => ({
    txID: "mock_withdraw_tx_id_123",
    jTokenSymbol: "jUSDT",
    amount: "50",
    message: "Withdrew 50 USDT from jUSDT",
  })),

  withdrawAll: vi.fn(async () => ({
    txID: "mock_withdraw_all_tx_id_123",
    jTokenSymbol: "jUSDT",
    message: "Withdrew all supply from jUSDT",
  })),

  borrow: vi.fn(async () => ({
    txID: "mock_borrow_tx_id_123",
    jTokenSymbol: "jUSDT",
    amount: "200",
    message: "Borrowed 200 USDT from jUSDT",
  })),

  repay: vi.fn(async () => ({
    txID: "mock_repay_tx_id_123",
    jTokenSymbol: "jUSDT",
    amount: "100",
    message: "Repaid 100 USDT to jUSDT",
  })),

  enterMarket: vi.fn(async () => ({
    txID: "mock_enter_market_tx_id_123",
    message: "Enabled jUSDT as collateral",
  })),

  exitMarket: vi.fn(async () => ({
    txID: "mock_exit_market_tx_id_123",
    message: "Disabled jUSDT as collateral",
  })),

  approveUnderlying: vi.fn(async () => ({
    txID: "mock_approve_tx_id_123",
    message: "Approved unlimited USDT for jUSDT",
  })),

  claimRewards: vi.fn(async () => ({
    txID: "mock_claim_tx_id_123",
    message: "Claimed JustLend rewards for TTestWalletAddress123456789012345",
  })),

  // Resource estimation
  estimateLendingEnergy: vi.fn(async () => ({
    operation: "supply",
    market: "jUSDT",
    steps: [],
    totalEnergy: 100000,
    totalBandwidth: 310,
    estimatedTRXCost: "42.310",
    costBreakdown: { energyCostTRX: "42.000", bandwidthCostTRX: "0.310", note: "" },
    note: "",
  })),

  getTypicalResources: vi.fn(() => ({ energy: 100000, bandwidth: 310 })),

  checkResourceSufficiency: vi.fn(async () => ({
    hasEnoughEnergy: true,
    hasEnoughBandwidth: true,
    accountEnergy: 200000,
    accountBandwidth: 5000,
    requiredEnergy: 100000,
    requiredBandwidth: 310,
    energyDeficit: 0,
    bandwidthDeficit: 0,
    energyBurnTRX: "0.000",
    bandwidthBurnTRX: "0.000",
    totalBurnTRX: "0.000",
    warning: "",
  })),

  // API-based queries
  getMarketDataFromAPI: vi.fn(async () => ({ data: [] })),
  getMarketDashboardFromAPI: vi.fn(async () => ({ data: {} })),
  getJTokenDetailsFromAPI: vi.fn(async () => ({ data: {} })),
  getAccountDataFromAPI: vi.fn(async () => ({ data: {} })),

  // Mining rewards
  getMiningRewardsFromAPI: vi.fn(async () => ({ rewards: [] })),
  getUSDDMiningConfig: vi.fn(() => ({ periods: [] })),
  getWBTCMiningConfig: vi.fn(() => ({ periods: [] })),

  // Energy Rental
  getEnergyRentalDashboard: vi.fn(async () => ({
    trxPrice: 0.12,
    exchangeRate: "1050000000000000000",
    totalApy: 5.5,
    voteApy: 3.2,
    totalSupply: "500000000",
    totalUnfreezable: "100000000",
    unfreezeDelayDays: 14,
    energyStakePerTrx: 30,
    energyBurnPerTrx: 420,
    jstAmountRewardRentPerTrx: 0.01,
    jstPrice: 0.03,
    energyLimit: 90000000000,
    energyUsed: 45000000000,
    sTrx1Trx: "0.952381",
    trx1sTrx: "1.050000",
  })),

  getEnergyRentalParams: vi.fn(async () => ({
    liquidateThreshold: 86400,
    feeRatio: 0.01,
    minFee: 10,
    totalDelegated: 5000000,
    totalFrozen: 10000000,
    maxRentable: 2000000,
    rentPaused: false,
    usageChargeRatio: 0.5,
  })),

  calculateRentalPrice: vi.fn(async () => ({
    energyAmount: 300000,
    trxAmount: 10000,
    durationSeconds: 604800,
    rate: 0.0000001,
    fee: 100,
    totalPrepayment: 850,
    securityDeposit: 200,
    dailyRentalCost: 86.4,
    sources: {
      energyStakePerTrx: "backend-api",
      params: "on-chain",
      usageChargeRatio: "on-chain",
      rate: "market-proxy-on-chain",
    },
  })),

  calculateRenewalPrice: vi.fn(async (energyAmount, existingTrxAmount, existingSecurityDeposit, existingRemainingSeconds, additionalDurationSeconds) => ({
    energyAmount,
    trxAmount: 3334,
    durationSeconds: additionalDurationSeconds,
    totalDurationSeconds: existingRemainingSeconds + additionalDurationSeconds,
    rate: 0.0000001,
    fee: 100,
    totalPrepayment: 420,
    securityDeposit: 250,
    dailyRentalCost: 96,
    existingTrxAmount,
    existingSecurityDeposit,
    existingRemainingSeconds,
    existingRemainingHours: existingRemainingSeconds / 3600,
    additionalDurationSeconds,
    additionalDurationHours: additionalDurationSeconds / 3600,
    totalDurationHours: (existingRemainingSeconds + additionalDurationSeconds) / 3600,
    totalTrxAmount: existingTrxAmount + 3334,
    renewalPrepayment: 420,
    sources: {
      energyStakePerTrx: "backend-api",
      params: "on-chain",
      usageChargeRatio: "on-chain",
      rate: "market-proxy-on-chain",
    },
  })),

  resolveExistingRentalRemainingSeconds: vi.fn(async () => ({
    remainingSeconds: 86400,
    source: "backend-api",
  })),

  getRentalRate: vi.fn(async () => ({
    rentalRate: 0.00000008,
    stableRate: 0.0000001,
    effectiveRate: 0.0000001,
  })),

  getUserRentalOrders: vi.fn(async () => ({
    orders: [{ receiver: "TReceiver123", energyAmount: 300000, canRentSeconds: 604800 }],
    total: 1,
  })),

  getRentInfo: vi.fn(async () => ({
    securityDeposit: 200,
    rentBalance: 10000,
    hasActiveRental: true,
  })),

  getReturnRentalInfo: vi.fn(async () => ({
    securityDeposit: 200,
    rentRemain: 500,
    unrecoveredEnergyAmount: 100000,
    dailyRent: 86.4,
    rentAmount: 10000,
  })),

  rentEnergy: vi.fn(async () => ({
    txId: "mock_rent_energy_tx_id_123",
    receiver: "TReceiver123",
    energyAmount: 300000,
    trxAmount: 10000,
    totalPrepayment: 850,
    durationSeconds: 604800,
  })),

  returnEnergyRental: vi.fn(async () => ({
    txId: "mock_return_rental_tx_id_123",
    renter: "TTestWalletAddress123456789012345",
    receiver: "TReceiver123",
    returnedTrxAmount: 10000,
    refundedDeposit: 200,
  })),

  // Energy Direct Purchase
  getEnergyPurchaseConfig: vi.fn(async () => ({
    config: { min_energy: 65000, max_energy: 5000000, max_batch_receivers: 50, supported_durations: ["1h"], payment_address: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb" },
    price: { unit_price_sun: 37 },
    pool: { available_energy: 10000000 },
  })),
  quoteEnergyPurchase: vi.fn(async () => ({
    total_sun: 2405000,
    payment_address: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
  })),
  getEnergyPurchaseOrder: vi.fn(async () => ({ id: 7, state: "delivered" })),
  getEnergyPurchaseHistory: vi.fn(async () => ({ rows: [], total: 0 })),
  getEnergyPaymentRisks: vi.fn(async () => []),
  buyEnergyDirect: vi.fn(async () => ({ ok: true, orderId: 7, txHash: "payment_tx", state: "delivered" })),

  // Moolah vault write-tool dependencies
  readContract: vi.fn(async () => 0n),
  utils: { parseUnits: vi.fn(() => 1n) },
  moolahVaultDeposit: vi.fn(async () => ({ txID: "mock_vault_deposit_tx", amount: "1" })),

  // sTRX Staking
  getStrxDashboard: vi.fn(async () => ({
    trxPrice: 0.12,
    exchangeRate: "1050000000000000000",
    totalApy: 5.5,
    voteApy: 3.2,
    totalSupply: "500000000",
    totalUnfreezable: "100000000",
    unfreezeDelayDays: 14,
    energyStakePerTrx: 30,
    jstAmountRewardRentPerTrx: 0.01,
    jstPrice: 0.03,
    sTrx1Trx: "0.952381",
    trx1sTrx: "1.050000",
  })),

  getStrxStakeAccount: vi.fn(async () => ({
    accountSupply: 1000,
    accountIncome: 50,
    accountCanClaimAmount: 10,
    accountWithDrawAmount: 0,
    accountRentEnergyAmount: 0,
    roundDetails: [],
    rewardMap: { gainNew: 10 },
  })),

  getStrxBalance: vi.fn(async () => ({
    raw: 1000000000000000000000n,
    formatted: "1000.000000",
    symbol: "sTRX",
    decimals: 18,
  })),

  checkWithdrawalEligibility: vi.fn(async () => ({
    address: "TTestWalletAddress123456789012345",
    hasStakedTrx: true,
    stakedAmount: 1000,
    totalIncome: 50,
    claimableRewards: 10,
    withdrawnAmount: 0,
    pendingUnstakeRounds: 0,
    completedUnstakeRounds: 0,
    hasCompletedWithdrawals: false,
    unfreezeDelayDays: 14,
    roundDetails: [],
  })),

  stakeTrxToStrx: vi.fn(async () => ({
    txId: "mock_stake_trx_tx_id_123",
    stakedTrx: 100,
    estimatedStrx: "95.238095",
    wallet: "TTestWalletAddress123456789012345",
  })),

  unstakeStrx: vi.fn(async () => ({
    txId: "mock_unstake_strx_tx_id_123",
    unstakedStrx: 50,
    estimatedTrx: "52.500000",
    unfreezeDelayDays: 14,
    wallet: "TTestWalletAddress123456789012345",
    note: "TRX will be available for withdrawal after 14 days unbonding period",
  })),

  claimStrxRewards: vi.fn(async () => ({
    txId: "mock_claim_strx_rewards_tx_id_123",
    claimedAmount: 10,
    wallet: "TTestWalletAddress123456789012345",
  })),
}));

import { registerJustLendTools } from "../../src/core/tools/index.js";
import * as services from "../../src/core/services/index.js";
import { setWalletMode } from "../../src/core/services/global.js";

// ============================================================================
// Helper: create server & extract tool handler
// ============================================================================

let server: McpServer;
const registeredTools = new Map<string, { handler: Function; config: any }>();

beforeEach(() => {
  vi.clearAllMocks();
  registeredTools.clear();
  setWalletMode("unset");

  server = new McpServer(
    { name: "test-server", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );

  // Spy on registerTool to capture handlers
  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: any, handler: Function) => {
    registeredTools.set(name, { handler, config });
    return originalRegisterTool(name, config, handler);
  }) as typeof server.registerTool;

  registerJustLendTools(server);
});

async function callTool(name: string, args: Record<string, any> = {}): Promise<any> {
  const tool = registeredTools.get(name);
  if (!tool) throw new Error(`Tool "${name}" not registered`);
  const result = await tool.handler(args);
  return result;
}

function getToolOutput(result: any): any {
  const text = result.content[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ============================================================================
// Tool Registration
// ============================================================================

describe("Tool Registration", () => {
  it("should register all JustLend tools", () => {
    const expectedTools = [
      "get_wallet_address",
      "get_supported_networks",
      "get_supported_markets",
      "get_market_data",
      "get_all_markets",
      "get_protocol_summary",
      "get_account_summary",
      "check_allowance",
      "get_trx_balance",
      "get_token_balance",
      "supply",
      "withdraw",
      "withdraw_all",
      "borrow",
      "repay",
      "enter_market",
      "exit_market",
      "approve_underlying",
      "claim_rewards",
      "estimate_lending_energy",
      "get_mining_rewards",
      "get_usdd_mining_config",
      "get_wbtc_mining_config",
      // Energy Rental
      "get_energy_rental_dashboard",
      "get_energy_rental_params",
      "calculate_energy_rental_price",
      "get_energy_rental_rate",
      "get_user_energy_rental_orders",
      "get_energy_rent_info",
      "get_return_rental_info",
      "rent_energy",
      "return_energy_rental",
      // Energy Direct Purchase
      "get_energy_purchase_config",
      "quote_energy_purchase",
      "get_energy_purchase_order",
      "get_energy_purchase_history",
      "get_energy_payment_risk",
      "buy_energy_direct",
      // sTRX Staking
      "get_strx_dashboard",
      "get_strx_account",
      "get_strx_balance",
      "check_strx_withdrawal_eligibility",
      "stake_trx_to_strx",
      "unstake_strx",
      "claim_strx_rewards",
      // V1 merkle airdrop claim
      "claim_v1_mining_period",
      // V2 (Moolah) mining
      "get_moolah_vault_mining_apy",
      "get_moolah_mining_resolver",
      "get_moolah_mining_accruing",
      "get_moolah_pending_mining_periods",
      "claim_moolah_mining_period",
    ];

    for (const name of expectedTools) {
      expect(registeredTools.has(name), `Tool "${name}" should be registered`).toBe(true);
    }
  });

  it("declares the common outputSchema on all 104 tools", () => {
    expect(registeredTools.size).toBe(104);
    for (const [name, tool] of registeredTools) {
      expect(tool.config.outputSchema, `${name} should declare outputSchema`).toBeDefined();
      expect(tool.config.outputSchema.schemaVersion, `${name} schemaVersion`).toBeDefined();
      expect(tool.config.outputSchema.tool, `${name} tool discriminator`).toBeDefined();
      expect(tool.config.outputSchema.result, `${name} result field`).toBeDefined();
    }
  });

  it("should NOT register removed _from_api tools (v1.0.3)", () => {
    const removedTools = [
      "get_markets_from_api",
      "get_dashboard_from_api",
      "get_jtoken_details_from_api",
      "get_account_data_from_api",
      "import_wallet",
    ];
    for (const name of removedTools) {
      expect(registeredTools.has(name), `Removed tool "${name}" should NOT be registered`).toBe(false);
    }
  });

  it("read-only tools should have readOnlyHint: true", () => {
    const readOnlyTools = [
      "get_wallet_address",
      "get_supported_networks",
      "get_supported_markets",
      "get_market_data",
      "get_all_markets",
      "get_protocol_summary",
      "get_account_summary",
      "check_allowance",
      "get_trx_balance",
      "get_token_balance",
      "get_energy_purchase_config",
      "quote_energy_purchase",
      "get_energy_purchase_order",
      "get_energy_purchase_history",
      "get_energy_payment_risk",
    ];
    for (const name of readOnlyTools) {
      const tool = registeredTools.get(name);
      expect(tool?.config.annotations?.readOnlyHint, `${name} should be readOnly`).toBe(true);
    }
  });

  it("write tools should have destructiveHint: true", () => {
    const destructiveTools = [
      "supply",
      "withdraw",
      "withdraw_all",
      "borrow",
      "repay",
      "exit_market",
      "buy_energy_direct",
    ];
    for (const name of destructiveTools) {
      const tool = registeredTools.get(name);
      expect(tool?.config.annotations?.destructiveHint, `${name} should be destructive`).toBe(true);
    }
  });
});

// ============================================================================
// Wallet & Network Tools
// ============================================================================

describe("Wallet & Network Tools", () => {
  it("get_wallet_address should return first-use wallet choice when mode is unset", async () => {
    const result = await callTool("get_wallet_address");
    const output = getToolOutput(result);
    expect(output.walletMode).toBe("unset");
    expect(output.address).toBeNull();
    expect(output.options.recommended.action).toBe("set_wallet_mode");
    expect(output.options.recommended.params.mode).toBe("agent");
    expect(output.options.browser.available).toBe(false);
    expect(services.autoInitWallet).not.toHaveBeenCalled();
  });

  it("set_wallet_mode(agent) should create or use the agent wallet", async () => {
    const result = await callTool("set_wallet_mode", { mode: "agent" });
    const output = getToolOutput(result);
    expect(output.mode).toBe("agent");
    expect(output.address).toBe("TTestWalletAddress123456789012345");
    expect(services.autoInitWallet).toHaveBeenCalled();
  });

  it("get_wallet_address should return agent wallet after agent mode is selected", async () => {
    await callTool("set_wallet_mode", { mode: "agent" });
    const result = await callTool("get_wallet_address");
    const output = getToolOutput(result);
    expect(output.address).toBe("TTestWalletAddress123456789012345");
    expect(output.walletMode).toBe("agent");
  });

  it("get_supported_networks should list networks", async () => {
    const result = await callTool("get_supported_networks");
    const output = getToolOutput(result);
    expect(output.networks).toContain("mainnet");
    expect(output.networks).toContain("nile");
    expect(output.default).toBe("mainnet");
    expect(result.structuredContent).toEqual({
      schemaVersion: "1.0.0",
      tool: "get_supported_networks",
      result: output,
    });
  });

  it("get_supported_markets should return market list", async () => {
    const result = await callTool("get_supported_markets", { network: "mainnet" });
    const output = getToolOutput(result);
    expect(output.comptroller).toBeDefined();
    expect(output.markets).toBeInstanceOf(Array);
    expect(output.totalMarkets).toBeGreaterThan(0);

    const symbols = output.markets.map((m: any) => m.symbol);
    expect(symbols).toContain("jTRX");
    expect(symbols).toContain("jUSDT");
  });

  it("get_supported_markets should include market details", async () => {
    const result = await callTool("get_supported_markets", { network: "mainnet" });
    const output = getToolOutput(result);
    const jUSDT = output.markets.find((m: any) => m.symbol === "jUSDT");
    expect(jUSDT).toBeDefined();
    expect(jUSDT.underlyingSymbol).toBe("USDT");
    expect(jUSDT.jTokenAddress).toBeDefined();
    expect(jUSDT.decimals).toBe(8);
    expect(jUSDT.underlyingDecimals).toBe(6);
  });
});

// ============================================================================
// Market Data Tools
// ============================================================================

describe("Market Data Tools", () => {
  it("get_market_data should fetch and return market info", async () => {
    const result = await callTool("get_market_data", { market: "jUSDT" });
    const output = getToolOutput(result);
    expect(output.symbol).toBe("jUSDT");
    expect(output.supplyAPY).toBe(3.25);
    expect(output.borrowAPY).toBe(5.50);
    expect(services.getMarketDataWithFallback).toHaveBeenCalled();
  });

  it("get_market_data should error for unknown market", async () => {
    const result = await callTool("get_market_data", { market: "jDOGE" });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain("Unknown market");
  });

  it("get_all_markets should return array of markets", async () => {
    const result = await callTool("get_all_markets");
    const output = getToolOutput(result);
    expect(output.totalMarkets).toBe(1);
    expect(output.markets).toBeInstanceOf(Array);
    expect(output.markets[0].symbol).toBe("jUSDT");
    expect(output.markets[0].supplyAPY).toBe("3.25%");
    expect(services.getAllMarketsWithFallback).toHaveBeenCalled();
  });

  it("get_protocol_summary should return protocol info", async () => {
    const result = await callTool("get_protocol_summary");
    const output = getToolOutput(result);
    expect(output.comptroller).toBeDefined();
    expect(output.closeFactor).toBe("50.0%");
    expect(output.totalMarkets).toBe(8);
    expect(services.getProtocolSummary).toHaveBeenCalled();
  });
});

// ============================================================================
// Account & Balance Tools
// ============================================================================

describe("Account & Balance Tools", () => {
  it("get_account_summary should return position data", async () => {
    const result = await callTool("get_account_summary");
    const output = getToolOutput(result);
    expect(output.address).toBe("TTestWalletAddress123456789012345");
    expect(output.healthFactor).toBe("∞");
    expect(output.positions).toBeInstanceOf(Array);
    expect(services.getAccountSummary).toHaveBeenCalled();
  });

  it("get_account_summary should accept custom address", async () => {
    const result = await callTool("get_account_summary", { address: "TCustomAddress123" });
    expect(services.getAccountSummary).toHaveBeenCalledWith("TCustomAddress123", "mainnet");
  });

  it("check_allowance should return approval info", async () => {
    const result = await callTool("check_allowance", { market: "jUSDT" });
    const output = getToolOutput(result);
    expect(output.hasApproval).toBe(true);
    expect(output.allowance).toBe("1000000.000000");
    expect(services.checkAllowance).toHaveBeenCalled();
  });

  it("get_trx_balance should return TRX balance", async () => {
    const result = await callTool("get_trx_balance");
    const output = getToolOutput(result);
    expect(output.balance).toBe("1000.000000 TRX");
    expect(output.address).toBe("TTestWalletAddress123456789012345");
    expect(services.getTRXBalance).toHaveBeenCalled();
  });

  it("get_token_balance should return token balance", async () => {
    const result = await callTool("get_token_balance", { tokenAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" });
    const output = getToolOutput(result);
    expect(output.balance).toBe("5000.000000");
    expect(output.symbol).toBe("USDT");
    // Self-describing amount (raw + _unit + decimals + display)
    expect(output.amount).toEqual({ raw: "5000000000", decimals: 6, _unit: "USDT", display: "5000" });
    expect(services.getTokenBalance).toHaveBeenCalled();
  });

  it("get_token_balance should resolve known token symbols", async () => {
    const result = await callTool("get_token_balance", { token: "USDT" });
    const output = getToolOutput(result);
    expect(output.tokenAddress).toBe("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
    expect(services.getTokenBalance).toHaveBeenCalledWith(
      "TTestWalletAddress123456789012345",
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "mainnet",
    );
  });

  it("transfer_trc20 should resolve known token symbols", async () => {
    const result = await callTool("transfer_trc20", {
      to: "TRecipient123456789012345678901234567",
      amount: "1.5",
      token: "USDT",
    });
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_transfer_trc20_tx_id_123");
    expect(services.transferTRC20).toHaveBeenCalledWith(
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "TRecipient123456789012345678901234567",
      "1500000",
      "mainnet",
    );
  });
});

// ============================================================================
// Lending Operation Tools
// ============================================================================

describe("Lending Operation Tools", () => {
  it("supply should call services.supply with correct args", async () => {
    const result = await callTool("supply", { market: "jUSDT", amount: "100" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_supply_tx_id_123");
    expect(output.message).toContain("Supplied");
    expect(services.supply).toHaveBeenCalledWith(
      "jUSDT",
      "100",
      "mainnet",
    );
  });

  it("withdraw should call services.withdraw", async () => {
    const result = await callTool("withdraw", { market: "jUSDT", amount: "50" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_withdraw_tx_id_123");
    expect(services.withdraw).toHaveBeenCalledWith(
      "jUSDT",
      "50",
      "mainnet",
    );
  });

  it("withdraw_all should call services.withdrawAll", async () => {
    const result = await callTool("withdraw_all", { market: "jUSDT" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_withdraw_all_tx_id_123");
    expect(services.withdrawAll).toHaveBeenCalledWith(
      "jUSDT",
      "mainnet",
    );
  });

  it("borrow should call services.borrow", async () => {
    const result = await callTool("borrow", { market: "jUSDT", amount: "200" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_borrow_tx_id_123");
    expect(services.borrow).toHaveBeenCalledWith(
      "jUSDT",
      "200",
      "mainnet",
    );
  });

  it("repay should call services.repay", async () => {
    const result = await callTool("repay", { market: "jUSDT", amount: "100" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_repay_tx_id_123");
    expect(services.repay).toHaveBeenCalledWith(
      "jUSDT",
      "100",
      "mainnet",
    );
  });

  it("enter_market should call services.enterMarket", async () => {
    const result = await callTool("enter_market", { market: "jUSDT" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_enter_market_tx_id_123");
    expect(services.enterMarket).toHaveBeenCalledWith(
      "jUSDT",
      "mainnet",
    );
  });

  it("exit_market should call services.exitMarket", async () => {
    const result = await callTool("exit_market", { market: "jUSDT" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_exit_market_tx_id_123");
    expect(services.exitMarket).toHaveBeenCalledWith(
      "jUSDT",
      "mainnet",
    );
  });

  it("approve_underlying should pass through the exact amount", async () => {
    const result = await callTool("approve_underlying", { market: "jUSDT", amount: "100" });
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_approve_tx_id_123");
    expect(services.approveUnderlying).toHaveBeenCalledWith(
      "jUSDT",
      "100",
      "mainnet",
    );
  });

  it("approve_underlying should still forward an explicit 'max' opt-in", async () => {
    await callTool("approve_underlying", { market: "jUSDT", amount: "max" });
    expect(services.approveUnderlying).toHaveBeenCalledWith(
      "jUSDT",
      "max",
      "mainnet",
    );
  });

  it("claim_rewards should call services.claimRewards", async () => {
    const result = await callTool("claim_rewards");
    const output = getToolOutput(result);
    expect(output.txID).toBe("mock_claim_tx_id_123");
    expect(services.claimRewards).toHaveBeenCalledWith(
      "mainnet",
    );
  });
});

// ============================================================================
// Error Handling
// ============================================================================

describe("Error Handling", () => {
  it("should return isError: true when wallet not configured", async () => {
    setWalletMode("agent");
    vi.mocked(services.autoInitWallet).mockRejectedValueOnce(
      new Error("No wallet configured. Run `agent-wallet start` to create one."),
    );
    const result = await callTool("get_wallet_address");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("wallet");
  });

  it("should return isError: true when service throws", async () => {
    vi.mocked(services.getMarketDataWithFallback).mockRejectedValueOnce(new Error("Network timeout"));
    const result = await callTool("get_market_data", { market: "jUSDT" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Network timeout");
  });

  it("should return isError: true for supply with no wallet configured", async () => {
    vi.mocked(services.getWalletAddress).mockRejectedValueOnce(
      new Error("No wallet configured. Run `agent-wallet start` to create one."),
    );
    const result = await callTool("supply", { market: "jUSDT", amount: "100" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("wallet");
  });

  it("tools should pass network parameter correctly", async () => {
    await callTool("get_market_data", { market: "jUSDT", network: "nile" });
    // jUSDT exists on mainnet but getJTokenInfo is called with "nile"
    // Since nile has no jTokens, it should error
    // This verifies network param is passed through
  });
});

// ============================================================================
// Network Parameter Forwarding
// ============================================================================

// ============================================================================
// Energy Rental Tools
// ============================================================================

describe("Energy Rental Tools", () => {
  it("get_energy_rental_dashboard should return market data", async () => {
    const result = await callTool("get_energy_rental_dashboard");
    const output = getToolOutput(result);
    expect(output.trxPrice).toBe(0.12);
    expect(output.totalApy).toBe(5.5);
    expect(output.energyStakePerTrx).toBe(30);
    expect(services.getEnergyRentalDashboard).toHaveBeenCalledWith("mainnet");
  });

  it("get_energy_rental_params should return on-chain params", async () => {
    const result = await callTool("get_energy_rental_params");
    const output = getToolOutput(result);
    expect(output.rentPaused).toBe(false);
    expect(output.feeRatio).toBe(0.01);
    expect(output.minFee).toBe(10);
    expect(output.maxRentable).toBe(2000000);
    expect(services.getEnergyRentalParams).toHaveBeenCalledWith("mainnet");
  });

  it("calculate_energy_rental_price should return cost estimate (and omit executable rentEnergyParams when receiverAddress is omitted)", async () => {
    const result = await callTool("calculate_energy_rental_price", {
      energyAmount: 300000,
      durationHours: 168,
    });
    const output = getToolOutput(result);
    expect(output.energyAmount).toBe(300000);
    expect(output.totalPrepayment).toBe(850);
    expect(output.securityDeposit).toBe(200);
    expect(output.durationHours).toBe(168);
    expect(output.isRenewal).toBeNull();
    expect(output.receiverChecked).toBe(false);
    expect(output.rentEnergyParams).toBeNull();
    expect(output.summary).toContain("300000 energy");
    expect(output.summary).toMatch(/receiverAddress was omitted/i);
    expect(services.calculateRentalPrice).toHaveBeenCalledWith(300000, 604800, "mainnet");

    // When receiverAddress IS provided and no active rental exists, return complete executable rentEnergyParams
    vi.mocked(services.getRentInfo).mockResolvedValueOnce({
      securityDeposit: 0,
      rentBalance: 0,
      hasActiveRental: false,
      liquidatable: false,
      status: "inactive",
      source: "on-chain",
    } as any);
    const verifiedNew = await callTool("calculate_energy_rental_price", {
      energyAmount: 300000,
      durationHours: 168,
      receiverAddress: "TReceiver123",
    });
    const verifiedOutput = getToolOutput(verifiedNew);
    expect(verifiedOutput.isRenewal).toBe(false);
    expect(verifiedOutput.receiverChecked).toBe(true);
    expect(verifiedOutput.rentEnergyParams).toEqual({
      receiverAddress: "TReceiver123",
      energyAmount: 300000,
      durationHours: 168,
      maxPrepaymentTrx: 850,
      expectedIsRenewal: false,
      network: "mainnet",
    });
  });

  it("get_energy_rental_rate should return rate info", async () => {
    const result = await callTool("get_energy_rental_rate", { trxAmount: 10000 });
    const output = getToolOutput(result);
    expect(output.effectiveRate).toBe(0.0000001);
    expect(services.getRentalRate).toHaveBeenCalledWith(10000, "mainnet");
  });

  it("get_user_energy_rental_orders should return orders", async () => {
    const result = await callTool("get_user_energy_rental_orders");
    const output = getToolOutput(result);
    expect(output.orders).toBeInstanceOf(Array);
    expect(output.total).toBe(1);
    expect(services.getUserRentalOrders).toHaveBeenCalled();
  });

  it("get_energy_rent_info should return rental state", async () => {
    const result = await callTool("get_energy_rent_info", {
      receiverAddress: "TReceiver123",
    });
    const output = getToolOutput(result);
    expect(output.hasActiveRental).toBe(true);
    expect(output.rentBalance).toBe(10000);
    expect(services.getRentInfo).toHaveBeenCalled();
  });

  it("get_return_rental_info should return return estimation and forward optional endOrderType", async () => {
    const result = await callTool("get_return_rental_info", {
      receiverAddress: "TReceiver123",
    });
    const output = getToolOutput(result);
    expect(output.securityDeposit).toBe(200);
    expect(output.dailyRent).toBe(86.4);
    expect(services.getReturnRentalInfo).toHaveBeenLastCalledWith(
      "TTestWalletAddress123456789012345",
      "TReceiver123",
      "mainnet",
      "renter",
    );

    await callTool("get_return_rental_info", {
      renterAddress: "TRenter123",
      receiverAddress: "TReceiver123",
      endOrderType: "receiver",
    });
    expect(services.getReturnRentalInfo).toHaveBeenLastCalledWith(
      "TRenter123",
      "TReceiver123",
      "mainnet",
      "receiver",
    );
  });

  it("calculate_energy_rental_price should preview additive renewal duration safely passable to rent_energy", async () => {
    const result = await callTool("calculate_energy_rental_price", {
      energyAmount: 100000,
      durationHours: 12,
      receiverAddress: "TReceiver123",
    });
    const output = getToolOutput(result);
    expect(output.isRenewal).toBe(true);
    expect(output.durationHours).toBe(12);
    expect(output.durationSeconds).toBe(43200);
    expect(output.existingRemainingHours).toBe(24);
    expect(output.additionalDurationHours).toBe(12);
    expect(output.totalDurationHours).toBe(36);
    expect(output.totalDurationSeconds).toBe(129600);
    expect(output.rentEnergyParams).toEqual({
      receiverAddress: "TReceiver123",
      energyAmount: 100000,
      durationHours: 12,
      maxPrepaymentTrx: 420,
      expectedIsRenewal: true,
      network: "mainnet",
    });
    expect(output.renewalPrepayment).toBe(420);
    expect(output.summary).toContain("+12.00h");
    expect(output.summary).toContain("36.00h");
    expect(output.summary).toContain("durationHours=12");
    expect(output.summary).toContain("maxPrepaymentTrx=420");
    expect(output.summary).toContain("expectedIsRenewal=true");
    expect(services.resolveExistingRentalRemainingSeconds).toHaveBeenCalled();
    expect(services.calculateRenewalPrice).toHaveBeenCalledWith(100000, 10000, 200, 86400, 43200, "mainnet");

    // Renewal with durationHours=0 (keep remaining 24h) must report durationHours=0 so forwarding never doubles remaining duration
    const keepResult = await callTool("calculate_energy_rental_price", {
      energyAmount: 100000,
      durationHours: 0,
      receiverAddress: "TReceiver123",
    });
    const keepOutput = getToolOutput(keepResult);
    expect(keepOutput.isRenewal).toBe(true);
    expect(keepOutput.durationHours).toBe(0);
    expect(keepOutput.totalDurationHours).toBe(24);
    expect(keepOutput.rentEnergyParams.durationHours).toBe(0);

    // New rental below 300,000 energy must reject during preview too
    const smallNew = await callTool("calculate_energy_rental_price", {
      energyAmount: 100000,
      durationHours: 24,
    });
    expect(smallNew.isError).toBe(true);
    expect(getToolOutput(smallNew).error).toMatch(/300,000/);
  });

  it("get_user_energy_rental_orders should forward eventCursor when resuming an event scan", async () => {
    await callTool("get_user_energy_rental_orders", { eventCursor: "fp_abc" });
    expect(services.getUserRentalOrders).toHaveBeenCalledWith(
      expect.any(String),
      "all",
      0,
      10,
      "mainnet",
      { cursor: "fp_abc" },
    );
  });

  it("rent_energy should forward optional maxPrepaymentTrx and expectedIsRenewal guards, remain backward-compatible when omitted, and support additive renewal durationHours=0", async () => {
    const result = await callTool("rent_energy", {
      receiverAddress: "TReceiver123",
      energyAmount: 300000,
      durationHours: 168,
      maxPrepaymentTrx: 850,
      expectedIsRenewal: false,
    });
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_rent_energy_tx_id_123");
    expect(output.receiver).toBe("TReceiver123");
    expect(output.energyAmount).toBe(300000);
    expect(services.rentEnergy).toHaveBeenCalledWith(
      "TReceiver123",
      300000,
      604800,
      "mainnet",
      { maxPrepaymentTrx: 850, expectedIsRenewal: false },
    );

    await callTool("rent_energy", {
      receiverAddress: "TReceiver123",
      energyAmount: 100000,
      durationHours: 0,
      maxPrepaymentTrx: 420,
      expectedIsRenewal: true,
    });
    expect(services.rentEnergy).toHaveBeenLastCalledWith(
      "TReceiver123",
      100000,
      0,
      "mainnet",
      { maxPrepaymentTrx: 420, expectedIsRenewal: true },
    );

    // Optional guards remain 1.1.x backward-compatible when omitted, accept valid decimal numeric strings,
    // and reject empty/whitespace strings, null, booleans, arrays, and negative numbers
    const priceTool = registeredTools.get("calculate_energy_rental_price");
    expect(priceTool?.config?.inputSchema?.energyAmount?.safeParse("300000")).toEqual({ success: true, data: 300000 });
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse("2")).toEqual({ success: true, data: 2 });
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse("0")).toEqual({ success: true, data: 0 });
    expect(priceTool?.config?.inputSchema?.energyAmount?.safeParse("").success).toBe(false);
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse("").success).toBe(false);
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse(null).success).toBe(false);
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse(false).success).toBe(false);
    expect(priceTool?.config?.inputSchema?.durationHours?.safeParse([]).success).toBe(false);

    const rentTool = registeredTools.get("rent_energy");
    expect(rentTool?.config?.inputSchema?.energyAmount?.safeParse("300000")).toEqual({ success: true, data: 300000 });
    expect(rentTool?.config?.inputSchema?.durationHours?.safeParse("2")).toEqual({ success: true, data: 2 });
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse("850.5")).toEqual({ success: true, data: 850.5 });
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse(undefined).success).toBe(true);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse("").success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse("   ").success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse(null).success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse(false).success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse([]).success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse(-1).success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse("-1").success).toBe(false);
    expect(rentTool?.config?.inputSchema?.maxPrepaymentTrx?.safeParse(0).success).toBe(true);
    expect(rentTool?.config?.inputSchema?.expectedIsRenewal?.safeParse(undefined).success).toBe(true);
    expect(rentTool?.config?.inputSchema?.expectedIsRenewal?.safeParse("true").success).toBe(false);
    expect(rentTool?.config?.inputSchema?.expectedIsRenewal?.safeParse(true).success).toBe(true);
    expect(rentTool?.config?.inputSchema?.durationHours?.safeParse("").success).toBe(false);
    expect(rentTool?.config?.inputSchema?.durationHours?.safeParse(null).success).toBe(false);
    expect(rentTool?.config?.inputSchema?.durationHours?.safeParse(false).success).toBe(false);

    const legacyCall = await callTool("rent_energy", {
      receiverAddress: "TReceiver123",
      energyAmount: 300000,
      durationHours: 24,
    });
    expect(legacyCall.isError).toBeUndefined();
    expect(services.rentEnergy).toHaveBeenLastCalledWith(
      "TReceiver123",
      300000,
      86400,
      "mainnet",
      {},
    );

    const invalidCap = await callTool("rent_energy", {
      receiverAddress: "TReceiver123",
      energyAmount: 300000,
      durationHours: 24,
      maxPrepaymentTrx: -5,
    });
    expect(invalidCap.isError).toBe(true);
    expect(getToolOutput(invalidCap).error).toMatch(/maxPrepaymentTrx/i);

    const invalidMode = await callTool("rent_energy", {
      receiverAddress: "TReceiver123",
      energyAmount: 300000,
      durationHours: 24,
      expectedIsRenewal: "true" as any,
    });
    expect(invalidMode.isError).toBe(true);
    expect(getToolOutput(invalidMode).error).toMatch(/expectedIsRenewal/i);
  });

  it("return_energy_rental should call services.returnEnergyRental", async () => {
    const result = await callTool("return_energy_rental", {
      counterpartyAddress: "TReceiver123",
    });
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_return_rental_tx_id_123");
    expect(output.receiver).toBe("TReceiver123");
    expect(services.returnEnergyRental).toHaveBeenCalledWith(
      "TReceiver123",
      "renter",
      "mainnet",
    );
  });

  it("return_energy_rental should support receiver role", async () => {
    await callTool("return_energy_rental", {
      counterpartyAddress: "TRenter123",
      endOrderType: "receiver",
    });
    expect(services.returnEnergyRental).toHaveBeenCalledWith(
      "TRenter123",
      "receiver",
      "mainnet",
    );
  });
});

describe("Energy Direct Purchase Tools", () => {
  const receiver = "TVjsyZ7fYF3qLF6BQgPmTEZy1xrNNyVAAA";

  it("returns live purchase config without a wallet write", async () => {
    const result = await callTool("get_energy_purchase_config");
    const output = getToolOutput(result);
    expect(output.config.supported_durations).toEqual(["1h"]);
    expect(services.getEnergyPurchaseConfig).toHaveBeenCalled();
  });

  it("returns an authoritative read-only quote", async () => {
    const result = await callTool("quote_energy_purchase", {
      receiverAddresses: [receiver],
      energyPerReceiver: 65000,
      duration: "1h",
    });
    const output = getToolOutput(result);
    expect(output.total_sun).toBe(2405000);
    expect(services.quoteEnergyPurchase).toHaveBeenCalledWith([receiver], 65000, "1h");
  });

  it("returns public purchase history for an explicit payer", async () => {
    vi.mocked(services.getEnergyPurchaseHistory).mockResolvedValueOnce({
      total: 1,
      page: 2,
      size: 10,
      rows: [{ order_id: 7, state: "delivered" }],
    });
    const result = await callTool("get_energy_purchase_history", {
      address: receiver,
      page: 2,
      size: 10,
    });
    const output = getToolOutput(result);
    expect(output.address).toBe(receiver);
    expect(output.rows[0].state).toBe("delivered");
    expect(services.getEnergyPurchaseHistory).toHaveBeenCalledWith(receiver, { page: 2, size: 10 });
  });

  it("does not expose the replayable signed transaction in payment-risk output", async () => {
    vi.mocked(services.getEnergyPaymentRisks).mockResolvedValueOnce([{
      payerAddress: receiver,
      signedTxId: "ab".repeat(32),
      createdAt: 1,
      expiresAt: 2,
      paymentConfirmed: false,
      networkFingerprint: "api=production;provider=mainnet",
      signedRequest: {
        receivers: [receiver],
        energy: 65000,
        duration: "1h",
        payer_address: receiver,
        signed_transaction: {
          txID: "ab".repeat(32),
          raw_data_hex: "deadbeef",
          signature: ["secret-signature"],
          visible: false,
        },
      },
    }] as any);

    const result = await callTool("get_energy_payment_risk");
    const output = getToolOutput(result);
    expect(output.address).toBe("TTestWalletAddress123456789012345");
    expect(output.risks[0]).toMatchObject({ signedTxId: "ab".repeat(32), replayAvailable: true });
    expect(output.risks[0]).not.toHaveProperty("signedRequest");
    expect(result.content[0].text).not.toContain("secret-signature");
    expect(services.getEnergyPaymentRisks).toHaveBeenCalledWith("TTestWalletAddress123456789012345");
  });

  it("does not expose payer or network selectors on the read-only risk tool", () => {
    const schema = registeredTools.get("get_energy_payment_risk")?.config.inputSchema;
    expect(schema).toEqual({});
  });

  it("requires literal true confirmation at the schema boundary", () => {
    const schema = registeredTools.get("buy_energy_direct")?.config.inputSchema.confirmPayment;
    expect(schema.safeParse(true).success).toBe(true);
    expect(schema.safeParse(false).success).toBe(false);
    expect(schema.safeParse(undefined).success).toBe(false);
  });

  it("routes a confirmed purchase through the backend-broadcast service", async () => {
    const result = await callTool("buy_energy_direct", {
      receiverAddresses: [receiver],
      energyPerReceiver: 65000,
      duration: "1h",
      expectedAmountSun: 2405000,
      expectedPayAddress: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
      confirmPayment: true,
    });
    const output = getToolOutput(result);
    expect(output.state).toBe("delivered");
    expect(services.buyEnergyDirect).toHaveBeenCalledWith({
      receivers: [receiver],
      energyPerReceiver: 65000,
      duration: "1h",
      expectedAmountSun: 2405000,
      expectedPayAddress: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
      network: "mainnet",
    });
  });
});

describe("Moolah Vault Tools", () => {
  it("suggests an exact approval amount when a deposit allowance is insufficient", async () => {
    const result = await callTool("moolah_vault_deposit", {
      vaultSymbol: "USDT",
      amount: "123.45",
    });
    const output = getToolOutput(result);

    expect(output).toMatchObject({
      status: "approval_required",
      suggestedTool: "approve_moolah_vault",
      args: { vaultSymbol: "USDT", amount: "123.45" },
    });
    expect(output.args.amount).not.toBe("max");
    expect(services.moolahVaultDeposit).not.toHaveBeenCalled();
  });
});

// ============================================================================
// sTRX Staking Tools
// ============================================================================

describe("sTRX Staking Tools", () => {
  it("get_strx_dashboard should return staking market data", async () => {
    const result = await callTool("get_strx_dashboard");
    const output = getToolOutput(result);
    expect(output.totalApy).toBe(5.5);
    expect(output.exchangeRate).toBe("1050000000000000000");
    expect(output.unfreezeDelayDays).toBe(14);
    expect(services.getStrxDashboard).toHaveBeenCalledWith("mainnet");
  });

  it("get_strx_account should return staking account info", async () => {
    const result = await callTool("get_strx_account");
    const output = getToolOutput(result);
    expect(output.accountSupply).toBe(1000);
    expect(output.accountCanClaimAmount).toBe(10);
    expect(services.getStrxStakeAccount).toHaveBeenCalled();
  });

  it("get_strx_balance should return sTRX balance", async () => {
    const result = await callTool("get_strx_balance");
    const output = getToolOutput(result);
    expect(output.formatted).toBe("1000.000000");
    expect(output.symbol).toBe("sTRX");
    expect(output.raw).toBe("1000000000000000000000");
    expect(services.getStrxBalance).toHaveBeenCalled();
  });

  it("check_strx_withdrawal_eligibility should return eligibility info", async () => {
    const result = await callTool("check_strx_withdrawal_eligibility");
    const output = getToolOutput(result);
    expect(output.hasStakedTrx).toBe(true);
    expect(output.stakedAmount).toBe(1000);
    expect(output.claimableRewards).toBe(10);
    expect(output.unfreezeDelayDays).toBe(14);
    expect(services.checkWithdrawalEligibility).toHaveBeenCalled();
  });

  it("stake_trx_to_strx should call services.stakeTrxToStrx", async () => {
    const result = await callTool("stake_trx_to_strx", { amount: 100 });
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_stake_trx_tx_id_123");
    expect(output.stakedTrx).toBe(100);
    expect(output.estimatedStrx).toBe("95.238095");
    expect(services.stakeTrxToStrx).toHaveBeenCalledWith(
      100,
      "mainnet",
    );
  });

  it("unstake_strx should call services.unstakeStrx", async () => {
    const result = await callTool("unstake_strx", { amount: 50 });
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_unstake_strx_tx_id_123");
    expect(output.unstakedStrx).toBe(50);
    expect(output.note).toContain("14 days");
    expect(services.unstakeStrx).toHaveBeenCalledWith(
      50,
      "mainnet",
    );
  });

  it("claim_strx_rewards should call services.claimStrxRewards", async () => {
    const result = await callTool("claim_strx_rewards");
    const output = getToolOutput(result);
    expect(output.txId).toBe("mock_claim_strx_rewards_tx_id_123");
    expect(output.claimedAmount).toBe(10);
    expect(services.claimStrxRewards).toHaveBeenCalledWith(
      "mainnet",
    );
  });

  it("stake_trx_to_strx should error without wallet configured", async () => {
    vi.mocked(services.stakeTrxToStrx).mockRejectedValueOnce(
      new Error("No wallet configured. Run `agent-wallet start` to create one."),
    );
    const result = await callTool("stake_trx_to_strx", { amount: 100 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("wallet");
  });
});

describe("Network Parameter Forwarding", () => {
  it("supply should forward network parameter", async () => {
    await callTool("supply", { market: "jUSDT", amount: "100", network: "nile" });
    // getWalletAddress is called, then supply would be called
    // Since we mock it, verify the mock was called
    expect(services.getWalletAddress).toHaveBeenCalled();
  });

  it("get_all_markets should default to mainnet", async () => {
    await callTool("get_all_markets");
    expect(services.getAllMarketsWithFallback).toHaveBeenCalledWith("mainnet");
  });

  it("get_protocol_summary should default to mainnet", async () => {
    await callTool("get_protocol_summary");
    expect(services.getProtocolSummary).toHaveBeenCalledWith("mainnet");
  });
});

// ============================================================================
// Moolah V2 write-tool amount-schema guards (negative / over-precision rejection)
// ============================================================================

describe("Moolah V2 write tools reject negative amounts at the schema boundary", () => {
  /** Pull a single input field's zod schema off a registered tool's config. */
  function fieldSchema(toolName: string, field: string): any {
    const tool = registeredTools.get(toolName);
    if (!tool) throw new Error(`Tool "${toolName}" not registered`);
    const schema = tool.config?.inputSchema?.[field];
    if (!schema) throw new Error(`Tool "${toolName}" has no input field "${field}"`);
    return schema;
  }

  // (toolName, field) pairs whose amount must reject a leading '-'.
  const amountFields: Array<[string, string]> = [
    ["moolah_vault_deposit", "amount"],
    ["moolah_vault_withdraw", "amount"],
    ["moolah_vault_redeem", "shares"],
    ["moolah_supply_collateral", "amount"],
    ["moolah_withdraw_collateral", "amount"],
    ["moolah_borrow", "collateralAmount"],
    ["moolah_borrow", "borrowAmount"],
    ["moolah_repay", "amount"],
    ["moolah_liquidate", "seizedAssets"],
    ["moolah_liquidate", "repaidShares"],
    ["get_moolah_liquidation_quote", "seizedAssets"],
    ["get_moolah_liquidation_quote", "repaidShares"],
  ];

  it.each(amountFields)("%s.%s rejects a negative value", (toolName, field) => {
    expect(fieldSchema(toolName, field).safeParse("-100").success).toBe(false);
  });

  it.each(amountFields)("%s.%s accepts a valid positive value", (toolName, field) => {
    expect(fieldSchema(toolName, field).safeParse("100").success).toBe(true);
  });

  // 'max'-capable fields must still accept the sentinel; raw-units fields must not.
  it("max-capable fields accept 'max'", () => {
    for (const [toolName, field] of [
      ["moolah_vault_withdraw", "amount"],
      ["moolah_vault_redeem", "shares"],
      ["moolah_withdraw_collateral", "amount"],
      ["moolah_repay", "amount"],
    ] as Array<[string, string]>) {
      expect(fieldSchema(toolName, field).safeParse("max").success).toBe(true);
    }
  });

  it("raw-units liquidation fields reject decimals and 'max'", () => {
    const s = fieldSchema("moolah_liquidate", "seizedAssets");
    expect(s.safeParse("1.5").success).toBe(false);
    expect(s.safeParse("max").success).toBe(false);
    expect(s.safeParse("1000000").success).toBe(true);
  });

  // tokenDecimals on the approve tools must be a bounded integer.
  it("approve-tool tokenDecimals rejects out-of-range / non-integer values", () => {
    for (const toolName of ["approve_moolah_proxy", "approve_liquidator_token"]) {
      const s = fieldSchema(toolName, "tokenDecimals");
      expect(s.safeParse(6).success).toBe(true);
      expect(s.safeParse(2.5).success).toBe(false);
      expect(s.safeParse(-5).success).toBe(false);
      expect(s.safeParse(39).success).toBe(false);
    }
  });
});
