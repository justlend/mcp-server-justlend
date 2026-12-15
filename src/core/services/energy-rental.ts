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

import { randomBytes } from "crypto";
import { TronWeb } from "tronweb";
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
const HEX_UINT256_EXACT_RE = /^[0-9a-fA-F]{64}$/;
const HEX_3_WORDS_EXACT_RE = /^[0-9a-fA-F]{192}$/;
const DEFAULT_EVENT_SCAN_MAX_PAGES = 25;
const MIN_NEW_RENTAL_DURATION_SECONDS = 3600; // 1 hour

export type DataCompleteness = "complete" | "incomplete" | "unknown";

function isNileNetwork(network: string): boolean {
  const n = network.toLowerCase();
  return n === "nile" || n === "testnet";
}

const STRICT_NON_NEGATIVE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseFiniteNonNegative(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || !STRICT_NON_NEGATIVE_DECIMAL_RE.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }
  return null;
}

function parseFinitePositive(value: unknown): number | null {
  const num = parseFiniteNonNegative(value);
  return num !== null && num > 0 ? num : null;
}

function parseNonNegativeInteger(value: unknown): number | null {
  const num = parseFiniteNonNegative(value);
  return num !== null && Number.isSafeInteger(num) ? num : null;
}

function parseNonNegativeDecimalParts(value: number): { digits: string; exp: number } {
  const s = value.toString().toLowerCase();
  if (s.includes("e")) {
    const [mantissa, expPart] = s.split("e");
    const [intPart, fracPart = ""] = mantissa.split(".");
    return {
      digits: intPart + fracPart,
      exp: Number(expPart) - fracPart.length,
    };
  }
  const [intPart, fracPart = ""] = s.split(".");
  return {
    digits: intPart + fracPart,
    exp: -fracPart.length,
  };
}

/**
 * Convert a non-negative finite TRX amount to integer SUN (floor) via exact decimal shifting.
 * Avoids IEEE-754 multiplication overflow so round-tripping `quotedPrepaymentTrx = Number(sun) / 1e6`
 * never loses 1 SUN and sub-sun fractions are never rounded up.
 */
export function trxToSunFloor(trx: number): bigint {
  if (!Number.isFinite(trx) || trx < 0) {
    throw new Error("TRX amount must be a finite non-negative number");
  }
  if (trx === 0) return 0n;
  const { digits, exp } = parseNonNegativeDecimalParts(trx);
  const shift = exp + 6;
  if (shift >= 0) {
    return BigInt(digits + "0".repeat(shift));
  }
  const cut = digits.length + shift;
  if (cut <= 0) return 0n;
  return BigInt(digits.slice(0, cut));
}

/**
 * Convert a TRX prepayment float to integer SUN (ceil) matching rentEnergy's callValue rounding,
 * using exact decimal shifting to avoid floating-point safe-integer overflow while snapping
 * sub-0.05 SUN IEEE-754 representation dust.
 */
export function computePrepaymentSun(prepaymentTrx: number): bigint {
  if (!Number.isFinite(prepaymentTrx) || prepaymentTrx < 0) {
    throw new Error("Prepayment amount must be a finite non-negative number");
  }
  if (prepaymentTrx === 0) return 0n;
  const { digits, exp } = parseNonNegativeDecimalParts(prepaymentTrx);
  const shift = exp + 6;
  if (shift >= 0) {
    return BigInt(digits + "0".repeat(shift));
  }
  const cut = digits.length + shift;
  const intSun = cut > 0 ? BigInt(digits.slice(0, cut)) : 0n;
  const fracStr = cut >= 0 ? digits.slice(cut) : "0".repeat(-cut) + digits;
  const firstFracDigit = fracStr.length > 0 ? Number(fracStr[0]) : 0;
  const secondFracDigit = fracStr.length > 1 ? Number(fracStr[1]) : 0;
  const roundedTenth = firstFracDigit + (secondFracDigit >= 5 ? 1 : 0);
  return roundedTenth > 0 ? intSun + 1n : intSun;
}

export interface RentEnergyOptions {
  maxPrepaymentTrx?: number;
  expectedIsRenewal?: boolean;
}

export interface EventScanOptions {
  cursor?: string;
  maxPages?: number;
  roleFilter?: "renter" | "receiver" | "all";
  excludeRenterReceivers?: ReadonlySet<string>;
  excludeReceiverRenters?: ReadonlySet<string>;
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
  hasFallbackDefaults: false;
  fieldSources: {
    liquidateThreshold: "on-chain";
    feeRatio: "on-chain";
    minFee: "on-chain";
    totalDelegated: "on-chain";
    totalFrozen: "on-chain";
    maxRentable: "on-chain";
    rentPaused: "on-chain";
    usageChargeRatio: "on-chain";
  };
}

export interface RentalRateResult {
  rentalRate: number;
  stableRate: number;
  effectiveRate: number;
  source: "market-proxy-on-chain";
  isFallback: false;
}

