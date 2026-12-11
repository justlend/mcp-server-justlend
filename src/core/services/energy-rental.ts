/**
 * JustLend Energy Rental Service
 *
 * Provides energy rental operations via the Market Proxy contract:
 * - Query rental market data (dashboard, prices, rates)
 * - Calculate rental costs for given energy amounts
 * - Query user rental orders
 * - Rent energy (with balance & pause checks)
 * - Return/cancel energy rental (with order existence checks)
 */

import { getTronWeb } from "./clients.js";
import { getSigningClient } from "./wallet.js";
import { getJustLendAddresses, getApiHost, getNetworkConfig } from "../chains.js";
import { ENERGY_MARKET_ABI } from "../abis.js";
import { safeSend } from "./contracts.js";
import { waitForTransaction } from "./transactions.js";
import { checkResourceSufficiency } from "./lending.js";
import { fetchWithTimeout, promiseWithTimeout } from "./http.js";
import { describeAmount } from "./bigint-math.js";

const TRX_PRECISION = 1e6;
const TOKEN_PRECISION = 1e18;
const DEFAULT_FEE_LIMIT = 200_000_000; // 200 TRX
const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const HEX_UINT256_RE = /^[0-9a-fA-F]{64,}$/;
const DEFAULT_EVENT_SCAN_MAX_PAGES = 25;
const MIN_NEW_RENTAL_DURATION_SECONDS = 3600; // 1 hour

export type DataCompleteness = "complete" | "incomplete" | "unknown";

export interface EventScanOptions {
  cursor?: string;
  maxPages?: number;
}

export interface EnergyRentalParamsResult {
  liquidateThreshold: number;
  feeRatio: number;
  minFee: number;
  totalDelegated: number;
  totalFrozen: number;
  maxRentable: number;
  rentPaused: boolean;
  usageChargeRatio: number;
  source: "on-chain";
  hasFallbackDefaults: boolean;
  fieldSources: {
    liquidateThreshold: "on-chain";
    feeRatio: "on-chain";
    minFee: "on-chain";
    totalDelegated: "on-chain";
    totalFrozen: "on-chain";
    maxRentable: "on-chain";
    rentPaused: "on-chain";
    usageChargeRatio: "on-chain" | "nile-protocol-default";
  };
}

export interface RentalRateResult {
  rentalRate: number;
  stableRate: number;
  effectiveRate: number;
  source: "market-proxy-on-chain" | "energy-rate-model-on-chain";
  isFallback: boolean;
}

export interface RentInfoResult {
  securityDeposit: number;
  rentBalance: number;
  securityDepositAmount: ReturnType<typeof describeAmount>;
  rentBalanceAmount: ReturnType<typeof describeAmount>;
  hasActiveRental: boolean;
  status: "active" | "inactive";
  source: "on-chain";
}

function logEnergyRentalFallback(message: string): void {
  console.warn(`[energy-rental] ${message}`);
}

function validateTronAddress(address: string, label = "address"): string {
  if (!TRON_ADDRESS_RE.test(address)) {
    throw new Error(`Invalid TRON ${label} format`);
  }
  return address;
}

// ============================================================================
// Contract Read Helpers
// ============================================================================

async function getMarketContract(network: string) {
  const tronWeb = getTronWeb(network);
  const addrs = getJustLendAddresses(network);
  return tronWeb.contract(ENERGY_MARKET_ABI, addrs.strx.market);
}

// ============================================================================
// Market Data Queries
// ============================================================================

/**
 * Get energy rental market data from the JustLend API (dashboard).
 * Fallback to on-chain global parameters if API fails (e.g., in Nile terminal).
 */
/**
 * Get energy rental market data from the JustLend API (dashboard).
 * Fallback to on-chain global parameters if API fails or if in Nile network.
 */
export async function getEnergyRentalDashboard(network = "mainnet") {
  // On nile testnet, skip the API request and query on-chain directly
  if (network !== "nile") {
    const apiHost = getApiHost(network);
    try {
      const resp = await fetchWithTimeout(`${apiHost}/strx/dashboard`);
      const json = await resp.json();
      if (json.code === 0 && json.data) {
        const data = json.data;
        return {
          trxPrice: data.trxPrice,
          exchangeRate: data.exchangeRate,
          totalApy: data.totalApy,
          voteApy: data.voteApy,
          totalSupply: data.totalSupply,
          totalUnfreezable: data.totalUnfreezable,
          unfreezeDelayDays: data.unfreezeDelayDays,
          energyStakePerTrx: data.energyStakePerTrx,
          energyBurnPerTrx: data.energyBurnPerTrx,
          jstAmountRewardRentPerTrx: data.jstAmountRewardRentPerTrx,
          jstPrice: data.jstPrice,
          energyLimit: data.energyLimit,
          energyUsed: data.energyUsed,
          sTrx1Trx: (1e18 / Number(data.exchangeRate)).toFixed(6),
          trx1sTrx: (Number(data.exchangeRate) / 1e18).toFixed(6),
          source: "backend-api" as const,
          isFallback: false,
        };
      }
    } catch (error) {
      logEnergyRentalFallback("Dashboard API unavailable; using on-chain fallback.");
    }
  }

  // Pure On-Chain Fallback: Calculate Energy per TRX directly from the network
  const tronWeb = getTronWeb(network);
  const resource = await promiseWithTimeout(
    tronWeb.trx.getAccountResources("T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"),
    undefined,
    "Timed out while loading global energy parameters",
  );
  const totalEnergyLimit = Number(resource?.TotalEnergyLimit);
  const totalEnergyWeight = Number(resource?.TotalEnergyWeight);
  if (
    !Number.isFinite(totalEnergyLimit) ||
    totalEnergyLimit <= 0 ||
    !Number.isFinite(totalEnergyWeight) ||
    totalEnergyWeight <= 0
  ) {
    throw new Error(
      `Failed to read on-chain global energy resources on ${network}: missing TotalEnergyLimit/TotalEnergyWeight`,
    );
  }
  const energyStakePerTrx = Math.floor(totalEnergyLimit / totalEnergyWeight);
  if (!Number.isFinite(energyStakePerTrx) || energyStakePerTrx <= 0) {
    throw new Error(
      `Failed to compute energyStakePerTrx from on-chain resources on ${network}`,
    );
  }

  return {
    trxPrice: 0,
    exchangeRate: 1e18,
    totalApy: 0,
    voteApy: 0,
    totalSupply: 0,
    totalUnfreezable: 0,
    unfreezeDelayDays: 14,
    energyStakePerTrx: energyStakePerTrx, // Core value needed for rental calculations
    energyBurnPerTrx: 0,
    jstAmountRewardRentPerTrx: 0,
    jstPrice: 0,
    energyLimit: totalEnergyLimit,
    energyUsed: 0,
    sTrx1Trx: "1",
    trx1sTrx: "1",
    source: "on-chain-resources" as const,
    isFallback: network !== "nile",
  };
}

