/**
 * Read-only market data, pricing estimates, and on-chain rental state queries
 * for the JustLend Energy Rental service.
 */

import { getTronWeb } from "./clients.js";
import { getJustLendAddresses, getApiHost } from "../chains.js";
import { fetchWithTimeout, promiseWithTimeout } from "./http.js";
import { describeAmount } from "./bigint-math.js";
import {
  TRX_PRECISION,
  TOKEN_PRECISION,
  HEX_UINT256_EXACT_RE,
  HEX_3_WORDS_EXACT_RE,
  isNileNetwork,
  parseFiniteNonNegative,
  parseFinitePositive,
  computePrepaymentSun,
  logEnergyRentalFallback,
  validateTronAddress,
  viewContractMethod,
  decodeUint256,
  type EnergyRentalParamsResult,
  type RentalRateResult,
  type RentInfoResult,
  type RentalPriceEstimate,
  type RenewalPriceEstimate,
} from "./energy-rental-helpers.js";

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