export interface RentInfoResult {
  securityDeposit: number;
  rentBalance: number;
  securityDepositAmount: ReturnType<typeof describeAmount>;
  rentBalanceAmount: ReturnType<typeof describeAmount>;
  hasActiveRental: boolean;
  liquidatable: boolean;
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
 * When the backend API is unavailable (or on Nile where no public backend API exists),
 * reads only global energy resources on-chain (energyStakePerTrx, energyLimit) and marks
 * all unread dashboard fields as unknown (null) with isFallback=true and isPartial=true.
 */
export async function getEnergyRentalDashboard(network = "mainnet") {
  // On nile testnet, skip the API request and query on-chain global resources directly
  if (!isNileNetwork(network)) {
    const apiHost = getApiHost(network);
    try {
      const resp = await fetchWithTimeout(`${apiHost}/strx/dashboard`);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from dashboard API`);
      }
      const json = await resp.json();
      if (json && json.code === 0 && json.data && typeof json.data === "object") {
        const data = json.data;
        const exchangeRateNum = parseFinitePositive(data.exchangeRate);
        const energyStakePerTrxNum = parseFinitePositive(data.energyStakePerTrx);
        if (energyStakePerTrxNum !== null && exchangeRateNum !== null) {
          const unknownFields: string[] = [];
          const readField = (key: string) => {
            const raw = data[key];
            if (parseFiniteNonNegative(raw) === null) {
              unknownFields.push(key);
              return null;
            }
            return raw;
          };

          return {
            trxPrice: readField("trxPrice"),
            exchangeRate: data.exchangeRate,
            totalApy: readField("totalApy"),
            voteApy: readField("voteApy"),
            totalSupply: readField("totalSupply"),
            totalUnfreezable: readField("totalUnfreezable"),
            unfreezeDelayDays: readField("unfreezeDelayDays"),
            energyStakePerTrx: data.energyStakePerTrx,
            energyBurnPerTrx: readField("energyBurnPerTrx"),
            jstAmountRewardRentPerTrx: readField("jstAmountRewardRentPerTrx"),
            jstPrice: readField("jstPrice"),
            energyLimit: readField("energyLimit"),
            energyUsed: readField("energyUsed"),
            sTrx1Trx: (1e18 / exchangeRateNum).toFixed(6),
            trx1sTrx: (exchangeRateNum / 1e18).toFixed(6),
            source: "backend-api" as const,
            isFallback: false,
            isPartial: unknownFields.length > 0,
            unknownFields,
          };
        }
      }
    } catch {
      logEnergyRentalFallback("Dashboard API unavailable; using partial on-chain global resources fallback.");
    }
  }

  // Partial On-Chain Fallback: read ONLY global network energy resources; do not fabricate unread fields.
  const tronWeb = getTronWeb(network);
  const resource = await promiseWithTimeout(
    tronWeb.trx.getAccountResources("T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"),
    undefined,
    "Timed out while loading global energy parameters",
  );
  const totalEnergyLimit = parseFinitePositive(resource?.TotalEnergyLimit);
  const totalEnergyWeight = parseFinitePositive(resource?.TotalEnergyWeight);
  if (totalEnergyLimit === null || totalEnergyWeight === null) {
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

  const unknownFields = [
    "trxPrice",
    "exchangeRate",
    "totalApy",
    "voteApy",
    "totalSupply",
    "totalUnfreezable",
    "unfreezeDelayDays",
    "energyBurnPerTrx",
    "jstAmountRewardRentPerTrx",
    "jstPrice",
    "energyUsed",
    "sTrx1Trx",
    "trx1sTrx",
  ];

  return {
    trxPrice: null,
    exchangeRate: null,
    totalApy: null,
    voteApy: null,
    totalSupply: null,
    totalUnfreezable: null,
    unfreezeDelayDays: null,
    energyStakePerTrx,
    energyBurnPerTrx: null,
    jstAmountRewardRentPerTrx: null,
    jstPrice: null,
    energyLimit: totalEnergyLimit,
    energyUsed: null,
    sTrx1Trx: null,
    trx1sTrx: null,
    source: "on-chain-resources" as const,
    isFallback: true,
    isPartial: true,
    unknownFields,
    fieldSources: {
      energyStakePerTrx: "on-chain-resources" as const,
      energyLimit: "on-chain-resources" as const,
    },
    warning:
      "Dashboard backend API is unavailable or not supported on this network; only energyStakePerTrx and energyLimit were read from on-chain global resources. All other dashboard fields are unknown (null).",
  };
}

/**
 * Call a view/pure contract method using triggerSmartContract (low-level).
 * Strictly validates result.result.result === true, contractRet (if present), and a single constant_result entry.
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

  if (result?.result?.result !== true) {
    return null;
  }
  const contractRet = (result?.transaction as any)?.ret?.[0]?.contractRet;
  if (contractRet !== undefined && contractRet !== "SUCCESS") {
    return null;
  }
  if (!Array.isArray(result.constant_result) || result.constant_result.length !== 1) {
    return null;
  }
  const rawHex = result.constant_result[0];
  if (typeof rawHex !== "string") {
    return null;
  }
  return rawHex.replace(/^0x/i, "");
}

function decodeUint256(hex: string, offset = 0): bigint {
  return BigInt("0x" + hex.slice(offset * 64, offset * 64 + 64));
}

/**
 * Get contract-level rental parameters (on-chain).
 * Fail-closed on all networks (mainnet and nile): throws instead of returning hardcoded
 * defaults if any of the 8 on-chain parameters cannot be verified.
 */
export async function getEnergyRentalParams(network = "mainnet"): Promise<EnergyRentalParamsResult> {
  const addrs = getJustLendAddresses(network);
  const market = addrs.strx.market;

  try {
    const [
      liquidateThresholdHex,
      feeRatioHex,
      minFeeHex,
      totalDelegatedHex,
      totalFrozenHex,
      maxRentableHex,
      usageChargeHex,
    ] = await Promise.all([
      viewContractMethod(market, "liquidateThreshold()", [], network),
      viewContractMethod(market, "feeRatio()", [], network),
      viewContractMethod(market, "minFee()", [], network),
      viewContractMethod(market, "totalDelegatedOfType(uint256)", [{ type: "uint256", value: 1 }], network),
      viewContractMethod(market, "totalFrozenOfType(uint256)", [{ type: "uint256", value: 1 }], network),
      viewContractMethod(market, "maxRentableOfType(uint256)", [{ type: "uint256", value: 1 }], network),
      viewContractMethod(market, "usageChargeRatio()", [], network),
    ]);

    if (
      !liquidateThresholdHex || !feeRatioHex || !minFeeHex ||
      !totalDelegatedHex || !totalFrozenHex || !maxRentableHex ||
      !HEX_UINT256_EXACT_RE.test(liquidateThresholdHex) ||
      !HEX_UINT256_EXACT_RE.test(feeRatioHex) ||
      !HEX_UINT256_EXACT_RE.test(minFeeHex) ||
      !HEX_UINT256_EXACT_RE.test(totalDelegatedHex) ||
      !HEX_UINT256_EXACT_RE.test(totalFrozenHex) ||
      !HEX_UINT256_EXACT_RE.test(maxRentableHex)
    ) {
      throw new Error("Core contract view calls returned empty or malformed result");
    }

    if (!usageChargeHex || !HEX_UINT256_EXACT_RE.test(usageChargeHex)) {
      throw new Error(`Failed to read usageChargeRatio() from ${market} on ${network}`);
    }

    // rentPaused: try rentPaused(uint256) first (current mainnet and Nile ABI), fall back to rentPaused() only if absent.
    // Fail-closed: if both variants fail or return malformed output, do not assume rentPaused=false.
    let rentPausedHex: string | null = null;
    const rentPausedErrors: string[] = [];
    try {
      rentPausedHex = await viewContractMethod(
        market, "rentPaused(uint256)", [{ type: "uint256", value: 1 }], network,
      );
    } catch (err: any) {
      rentPausedErrors.push(err?.message || String(err));
    }
    if (!rentPausedHex || !HEX_UINT256_EXACT_RE.test(rentPausedHex)) {
      try {
        rentPausedHex = await viewContractMethod(market, "rentPaused()", [], network);
      } catch (err: any) {
        rentPausedErrors.push(err?.message || String(err));
      }
    }
    if (!rentPausedHex || !HEX_UINT256_EXACT_RE.test(rentPausedHex)) {
      throw new Error(
        `Failed to verify rentPaused state on ${network}` +
        (rentPausedErrors.length ? ` (${rentPausedErrors.join("; ")})` : ""),
      );
    }

    const rentPausedWord = decodeUint256(rentPausedHex);
    if (rentPausedWord !== 0n && rentPausedWord !== 1n) {
      throw new Error(`Invalid boolean encoding for rentPaused on ${network}`);
    }

    return {
      liquidateThreshold: Number(decodeUint256(liquidateThresholdHex)),
      feeRatio: Number(decodeUint256(feeRatioHex)) / TOKEN_PRECISION,
      minFee: Number(decodeUint256(minFeeHex)) / TRX_PRECISION,
      totalDelegated: Number(decodeUint256(totalDelegatedHex)) / TRX_PRECISION,
      totalFrozen: Number(decodeUint256(totalFrozenHex)) / TRX_PRECISION,
      maxRentable: Number(decodeUint256(maxRentableHex)) / TRX_PRECISION,
      rentPaused: rentPausedWord === 1n,
      usageChargeRatio: Number(decodeUint256(usageChargeHex)) / TOKEN_PRECISION,
      source: "on-chain",
      hasFallbackDefaults: false,
      fieldSources: {
        liquidateThreshold: "on-chain",
        feeRatio: "on-chain",
        minFee: "on-chain",
        totalDelegated: "on-chain",
        totalFrozen: "on-chain",
        maxRentable: "on-chain",
        rentPaused: "on-chain",
        usageChargeRatio: "on-chain",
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
 * Get the rental rate for a given TRX amount from the Market Proxy contract.
 * Calls both _rentalRate(amountSun, 1) and _stableRate(1) on mainnet and Nile.
 * Fail-closed: both reads must succeed; unsupported deployments or RPC errors throw
 * instead of substituting a guessed rate or omitting stableRate.
 */
export async function getRentalRate(trxAmount: number, network = "mainnet"): Promise<RentalRateResult> {
  if (!Number.isFinite(trxAmount) || trxAmount < 0) {
    throw new Error("trxAmount must be a finite non-negative number");
  }
  const addrs = getJustLendAddresses(network);
  const market = addrs.strx.market;

  try {
    const amountSun = BigInt(Math.round(trxAmount * TRX_PRECISION)).toString();

    const [rentalRateHex, stableRateHex] = await Promise.all([
      viewContractMethod(market, "_rentalRate(uint256,uint256)", [
        { type: "uint256", value: amountSun },
        { type: "uint256", value: 1 },
      ], network),
      viewContractMethod(market, "_stableRate(uint256)", [
        { type: "uint256", value: 1 },
      ], network),
    ]);

    if (!rentalRateHex || !HEX_UINT256_EXACT_RE.test(rentalRateHex)) {
      throw new Error(`_rentalRate(${amountSun}, 1) returned empty or malformed payload`);
    }
    if (!stableRateHex || !HEX_UINT256_EXACT_RE.test(stableRateHex)) {
      throw new Error("_stableRate(1) returned empty or malformed payload");
    }

    const rentalRate = Number(decodeUint256(rentalRateHex)) / TOKEN_PRECISION;
    const stableRate = Number(decodeUint256(stableRateHex)) / TOKEN_PRECISION;
    if (!Number.isFinite(rentalRate) || !Number.isFinite(stableRate)) {
      throw new Error("On-chain rental/stable rate decoded to non-finite number");
    }

    return {
      rentalRate,
      stableRate,
      effectiveRate: Math.max(rentalRate, stableRate),
      source: "market-proxy-on-chain",
      isFallback: false,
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
  usageChargeRatio: "on-chain";
  rate: "market-proxy-on-chain";
}

export interface RentalPriceEstimate {
  energyAmount: number;
  trxAmount: number;
  durationSeconds: number;
  totalDurationSeconds: number;
  rate: number;
  fee: number;
  totalPrepayment: number;
  prepaymentSun: string;
  quotedPrepaymentTrx: number;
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
  totalDurationSeconds: number;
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
  if (!Number.isFinite(energyAmount) || energyAmount <= 0) {
    throw new Error("energyAmount must be a positive finite number");
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("durationSeconds must be a positive finite number");
  }

  const dashboard = await getEnergyRentalDashboard(network);
  const params = await getEnergyRentalParams(network);

  if (params.rentPaused) {
    throw new Error("Energy rental is currently paused");
  }

  const energyStakePerTrx = parseFinitePositive(dashboard.energyStakePerTrx);
  if (energyStakePerTrx === null) {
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
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Invalid non-positive energy rental rate (${rate}) on ${network}`);
  }
  const fee = Math.max(params.minFee, trxAmount * params.feeRatio);

  const totalPrepayment =
    trxAmount * rate * (durationSeconds + 86400 + params.liquidateThreshold) + fee;

  const unUsageChargeRent =
    trxAmount *
    rate *
    (86400 * (1 - params.usageChargeRatio) + params.liquidateThreshold);
  const securityDeposit = unUsageChargeRent + fee;

  const dailyRentalCost = trxAmount * rate * 86400;
  const prepaymentSun = computePrepaymentSun(totalPrepayment);
  const quotedPrepaymentTrx = Number(prepaymentSun) / TRX_PRECISION;

  return {
    energyAmount,
    trxAmount,
    durationSeconds,
    totalDurationSeconds: durationSeconds,
    rate,
    fee,
    totalPrepayment,
    prepaymentSun: prepaymentSun.toString(),
    quotedPrepaymentTrx,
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
 * durationSeconds in the returned estimate reflects the ADDITIVE additionalDurationSeconds
 * (matching rentEnergy's input contract); totalDurationSeconds holds existing + additional.
 */
export async function calculateRenewalPrice(
  energyAmount: number,
  existingTrxAmount: number,
  existingSecurityDeposit: number,
  existingRemainingSeconds: number,
  additionalDurationSeconds = 0,
  network = "mainnet",
): Promise<RenewalPriceEstimate> {
  if (!Number.isFinite(energyAmount) || energyAmount < 0) {
    throw new Error("energyAmount must be a non-negative finite number");
  }
  if (!Number.isFinite(existingTrxAmount) || existingTrxAmount < 0) {
    throw new Error("existingTrxAmount must be a non-negative finite number");
  }
  if (!Number.isFinite(existingSecurityDeposit) || existingSecurityDeposit < 0) {
    throw new Error("existingSecurityDeposit must be a non-negative finite number");
  }
  if (!Number.isFinite(existingRemainingSeconds) || existingRemainingSeconds < 0) {
    throw new Error("existingRemainingSeconds must be a non-negative finite number");
  }
  if (!Number.isFinite(additionalDurationSeconds) || additionalDurationSeconds < 0) {
    throw new Error("additionalDurationSeconds must be a non-negative finite number");
  }

  const dashboard = await getEnergyRentalDashboard(network);
  const params = await getEnergyRentalParams(network);

  if (params.rentPaused) {
    throw new Error("Energy rental is currently paused");
  }

  const energyStakePerTrx = parseFinitePositive(dashboard.energyStakePerTrx);
  if (energyStakePerTrx === null) {
    throw new Error("Invalid energyStakePerTrx from dashboard");
  }

  // New TRX to add (incremental)
  const newTrxAmount = energyAmount > 0 ? Math.ceil(energyAmount / energyStakePerTrx) : 0;
  if (newTrxAmount > params.maxRentable) {
    throw new Error(
      `Requested additional ${newTrxAmount} TRX exceeds max rentable ${params.maxRentable.toFixed(2)} TRX`,
    );
  }
  const totalTrxAmount = newTrxAmount + existingTrxAmount;

  // Rate is based on the NEW/incremental amount
  const rateInfo = await getRentalRate(newTrxAmount, network);
  const rate = rateInfo.effectiveRate;
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Invalid non-positive energy rental rate (${rate}) on ${network}`);
  }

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
  const prepaymentSun = computePrepaymentSun(renewalPrepayment);
  const quotedPrepaymentTrx = Number(prepaymentSun) / TRX_PRECISION;

  return {
    energyAmount,
    trxAmount: newTrxAmount,
    durationSeconds: additionalDurationSeconds,
    totalDurationSeconds: totalSeconds,
    rate,
    fee,
    totalPrepayment: renewalPrepayment,
    prepaymentSun: prepaymentSun.toString(),
    quotedPrepaymentTrx,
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
  resumedFromCursor: boolean;
  reachedEnd: boolean;
  cursor: string | null;
  pagesScanned: number;
  unverifiedEvents: number;
  unverifiedPairs: number;
  unverifiedPairAddresses?: Array<{ renter: string; receiver: string }>;
  error?: string;
}

function extractNextEventPage(
  meta: any,
  baseEventUrl: string,
  allowedOrigin: string,
  allowedPathname: string,
): { nextUrl: string | null; nextCursor: string | null; error?: string } {
  if (meta !== undefined && meta !== null && (typeof meta !== "object" || Array.isArray(meta))) {
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned a malformed non-object meta payload",
    };
  }

  const hasFingerprintProp = meta?.fingerprint !== undefined && meta?.fingerprint !== null;
  if (hasFingerprintProp && typeof meta.fingerprint !== "string") {
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned a non-string pagination fingerprint",
    };
  }
  const rawFingerprint =
    typeof meta?.fingerprint === "string" && meta.fingerprint.trim()
      ? meta.fingerprint.trim()
      : null;

  if (meta?.links !== undefined && meta?.links !== null && (typeof meta.links !== "object" || Array.isArray(meta.links))) {
    if (rawFingerprint) {
      return {
        nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(rawFingerprint)}`,
        nextCursor: rawFingerprint,
      };
    }
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned a malformed non-object meta.links payload",
    };
  }