/**
 * Call a view/pure contract method using triggerSmartContract (low-level).
 * This avoids ABI-dependent tronWeb.contract().methods.xxx().call()
 * which can REVERT on Nile if ABI doesn't exactly match.
 */
async function viewContractMethod(
  contractAddress: string,
  functionSelector: string,
  parameters: Array<{ type: string; value: string | number }>,
  network: string,
): Promise<string | null> {
  const tronWeb = getTronWeb(network);
  const from = (tronWeb.defaultAddress.hex || tronWeb.defaultAddress.base58 || undefined) as string | undefined;

  const result = await promiseWithTimeout(
    tronWeb.transactionBuilder.triggerSmartContract(
      contractAddress,
      functionSelector,
      { _isConstant: true },
      parameters,
      from,
    ),
    undefined,
    "Timed out while reading energy rental contract state",
  );

  if (result && result.result && result.constant_result && result.constant_result.length > 0) {
    return result.constant_result[0];
  }
  return null;
}

function decodeUint256(hex: string, offset = 0): bigint {
  return BigInt("0x" + hex.slice(offset * 64, offset * 64 + 64));
}

/**
 * Get contract-level rental parameters (on-chain).
 * Fail-closed: throws instead of returning hardcoded historical defaults if
 * core on-chain parameters or rentPaused cannot be read.
 * Adapts to Nile contract differences (e.g., rentPaused() has no params,
 * usageChargeRatio() may not exist on the legacy Nile contract).
 */
export async function getEnergyRentalParams(network = "mainnet"): Promise<EnergyRentalParamsResult> {
  const addrs = getJustLendAddresses(network);
  const market = addrs.strx.market;

  try {
    // These methods exist on both mainnet and Nile
    const [
      liquidateThresholdHex,
      feeRatioHex,
      minFeeHex,
      totalDelegatedHex,
      totalFrozenHex,
      maxRentableHex,
    ] = await Promise.all([
      viewContractMethod(market, "liquidateThreshold()", [], network),
      viewContractMethod(market, "feeRatio()", [], network),
      viewContractMethod(market, "minFee()", [], network),
      viewContractMethod(market, "totalDelegatedOfType(uint256)", [{ type: "uint256", value: 1 }], network),
      viewContractMethod(market, "totalFrozenOfType(uint256)", [{ type: "uint256", value: 1 }], network),
      viewContractMethod(market, "maxRentableOfType(uint256)", [{ type: "uint256", value: 1 }], network),
    ]);

    if (
      !liquidateThresholdHex || !feeRatioHex || !minFeeHex ||
      !totalDelegatedHex || !totalFrozenHex || !maxRentableHex ||
      !HEX_UINT256_RE.test(liquidateThresholdHex) ||
      !HEX_UINT256_RE.test(feeRatioHex) ||
      !HEX_UINT256_RE.test(minFeeHex) ||
      !HEX_UINT256_RE.test(totalDelegatedHex) ||
      !HEX_UINT256_RE.test(totalFrozenHex) ||
      !HEX_UINT256_RE.test(maxRentableHex)
    ) {
      throw new Error("Core contract view calls returned empty or malformed result");
    }

    // rentPaused: try no-param version first (Nile), then with param (mainnet).
    // Fail-closed: if both variants fail/return empty, do not assume rentPaused=false.
    let rentPausedHex: string | null = null;
    const rentPausedErrors: string[] = [];
    try {
      rentPausedHex = await viewContractMethod(market, "rentPaused()", [], network);
    } catch (err: any) {
      rentPausedErrors.push(err?.message || String(err));
    }
    if (!rentPausedHex || !HEX_UINT256_RE.test(rentPausedHex)) {
      try {
        rentPausedHex = await viewContractMethod(
          market, "rentPaused(uint256)", [{ type: "uint256", value: 1 }], network,
        );
      } catch (err: any) {
        rentPausedErrors.push(err?.message || String(err));
      }
    }
    if (!rentPausedHex || !HEX_UINT256_RE.test(rentPausedHex)) {
      throw new Error(
        `Failed to verify rentPaused state on ${network}` +
        (rentPausedErrors.length ? ` (${rentPausedErrors.join("; ")})` : ""),
      );
    }

    // usageChargeRatio: required on mainnet; may not exist on legacy Nile contract
    let usageChargeRatio: number;
    let usageChargeRatioSource: "on-chain" | "nile-protocol-default" = "on-chain";
    const usageChargeHex = await viewContractMethod(market, "usageChargeRatio()", [], network);
    if (usageChargeHex && HEX_UINT256_RE.test(usageChargeHex)) {
      usageChargeRatio = Number(decodeUint256(usageChargeHex)) / TOKEN_PRECISION;
    } else if (network === "nile") {
      logEnergyRentalFallback("usageChargeRatio() not present on Nile market contract; marking explicit nile-protocol-default (0.5).");
      usageChargeRatio = 0.5;
      usageChargeRatioSource = "nile-protocol-default";
    } else {
      throw new Error(`Failed to read usageChargeRatio() from ${market} on ${network}`);
    }

    return {
      liquidateThreshold: Number(decodeUint256(liquidateThresholdHex)),
      feeRatio: Number(decodeUint256(feeRatioHex)) / TOKEN_PRECISION,
      minFee: Number(decodeUint256(minFeeHex)) / TRX_PRECISION,
      totalDelegated: Number(decodeUint256(totalDelegatedHex)) / TRX_PRECISION,
      totalFrozen: Number(decodeUint256(totalFrozenHex)) / TRX_PRECISION,
      maxRentable: Number(decodeUint256(maxRentableHex)) / TRX_PRECISION,
      rentPaused: Number(decodeUint256(rentPausedHex)) !== 0,
      usageChargeRatio,
      source: "on-chain",
      hasFallbackDefaults: usageChargeRatioSource !== "on-chain",
      fieldSources: {
        liquidateThreshold: "on-chain",
        feeRatio: "on-chain",
        minFee: "on-chain",
        totalDelegated: "on-chain",
        totalFrozen: "on-chain",
        maxRentable: "on-chain",
        rentPaused: "on-chain",
        usageChargeRatio: usageChargeRatioSource,
      },
    };
  } catch (error: any) {
    logEnergyRentalFallback(`Energy rental parameters unavailable on ${network}: ${error?.message || String(error)}`);
    throw new Error(
      `Failed to read on-chain energy rental parameters on ${network}: ${error?.message || String(error)}`,
    );
  }
}

