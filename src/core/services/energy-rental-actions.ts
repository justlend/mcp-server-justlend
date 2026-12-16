/**
 * Energy rental remaining-duration resolution, return-info estimation,
 * write operations (rentEnergy / returnEnergyRental), and return receipt verification.
 */

import { TronWeb } from "tronweb";
import { getSigningClient } from "./wallet.js";
import { getJustLendAddresses, getApiHost } from "../chains.js";
import { ENERGY_MARKET_ABI } from "../abis.js";
import { safeSend } from "./contracts.js";
import { waitForTransaction } from "./transactions.js";
import { checkResourceSufficiency } from "./lending.js";
import { fetchWithTimeout, promiseWithTimeout } from "./http.js";
import {
  TRX_PRECISION,
  TOKEN_PRECISION,
  DEFAULT_FEE_LIMIT,
  TRON_ADDRESS_RE,
  HEX_UINT256_EXACT_RE,
  MIN_NEW_RENTAL_DURATION_SECONDS,
  isNileNetwork,
  parseFiniteNonNegative,
  trxToSunFloor,
  computePrepaymentSun,
  logEnergyRentalFallback,
  validateTronAddress,
  viewContractMethod,
  decodeUint256,
  type RentEnergyOptions,
  type RentInfoResult,
  type RentalPriceEstimate,
} from "./energy-rental-helpers.js";
import {
  getEnergyRentalParams,
  getRentalRate,
  calculateRentalPrice,
  calculateRenewalPrice,
  getRentInfo,
} from "./energy-rental-market.js";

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
 *
 * NOTE: `/strx/rent/quit` returns `securityDeposit`, `rentRemain`, and `dailyRent` already
 * denominated in TRX, and `rentAmount` / `unrecoveredEnergyAmount` already denominated in Energy.
 * `usageRental` (unrecovered energy deduction) is computed identically to the JustLend web app:
 *   unrecoveredEnergyFee = dailyRent * (effectiveUnrecoveredEnergy / rentAmount) * usageChargeRatio
 *   estimatedRefundTrx   = rentRemain + securityDeposit - min(unrecoveredEnergyFee, rentRemain + securityDeposit)
 * where the return initiator being the energy receiver (`endOrderType === "receiver" || renter === receiver`)
 * adds 10,000 Energy to account for the return tx consumption.
 */
export async function getReturnRentalInfo(
  renter: string,
  receiver: string,
  network = "mainnet",
  endOrderType: "renter" | "receiver" = "renter",
) {
  validateTronAddress(renter, "renter address");
  validateTronAddress(receiver, "receiver address");
  if (endOrderType !== "renter" && endOrderType !== "receiver") {
    throw new Error("endOrderType must be 'renter' or 'receiver'");
  }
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
          const readNumericField = (key: string): number | null => {
            const parsed = parseFiniteNonNegative(data[key]);
            if (parsed === null) {
              unknownFields.push(key);
              return null;
            }
            return parsed;
          };

          const dailyRent = readNumericField("dailyRent");
          const rentAmount = readNumericField("rentAmount");
          const unrecoveredEnergyAmount = readNumericField("unrecoveredEnergyAmount");

          // Read on-chain usageChargeRatio() so we deduct unrecovered energy identically to app-justlend.
          let usageChargeRatio: number | null = null;
          try {
            const market = getJustLendAddresses(network).strx.market;
            const usageChargeHex = await viewContractMethod(market, "usageChargeRatio()", [], network);
            if (usageChargeHex && HEX_UINT256_EXACT_RE.test(usageChargeHex)) {
              const decoded = Number(decodeUint256(usageChargeHex)) / TOKEN_PRECISION;
              if (Number.isFinite(decoded) && decoded >= 0) {
                usageChargeRatio = decoded;
              }
            }
          } catch {
            // Fall through: usageChargeRatio stays null and refund estimate is marked incomplete below
          }
          if (usageChargeRatio === null) {
            unknownFields.push("usageChargeRatio");
          }

          const grossRefundBeforeUnrecovered = securityDeposit + rentRemain;
          let usageRental: number | null = null;
          let estimatedRefundTrx: number | null = null;

          if (
            dailyRent !== null &&
            rentAmount !== null &&
            unrecoveredEnergyAmount !== null &&
            usageChargeRatio !== null
          ) {
            const callerIsReceiver = endOrderType === "receiver" || renter === receiver;
            const effectiveUnrecoveredEnergy = callerIsReceiver
              ? unrecoveredEnergyAmount + 10_000
              : unrecoveredEnergyAmount;

            if (effectiveUnrecoveredEnergy === 0) {
              usageRental = 0;
              estimatedRefundTrx = grossRefundBeforeUnrecovered;
            } else if (rentAmount > 0) {
              const rawFee = dailyRent * (effectiveUnrecoveredEnergy / rentAmount) * usageChargeRatio;
              if (Number.isFinite(rawFee) && rawFee >= 0) {
                usageRental = Math.min(rawFee, grossRefundBeforeUnrecovered);
                estimatedRefundTrx = Math.max(0, grossRefundBeforeUnrecovered - usageRental);
              }
            }
          }

          if (usageRental === null) {
            unknownFields.push("usageRental");
          }
          if (estimatedRefundTrx === null) {
            unknownFields.push("estimatedRefundTrx");
          }

          return {
            hasActiveRental: onChainInfo.hasActiveRental,
            delegatedTrx: onChainInfo.rentBalance,
            securityDeposit,
            rentRemain,
            usageRental,
            dailyRent,
            rentAmount,
            unrecoveredEnergyAmount,
            usageChargeRatio,
            estimatedRefundTrx,
            maxPossibleRefundTrx: grossRefundBeforeUnrecovered,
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
    usageChargeRatio: null,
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
      "usageChargeRatio",
      "estimatedRefundTrx",
    ],
    warning:
      "Return-info API unavailable; only on-chain delegatedTrx and securityDeposit are verified. Exact refund depends on unrecovered energy and remaining rent.",
  };
}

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