  const hasNextLinkProp = meta?.links?.next !== undefined && meta?.links?.next !== null;
  if (hasNextLinkProp && typeof meta.links.next !== "string") {
    if (rawFingerprint) {
      return {
        nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(rawFingerprint)}`,
        nextCursor: rawFingerprint,
      };
    }
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned a non-string meta.links.next value",
    };
  }
  const rawNextLink =
    typeof meta?.links?.next === "string" && meta.links.next.trim()
      ? meta.links.next.trim()
      : null;

  if (hasNextLinkProp && !rawNextLink) {
    if (rawFingerprint) {
      return {
        nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(rawFingerprint)}`,
        nextCursor: rawFingerprint,
      };
    }
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned an empty meta.links.next value without a fingerprint",
    };
  }

  if (rawNextLink) {
    try {
      const parsed = new URL(rawNextLink, baseEventUrl);
      const isTrustedEndpoint =
        parsed.origin === allowedOrigin &&
        parsed.pathname === allowedPathname &&
        (!parsed.searchParams.has("event_name") || parsed.searchParams.get("event_name") === "RentResource") &&
        (!parsed.searchParams.has("only_confirmed") || parsed.searchParams.get("only_confirmed") === "true");

      if (isTrustedEndpoint) {
        const linkFingerprint = parsed.searchParams.get("fingerprint")?.trim() || rawFingerprint;
        // Prefer reconstructing from baseEventUrl whenever a fingerprint is available so query guards
        // (event_name=RentResource, only_confirmed=true, limit=200) are never altered.
        if (linkFingerprint) {
          return {
            nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(linkFingerprint)}`,
            nextCursor: linkFingerprint,
          };
        }
        if (
          parsed.searchParams.get("event_name") === "RentResource" &&
          parsed.searchParams.get("only_confirmed") === "true" &&
          parsed.toString() !== baseEventUrl
        ) {
          return {
            nextUrl: parsed.toString(),
            nextCursor: parsed.toString(),
          };
        }
      }
    } catch {
      // Fall through to fail-closed error below (never treat an unparseable next link as stream end)
    }
    // meta.links.next was present (indicating more pages exist), yet unusable/untrusted.
    // Never extract a fingerprint from a cross-origin/tampered link and never treat it as end-of-stream.
    return {
      nextUrl: null,
      nextCursor: null,
      error: "TronGrid returned an unusable or untrusted next-page link",
    };
  }

  if (rawFingerprint) {
    return {
      nextUrl: `${baseEventUrl}&fingerprint=${encodeURIComponent(rawFingerprint)}`,
      nextCursor: rawFingerprint,
    };
  }

  return { nextUrl: null, nextCursor: null };
}

function resolveStartEventUrl(
  cursor: string | undefined,
  baseEventUrl: string,
  allowedOrigin: string,
  allowedPathname: string,
): string {
  const trimmed = typeof cursor === "string" ? cursor.trim() : "";
  if (!trimmed) return baseEventUrl;

  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed, baseEventUrl);
    } catch {
      throw new Error("Invalid eventCursor URL format");
    }
    if (parsed.origin !== allowedOrigin || parsed.pathname !== allowedPathname) {
      throw new Error("Invalid eventCursor: URL must match the network TronGrid contract events endpoint");
    }
    if (
      (parsed.searchParams.has("event_name") && parsed.searchParams.get("event_name") !== "RentResource") ||
      (parsed.searchParams.has("only_confirmed") && parsed.searchParams.get("only_confirmed") !== "true")
    ) {
      throw new Error("Invalid eventCursor: URL must preserve event_name=RentResource and only_confirmed=true");
    }
    const fp = parsed.searchParams.get("fingerprint")?.trim();
    if (fp) {
      return `${baseEventUrl}&fingerprint=${encodeURIComponent(fp)}`;
    }
    if (
      parsed.searchParams.get("event_name") !== "RentResource" ||
      parsed.searchParams.get("only_confirmed") !== "true"
    ) {
      throw new Error("Invalid eventCursor: URL must preserve event_name=RentResource and only_confirmed=true");
    }
    return parsed.toString();
  }

  return `${baseEventUrl}&fingerprint=${encodeURIComponent(trimmed)}`;
}

/**
 * Fallback: scan RentResource events from the market contract via TronGrid v1 API
 * with fingerprint/next-link pagination, then verify each candidate pair on-chain.
 * Explicitly reports scan completeness, resumed-slice state, next cursor, and unverified pairs.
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

  const allowedPathname = `/v1/contracts/${marketAddress}/events`;
  const baseEventUrl =
    `${networkConfig.fullNode}${allowedPathname}` +
    `?event_name=RentResource&only_confirmed=true&limit=200`;
  const allowedOrigin = new URL(networkConfig.fullNode).origin;
  const resumedFromCursor = Boolean(options.cursor && options.cursor.trim());

  let currentUrl: string | null = resolveStartEventUrl(
    options.cursor,
    baseEventUrl,
    allowedOrigin,
    allowedPathname,
  );
  const seenUrls = new Set<string>();
  const candidatePairs = new Map<
    string,
    { renter: string; receiver: string; isRenter: boolean; isReceiver: boolean }
  >();

  let pagesScanned = 0;
  let unverifiedEvents = 0;
  let reachedStreamEnd = false;
  let nextCursor: string | null = null;
  let scanError: string | undefined;

  const toB58 = (hex: string): string => {
    const trimmed = hex.trim();
    if (TRON_ADDRESS_RE.test(trimmed)) return trimmed;
    const cleanHex = trimmed.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{40}$|^[4][1][0-9a-fA-F]{40}$/.test(cleanHex)) {
      throw new Error(`Invalid event address hex: ${trimmed}`);
    }
    const tronHex = cleanHex.length === 42 && cleanHex.startsWith("41") ? cleanHex : "41" + cleanHex;
    const fromHexFn =
      typeof tronWeb.address?.fromHex === "function"
        ? (h: string) => tronWeb.address.fromHex(h)
        : (h: string) => TronWeb.address.fromHex(h);
    const b58 = fromHexFn(tronHex);
    if (typeof b58 !== "string" || !TRON_ADDRESS_RE.test(b58)) {
      throw new Error(`Decoded invalid TRON address from event: ${trimmed}`);
    }
    return b58;
  };

  while (currentUrl) {
    if (seenUrls.has(currentUrl)) {
      scanError = "TronGrid event pagination returned a repeated cursor";
      nextCursor = null;
      break;
    }
    if (pagesScanned >= maxPages) {
      break;
    }
    seenUrls.add(currentUrl);

    try {
      const apiKey = !isNileNetwork(network) ? process.env.TRONGRID_API_KEY : undefined;
      const resp = apiKey
        ? await fetchWithTimeout(currentUrl, { headers: { "TRON-PRO-API-KEY": apiKey } })
        : await fetchWithTimeout(currentUrl);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from TronGrid events API`);
      }
      const json = await resp.json();
      if (!json || json.success !== true || !Array.isArray(json.data)) {
        throw new Error("TronGrid events API returned an unsuccessful or malformed payload");
      }

      pagesScanned += 1;

      for (const event of json.data) {
        if (!event || typeof event !== "object") {
          unverifiedEvents += 1;
          continue;
        }
        if ((event as any).event_name !== undefined && (event as any).event_name !== "RentResource") {
          unverifiedEvents += 1;
          continue;
        }
        const result = (event as any).result;
        if (!result || typeof result !== "object") {
          unverifiedEvents += 1;
          continue;
        }
        const renterHex = result.renter || result._renter || result["0"];
        const receiverHex = result.receiver || result._receiver || result["1"];
        if (typeof renterHex !== "string" || !renterHex.trim() || typeof receiverHex !== "string" || !receiverHex.trim()) {
          unverifiedEvents += 1;
          continue;
        }

        let renterB58: string;
        let receiverB58: string;
        try {
          renterB58 = toB58(renterHex);
          receiverB58 = toB58(receiverHex);
        } catch {
          unverifiedEvents += 1;
          continue;
        }

        const wantRenter = options.roleFilter !== "receiver";
        const wantReceiver = options.roleFilter !== "renter";
        const isRenter = wantRenter && renterB58 === address && !options.excludeRenterReceivers?.has(receiverB58);
        const isReceiver = wantReceiver && receiverB58 === address && !options.excludeReceiverRenters?.has(renterB58);
        if (!isRenter && !isReceiver) continue;

        const pairKey = `${renterB58}-${receiverB58}`;
        if (!candidatePairs.has(pairKey)) {
          candidatePairs.set(pairKey, {
            renter: renterB58,
            receiver: receiverB58,
            isRenter,
            isReceiver,
          });
        }
      }

      const nextPage = extractNextEventPage(json.meta, baseEventUrl, allowedOrigin, allowedPathname);
      if (nextPage.error) {
        scanError = nextPage.error;
        nextCursor = null;
        currentUrl = null;
        break;
      }
      if (!nextPage.nextUrl) {
        reachedStreamEnd = true;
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
      resumedFromCursor,
      reachedEnd: false,
      cursor: options.cursor ?? null,
      pagesScanned: 0,
      unverifiedEvents: 0,
      unverifiedPairs: 0,
      error: scanError,
    };
  }

  // Verify each unique candidate pair once on-chain; track verification failures instead of dropping silently.
  const unverifiedPairAddresses: Array<{ renter: string; receiver: string }> = [];
  const activeRenterOrders: any[] = [];
  const activeReceiverOrders: any[] = [];

  await Promise.all(
    Array.from(candidatePairs.values()).map(async (pair) => {
      try {
        const info = await getRentInfo(pair.renter, pair.receiver, network);
        if (info.hasActiveRental) {
          const order = {
            renter: pair.renter,
            receiver: pair.receiver,
            rentBalance: info.rentBalance,
            securityDeposit: info.securityDeposit,
            hasActiveRental: true,
            source: "on-chain-event-scan",
          };
          if (pair.isRenter) activeRenterOrders.push(order);
          if (pair.isReceiver) activeReceiverOrders.push(order);
        }
      } catch (error: any) {
        unverifiedPairAddresses.push({ renter: pair.renter, receiver: pair.receiver });
        logEnergyRentalFallback(
          `Failed to verify candidate rental pair ${pair.renter} -> ${pair.receiver}: ${error?.message || String(error)}`,
        );
      }
    }),
  );

  const unverifiedPairs = unverifiedPairAddresses.length;
  const reachedEnd = reachedStreamEnd && !scanError && unverifiedPairs === 0 && unverifiedEvents === 0;
  // A resumed slice only covers events from options.cursor onward, so it is never a complete global snapshot.
  const complete = !resumedFromCursor && reachedEnd;

  return {
    orders: activeRenterOrders,
    receiverOrders: activeReceiverOrders,
    complete,
    completeness: complete ? "complete" : "incomplete",
    resumedFromCursor,
    reachedEnd,
    cursor: reachedStreamEnd && !scanError ? null : nextCursor,
    pagesScanned,
    unverifiedEvents,
    unverifiedPairs,
    ...(unverifiedPairs > 0 ? { unverifiedPairAddresses } : {}),
    ...(scanError ? { error: scanError } : {}),
  };
}

/**
 * Get user's rental orders.
 * Strategy:
 * 1. On mainnet (when eventCursor is not supplied), query the indexed JustLend backend API directly.
 *    A valid empty backend response returns directly from backend-api without launching a contradictory scan.
 * 2. On Nile (no public backend API), when eventCursor is supplied, or when the mainnet backend API fails/returns
 *    malformed data, run paginated on-chain RentResource event scanning.
 * 3. Explicitly report source, completeness, cursor, and resumed-slice metadata;
 *    never treat a resumed slice's length as a global total, never let an empty API override an incomplete scan,
 *    and throw when order state cannot be determined.
 */
const CONTINUATION_CURSOR_PREFIX = "evtcur:v1:";
const MEMORY_CURSOR_PREFIX = "evtcur:m1:";
const MAX_CONTINUATION_CURSOR_LEN = 131_072;
const MAX_MEMORY_CURSORS = 64;
const MEMORY_CURSOR_TTL_MS = 15 * 60 * 1000; // 15 minutes

interface EventContinuationCursorPayload {
  v: 1;
  addr: string;
  net: "mainnet" | "nile";
  type: "renter" | "receiver" | "all";
  /** Counterparty receiver addresses for pending renter orders (renter === addr). */
  pr: string[];
  /** Counterparty renter addresses for pending receiver orders (receiver === addr). */
  pv: string[];
  /** Counterparty receiver addresses already emitted in earlier slices for cross-batch deduplication. */
  sr?: string[];
  /** Counterparty renter addresses already emitted in earlier slices for cross-batch deduplication. */
  sv?: string[];
  next: string | null;
  done: boolean;
  ue: number;
  up: number;
}

interface DecodedEventContinuationCursorPayload extends EventContinuationCursorPayload {
  sr: string[];
  sv: string[];
}

const memoryContinuationCursors = new Map<
  string,
  { payload: EventContinuationCursorPayload; expiresAt: number }
>();

function pruneMemoryContinuationCursors(now = Date.now()): void {
  for (const [token, entry] of memoryContinuationCursors.entries()) {
    if (entry.expiresAt <= now) {
      memoryContinuationCursors.delete(token);
    }
  }
  while (memoryContinuationCursors.size > MAX_MEMORY_CURSORS) {
    const oldestKey = memoryContinuationCursors.keys().next().value;
    if (oldestKey === undefined) break;
    memoryContinuationCursors.delete(oldestKey);
  }
}