/**
 * Get the rental rate for a given TRX amount.
 * On mainnet: calls _rentalRate/_stableRate on market proxy.
 * On Nile (or if market proxy view methods are unavailable): calls getRentalRate on energyRateModel contract.
 * Fail-closed: throws instead of returning a hardcoded default rate when live on-chain queries fail.
 */
export async function getRentalRate(trxAmount: number, network = "mainnet"): Promise<RentalRateResult> {
  const addrs = getJustLendAddresses(network);
  const market = addrs.strx.market;

  try {
    // First try mainnet-style: _rentalRate / _stableRate on market proxy
    const amountSun = BigInt(Math.floor(trxAmount * TRX_PRECISION)).toString();

    const [rentalRateHex, stableRateHex] = await Promise.all([
      viewContractMethod(market, "_rentalRate(uint256,uint256)", [
        { type: "uint256", value: amountSun },
        { type: "uint256", value: 1 },
      ], network).catch(() => null),
      viewContractMethod(market, "_stableRate(uint256)", [
        { type: "uint256", value: 1 },
      ], network).catch(() => null),
    ]);

    if (
      rentalRateHex && stableRateHex &&
      HEX_UINT256_RE.test(rentalRateHex) && HEX_UINT256_RE.test(stableRateHex)
    ) {
      const rentalRate = Number(decodeUint256(rentalRateHex)) / TOKEN_PRECISION;
      const stableRate = Number(decodeUint256(stableRateHex)) / TOKEN_PRECISION;
      return {
        rentalRate,
        stableRate,
        effectiveRate: Math.max(rentalRate, stableRate),
        source: "market-proxy-on-chain",
        isFallback: false,
      };
    }

    // Secondary on-chain read (Nile-style): get totalDelegated/totalFrozen, call energyRateModel
    logEnergyRentalFallback("Primary rental-rate query unavailable; trying on-chain energyRateModel.");

    const totalDelegatedHex = await viewContractMethod(
      market, "totalDelegatedOfType(uint256)", [{ type: "uint256", value: 1 }], network,
    );
    const totalFrozenHex = await viewContractMethod(
      market, "totalFrozenOfType(uint256)", [{ type: "uint256", value: 1 }], network,
    );

    if (
      !totalDelegatedHex || !totalFrozenHex ||
      !HEX_UINT256_RE.test(totalDelegatedHex) || !HEX_UINT256_RE.test(totalFrozenHex)
    ) {
      throw new Error("Cannot get totalDelegated/totalFrozen for rate calculation");
    }

    const totalDelegated = decodeUint256(totalDelegatedHex).toString();
    const totalFrozen = decodeUint256(totalFrozenHex).toString();

    const rateHex = await viewContractMethod(
      addrs.energyRateModel, "getRentalRate(uint256,uint256)", [
      { type: "uint256", value: totalDelegated },
      { type: "uint256", value: totalFrozen },
    ], network,
    );

    if (!rateHex || !HEX_UINT256_RE.test(rateHex)) {
      throw new Error("energyRateModel.getRentalRate returned empty");
    }

    const rate = Number(decodeUint256(rateHex)) / TOKEN_PRECISION;
    return {
      rentalRate: rate,
      stableRate: rate,
      effectiveRate: rate,
      source: "energy-rate-model-on-chain",
      isFallback: true,
    };
  } catch (error: any) {
    logEnergyRentalFallback(`Rental rate unavailable on ${network}: ${error?.message || String(error)}`);
    throw new Error(
      `Failed to read on-chain energy rental rate on ${network}: ${error?.message || String(error)}`,
    );
  }
}

// ============================================================================
// Price Calculation
// ============================================================================

export interface RentalPriceSources {
  energyStakePerTrx: "backend-api" | "on-chain-resources";
  params: "on-chain";
  usageChargeRatio: "on-chain" | "nile-protocol-default";
  rate: "market-proxy-on-chain" | "energy-rate-model-on-chain";
}

export interface RentalPriceEstimate {
  energyAmount: number;
  trxAmount: number;
  durationSeconds: number;
  rate: number;
  fee: number;
  totalPrepayment: number;
  securityDeposit: number;
  dailyRentalCost: number;
  sources: RentalPriceSources;
}

export interface RenewalPriceEstimate extends RentalPriceEstimate {
  existingTrxAmount: number;
  existingSecurityDeposit: number;
  existingRemainingSeconds: number;
  existingRemainingHours: number;
  additionalDurationSeconds: number;
  additionalDurationHours: number;
  totalDurationHours: number;
  totalTrxAmount: number;
  renewalPrepayment: number;
}

/**
 * Calculate the rental price for a given energy amount and duration.
 */
export async function calculateRentalPrice(
  energyAmount: number,
  durationSeconds: number,
  network = "mainnet",
): Promise<RentalPriceEstimate> {
  const dashboard = await getEnergyRentalDashboard(network);
  const params = await getEnergyRentalParams(network);

  if (params.rentPaused) {
    throw new Error("Energy rental is currently paused");
  }

  const energyStakePerTrx = Number(dashboard.energyStakePerTrx);
  if (!energyStakePerTrx || energyStakePerTrx <= 0 || Number.isNaN(energyStakePerTrx)) {
    throw new Error("Invalid energyStakePerTrx from dashboard");
  }

  const trxAmount = Math.ceil(energyAmount / energyStakePerTrx);

  if (trxAmount > params.maxRentable) {
    throw new Error(
      `Requested ${trxAmount} TRX exceeds max rentable ${params.maxRentable.toFixed(2)} TRX`,
    );
  }

  const rateInfo = await getRentalRate(trxAmount, network);
  const rate = rateInfo.effectiveRate;
  const fee = Math.max(params.minFee, trxAmount * params.feeRatio);

  const totalPrepayment =
    trxAmount * rate * (durationSeconds + 86400 + params.liquidateThreshold) + fee;

  const unUsageChargeRent =
    trxAmount *
    rate *
    (86400 * (1 - params.usageChargeRatio) + params.liquidateThreshold);
  const securityDeposit = unUsageChargeRent + fee;

  const dailyRentalCost = trxAmount * rate * 86400;

  return {
    energyAmount,
    trxAmount,
    durationSeconds,
    rate,
    fee,
    totalPrepayment,
    securityDeposit,
    dailyRentalCost,
    sources: {
      energyStakePerTrx: dashboard.source,
      params: params.source,
      usageChargeRatio: params.fieldSources.usageChargeRatio,
      rate: rateInfo.source,
    },
  };
}

