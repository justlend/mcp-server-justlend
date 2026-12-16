/**
 * Shared constants, types, numeric/ABI helpers, and low-level view calls
 * for the JustLend Energy Rental service modules.
 */

import { getTronWeb } from "./clients.js";
import { promiseWithTimeout } from "./http.js";
import type { describeAmount } from "./bigint-math.js";

export const TRX_PRECISION = 1e6;
export const TOKEN_PRECISION = 1e18;
export const DEFAULT_FEE_LIMIT = 200_000_000; // 200 TRX
export const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
export const HEX_UINT256_EXACT_RE = /^[0-9a-fA-F]{64}$/;
export const HEX_3_WORDS_EXACT_RE = /^[0-9a-fA-F]{192}$/;
export const DEFAULT_EVENT_SCAN_MAX_PAGES = 25;
export const MIN_NEW_RENTAL_DURATION_SECONDS = 3600; // 1 hour

const STRICT_NON_NEGATIVE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type DataCompleteness = "complete" | "incomplete" | "unknown";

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

export function isNileNetwork(network: string): boolean {
  const n = network.toLowerCase();
  return n === "nile" || n === "testnet";
}

export function parseFiniteNonNegative(value: unknown): number | null {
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

export function parseFinitePositive(value: unknown): number | null {
  const num = parseFiniteNonNegative(value);
  return num !== null && num > 0 ? num : null;
}

export function parseNonNegativeInteger(value: unknown): number | null {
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

export function logEnergyRentalFallback(message: string): void {
  console.warn(`[energy-rental] ${message}`);
}

export function validateTronAddress(address: string, label = "address"): string {
  if (!TRON_ADDRESS_RE.test(address)) {
    throw new Error(`Invalid TRON ${label} format`);
  }
  return address;
}

/**
 * Call a view/pure contract method using triggerSmartContract (low-level).
 * Strictly validates result.result.result === true, contractRet (if present), and a single constant_result entry.
 */
export async function viewContractMethod(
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

export function decodeUint256(hex: string, offset = 0): bigint {
  return BigInt("0x" + hex.slice(offset * 64, offset * 64 + 64));
}