function encodeContinuationCursor(payload: EventContinuationCursorPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const stateless = `${CONTINUATION_CURSOR_PREFIX}${encoded}`;
  if (stateless.length <= MAX_CONTINUATION_CURSOR_LEN) {
    return stateless;
  }
  // Spill over very large order sets into a bounded in-memory LRU/TTL handle so the server
  // never emits a continuation cursor that decodeContinuationCursor would reject for length.
  const now = Date.now();
  pruneMemoryContinuationCursors(now);
  const token = randomBytes(16).toString("hex");
  memoryContinuationCursors.set(token, {
    payload,
    expiresAt: now + MEMORY_CURSOR_TTL_MS,
  });
  pruneMemoryContinuationCursors(now);
  return `${MEMORY_CURSOR_PREFIX}${token}`;
}

function decodeContinuationCursor(
  rawCursor: string,
  expectedAddress: string,
  expectedNetwork: "mainnet" | "nile",
  expectedType: "renter" | "receiver" | "all",
  baseEventUrl: string,
  allowedOrigin: string,
  allowedPathname: string,
): DecodedEventContinuationCursorPayload {
  if (rawCursor.length > MAX_CONTINUATION_CURSOR_LEN) {
    throw new Error("Invalid eventCursor: continuation cursor exceeds maximum length");
  }

  let parsed: any;
  if (rawCursor.startsWith(MEMORY_CURSOR_PREFIX)) {
    const token = rawCursor.slice(MEMORY_CURSOR_PREFIX.length);
    if (!/^[0-9a-f]{32}$/.test(token)) {
      throw new Error("Invalid eventCursor: malformed memory continuation cursor token");
    }
    const now = Date.now();
    pruneMemoryContinuationCursors(now);
    const entry = memoryContinuationCursors.get(token);
    if (!entry || entry.expiresAt <= now) {
      memoryContinuationCursors.delete(token);
      throw new Error("Invalid eventCursor: continuation cursor expired or unknown; restart from page=0");
    }
    // Refresh insertion order for true LRU eviction
    memoryContinuationCursors.delete(token);
    memoryContinuationCursors.set(token, entry);
    parsed = entry.payload;
  } else {
    const encoded = rawCursor.slice(CONTINUATION_CURSOR_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new Error("Invalid eventCursor: malformed continuation cursor encoding");
    }
    try {
      parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      throw new Error("Invalid eventCursor: failed to decode continuation cursor JSON");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.v !== 1) {
    throw new Error("Invalid eventCursor: unsupported continuation cursor version");
  }
  if (parsed.addr !== expectedAddress) {
    throw new Error("Invalid eventCursor: cursor address does not match queried address");
  }
  if (parsed.net !== expectedNetwork) {
    throw new Error("Invalid eventCursor: cursor network does not match queried network");
  }
  if (parsed.type !== expectedType) {
    throw new Error("Invalid eventCursor: cursor role filter does not match queried type");
  }
  if (
    !Array.isArray(parsed.pr) ||
    !Array.isArray(parsed.pv) ||
    (parsed.sr !== undefined && !Array.isArray(parsed.sr)) ||
    (parsed.sv !== undefined && !Array.isArray(parsed.sv)) ||
    typeof parsed.done !== "boolean"
  ) {
    throw new Error("Invalid eventCursor: malformed continuation cursor structure");
  }

  const ue = parseNonNegativeInteger(parsed.ue);
  const up = parseNonNegativeInteger(parsed.up);
  if (ue === null || up === null) {
    throw new Error("Invalid eventCursor: malformed unverified counts");
  }

  const validateAddresses = (entries: unknown[]): string[] => {
    const out: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== "string" || !TRON_ADDRESS_RE.test(entry)) {
        throw new Error("Invalid eventCursor: malformed pending order counterparty address");
      }
      out.push(entry);
    }
    return out;
  };

  const sr = parsed.sr !== undefined ? Array.from(new Set(validateAddresses(parsed.sr))) : [];
  const sv = parsed.sv !== undefined ? Array.from(new Set(validateAddresses(parsed.sv))) : [];
  const srSet = new Set(sr);
  const svSet = new Set(sv);
  const pr = Array.from(new Set(validateAddresses(parsed.pr))).filter((entry) => !srSet.has(entry));
  const pv = Array.from(new Set(validateAddresses(parsed.pv))).filter((entry) => !svSet.has(entry));

  if (expectedType === "renter" && (pv.length > 0 || sv.length > 0)) {
    throw new Error("Invalid eventCursor: unexpected receiver pairs for type='renter'");
  }
  if (expectedType === "receiver" && (pr.length > 0 || sr.length > 0)) {
    throw new Error("Invalid eventCursor: unexpected renter pairs for type='receiver'");
  }

  let next: string | null = null;
  if (parsed.next !== null) {
    if (typeof parsed.next !== "string" || !parsed.next.trim()) {
      throw new Error("Invalid eventCursor: malformed next cursor inside continuation payload");
    }
    const trimmedNext = parsed.next.trim();
    // Validate nested TronGrid cursor immediately so cross-origin/tampered URLs cannot be smuggled inside continuation cursors
    resolveStartEventUrl(trimmedNext, baseEventUrl, allowedOrigin, allowedPathname);
    next = trimmedNext;
  }

  if (pr.length === 0 && pv.length === 0 && next === null) {
    throw new Error("Invalid eventCursor: continuation cursor has no pending items or next event page");
  }

  return {
    v: 1,
    addr: expectedAddress,
    net: expectedNetwork,
    type: expectedType,
    pr,
    pv,
    sr,
    sv,
    next,
    done: parsed.done,
    ue,
    up,
  };
}