/**
 * Calculate the renewal price for adding energy to an existing rental.
 */
export async function calculateRenewalPrice(
  energyAmount: number,
  existingTrxAmount: number,
  existingSecurityDeposit: number,
  existingRemainingSeconds: number,
  additionalDurationSeconds = 0,
  network = "mainnet",
): Promise<RenewalPriceEstimate> {
  const dashboard = await getEnergyRentalDashboard(network);
  const params = await getEnergyRentalParams(network);

  if (params.rentPaused) {
    throw new Error("Energy rental is currently paused");
  }

  const energyStakePerTrx = Number(dashboard.energyStakePerTrx);
  if (!energyStakePerTrx || energyStakePerTrx <= 0 || Number.isNaN(energyStakePerTrx)) {
    throw new Error("Invalid energyStakePerTrx from dashboard");
  }

  // New TRX to add (incremental)
  const newTrxAmount = energyAmount > 0 ? Math.ceil(energyAmount / energyStakePerTrx) : 0;
  const totalTrxAmount = newTrxAmount + existingTrxAmount;

  // Rate is based on the NEW/incremental amount
  const rateInfo = await getRentalRate(newTrxAmount, network);
  const rate = rateInfo.effectiveRate;

  // Fee on total TRX amount
  const fee = Math.max(params.minFee, totalTrxAmount * params.feeRatio);

  // Total seconds = existing remaining + additional duration
  const totalSeconds = existingRemainingSeconds + additionalDurationSeconds;

  // Gross prepayment for the combined order, minus existing deposit
  const grossPrepayment =
    totalTrxAmount * rate * (totalSeconds + 86400 + params.liquidateThreshold) + fee;
  const renewalPrepayment = Math.max(0, grossPrepayment - existingSecurityDeposit);

  // Security deposit for the combined order
  const unUsageChargeRent =
    totalTrxAmount *
    rate *
    (86400 * (1 - params.usageChargeRatio) + params.liquidateThreshold);
  const securityDeposit = unUsageChargeRent + fee;

  const dailyRentalCost = totalTrxAmount * rate * 86400;

  return {
    energyAmount,
    trxAmount: newTrxAmount,
    durationSeconds: totalSeconds,
    rate,
    fee,
    totalPrepayment: renewalPrepayment,
    securityDeposit,
    dailyRentalCost,
    existingTrxAmount,
    existingSecurityDeposit,
    existingRemainingSeconds,
    existingRemainingHours: existingRemainingSeconds / 3600,
    additionalDurationSeconds,
    additionalDurationHours: additionalDurationSeconds / 3600,
    totalDurationHours: totalSeconds / 3600,
    totalTrxAmount,
    renewalPrepayment,
    sources: {
      energyStakePerTrx: dashboard.source,
      params: params.source,
      usageChargeRatio: params.fieldSources.usageChargeRatio,
      rate: rateInfo.source,
    },
  };
}

// ============================================================================
// User Rental Queries
// ============================================================================

export interface EventOrderScanResult {
  orders: any[];
  receiverOrders: any[];
  complete: boolean;
  completeness: DataCompleteness;
  cursor: string | null;
  pagesScanned: number;
  unverifiedPairs: number;
  error?: string;
}