// ============================================================================
// Return Receipt Verification & Execution
// ============================================================================

function assertReturnReceiptNotFailed(txId: string, txInfo: any): void {
  // Fail loudly if the receipt explicitly reports an on-chain execution failure (REVERT, OUT_OF_ENERGY, FAILED, etc.).
  // NOTE: TRON's official gettransactioninfobyid API uses top-level `result: "SUCESS"` (single C, TransactionInfo.code=0)
  // while contract receipt fields (`receipt.result`, `ret[].contractRet`) use `"SUCCESS"`.
  const isTopLevelSuccess = (v: unknown): boolean => v === "SUCESS" || v === "SUCCESS" || v === true;
  if (!txInfo) return;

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

  if (!explicitFailure) return;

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

function parseReturnResourceLogs(
  txInfo: any,
  tronWeb: any,
  marketAddress: string,
  renter: string,
  receiver: string,
): {
  receiptParsed: boolean;
  actualSubedAmount: number | null;
  actualSubedSecurityDeposit: number | null;
  actualUsageRental: number | null;
} {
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

  const marketHexNoPrefix = toNormalizedAddressHex(marketAddress);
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
    !txInfo ||
    !Array.isArray(txInfo.log) ||
    txInfo.log.length === 0 ||
    marketHexNoPrefix === null ||
    renterHexNoPrefix === null ||
    receiverHexNoPrefix === null ||
    RETURN_RESOURCE_TOPIC === null
  ) {
    return {
      receiptParsed: false,
      actualSubedAmount: null,
      actualSubedSecurityDeposit: null,
      actualUsageRental: null,
    };
  }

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

  if (matchedReturns.length !== 1) {
    return {
      receiptParsed: false,
      actualSubedAmount: null,
      actualSubedSecurityDeposit: null,
      actualUsageRental: null,
    };
  }

  return {
    receiptParsed: true,
    actualSubedAmount: matchedReturns[0].subedAmount,
    actualUsageRental: matchedReturns[0].usageRental,
    actualSubedSecurityDeposit: matchedReturns[0].subedSecurityDeposit,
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

  assertReturnReceiptNotFailed(txId, txInfo);

  const receiptSucceeded =
    txInfo?.receipt?.result === "SUCCESS" || txInfo?.ret?.[0]?.contractRet === "SUCCESS";

  const parsedReceipt = receiptSucceeded
    ? parseReturnResourceLogs(txInfo, tronWeb, addrs.strx.market, renter, receiver)
    : {
        receiptParsed: false,
        actualSubedAmount: null,
        actualSubedSecurityDeposit: null,
        actualUsageRental: null,
      };

  const confirmationStatus = parsedReceipt.receiptParsed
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
    returnedTrxAmount: parsedReceipt.actualSubedAmount,
    usageRental: parsedReceipt.actualUsageRental,
    refundedDeposit: parsedReceipt.actualSubedSecurityDeposit,
    receiptParsed: parsedReceipt.receiptParsed,
    confirmationStatus,
    ...(!parsedReceipt.receiptParsed
      ? {
          requestedReturnTrxAmount: rentInfo.rentBalance,
          preTxSecurityDeposit: rentInfo.securityDeposit,
          warning:
            "Transaction was submitted, but the ReturnResource event receipt could not be verified; returnedTrxAmount, usageRental, and refundedDeposit are unknown (null). Verify on-chain transaction status via get_energy_rent_info before retrying.",
        }
      : {}),
  };
}