export async function getUserRentalOrders(
  address: string,
  type: "renter" | "receiver" | "all" = "all",
  page = 0,
  pageSize = 10,
  network = "mainnet",
  options: EventScanOptions = {},
) {
  validateTronAddress(address, "address");
  if (!Number.isInteger(page) || page < 0) {
    throw new Error("page must be a non-negative integer");
  }
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error("pageSize must be a positive integer");
  }

  let apiError: string | undefined;
  const normalizedCursor = typeof options.cursor === "string" ? options.cursor.trim() : "";
  const canonicalNetwork: "mainnet" | "nile" = isNileNetwork(network) ? "nile" : "mainnet";
  let eventScanCursor: string | undefined = normalizedCursor || undefined;
  let priorSeenRenterReceivers: string[] = [];
  let priorSeenReceiverRenters: string[] = [];
  let priorUnverifiedEvents = 0;
  let priorUnverifiedPairs = 0;
  let resumedFromContinuationCursor = false;

  // Serve buffered continuation cursors (`evtcur:v1:...` or `evtcur:m1:...`) directly by verifying
  // the next `pageSize` pending pairs on-chain — without re-querying a drifting descending TronGrid
  // window, without depending on matching `pageSize` across calls, and without echoing unverified
  // global totals from a client-supplied cursor (`total` / `receiverTotal` are always `null`).
  // When all buffered pairs are drained and `next` remains, advance to TronGrid with `sr`/`sv`
  // exclusion sets so pairs already emitted in earlier batches are never duplicated across batches.
  if (
    normalizedCursor.startsWith(CONTINUATION_CURSOR_PREFIX) ||
    normalizedCursor.startsWith(MEMORY_CURSOR_PREFIX)
  ) {
    const addrs = getJustLendAddresses(network);
    const networkConfig = getNetworkConfig(network);
    const allowedPathname = `/v1/contracts/${addrs.strx.market}/events`;
    const baseEventUrl =
      `${networkConfig.fullNode}${allowedPathname}` +
      `?event_name=RentResource&only_confirmed=true&limit=200`;
    const allowedOrigin = new URL(networkConfig.fullNode).origin;

    const decoded = decodeContinuationCursor(
      normalizedCursor,
      address,
      canonicalNetwork,
      type,
      baseEventUrl,
      allowedOrigin,
      allowedPathname,
    );

    if (decoded.pr.length > 0 || decoded.pv.length > 0) {
      const batchRenterReceivers = decoded.pr.slice(0, pageSize);
      const remainingRenterReceivers = decoded.pr.slice(pageSize);
      const batchReceiverRenters = decoded.pv.slice(0, pageSize);
      const remainingReceiverRenters = decoded.pv.slice(pageSize);

      // Deduplicate on-chain getRentInfo calls when a self-rental appears in both batches
      const uniqueBatchPairs = new Map<string, [string, string]>();
      for (const receiver of batchRenterReceivers) {
        uniqueBatchPairs.set(`${address}-${receiver}`, [address, receiver]);
      }
      for (const renter of batchReceiverRenters) {
        uniqueBatchPairs.set(`${renter}-${address}`, [renter, address]);
      }

      const verifiedOrdersByKey = new Map<string, any>();
      const unverifiedPairAddresses: Array<{ renter: string; receiver: string }> = [];

      await Promise.all(
        Array.from(uniqueBatchPairs.entries()).map(async ([key, [renter, receiver]]) => {
          try {
            const info = await getRentInfo(renter, receiver, network);
            if (info.hasActiveRental) {
              verifiedOrdersByKey.set(key, {
                renter,
                receiver,
                rentBalance: info.rentBalance,
                securityDeposit: info.securityDeposit,
                hasActiveRental: true,
                source: "on-chain-event-scan",
              });
            }
          } catch (error: any) {
            unverifiedPairAddresses.push({ renter, receiver });
            logEnergyRentalFallback(
              `Failed to verify continuation rental pair ${renter} -> ${receiver}: ${error?.message || String(error)}`,
            );
          }
        }),
      );

      const verifiedRenterOrders = batchRenterReceivers
        .map((receiver) => verifiedOrdersByKey.get(`${address}-${receiver}`))
        .filter(Boolean);
      const verifiedReceiverOrders = batchReceiverRenters
        .map((renter) => verifiedOrdersByKey.get(`${renter}-${address}`))
        .filter(Boolean);

      const hasRemainingBuffered = remainingRenterReceivers.length > 0 || remainingReceiverRenters.length > 0;
      const totalUnverifiedPairs = decoded.up + unverifiedPairAddresses.length;
      const mergedSeenRenterReceivers = Array.from(
        new Set([...decoded.sr, ...verifiedRenterOrders.map((o: any) => o.receiver)]),
      );
      const mergedSeenReceiverRenters = Array.from(
        new Set([...decoded.sv, ...verifiedReceiverOrders.map((o: any) => o.renter)]),
      );
      const hasContinuationState =
        mergedSeenRenterReceivers.length > 0 ||
        mergedSeenReceiverRenters.length > 0 ||
        decoded.ue > 0 ||
        totalUnverifiedPairs > 0;

      const nextCursor =
        hasRemainingBuffered || (decoded.next !== null && hasContinuationState)
          ? encodeContinuationCursor({
              v: 1,
              addr: decoded.addr,
              net: decoded.net,
              type: decoded.type,
              pr: remainingRenterReceivers,
              pv: remainingReceiverRenters,
              sr: mergedSeenRenterReceivers,
              sv: mergedSeenReceiverRenters,
              next: decoded.next,
              done: decoded.done,
              ue: decoded.ue,
              up: totalUnverifiedPairs,
            })
          : decoded.next;

      const reachedEnd =
        !hasRemainingBuffered && decoded.done && decoded.next === null && decoded.ue === 0 && totalUnverifiedPairs === 0;

      const continuationWarning = hasRemainingBuffered
        ? `Continuation slice bounded to pageSize (${pageSize}); total/receiverTotal are null because only this slice was verified on-chain. Pass cursor to fetch remaining buffered orders and merge across slices (deduplicate by (renter, receiver) per role list).`
        : nextCursor
          ? "Buffered orders from the previous event window have been delivered (total/receiverTotal are null); pass cursor to continue scanning earlier TronGrid events (already-emitted pairs are tracked for cross-batch deduplication; callers merging raw cursors should also deduplicate by (renter, receiver) per role list)."
          : reachedEnd
            ? "Resumed from eventCursor and reached the end of the event stream. Results cover only this continuation slice (total/receiverTotal are null); merge with earlier slices (deduplicating by (renter, receiver) per role list) to determine global totals."
            : "Resumed from eventCursor; some events or pairs could not be verified on-chain (total/receiverTotal are null). Merge with earlier slices (deduplicating by (renter, receiver) per role list) or query get_energy_rent_info directly.";

      return {
        total: null,
        receiverTotal: null,
        scannedOrderCount: verifiedRenterOrders.length,
        scannedReceiverOrderCount: verifiedReceiverOrders.length,
        orders: verifiedRenterOrders,
        receiverOrders: verifiedReceiverOrders,
        source: "on-chain-event-scan" as const,
        complete: false,
        completeness: "incomplete" as DataCompleteness,
        eventScanComplete: false,
        hasMore: Boolean(nextCursor),
        ...(hasRemainingBuffered ? { truncatedInSlice: true } : {}),
        page,
        pageSize,
        isResumedSlice: true,
        reachedEnd,
        cursor: nextCursor,
        pagesScanned: 0,
        unverifiedEvents: decoded.ue,
        unverifiedPairs: totalUnverifiedPairs,
        ...(unverifiedPairAddresses.length > 0 ? { unverifiedPairAddresses } : {}),
        warning: continuationWarning,
      };
    }

    // Buffered pairs are already drained; advance to the next TronGrid event window while skipping
    // counterparties already emitted in earlier batches.
    resumedFromContinuationCursor = true;
    eventScanCursor = decoded.next!;
    priorSeenRenterReceivers = decoded.sr;
    priorSeenReceiverRenters = decoded.sv;
    priorUnverifiedEvents = decoded.ue;
    priorUnverifiedPairs = decoded.up;
  }

  if (!normalizedCursor && !isNileNetwork(network)) {
    const apiHost = getApiHost(network);
    const params = new URLSearchParams({
      rentType: "1",
      orderBy: "0",
      page: String(page),
      pageSize: String(pageSize),
      renter: address,
      receiver: address,
    });

    try {
      const resp = await fetchWithTimeout(`${apiHost}/strx/rent/allOrderList?${params}`);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from rental order API`);
      }
      const json = await resp.json();
      if (!json || json.code !== 0) {
        throw new Error(`API returned code ${json?.code ?? "malformed"}`);
      }

      const data = json.data;
      if (
        !data ||
        typeof data !== "object" ||
        !Array.isArray(data.orders) ||
        !Array.isArray(data.receiverOrders)
      ) {
        throw new Error("Rental order API returned missing orders/receiverOrders arrays");
      }

      const renterOrders: any[] = data.orders;
      const receiverOrders: any[] = data.receiverOrders;

      const parsedApiTotal = parseNonNegativeInteger(data.total);
      const parsedApiReceiverTotal = parseNonNegativeInteger(data.receiverTotal);
      const invalidRenterTotal = parsedApiTotal === null;
      const invalidReceiverTotal = parsedApiReceiverTotal === null;
      const malformedReceiverTotal = data.receiverTotal !== undefined && invalidReceiverTotal;
      const hasInvalidRelevantTotal =
        type === "renter"
          ? invalidRenterTotal || malformedReceiverTotal
          : invalidRenterTotal || invalidReceiverTotal;

      // Reject inconsistent backend pagination:
      // 1. Empty page when total claims orders exist at this offset (check orders on page 0 for type='receiver' too,
      //    because self-rental detection relies on page 0 of orders).
      // 2. Understated total smaller than the offset + returned rows.
      // 3. Oversized page returning more rows than requested pageSize.
      if (
        ((type !== "receiver" || page === 0) &&
          parsedApiTotal !== null &&
          page * pageSize < parsedApiTotal &&
          renterOrders.length === 0) ||
        (type !== "renter" &&
          parsedApiReceiverTotal !== null &&
          page * pageSize < parsedApiReceiverTotal &&
          receiverOrders.length === 0) ||
        (parsedApiTotal !== null &&
          renterOrders.length > 0 &&
          parsedApiTotal < page * pageSize + renterOrders.length) ||
        (type !== "renter" &&
          parsedApiReceiverTotal !== null &&
          receiverOrders.length > 0 &&
          parsedApiReceiverTotal < page * pageSize + receiverOrders.length) ||
        ((type !== "receiver" || page === 0) && renterOrders.length > pageSize) ||
        (type !== "renter" && receiverOrders.length > pageSize)
      ) {
        throw new Error(
          `Rental order API returned inconsistent pagination on page ${page} ` +
          `(total=${parsedApiTotal}, orders=${renterOrders.length}, receiverTotal=${parsedApiReceiverTotal}, receiverOrders=${receiverOrders.length}, pageSize=${pageSize})`,
        );
      }

      // Raw backend pagination boundaries (evaluated BEFORE any self-rental merge so page sizes are never distorted).
      const hasMoreRenterRaw =
        parsedApiTotal === null
          ? renterOrders.length >= pageSize
          : (page + 1) * pageSize < parsedApiTotal ||
            (renterOrders.length > 0 && page * pageSize + renterOrders.length < parsedApiTotal);
      const hasMoreReceiverRaw =
        parsedApiReceiverTotal === null
          ? receiverOrders.length >= pageSize
          : (page + 1) * pageSize < parsedApiReceiverTotal ||
            (receiverOrders.length > 0 && page * pageSize + receiverOrders.length < parsedApiReceiverTotal);

      // Self-rentals (renter === receiver === address) can only be safely deduplicated and merged into receiverOrders
      // when BOTH backend totals are valid non-negative integers, BOTH backend lists fit on page 0,
      // AND the merged receiver list STILL fits within pageSize.
      // When parsedApiTotal === 0 and renterOrders is empty, zero renter orders exist so no self-rental can exist.
      const noPossibleSelfRentals = parsedApiTotal === 0 && renterOrders.length === 0;
      const bothBackendListsSinglePage =
        page === 0 &&
        !invalidRenterTotal &&
        !invalidReceiverTotal &&
        !hasMoreRenterRaw &&
        !hasMoreReceiverRaw;
      let resolvedReceiverOrders = receiverOrders;
      let selfRentalsMerged = noPossibleSelfRentals;
      let singlePageComplete = bothBackendListsSinglePage;
      let omittedSelfRentalsCount = 0;
      let mergedReceiverTotal: number | null = null;
      let mergeOverflowWarning: string | undefined;

      if (bothBackendListsSinglePage && type !== "renter") {
        const receiverKeys = new Set(
          receiverOrders
            .filter((o: any) => o && typeof o.renter === "string" && typeof o.receiver === "string")
            .map((o: any) => `${o.renter}-${o.receiver}`),
        );
        const seenSelfKeys = new Set<string>();
        const uniqueSelfRentals = renterOrders.filter((o: any) => {
          if (!o || typeof o.renter !== "string" || typeof o.receiver !== "string") return false;
          if (o.renter !== o.receiver || o.renter !== address) return false;
          const key = `${o.renter}-${o.receiver}`;
          if (receiverKeys.has(key) || seenSelfKeys.has(key)) return false;
          seenSelfKeys.add(key);
          return true;
        });

        const totalAfterMerge = receiverOrders.length + uniqueSelfRentals.length;
        mergedReceiverTotal = totalAfterMerge;
        if (totalAfterMerge <= pageSize) {
          resolvedReceiverOrders = [...receiverOrders, ...uniqueSelfRentals];
          selfRentalsMerged = true;
          singlePageComplete = true;
        } else {
          resolvedReceiverOrders = receiverOrders.slice(0, pageSize);
          selfRentalsMerged = false;
          singlePageComplete = false;
          omittedSelfRentalsCount = totalAfterMerge - resolvedReceiverOrders.length;
          mergeOverflowWarning =
            `Merged receiverOrders (${totalAfterMerge} items, including ${uniqueSelfRentals.length} self-rental(s)) ` +
            `exceeds pageSize (${pageSize}) and cannot fit on a single page; backend page 1 has no additional rows. ` +
            `Re-query with pageSize >= ${totalAfterMerge}, or query type='renter' / get_energy_rent_info(address, address) to read self-rentals.`;
        }
      }

      // Never fabricate total=0 or complete=true when the backend API omits or returns an invalid total
      // (e.g. negative numbers, NaN, or non-numeric strings) alongside empty lists.
      const effectiveTotal =
        parsedApiTotal !== null
          ? renterOrders.length > 0
            ? Math.max(parsedApiTotal, page * pageSize + renterOrders.length)
            : parsedApiTotal
          : null;
      const effectiveBackendReceiverTotal =
        parsedApiReceiverTotal !== null
          ? receiverOrders.length > 0
            ? Math.max(parsedApiReceiverTotal, page * pageSize + receiverOrders.length)
            : parsedApiReceiverTotal
          : null;
      // Report a numeric combined `receiverTotal` ONLY when self-rentals are provably accounted for
      // (either complete single-page merge within pageSize, or parsedApiTotal === 0 so no self-rental exists)
      // and `receiverTotal` itself is valid.
      // Otherwise report `receiverTotal: null` alongside stable `backendReceiverTotal` so paginating the same
      // batch never shrinks `receiverTotal` from a merged count (e.g. 2) down to an unmerged backend count (e.g. 1).
      const effectiveReceiverTotal =
        type === "renter"
          ? 0
          : parsedApiReceiverTotal === null
            ? null
            : noPossibleSelfRentals
              ? effectiveBackendReceiverTotal
              : selfRentalsMerged
                ? mergedReceiverTotal
                : null;

      const hasMore =
        type === "renter"
          ? hasMoreRenterRaw
          : type === "receiver"
            ? hasMoreReceiverRaw
            : hasMoreRenterRaw || hasMoreReceiverRaw;

      const complete = hasInvalidRelevantTotal
        ? false
        : type === "renter"
          ? page === 0 && !hasMoreRenterRaw
          : singlePageComplete;
      const completeness: DataCompleteness = complete ? "complete" : "incomplete";

      const invalidTotalFields: string[] = [];
      if (invalidRenterTotal) invalidTotalFields.push(`total=${String(data.total)}`);
      if (invalidReceiverTotal && (type !== "renter" || malformedReceiverTotal)) {
        invalidTotalFields.push(`receiverTotal=${String(data.receiverTotal)}`);
      }
      const invalidTotalWarning = hasInvalidRelevantTotal
        ? `Rental order API returned missing or invalid pagination total (${invalidTotalFields.join(", ")}); ` +
          `treating response as incomplete rather than claiming complete or zero orders. ` +
          `Verify known counterparties with get_energy_rent_info or retry.`
        : undefined;

      const selfRentalWarning =
        mergeOverflowWarning ||
        (type !== "renter" && !selfRentalsMerged && !invalidRenterTotal && !invalidReceiverTotal
          ? "Multi-page backend response: receiverOrders reflects backend receiverOrders only without cross-page self-rental merging (to prevent cross-page duplication or omission), so combined receiverTotal is null (see backendReceiverTotal for the unmerged backend index count). Query type='renter' or get_energy_rent_info(address, address) to verify any self-rental."
          : undefined);

      const backendWarning = [invalidTotalWarning, selfRentalWarning].filter(Boolean).join(" ") || undefined;

      if (type === "renter") {
        return {
          total: effectiveTotal,
          receiverTotal: 0,
          orders: renterOrders,
          receiverOrders: [],
          source: "backend-api" as const,
          complete,
          completeness,
          hasMore,
          page,
          pageSize,
          cursor: null,
          ...(backendWarning ? { warning: backendWarning } : {}),
        };
      }
      if (type === "receiver") {
        return {
          total: 0,
          receiverTotal: effectiveReceiverTotal,
          backendReceiverTotal: effectiveBackendReceiverTotal,
          ...(omittedSelfRentalsCount > 0 && mergedReceiverTotal !== null ? { mergedReceiverTotal } : {}),
          orders: [],
          receiverOrders: resolvedReceiverOrders,
          source: "backend-api" as const,
          complete,
          completeness,
          hasMore,
          selfRentalsMerged,
          ...(omittedSelfRentalsCount > 0 ? { omittedSelfRentalsCount } : {}),
          page,
          pageSize,
          cursor: null,
          ...(backendWarning ? { warning: backendWarning } : {}),
        };
      }

      return {
        total: effectiveTotal,
        receiverTotal: effectiveReceiverTotal,
        backendReceiverTotal: effectiveBackendReceiverTotal,
        ...(omittedSelfRentalsCount > 0 && mergedReceiverTotal !== null ? { mergedReceiverTotal } : {}),
        orders: renterOrders,
        receiverOrders: resolvedReceiverOrders,
        source: "backend-api" as const,
        complete,
        completeness,
        hasMore,
        selfRentalsMerged,
        ...(omittedSelfRentalsCount > 0 ? { omittedSelfRentalsCount } : {}),
        page,
        pageSize,
        cursor: null,
        ...(backendWarning ? { warning: backendWarning } : {}),
      };
    } catch (error: any) {
      apiError = error?.message || String(error);
      // Never switch from backend-api to on-chain-event-scan mid-pagination (page > 0):
      // backend `orderBy` ordering differs from deterministic event-scan ordering, so offset slicing
      // on a different source would duplicate orders already seen on earlier pages and omit others.
      if (page > 0) {
        throw new Error(
          `Failed to load user energy rental orders page ${page} on ${network}: backend API failed (${apiError}); ` +
          `refusing to switch to on-chain event scan mid-pagination because sort order differs and offset slicing ` +
          `would duplicate or omit orders. Retry when the backend API recovers, or restart from page=0 ` +
          `(or continue an event-scan sequence via eventCursor).`,
        );
      }
      logEnergyRentalFallback(`Rental order API unavailable (${apiError}); trying paginated on-chain discovery.`);
    }
  }

  // Fallback / Nile / Resumed cursor: paginated scan of contract events to discover active orders
  const eventOrders = await getOrdersFromContractEvents(address, network, {
    ...options,
    cursor: eventScanCursor,
    roleFilter: type,
    excludeRenterReceivers:
      priorSeenRenterReceivers.length > 0 ? new Set(priorSeenRenterReceivers) : undefined,
    excludeReceiverRenters:
      priorSeenReceiverRenters.length > 0 ? new Set(priorSeenReceiverRenters) : undefined,
  });

  if (eventOrders.completeness === "unknown") {
    throw new Error(
      `Failed to load user energy rental orders on ${network}; order state is unknown ` +
      `(backend API: ${apiError || (isNileNetwork(network) ? "skipped-on-nile" : "skipped-for-cursor")}; ` +
      `event scan: ${eventOrders.error || "unavailable"})`,
    );
  }

  const compareOrderPairs = (a: any, b: any): number => {
    const keyA = `${a?.renter ?? ""}-${a?.receiver ?? ""}`;
    const keyB = `${b?.renter ?? ""}-${b?.receiver ?? ""}`;
    return keyA.localeCompare(keyB);
  };
  const filteredRenterOrders =
    type === "receiver" ? [] : [...eventOrders.orders].sort(compareOrderPairs);
  const filteredReceiverOrders =
    type === "renter" ? [] : [...eventOrders.receiverOrders].sort(compareOrderPairs);

  if (eventOrders.complete) {
    const start = page * pageSize;
    const end = start + pageSize;
    const pagedRenterOrders = filteredRenterOrders.slice(start, end);
    const pagedReceiverOrders = filteredReceiverOrders.slice(start, end);
    const remainingRenterReceivers: string[] = filteredRenterOrders
      .slice(end)
      .map((o: any) => o.receiver);
    const remainingReceiverRenters: string[] = filteredReceiverOrders
      .slice(end)
      .map((o: any) => o.renter);
    const total = filteredRenterOrders.length;
    const receiverTotal = filteredReceiverOrders.length;
    const hasMoreRenter = remainingRenterReceivers.length > 0;
    const hasMoreReceiver = remainingReceiverRenters.length > 0;
    const hasMore =
      type === "renter"
        ? hasMoreRenter
        : type === "receiver"
          ? hasMoreReceiver
          : hasMoreRenter || hasMoreReceiver;
    const isCompleteSinglePage = page === 0 && !hasMore;

    // Emit an opaque continuation cursor containing the remaining counterparty addresses so follow-up calls
    // stay pinned to `on-chain-event-scan` and never skip orders even if optional `pageSize` changes/defaults.
    const nextCursor = hasMore
      ? encodeContinuationCursor({
          v: 1,
          addr: address,
          net: canonicalNetwork,
          type,
          pr: remainingRenterReceivers,
          pv: remainingReceiverRenters,
          sr: pagedRenterOrders.map((o: any) => o.receiver),
          sv: pagedReceiverOrders.map((o: any) => o.renter),
          next: null,
          done: true,
          ue: 0,
          up: 0,
        })
      : null;

    return {
      total,
      receiverTotal,
      orders: pagedRenterOrders,
      receiverOrders: pagedReceiverOrders,
      source: "on-chain-event-scan" as const,
      complete: isCompleteSinglePage,
      completeness: (isCompleteSinglePage ? "complete" : "incomplete") as DataCompleteness,
      eventScanComplete: true,
      hasMore,
      page,
      pageSize,
      isResumedSlice: false,
      reachedEnd: true,
      cursor: nextCursor,
      pagesScanned: eventOrders.pagesScanned,
      unverifiedEvents: 0,
      unverifiedPairs: 0,
    };
  }

  // An incomplete event scan without a continuation cursor cannot be deterministically sliced by offset `page > 0`;
  // never repeat page 0's partial results on subsequent offset pages.
  if (!normalizedCursor && page > 0) {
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
      eventScanComplete: false,
      hasMore: Boolean(eventOrders.cursor),
      page,
      pageSize,
      isResumedSlice: false,
      reachedEnd: eventOrders.reachedEnd,
      cursor: eventOrders.cursor,
      pagesScanned: eventOrders.pagesScanned,
      unverifiedEvents: eventOrders.unverifiedEvents,
      unverifiedPairs: eventOrders.unverifiedPairs,
      ...(eventOrders.unverifiedPairAddresses ? { unverifiedPairAddresses: eventOrders.unverifiedPairAddresses } : {}),
      ...(eventOrders.error ? { scanError: eventOrders.error } : {}),
      warning:
        `On-chain event scan did not complete, so offset pagination (page=${page}) cannot be applied without duplicating page 0 results. ` +
        `Restart from page=0 and paginate with eventCursor, or query get_energy_rent_info directly for known counterparties.`,
    };
  }

  // Bound returned arrays strictly to `pageSize` even on incomplete/resumed event scans.
  // When the scanned window contains more items than fit in `pageSize`, buffer the remaining discovered
  // counterparty addresses into an opaque continuation cursor (together with TronGrid's next cursor and
  // already-emitted counterparties `sr`/`sv`) so follow-up calls NEVER re-scan a drifting descending
  // TronGrid window, NEVER lose orders when other users emit new RentResource events, and NEVER duplicate
  // the same `(renter, receiver)` pair across TronGrid cursor batches.
  const pagedRenterSlice = filteredRenterOrders.slice(0, pageSize);
  const pagedReceiverSlice = filteredReceiverOrders.slice(0, pageSize);
  const remainingRenterReceivers: string[] = filteredRenterOrders
    .slice(pageSize)
    .map((o: any) => o.receiver);
  const remainingReceiverRenters: string[] = filteredReceiverOrders
    .slice(pageSize)
    .map((o: any) => o.renter);
  const hasMoreInSlice = remainingRenterReceivers.length > 0 || remainingReceiverRenters.length > 0;
  const totalUnverifiedEvents = priorUnverifiedEvents + eventOrders.unverifiedEvents;
  const totalUnverifiedPairs = priorUnverifiedPairs + eventOrders.unverifiedPairs;
  const mergedSeenRenterReceivers = Array.from(
    new Set([...priorSeenRenterReceivers, ...pagedRenterSlice.map((o: any) => o.receiver)]),
  );
  const mergedSeenReceiverRenters = Array.from(
    new Set([...priorSeenReceiverRenters, ...pagedReceiverSlice.map((o: any) => o.renter)]),
  );
  const hasContinuationState =
    mergedSeenRenterReceivers.length > 0 ||
    mergedSeenReceiverRenters.length > 0 ||
    totalUnverifiedEvents > 0 ||
    totalUnverifiedPairs > 0;
  const nextSliceCursor =
    hasMoreInSlice || (eventOrders.cursor !== null && hasContinuationState)
      ? encodeContinuationCursor({
          v: 1,
          addr: address,
          net: canonicalNetwork,
          type,
          pr: remainingRenterReceivers,
          pv: remainingReceiverRenters,
          sr: mergedSeenRenterReceivers,
          sv: mergedSeenReceiverRenters,
          next: eventOrders.cursor,
          done: eventOrders.reachedEnd,
          ue: totalUnverifiedEvents,
          up: totalUnverifiedPairs,
        })
      : eventOrders.cursor;
  const isResumedSlice = eventOrders.resumedFromCursor || resumedFromContinuationCursor;
  const reachedEnd =
    !hasMoreInSlice && eventOrders.reachedEnd && totalUnverifiedEvents === 0 && totalUnverifiedPairs === 0;

  const warning = hasMoreInSlice
    ? `On-chain event scan window returned more active orders than pageSize (${pageSize}); results were bounded to pageSize. Pass cursor as eventCursor to fetch remaining buffered orders from this window before advancing to later TronGrid events (already-emitted pairs are tracked for cross-batch deduplication; callers merging slices should deduplicate by (renter, receiver) per role list).`
    : isResumedSlice
      ? reachedEnd
        ? "Resumed from eventCursor and reached the end of the event stream. Results cover only the slice starting at eventCursor (total/receiverTotal are null); merge with earlier slices (deduplicating by (renter, receiver) per role list) to determine global totals."
        : nextSliceCursor
          ? "Resumed from eventCursor and scan did not reach the end or encountered unverified events/pairs. Results cover only a partial slice (total/receiverTotal are null); pass cursor to continue (already-emitted pairs are tracked for cross-batch deduplication) and merge all slices by (renter, receiver) per role list."
          : `Resumed from eventCursor and scan ended prematurely (${eventOrders.error || "unverified events/pairs"}); results cover only a partial slice (total/receiverTotal are null). Query get_energy_rent_info directly for known counterparties.`
      : totalUnverifiedEvents > 0
        ? `On-chain event scan encountered ${totalUnverifiedEvents} malformed or unparseable RentResource event(s) that could not be verified; cannot determine global totals or conclude there are no active orders. Query get_energy_rent_info directly for known counterparties.`
        : nextSliceCursor
          ? "On-chain event scan did not complete all pages or could not verify every candidate pair; cannot determine global totals or conclude there are no other active orders. Pass cursor as eventCursor to continue scanning (already-emitted pairs are deduplicated across continuation cursor batches; callers merging raw cursors should deduplicate by (renter, receiver) per role list) or query get_energy_rent_info directly."
          : `On-chain event scan could not verify completeness (${eventOrders.error || "unverified candidate pairs"}); cannot determine global totals or conclude there are no other active orders. Query get_energy_rent_info directly for known counterparties.`;

  return {
    total: null,
    receiverTotal: null,
    scannedOrderCount: filteredRenterOrders.length,
    scannedReceiverOrderCount: filteredReceiverOrders.length,
    orders: pagedRenterSlice,
    receiverOrders: pagedReceiverSlice,
    source: "on-chain-event-scan" as const,
    complete: false,
    completeness: "incomplete" as DataCompleteness,
    eventScanComplete: false,
    hasMore: Boolean(nextSliceCursor),
    ...(hasMoreInSlice ? { truncatedInSlice: true } : {}),
    page,
    pageSize,
    isResumedSlice,
    reachedEnd,
    cursor: nextSliceCursor,
    pagesScanned: eventOrders.pagesScanned,
    unverifiedEvents: totalUnverifiedEvents,
    unverifiedPairs: totalUnverifiedPairs,
    ...(eventOrders.unverifiedPairAddresses ? { unverifiedPairAddresses: eventOrders.unverifiedPairAddresses } : {}),
    ...(eventOrders.error ? { scanError: eventOrders.error } : {}),
    warning,
  };
}

/**
 * Get on-chain rental info for a renter-receiver pair.
 * Fail-closed: throws an explicit error when on-chain reads fail or return malformed
 * 3-word ABI payloads instead of silently returning hasActiveRental=false.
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
      !HEX_3_WORDS_EXACT_RE.test(rentInfoHex) || !HEX_3_WORDS_EXACT_RE.test(rentalsHex)
    ) {
      throw new Error("On-chain getRentInfo/rentals returned empty or malformed 3-word ABI payload");
    }

    const securityDepositRaw = decodeUint256(rentInfoHex, 0);
    const liquidatableWord = decodeUint256(rentInfoHex, 2);
    if (liquidatableWord !== 0n && liquidatableWord !== 1n) {
      throw new Error("On-chain getRentInfo returned invalid boolean encoding for liquidatable");
    }
    const liquidatable = liquidatableWord === 1n;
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
      liquidatable,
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
  // Backend API canRentSeconds is only available on mainnet; avoid scanning contract events (which lack canRentSeconds)
  if (!isNileNetwork(network)) {
    try {
      const apiHost = getApiHost(network);
      const params = new URLSearchParams({
        rentType: "1",
        orderBy: "0",
        page: "0",
        pageSize: "50",
        renter: renterAddress,
        receiver: renterAddress,
      });
      const resp = await fetchWithTimeout(`${apiHost}/strx/rent/allOrderList?${params}`);
      if (resp && typeof resp.ok === "boolean" && !resp.ok) {
        throw new Error(`HTTP ${resp.status} from rental order API`);
      }
      const json = await resp.json();
      const orders: any[] = json?.code === 0 && Array.isArray(json?.data?.orders) ? json.data.orders : [];
      const matchingOrder = orders.find(
        (o: any) => o && o.receiver === receiverAddress && o.renter === renterAddress,
      );
      if (matchingOrder) {
        const parsed = parseFiniteNonNegative(matchingOrder.canRentSeconds);
        if (parsed !== null) {
          return { remainingSeconds: parsed, source: "backend-api" };
        }
      }
    } catch (error: any) {
      logEnergyRentalFallback(
        `Order list API unavailable when resolving remaining seconds (${error?.message || String(error)}); falling back to verified on-chain estimate.`,
      );
    }
  }

  logEnergyRentalFallback("Calculating remaining rental time from verified on-chain state.");
  const params = await getEnergyRentalParams(network);
  // Existing order balance is already delegated on-chain; pass 0 to read the current rental rate.
  const rateInfo = await getRentalRate(0, network);
  const rate = rateInfo.effectiveRate;
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Cannot estimate remaining rental duration on ${network}: on-chain effectiveRate is non-positive (${rate})`);
  }
  const currentFee = Math.max(params.minFee, existingRental.rentBalance * params.feeRatio);

  // Exact algebraic inverse of the protocol prepayment formula:
  //   securityDeposit - fee = rentBalance * rate * (remainingSeconds + 86400 + liquidateThreshold)
  // Using 86400 (not 86400 * (1 - usageChargeRatio)) ensures a fresh 24h order resolves to 24h, not 36h.
  let remainingSeconds = 0;
  const depositAboveFee = existingRental.securityDeposit - currentFee;
  if (depositAboveFee > 0 && existingRental.rentBalance > 0 && rate > 0) {
    remainingSeconds =
      (depositAboveFee / (existingRental.rentBalance * rate)) -
      86400 -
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
  if (!isNileNetwork(network)) {
    const apiHost = getApiHost(network);
    const params = new URLSearchParams({ renter, receiver, rentType: "1" });

    try {
      const apiResp = await fetchWithTimeout(`${apiHost}/strx/rent/quit?${params}`);
      if (apiResp && typeof apiResp.ok === "boolean" && !apiResp.ok) {
        throw new Error(`HTTP ${apiResp.status} from return-info API`);
      }
      const json = await apiResp.json();
      if (json && json.code === 0 && json.data && typeof json.data === "object") {
        const data = json.data;
        const securityDeposit = parseFiniteNonNegative(data.securityDeposit);
        const rentRemain = parseFiniteNonNegative(data.rentRemain);
        if (securityDeposit !== null && rentRemain !== null) {
          const unknownFields: string[] = [];
          const readScaledField = (key: string, scale = TRX_PRECISION): number | null => {
            const parsed = parseFiniteNonNegative(data[key]);
            if (parsed === null) {
              unknownFields.push(key);
              return null;
            }
            return parsed / scale;
          };

          const usageRental = readScaledField("usageRental");
          const dailyRent = readScaledField("dailyRent");
          const rentAmount = readScaledField("rentAmount");
          const unrecoveredEnergyAmount = readScaledField("unrecoveredEnergyAmount", 1);

          return {
            hasActiveRental: onChainInfo.hasActiveRental,
            delegatedTrx: onChainInfo.rentBalance,
            securityDeposit: securityDeposit / TRX_PRECISION,
            rentRemain: rentRemain / TRX_PRECISION,
            usageRental,
            dailyRent,
            rentAmount,
            unrecoveredEnergyAmount,
            estimatedRefundTrx: (securityDeposit + rentRemain) / TRX_PRECISION,
            source: "backend-api" as const,
            isEstimateComplete: unknownFields.length === 0,
            unknownFields,
          };
        }
      }
    } catch {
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
  options: RentEnergyOptions = {},
) {
  validateTronAddress(receiverAddress, "receiver address");
  if (!Number.isFinite(energyAmount) || energyAmount <= 0) {
    throw new Error("energyAmount must be a positive finite number");
  }
  if (durationSeconds !== undefined && (!Number.isFinite(durationSeconds) || durationSeconds < 0)) {
    throw new Error("durationSeconds must be a non-negative number");
  }
  if (
    options.maxPrepaymentTrx !== undefined &&
    (!Number.isFinite(options.maxPrepaymentTrx) || options.maxPrepaymentTrx < 0)
  ) {
    throw new Error("maxPrepaymentTrx must be a finite non-negative number");
  }
  if (options.expectedIsRenewal !== undefined && typeof options.expectedIsRenewal !== "boolean") {
    throw new Error("expectedIsRenewal must be a boolean");
  }

  const tronWebForCheck = await getSigningClient(network);
  const walletAddress = tronWebForCheck.defaultAddress.base58 as string;
  if (!walletAddress) {
    throw new Error("Wallet not configured");
  }
  const existingRental = await getRentInfo(walletAddress, receiverAddress, network);
  const isRenewal = existingRental.hasActiveRental;

  // Enforce order-mode consistency BEFORE quoting/signing so a confirmed renewal can never silently
  // execute as a brand-new rental (or vice versa) if on-chain order state changed since preview.
  if (options.expectedIsRenewal !== undefined && isRenewal !== options.expectedIsRenewal) {
    throw new Error(
      options.expectedIsRenewal
        ? `Expected an active rental to renew for ${receiverAddress}, but no active rental currently exists on-chain (the existing order may have closed or been liquidated since preview). Re-run calculate_energy_rental_price and obtain fresh user confirmation before starting a new rental.`
        : `Expected a new rental for ${receiverAddress}, but an active rental already exists on-chain. Re-run calculate_energy_rental_price with receiverAddress and obtain fresh user confirmation for a renewal.`,
    );
  }

  let priceEstimate: RentalPriceEstimate;
  let existingRemainingSeconds = 0;
  let additionalDurationSeconds = 0;

  if (isRenewal) {
    if (energyAmount < 50000) {
      throw new Error("Minimum energy amount for renewals is 50,000.");
    }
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

  const stakeAmountSun = BigInt(Math.round(priceEstimate.trxAmount * TRX_PRECISION));
  if (stakeAmountSun <= 0n) {
    throw new Error("Calculated rental TRX stake amount must be positive");
  }
  const prepaymentSun = computePrepaymentSun(priceEstimate.totalPrepayment);
  const requiredPrepaymentTrx = Number(prepaymentSun) / TRX_PRECISION;

  // Enforce user-confirmed prepayment cap BEFORE signing/broadcasting so rate drift cannot silently overcharge.
  if (options.maxPrepaymentTrx !== undefined) {
    const maxPrepaymentSun = trxToSunFloor(options.maxPrepaymentTrx);
    if (prepaymentSun > maxPrepaymentSun) {
      throw new Error(
        `Live required prepayment (${requiredPrepaymentTrx.toFixed(6)} TRX) exceeds confirmed maxPrepaymentTrx ` +
        `(${options.maxPrepaymentTrx.toFixed(6)} TRX). Rates or existing order state changed since preview — ` +
        `re-run calculate_energy_rental_price and obtain user re-confirmation before calling rent_energy.`,
      );
    }
  }

  // Check TRX balance with dynamic gas estimation
  const balanceSun = await promiseWithTimeout(
    tronWebForCheck.trx.getBalance(walletAddress),
    undefined,
    "Timed out while loading renter TRX balance",
  );
  const parsedBalanceSun = parseFiniteNonNegative(balanceSun);
  if (parsedBalanceSun === null) {
    throw new Error("Failed to read renter TRX balance: unexpected response payload");
  }
  const balanceTrx = parsedBalanceSun / TRX_PRECISION;

  const RENT_ENERGY_ESTIMATE = 70000;
  const RENT_BANDWIDTH_ESTIMATE = 400;
  let gasTrx = 30;
  let gasEstimateSource: "on-chain-resource-check" | "nile-conservative-buffer" = "on-chain-resource-check";

  if (isNileNetwork(network)) {
    logEnergyRentalFallback("Using conservative 30 TRX gas buffer for Nile energy rental.");
    gasTrx = 30;
    gasEstimateSource = "nile-conservative-buffer";
  } else {
    const resourceCheck = await checkResourceSufficiency(walletAddress, RENT_ENERGY_ESTIMATE, RENT_BANDWIDTH_ESTIMATE, network);
    const energyBurn = parseFiniteNonNegative(resourceCheck?.energyBurnTRX);
    const bandwidthBurn = parseFiniteNonNegative(resourceCheck?.bandwidthBurnTRX);
    if (energyBurn === null || bandwidthBurn === null) {
      throw new Error("Failed to estimate energy rental transaction gas cost");
    }
    gasTrx = energyBurn + bandwidthBurn;
  }

  const totalNeeded = requiredPrepaymentTrx + gasTrx;
  if (balanceTrx < totalNeeded) {
    throw new Error(
      `Insufficient TRX balance for energy rental. Need ~${totalNeeded.toFixed(2)} TRX (prepayment: ${requiredPrepaymentTrx.toFixed(2)} TRX + gas: ${gasTrx.toFixed(2)} TRX)`,
    );
  }

  const expectedMode = options.expectedIsRenewal ?? isRenewal;
  const verifyOrderStateBeforeSign = async (): Promise<void> => {
    const latestRental = await getRentInfo(walletAddress, receiverAddress, network);
    if (latestRental.hasActiveRental !== expectedMode) {
      throw new Error(
        expectedMode
          ? `Active rental for ${receiverAddress} closed before signing; aborting to avoid opening an unintended new rental. Re-run calculate_energy_rental_price and obtain fresh user confirmation.`
          : `An active rental for ${receiverAddress} appeared before signing; aborting to avoid an unintended renewal. Re-run calculate_energy_rental_price and obtain fresh user confirmation.`,
      );
    }
    if (isRenewal && latestRental.rentBalanceAmount.raw !== existingRental.rentBalanceAmount.raw) {
      throw new Error(
        `Existing rental balance for ${receiverAddress} changed before signing ` +
        `(${existingRental.rentBalance} TRX -> ${latestRental.rentBalance} TRX); ` +
        `re-run calculate_energy_rental_price and obtain fresh user confirmation.`,
      );
    }
  };

  // Re-verify order existence and renewal balance both right before safeSend (catching outer resource-check
  // mutations early) AND via safeSend's `beforeSign` hook right before `signTransactionWithWallet` (catching
  // mutations occurring during safeSend's internal simulation, resource check, or tx construction).
  await verifyOrderStateBeforeSign();

  const addrs = getJustLendAddresses(network);

  const { txID: txId } = await safeSend({
    address: addrs.strx.market,
    abi: ENERGY_MARKET_ABI,
    functionName: "rentResource",
    args: [receiverAddress, stakeAmountSun.toString(), 1],
    callValue: prepaymentSun.toString(),
    feeLimit: DEFAULT_FEE_LIMIT,
    beforeSign: verifyOrderStateBeforeSign,
  }, network);

  return {
    txId,
    receiver: receiverAddress,
    energyAmount: priceEstimate.energyAmount,
    trxAmount: priceEstimate.trxAmount,
    totalPrepayment: priceEstimate.totalPrepayment,
    quotedPrepaymentTrx: requiredPrepaymentTrx,
    prepaymentSun: prepaymentSun.toString(),
    ...(options.maxPrepaymentTrx !== undefined ? { maxPrepaymentTrx: options.maxPrepaymentTrx } : {}),
    durationSeconds: priceEstimate.durationSeconds,
    totalDurationSeconds: priceEstimate.totalDurationSeconds,
    isRenewal,
    ...(isRenewal
      ? {
          existingRemainingSeconds,
          additionalDurationSeconds,
        }
      : {}),
    sources: {
      ...priceEstimate.sources,
      gasEstimate: gasEstimateSource,
    },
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
  if (!walletAddress) {
    throw new Error("Wallet not configured");
  }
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

  const stakeAmountSun = BigInt(rentInfo.rentBalanceAmount.raw);

  const methodName = endOrderType === "receiver" ? "returnResourceByReceiver" : "returnResource";
  const targetAddress = counterpartyAddress;

  const verifyReturnOrderBeforeSign = async (): Promise<void> => {
    const latestRentInfo = await getRentInfo(renter, receiver, network);
    if (!latestRentInfo.hasActiveRental) {
      throw new Error(
        `Active energy rental from renter ${renter} to receiver ${receiver} closed before signing; aborting return.`,
      );
    }
    if (latestRentInfo.rentBalanceAmount.raw !== rentInfo.rentBalanceAmount.raw) {
      throw new Error(
        `Active energy rental balance for ${renter} -> ${receiver} changed before signing ` +
        `(${rentInfo.rentBalance} TRX -> ${latestRentInfo.rentBalance} TRX); re-check before retrying return.`,
      );
    }
  };

  const { txID: txId } = await safeSend({
    address: addrs.strx.market,
    abi: ENERGY_MARKET_ABI,
    functionName: methodName,
    args: [targetAddress, stakeAmountSun.toString(), 1],
    feeLimit: DEFAULT_FEE_LIMIT,
    beforeSign: verifyReturnOrderBeforeSign,
  }, network);

  let txInfo: any = null;
  let receiptLookupError: string | undefined;
  try {
    txInfo = await waitForTransaction(txId, network);
  } catch (error: any) {
    receiptLookupError = error?.message || String(error);
    logEnergyRentalFallback(`Could not fetch ReturnResource receipt for ${txId}: ${receiptLookupError}`);
  }

  // Verify receipt tx ID when provided by the node; treat a mismatched receipt as untrusted/unconfirmed
  // rather than throwing after broadcast so callers retain txId and do not blindly retry.
  if (txInfo && typeof txInfo.id === "string" && txInfo.id.trim()) {
    const receiptTxId = txInfo.id.trim().replace(/^0x/i, "").toLowerCase();
    const expectedTxId = txId.trim().replace(/^0x/i, "").toLowerCase();
    if (receiptTxId !== expectedTxId) {
      logEnergyRentalFallback(`ReturnResource receipt ID mismatch: expected ${txId}, got ${txInfo.id}; ignoring mismatched receipt.`);
      txInfo = null;
    }
  }

  // Fail loudly if the receipt explicitly reports an on-chain execution failure (REVERT, OUT_OF_ENERGY, FAILED, etc.).
  // NOTE: TRON's official gettransactioninfobyid API uses top-level `result: "SUCESS"` (single C, TransactionInfo.code=0)
  // while contract receipt fields (`receipt.result`, `ret[].contractRet`) use `"SUCCESS"`.
  const isTopLevelSuccess = (v: unknown): boolean => v === "SUCESS" || v === "SUCCESS" || v === true;
  if (txInfo) {
    const receiptResult = txInfo.receipt?.result;
    const topLevelResult = txInfo.result;
    const failedRetEntry = Array.isArray(txInfo.ret)
      ? txInfo.ret.find((r: any) => typeof r?.contractRet === "string" && r.contractRet !== "SUCCESS")
      : undefined;
    const contractRet = failedRetEntry?.contractRet ?? txInfo.ret?.[0]?.contractRet;
    const explicitFailure =
      (typeof receiptResult === "string" && receiptResult !== "SUCCESS") ||
      (typeof topLevelResult === "string" && !isTopLevelSuccess(topLevelResult)) ||
      topLevelResult === false ||
      Boolean(failedRetEntry);

    if (explicitFailure) {
      const statusLabel =
        (typeof receiptResult === "string" && receiptResult !== "SUCCESS" ? receiptResult : undefined) ||
        (typeof contractRet === "string" && contractRet !== "SUCCESS" ? contractRet : undefined) ||
        (typeof topLevelResult === "string" && !isTopLevelSuccess(topLevelResult) ? topLevelResult : undefined) ||
        "FAILED";
      const decodedReason =
        typeof txInfo.resMessage === "string" && /^[0-9a-fA-F]+$/.test(txInfo.resMessage) && txInfo.resMessage.length > 0
          ? Buffer.from(txInfo.resMessage, "hex").toString("utf8")
          : typeof txInfo.resMessage === "string"
            ? txInfo.resMessage
            : "";
      throw new Error(
        `Return energy rental transaction ${txId} failed on-chain (${statusLabel}` +
        `${decodedReason ? `: ${decodedReason}` : ""}); no resources were returned.`,
      );
    }
  }

  const receiptSucceeded =
    txInfo?.receipt?.result === "SUCCESS" || txInfo?.ret?.[0]?.contractRet === "SUCCESS";

  let receiptParsed = false;
  let actualSubedAmount: number | null = null;
  let actualSubedSecurityDeposit: number | null = null;
  let actualUsageRental: number | null = null;

  const toNormalizedAddressHex = (addr: unknown): string | null => {
    if (typeof addr !== "string") return null;
    const trimmed = addr.trim();
    if (!trimmed) return null;
    if (TRON_ADDRESS_RE.test(trimmed)) {
      const toHexFn =
        typeof tronWeb.address?.toHex === "function"
          ? (a: string) => tronWeb.address.toHex(a)
          : (a: string) => TronWeb.address.toHex(a);
      try {
        const hex = String(toHexFn(trimmed)).replace(/^0x/i, "").toLowerCase();
        const normalized = hex.length === 42 && hex.startsWith("41") ? hex.slice(2) : hex;
        return /^[0-9a-f]{40}$/.test(normalized) ? normalized : null;
      } catch {
        return null;
      }
    }
    const clean = trimmed.replace(/^0x/i, "").toLowerCase();
    const normalized = clean.length === 42 && clean.startsWith("41") ? clean.slice(2) : clean;
    return /^[0-9a-f]{40}$/.test(normalized) ? normalized : null;
  };

  const parseTopicAddressHex = (topic: unknown): string | null => {
    if (typeof topic !== "string") return null;
    const clean = topic.trim().replace(/^0x/i, "").toLowerCase();
    const match = /^0{24}([0-9a-f]{40})$/.exec(clean);
    return match ? match[1] : null;
  };

  const marketHexNoPrefix = toNormalizedAddressHex(addrs.strx.market);
  const renterHexNoPrefix = toNormalizedAddressHex(renter);
  const receiverHexNoPrefix = toNormalizedAddressHex(receiver);

  const rawTopic =
    typeof tronWeb.sha3 === "function"
      ? tronWeb.sha3("ReturnResource(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256)")
      : TronWeb.sha3("ReturnResource(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256)");
  const normalizedTopic =
    typeof rawTopic === "string" ? rawTopic.trim().replace(/^0x/i, "").toLowerCase() : "";
  const RETURN_RESOURCE_TOPIC = /^[0-9a-f]{64}$/.test(normalizedTopic) ? normalizedTopic : null;

  if (
    receiptSucceeded &&
    txInfo &&
    Array.isArray(txInfo.log) &&
    txInfo.log.length > 0 &&
    marketHexNoPrefix !== null &&
    renterHexNoPrefix !== null &&
    receiverHexNoPrefix !== null &&
    RETURN_RESOURCE_TOPIC !== null
  ) {
    const matchedReturns: Array<{
      subedAmount: number;
      usageRental: number;
      subedSecurityDeposit: number;
    }> = [];

    for (const log of txInfo.log) {
      if (!log || typeof log !== "object") continue;

      // Require emitting contract address to be present and match the JustLend market contract
      const logAddrHex = toNormalizedAddressHex((log as any).address);
      if (!logAddrHex || logAddrHex !== marketHexNoPrefix) continue;

      // Require exact 3 topics: [topic0, indexed renter, indexed receiver]
      const topics = (log as any).topics;
      if (!Array.isArray(topics) || topics.length !== 3) continue;

      const topic0 = typeof topics[0] === "string" ? topics[0].trim().replace(/^0x/i, "").toLowerCase() : "";
      if (topic0 !== RETURN_RESOURCE_TOPIC) continue;

      const topic1Addr = parseTopicAddressHex(topics[1]);
      const topic2Addr = parseTopicAddressHex(topics[2]);
      if (topic1Addr !== renterHexNoPrefix || topic2Addr !== receiverHexNoPrefix) continue;

      if (typeof (log as any).data !== "string") continue;
      const cleanData = (log as any).data.trim().replace(/^0x/i, "");
      // ReturnResource non-indexed fields: exactly 7 uint256 words = 448 hex chars
      if (cleanData.length !== 448 || !/^[0-9a-fA-F]+$/.test(cleanData)) continue;

      const resourceTypeWord = BigInt("0x" + cleanData.slice(64, 128));
      if (resourceTypeWord !== 1n) continue;

      const subedAmount = Number(BigInt("0x" + cleanData.slice(0, 64))) / TRX_PRECISION;
      const usageRental = Number(BigInt("0x" + cleanData.slice(128, 192))) / TRX_PRECISION;
      const subedSecurityDeposit = Number(BigInt("0x" + cleanData.slice(192, 256))) / TRX_PRECISION;
      if (!Number.isFinite(subedAmount) || !Number.isFinite(usageRental) || !Number.isFinite(subedSecurityDeposit)) {
        continue;
      }

      matchedReturns.push({ subedAmount, usageRental, subedSecurityDeposit });
    }

    if (matchedReturns.length === 1) {
      actualSubedAmount = matchedReturns[0].subedAmount;
      actualUsageRental = matchedReturns[0].usageRental;
      actualSubedSecurityDeposit = matchedReturns[0].subedSecurityDeposit;
      receiptParsed = true;
    }
  }

  const confirmationStatus = receiptParsed
    ? ("confirmed" as const)
    : receiptSucceeded
      ? ("confirmed-no-event-log" as const)
      : txInfo
        ? ("unknown-receipt-status" as const)
        : ("unconfirmed" as const);

  return {
    txId,
    renter,
    receiver,
    returnedTrxAmount: actualSubedAmount,
    usageRental: actualUsageRental,
    refundedDeposit: actualSubedSecurityDeposit,
    receiptParsed,
    confirmationStatus,
    ...(!receiptParsed
      ? {
          requestedReturnTrxAmount: rentInfo.rentBalance,
          preTxSecurityDeposit: rentInfo.securityDeposit,
          warning:
            "Transaction was submitted, but the ReturnResource event receipt could not be verified; returnedTrxAmount, usageRental, and refundedDeposit are unknown (null). Verify on-chain transaction status via get_energy_rent_info before retrying.",
        }
      : {}),
  };
}