function extractNextEventPage(
  meta: any,
  baseEventUrl: string,
  allowedOrigin: string,
): { nextUrl: string | null; nextCursor: string | null } {
  const rawFingerprint =
    typeof meta?.fingerprint === "string" && meta.fingerprint.trim()
      ? meta.fingerprint.trim()
      : null;
  const rawNextLink =
    typeof meta?.links?.next === "string" && meta.links.next.trim()
      ? meta.links.next.trim()
      : null;

  if (rawNextLink) {
    try {
      const parsed = new URL(rawNextLink, baseEventUrl);
      const linkFingerprint = parsed.searchParams.get("fingerprint") || rawFingerprint;
      if (parsed.origin === allowedOrigin) {
        return {
          nextUrl: parsed.toString(),
          nextCursor: linkFingerprint || rawNextLink,
        };
      }
      if (linkFingerprint) {
        return {
          nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(linkFingerprint)}`,
          nextCursor: linkFingerprint,
        };
      }
    } catch {
      // Fall through to rawFingerprint if next link is malformed
    }
  }

  if (rawFingerprint) {
    return {
      nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(rawFingerprint)}`,
      nextCursor: rawFingerprint,
    };
  }

  return { nextUrl: null, nextCursor: null };
}

/**
 * Fallback: scan RentResource events from the market contract via TronGrid v1 API
 * with fingerprint/next-link pagination, then verify each candidate pair on-chain.
 * Explicitly reports scan completeness, next cursor (if incomplete), and unverified pairs.
 */
export async function getOrdersFromContractEvents(
  address: string,
  network: string,
  options: EventScanOptions = {},
): Promise<EventOrderScanResult> {
  const tronWeb = getTronWeb(network);
  const addrs = getJustLendAddresses(network);
  const marketAddress = addrs.strx.market;
  const networkConfig = getNetworkConfig(network);
  const maxPages =
    typeof options.maxPages === "number" && Number.isInteger(options.maxPages) && options.maxPages > 0
      ? options.maxPages
      : DEFAULT_EVENT_SCAN_MAX_PAGES;

  const baseEventUrl =
    `${networkConfig.fullNode}/v1/contracts/${marketAddress}/events` +
    `?event_name=RentResource&only_confirmed=true&limit=200`;
  const allowedOrigin = new URL(networkConfig.fullNode).origin;

  let currentUrl: string | null = options.cursor
    ? `${baseEventUrl}&fingerprint=${encodeURIComponent(options.cursor)}`
    : baseEventUrl;
  const seenUrls = new Set<string>();
  const renterPairs: Array<{ renter: string; receiver: string }> = [];
  const receiverPairs: Array<{ renter: string; receiver: string }> = [];
  const seenPairs = new Set<string>();

  let pagesScanned = 0;
  let reachedEnd = false;
  let nextCursor: string | null = null;
  let scanError: string | undefined;

  const toB58 = (hex: string): string => {
    if (hex.startsWith("T")) return hex;
    const cleanHex = hex.replace(/^0x/, "");
    return tronWeb.address.fromHex("41" + cleanHex);
  };

  while (currentUrl) {
    if (seenUrls.has(currentUrl)) {
      scanError = "TronGrid event pagination returned a repeated cursor";
      break;
    }
    if (pagesScanned >= maxPages) {
      break;
    }
    seenUrls.add(currentUrl);

    try {
      const resp = await fetchWithTimeout(currentUrl);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from TronGrid events API`);
      }
      const json = await resp.json();
      if (!json || json.success !== true || !Array.isArray(json.data)) {
        throw new Error("TronGrid events API returned an unsuccessful or malformed payload");
      }

      pagesScanned += 1;

      for (const event of json.data) {
        const result = event.result || {};
        const renterHex = result.renter || result._renter || result["0"];
        const receiverHex = result.receiver || result._receiver || result["1"];
        if (!renterHex || !receiverHex) continue;

        const renterB58 = toB58(renterHex);
        const receiverB58 = toB58(receiverHex);
        const pairKey = `${renterB58}-${receiverB58}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        if (renterB58 === address) {
          renterPairs.push({ renter: renterB58, receiver: receiverB58 });
        }
        if (receiverB58 === address) {
          receiverPairs.push({ renter: renterB58, receiver: receiverB58 });
        }
      }

      const nextPage = extractNextEventPage(json.meta, baseEventUrl, allowedOrigin);
      if (!nextPage.nextUrl) {
        reachedEnd = true;
        nextCursor = null;
        currentUrl = null;
        break;
      }

      nextCursor = nextPage.nextCursor;
      currentUrl = nextPage.nextUrl;
    } catch (error: any) {
      scanError = error?.message || String(error);
      logEnergyRentalFallback(`Event-based rental order scan stopped on page ${pagesScanned + 1}: ${scanError}`);
      break;
    }
  }

  if (pagesScanned === 0 && scanError) {
    return {
      orders: [],
      receiverOrders: [],
      complete: false,
      completeness: "unknown",
      cursor: options.cursor ?? null,
      pagesScanned: 0,
      unverifiedPairs: 0,
      error: scanError,
    };
  }

  // Verify each candidate pair on-chain; track verification failures instead of dropping silently.
  let unverifiedPairs = 0;
  const verifyPair = async (pair: { renter: string; receiver: string }) => {
    try {
      const info = await getRentInfo(pair.renter, pair.receiver, network);
      if (info.hasActiveRental) {
        return {
          renter: pair.renter,
          receiver: pair.receiver,
          rentBalance: info.rentBalance,
          securityDeposit: info.securityDeposit,
          hasActiveRental: true,
          source: "on-chain-event-scan",
        };
      }
    } catch (error: any) {
      unverifiedPairs += 1;
      logEnergyRentalFallback(
        `Failed to verify candidate rental pair ${pair.renter} -> ${pair.receiver}: ${error?.message || String(error)}`,
      );
    }
    return null;
  };

  const [renterResults, receiverResults] = await Promise.all([
    Promise.all(renterPairs.map(verifyPair)),
    Promise.all(receiverPairs.map(verifyPair)),
  ]);

  const activeRenterOrders = renterResults.filter(Boolean);
  const activeReceiverOrders = receiverResults.filter(Boolean);
  const complete = reachedEnd && !scanError && unverifiedPairs === 0;

  return {
    orders: activeRenterOrders,
    receiverOrders: activeReceiverOrders,
    complete,
    completeness: complete ? "complete" : "incomplete",
    cursor: complete ? null : nextCursor,
    pagesScanned,
    unverifiedPairs,
    ...(scanError ? { error: scanError } : {}),
  };
}

/**
 * Get user's rental orders.
 * Strategy:
 * 1. Try the backend API (unless an explicit eventCursor is supplied to continue an event scan)
 * 2. If API fails or returns empty, fall back to paginated on-chain event scanning
 * 3. Explicitly report source, completeness (complete/incomplete/unknown), and next cursor;
 *    fail closed when both backend API and event scan fail so errors are never reported as 0 orders.
 */
export async function getUserRentalOrders(
  address: string,
  type: "renter" | "receiver" | "all" = "all",
  page = 0,
  pageSize = 10,
  network = "mainnet",
  options: EventScanOptions = {},
) {
  validateTronAddress(address, "address");

  const apiHost = getApiHost(network);
  const params = new URLSearchParams({
    rentType: "1",
    orderBy: "0",
    page: String(page),
    pageSize: String(pageSize),
    renter: address,
    receiver: address,
  });

  let apiSuccess = false;
  let apiError: string | undefined;

  if (!options.cursor) {
    try {
      const resp = await fetchWithTimeout(`${apiHost}/strx/rent/allOrderList?${params}`);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from rental order API`);
      }
      const json = await resp.json();
      if (json.code !== 0) throw new Error(`API returned code ${json.code}`);

      const data = json.data || {};
      const renterOrders: any[] = data.orders || [];
      const receiverOrders: any[] = data.receiverOrders || [];

      if (renterOrders.length > 0 || receiverOrders.length > 0) {
        apiSuccess = true;
        const selfRentalOrders = renterOrders.filter((o: any) => o.renter === o.receiver);

        if (type === "renter") {
          return {
            total: data.total || renterOrders.length,
            receiverTotal: 0,
            orders: renterOrders,
            receiverOrders: [],
            source: "backend-api" as const,
            complete: true,
            completeness: "complete" as DataCompleteness,
            cursor: null,
          };
        }
        if (type === "receiver") {
          const merged = [...receiverOrders, ...selfRentalOrders];
          return {
            total: 0,
            receiverTotal: merged.length,
            orders: [],
            receiverOrders: merged,
            source: "backend-api" as const,
            complete: true,
            completeness: "complete" as DataCompleteness,
            cursor: null,
          };
        }

        const mergedReceiverOrders = [...receiverOrders, ...selfRentalOrders];
        return {
          total: data.total || renterOrders.length,
          receiverTotal: mergedReceiverOrders.length,
          orders: renterOrders,
          receiverOrders: mergedReceiverOrders,
          source: "backend-api" as const,
          complete: true,
          completeness: "complete" as DataCompleteness,
          cursor: null,
        };
      }
      // API succeeded and returned empty — also run event scan to handle networks where API lacks indexing
      apiSuccess = true;
    } catch (error: any) {
      apiError = error?.message || String(error);
      logEnergyRentalFallback(`Rental order API unavailable (${apiError}); trying paginated on-chain discovery.`);
    }
  }

  // Fallback: paginated scan of contract events to discover active orders
  const eventOrders = await getOrdersFromContractEvents(address, network, options);

  const filteredRenterOrders = type === "receiver" ? [] : eventOrders.orders;
  const filteredReceiverOrders = type === "renter" ? [] : eventOrders.receiverOrders;

  if (filteredRenterOrders.length > 0 || filteredReceiverOrders.length > 0) {
    if (eventOrders.complete) {
      return {
        total: filteredRenterOrders.length,
        receiverTotal: filteredReceiverOrders.length,
        orders: filteredRenterOrders,
        receiverOrders: filteredReceiverOrders,
        source: "on-chain-event-scan" as const,
        complete: true,
        completeness: "complete" as DataCompleteness,
        cursor: null,
        pagesScanned: eventOrders.pagesScanned,
        unverifiedPairs: 0,
      };
    }

    return {
      total: null,
      receiverTotal: null,
      scannedOrderCount: filteredRenterOrders.length,
      scannedReceiverOrderCount: filteredReceiverOrders.length,
      orders: filteredRenterOrders,
      receiverOrders: filteredReceiverOrders,
      source: "on-chain-event-scan" as const,
      complete: false,
      completeness: "incomplete" as DataCompleteness,
      cursor: eventOrders.cursor,
      pagesScanned: eventOrders.pagesScanned,
      unverifiedPairs: eventOrders.unverifiedPairs,
      warning:
        "On-chain event scan did not complete all pages or could not verify every candidate pair; additional active orders may exist.",
    };
  }

  if (apiSuccess && !options.cursor) {
    return {
      total: 0,
      receiverTotal: 0,
      orders: [],
      receiverOrders: [],
      source: "api-empty" as const,
      complete: true,
      completeness: "complete" as DataCompleteness,
      cursor: null,
      fallbackCompleteness: eventOrders.completeness,
    };
  }

  if (eventOrders.completeness === "complete") {
    return {
      total: 0,
      receiverTotal: 0,
      orders: [],
      receiverOrders: [],
      source: "on-chain-event-scan" as const,
      complete: true,
      completeness: "complete" as DataCompleteness,
      cursor: null,
      pagesScanned: eventOrders.pagesScanned,
      unverifiedPairs: 0,
    };
  }

  if (eventOrders.completeness === "incomplete") {
    return {
      total: null,
      receiverTotal: null,
      scannedOrderCount: 0,
      scannedReceiverOrderCount: 0,
      orders: [],
      receiverOrders: [],
      source: "on-chain-event-scan" as const,
      complete: false,
      completeness: "incomplete" as DataCompleteness,
      cursor: eventOrders.cursor,
      pagesScanned: eventOrders.pagesScanned,
      unverifiedPairs: eventOrders.unverifiedPairs,
      warning:
        "Backend API unavailable and on-chain event scan was incomplete; cannot conclude there are no active rental orders. Pass eventCursor to continue scanning or query get_energy_rent_info directly.",
    };
  }

  throw new Error(
    `Failed to load user energy rental orders on ${network}; order state is unknown ` +
    `(backend API: ${apiError || "skipped"}; event scan: ${eventOrders.error || "unavailable"})`,
  );
}

/**
 * Get on-chain rental info for a renter-receiver pair.
 * Fail-closed: throws an explicit error when on-chain reads fail or return empty
 * instead of silently returning hasActiveRental=false.
 */
export async function getRentInfo(
  renterAddress: string,
  receiverAddress: string,
  network = "mainnet",
): Promise<RentInfoResult> {
  validateTronAddress(renterAddress, "renter address");
  validateTronAddress(receiverAddress, "receiver address");
  const addrs = getJustLendAddresses(network);
  const market = addrs.strx.market;
  const receiver = receiverAddress || renterAddress;

  try {
    const [rentInfoHex, rentalsHex] = await Promise.all([
      viewContractMethod(market, "getRentInfo(address,address,uint256)", [
        { type: "address", value: renterAddress },
        { type: "address", value: receiver },
        { type: "uint256", value: 1 },
      ], network),
      viewContractMethod(market, "rentals(address,address,uint256)", [
        { type: "address", value: renterAddress },
        { type: "address", value: receiver },
        { type: "uint256", value: 1 },
      ], network),
    ]);

    if (
      !rentInfoHex || !rentalsHex ||
      !HEX_UINT256_RE.test(rentInfoHex) || !HEX_UINT256_RE.test(rentalsHex)
    ) {
      throw new Error("On-chain getRentInfo/rentals returned empty or malformed payload");
    }

    const securityDepositRaw = decodeUint256(rentInfoHex, 0);
    const rentBalanceRaw = decodeUint256(rentalsHex, 0);
    const securityDeposit = Number(securityDepositRaw) / TRX_PRECISION;
    const rentBalance = Number(rentBalanceRaw) / TRX_PRECISION;
    const hasActiveRental = rentBalance > 0;

    return {
      securityDeposit,
      rentBalance,
      // Self-describing amounts (TRX, 6 decimals) from the raw sun values.
      securityDepositAmount: describeAmount(securityDepositRaw, 6, "TRX"),
      rentBalanceAmount: describeAmount(rentBalanceRaw, 6, "TRX"),
      hasActiveRental,
      status: hasActiveRental ? "active" : "inactive",
      source: "on-chain",
    };
  } catch (error: any) {
    logEnergyRentalFallback(
      `Rental status lookup failed for ${renterAddress} -> ${receiver} on ${network}: ${error?.message || String(error)}`,
    );
    throw new Error(
      `Failed to verify on-chain energy rental state for ${renterAddress} -> ${receiver} on ${network}; ` +
      `rental status is unknown: ${error?.message || String(error)}`,
    );
  }
}

/**
 * Resolve remaining seconds for an existing active rental.
 * Used identically by both calculate_energy_rental_price (preview) and rentEnergy (execution).
 */
export async function resolveExistingRentalRemainingSeconds(
  renterAddress: string,
  receiverAddress: string,
  existingRental: Pick<RentInfoResult, "rentBalance" | "securityDeposit">,
  network = "mainnet",
): Promise<{ remainingSeconds: number; source: "backend-api" | "on-chain-estimate" }> {
  try {
    const orders = await getUserRentalOrders(renterAddress, "renter", 0, 50, network);
    const matchingOrder = orders.orders.find(
      (o: any) => o.receiver === receiverAddress && o.renter === renterAddress,
    );
    if (matchingOrder && matchingOrder.canRentSeconds !== undefined && matchingOrder.canRentSeconds !== null) {
      const parsed = Number(matchingOrder.canRentSeconds);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return { remainingSeconds: parsed, source: "backend-api" };
      }
    }
  } catch (error: any) {
    logEnergyRentalFallback(
      `Order list unavailable when resolving remaining seconds (${error?.message || String(error)}); falling back to verified on-chain estimate.`,
    );
  }

  logEnergyRentalFallback("Calculating remaining rental time from verified on-chain state.");
  const params = await getEnergyRentalParams(network);
  const rateInfo = await getRentalRate(existingRental.rentBalance, network);
  const rate = rateInfo.effectiveRate;
  const currentFee = Math.max(params.minFee, existingRental.rentBalance * params.feeRatio);

  let remainingSeconds = 0;
  const unUsageChargeRent = existingRental.securityDeposit - currentFee;
  if (unUsageChargeRent > 0 && existingRental.rentBalance > 0 && rate > 0) {
    remainingSeconds =
      (unUsageChargeRent / (existingRental.rentBalance * rate)) -
      (86400 * (1 - params.usageChargeRatio)) -
      params.liquidateThreshold;
  }
  return {
    remainingSeconds: Math.max(0, Math.floor(remainingSeconds)),
    source: "on-chain-estimate",
  };
}

/**
 * Get return rental info from the API; when the API is unavailable, return verified on-chain
 * deposit/delegation bounds and mark unverified refund breakdown fields as null/unknown.
 */
export async function getReturnRentalInfo(
  renter: string,
  receiver: string,
  network = "mainnet",
) {
  validateTronAddress(renter, "renter address");
  validateTronAddress(receiver, "receiver address");
  const onChainInfo = await getRentInfo(renter, receiver, network);

  // Nile circuit-breaker: skip the API call
  if (network !== "nile") {
    const apiHost = getApiHost(network);
    const params = new URLSearchParams({ renter, receiver, rentType: "1" });

    try {
      const apiResp = await fetchWithTimeout(`${apiHost}/strx/rent/quit?${params}`);
      if (apiResp && typeof apiResp.ok === "boolean" && !apiResp.ok) {
        throw new Error(`HTTP ${apiResp.status} from return-info API`);
      }
      const json = await apiResp.json();
      if (json.code === 0 && json.data) {
        const data = json.data;
        const securityDeposit = Number(data.securityDeposit || 0);
        const rentRemain = Number(data.rentRemain || 0);
        return {
          hasActiveRental: onChainInfo.hasActiveRental,
          delegatedTrx: onChainInfo.rentBalance,
          securityDeposit: securityDeposit / TRX_PRECISION,
          rentRemain: rentRemain / TRX_PRECISION,
          usageRental: Number(data.usageRental || 0) / TRX_PRECISION,
          dailyRent: Number(data.dailyRent || 0) / TRX_PRECISION,
          rentAmount: Number(data.rentAmount || 0) / TRX_PRECISION,
          unrecoveredEnergyAmount: Number(data.unrecoveredEnergyAmount || 0),
          estimatedRefundTrx: (securityDeposit + rentRemain) / TRX_PRECISION,
          source: "backend-api" as const,
          isEstimateComplete: true,
          unknownFields: [] as string[],
        };
      }
    } catch (error) {
      logEnergyRentalFallback("Return-info API unavailable; returning verified on-chain bounds only.");
    }
  }

  // On-chain upper bound only: do not fabricate zeros for unverified refund breakdown fields
  return {
    hasActiveRental: onChainInfo.hasActiveRental,
    delegatedTrx: onChainInfo.rentBalance,
    securityDeposit: onChainInfo.securityDeposit,
    rentRemain: null,
    usageRental: null,
    dailyRent: null,
    rentAmount: null,
    unrecoveredEnergyAmount: null,
    estimatedRefundTrx: null,
    maxPossibleRefundTrx: onChainInfo.securityDeposit,
    source: "on-chain-upper-bound" as const,
    isEstimateComplete: false,
    unknownFields: [
      "rentRemain",
      "usageRental",
      "dailyRent",
      "rentAmount",
      "unrecoveredEnergyAmount",
      "estimatedRefundTrx",
    ],
    warning:
      "Return-info API unavailable; only on-chain delegatedTrx and securityDeposit are verified. Exact refund depends on unrecovered energy and remaining rent.",
  };
}

// ============================================================================
// Write Operations
// ============================================================================

/**
 * Rent energy for a receiver address.
 * For renewals, durationSeconds (if > 0) is ADDED on top of the existing order's remaining duration.
 */
export async function rentEnergy(
  receiverAddress: string,
  energyAmount: number,
  durationSeconds: number | undefined,
  network = "mainnet",
) {
  validateTronAddress(receiverAddress, "receiver address");
  if (durationSeconds !== undefined && (!Number.isFinite(durationSeconds) || durationSeconds < 0)) {
    throw new Error("durationSeconds must be a non-negative number");
  }

  const tronWebForCheck = await getSigningClient(network);
  const walletAddress = tronWebForCheck.defaultAddress.base58 as string;
  const existingRental = await getRentInfo(walletAddress, receiverAddress, network);
  const isRenewal = existingRental.hasActiveRental;

  let priceEstimate: RentalPriceEstimate;
  let existingRemainingSeconds = 0;
  let additionalDurationSeconds = 0;

  if (isRenewal) {
    const resolvedRemaining = await resolveExistingRentalRemainingSeconds(
      walletAddress,
      receiverAddress,
      existingRental,
      network,
    );
    existingRemainingSeconds = resolvedRemaining.remainingSeconds;
    additionalDurationSeconds = durationSeconds || 0;

    if (existingRemainingSeconds <= 0 && additionalDurationSeconds <= 0) {
      throw new Error("Existing rental is expired. Please specify durationSeconds (> 0) to extend.");
    }

    priceEstimate = await calculateRenewalPrice(
      energyAmount,
      existingRental.rentBalance,
      existingRental.securityDeposit,
      existingRemainingSeconds,
      additionalDurationSeconds,
      network,
    );
  } else {
    if (!durationSeconds || durationSeconds < MIN_NEW_RENTAL_DURATION_SECONDS) {
      throw new Error("durationSeconds (minimum 3600 = 1 hour) is required for new rentals");
    }
    if (energyAmount < 300000) {
      throw new Error("Minimum energy amount for new rentals is 300,000. For renewals, minimum is 50,000.");
    }
    priceEstimate = await calculateRentalPrice(energyAmount, durationSeconds, network);
  }

  // Check TRX balance with dynamic gas estimation
  const balanceSun = await promiseWithTimeout(
    tronWebForCheck.trx.getBalance(walletAddress),
    undefined,
    "Timed out while loading renter TRX balance",
  );
  const balanceTrx = Number(balanceSun) / TRX_PRECISION;

  const RENT_ENERGY_ESTIMATE = 70000;
  const RENT_BANDWIDTH_ESTIMATE = 400;
  let gasTrx = 30;

  if (network === "nile") {
    logEnergyRentalFallback("Using fallback gas estimate for energy rental.");
    gasTrx = 30;
  } else {
    const resourceCheck = await checkResourceSufficiency(walletAddress, RENT_ENERGY_ESTIMATE, RENT_BANDWIDTH_ESTIMATE, network);
    gasTrx = parseFloat(resourceCheck.energyBurnTRX) + parseFloat(resourceCheck.bandwidthBurnTRX);
  }

  const totalNeeded = priceEstimate.totalPrepayment + gasTrx;
  if (balanceTrx < totalNeeded) {
    throw new Error(
      `Insufficient TRX balance for energy rental. Need ~${totalNeeded.toFixed(2)} TRX (prepayment: ${priceEstimate.totalPrepayment.toFixed(2)} TRX + gas: ${gasTrx.toFixed(2)} TRX)`,
    );
  }

  const addrs = getJustLendAddresses(network);
  // Convert TRX floats to SUN BigInt safely: round to 6 decimal places first
  // to eliminate floating-point artifacts before casting to BigInt.
  // trxAmount is already an integer from Math.ceil(), but we round defensively.
  // prepaymentSun uses Math.ceil to ensure we never underpay the contract.
  const stakeAmountSun = BigInt(Math.round(priceEstimate.trxAmount * TRX_PRECISION));
  const prepaymentSun = BigInt(Math.ceil(Math.round(priceEstimate.totalPrepayment * TRX_PRECISION * 10) / 10));

  const { txID: txId } = await safeSend({
    address: addrs.strx.market,
    abi: ENERGY_MARKET_ABI,
    functionName: "rentResource",
    args: [receiverAddress, stakeAmountSun.toString(), 1],
    callValue: prepaymentSun.toString(),
    feeLimit: DEFAULT_FEE_LIMIT,
  }, network);

  return {
    txId,
    receiver: receiverAddress,
    energyAmount: priceEstimate.energyAmount,
    trxAmount: priceEstimate.trxAmount,
    totalPrepayment: priceEstimate.totalPrepayment,
    durationSeconds: priceEstimate.durationSeconds,
    isRenewal,
    ...(isRenewal
      ? {
          existingRemainingSeconds,
          additionalDurationSeconds,
          totalDurationSeconds: priceEstimate.durationSeconds,
        }
      : {}),
    sources: priceEstimate.sources,
  };
}

/**
 * Return/cancel energy rental.
 */
export async function returnEnergyRental(
  counterpartyAddress: string,
  endOrderType: "renter" | "receiver" = "renter",
  network = "mainnet",
) {
  validateTronAddress(counterpartyAddress, "counterparty address");
  if (endOrderType !== "renter" && endOrderType !== "receiver") {
    throw new Error("endOrderType must be 'renter' or 'receiver'");
  }
  const tronWeb = await getSigningClient(network);
  const walletAddress = tronWeb.defaultAddress.base58 as string;
  const addrs = getJustLendAddresses(network);

  // Determine renter and receiver based on caller type
  const renter = endOrderType === "renter" ? walletAddress : counterpartyAddress;
  const receiver = endOrderType === "renter" ? counterpartyAddress : walletAddress;

  // Check if active rental exists
  const rentInfo = await getRentInfo(renter, receiver, network);
  if (!rentInfo.hasActiveRental) {
    throw new Error(
      `No active energy rental found from renter ${renter} to receiver ${receiver}`,
    );
  }

  const stakeAmountSun = BigInt(Math.floor(rentInfo.rentBalance * TRX_PRECISION));

  const methodName = endOrderType === "receiver" ? "returnResourceByReceiver" : "returnResource";
  const targetAddress = counterpartyAddress;

  const { txID: txId } = await safeSend({
    address: addrs.strx.market,
    abi: ENERGY_MARKET_ABI,
    functionName: methodName,
    args: [targetAddress, stakeAmountSun.toString(), 1],
    feeLimit: DEFAULT_FEE_LIMIT,
  }, network);

  let actualSubedAmount = rentInfo.rentBalance;
  let actualSubedSecurityDeposit = rentInfo.securityDeposit;
  let actualUsageRental = 0;

  try {
    const txInfo = await waitForTransaction(txId, network);
    if (txInfo.log && txInfo.log.length > 0) {
      const RETURN_RESOURCE_TOPIC =
        tronWeb.sha3(
          "ReturnResource(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
        )?.replace(/^0x/, "");

      for (const log of txInfo.log) {
        const topics = log.topics || [];
        if (topics.length > 0 && topics[0] === RETURN_RESOURCE_TOPIC) {
          const data = log.data || "";
          const cleanData = data.replace(/^0x/, "");
          actualSubedAmount = Number(BigInt("0x" + cleanData.slice(0, 64))) / TRX_PRECISION;
          actualUsageRental = Number(BigInt("0x" + cleanData.slice(128, 192))) / TRX_PRECISION;
          actualSubedSecurityDeposit = Number(BigInt("0x" + cleanData.slice(192, 256))) / TRX_PRECISION;
          break;
        }
      }
    }
  } catch {
    // Fall back to pre-tx estimates if parsing fails
  }

  return {
    txId,
    renter,
    receiver,
    returnedTrxAmount: actualSubedAmount,
    usageRental: actualUsageRental,
    refundedDeposit: actualSubedSecurityDeposit,
  };
}
