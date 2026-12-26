import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as services from "../services/index.js";
import { sanitizeError, tronAddress, toolError } from "./shared.js";

const STRICT_NUMERIC_STRING_RE = /^\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

/**
 * Accept finite numbers and strict decimal numeric strings (preserving 1.1.3 compatibility
 * for callers passing e.g. `"300000"` or `"2"`), while rejecting empty/whitespace strings,
 * null, booleans, arrays, objects, hex strings, NaN, and Infinity.
 */
function strictFiniteNumber(min: number) {
  return z.preprocess(
    (value) => (typeof value === "string" && STRICT_NUMERIC_STRING_RE.test(value) ? Number(value.trim()) : value),
    z.number().finite().min(min),
  );
}

function publicPaymentRisk(risk: any): Record<string, unknown> | undefined {
  if (!risk || typeof risk !== "object") return undefined;
  const recovered = risk.recoveredOrder && typeof risk.recoveredOrder === "object" ? risk.recoveredOrder : undefined;
  const recoveredBatch = recovered?.batch && typeof recovered.batch === "object" ? recovered.batch : undefined;
  return {
    payerAddress: risk.payerAddress,
    signedTxId: risk.signedTxId,
    createdAt: risk.createdAt,
    expiresAt: risk.expiresAt,
    paymentConfirmed: risk.paymentConfirmed === true,
    chainStatus: risk.chainStatus || "unknown",
    chainExecution: risk.chainExecution || "unknown",
    networkFingerprint: risk.networkFingerprint,
    replayAvailable: Boolean(risk.signedRequest),
    recoveredOrderId: recoveredBatch?.id ?? recovered?.id,
    recoveredState: recoveredBatch?.state ?? recovered?.state,
  };
}

function energyPurchaseToolError(error: any) {
  if (!error?.code) return toolError(error);
  const payload: Record<string, unknown> = {
    error: sanitizeError(error),
    errorCode: String(error.code).toLowerCase(),
    retryable: error.retryable === true,
  };
  if (error.details !== undefined) payload.details = error.details;
  if (error.paymentRisk) payload.paymentRisk = publicPaymentRisk(error.paymentRisk);
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], isError: true };
}

export function registerEnergyTools(server: McpServer) {

  // ============================================================================
  // ENERGY DIRECT PURCHASE (Read)
  // ============================================================================

  server.registerTool(
    "get_energy_purchase_config",
    {
      description:
        "Get live energy direct-purchase limits, supported durations, current unit prices, and pool capacity. " +
        "Uses the official JustLend production API by default; JUSTLEND_ENERGY_API_URL overrides it.",
      inputSchema: {},
      annotations: { title: "Energy Purchase Config", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const data = await services.getEnergyPurchaseConfig();
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  server.registerTool(
    "quote_energy_purchase",
    {
      description:
        "Get an authoritative, read-only quote for direct energy purchase. It does not create an order, sign, " +
        "broadcast, or reserve funds. Limits and resource-pool exclusions are validated against live config.",
      inputSchema: {
        receiverAddresses: z.array(tronAddress("Address that will receive energy")).min(1).describe("One or more energy receiver addresses"),
        energyPerReceiver: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe("Energy amount for each receiver"),
        duration: z.string().min(1).describe("Duration exactly as advertised by get_energy_purchase_config"),
      },
      annotations: { title: "Quote Energy Purchase", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ receiverAddresses, energyPerReceiver, duration }) => {
      try {
        const quote = await services.quoteEnergyPurchase(receiverAddresses, energyPerReceiver, duration);
        return { content: [{ type: "text", text: JSON.stringify(quote, null, 2) }] };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_purchase_order",
    {
      description: "Get the current lifecycle state and delivery details for an energy purchase order.",
      inputSchema: {
        orderId: z.union([z.string().min(1), z.number().int().nonnegative()]).describe("Energy purchase order id"),
        orderToken: z.string().min(1).optional().describe("Optional X-Consumer-Order-Token returned when the order was accepted"),
      },
      annotations: { title: "Energy Purchase Order", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ orderId, orderToken }) => {
      try {
        const order = await services.getEnergyPurchaseOrder(orderId, orderToken);
        return { content: [{ type: "text", text: JSON.stringify(order, null, 2) }] };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_purchase_history",
    {
      description:
        "Get public direct-purchase history for a payer address, including in-progress and settled orders. " +
        "Use it to recover an accepted order when an idempotent retry returns no access token.",
      inputSchema: {
        address: tronAddress("Payer address. Default: configured wallet").optional(),
        page: z.number().int().positive().optional().describe("History page (1-based; used with size)"),
        size: z.number().int().positive().optional().describe("Rows per page; omit for the backend default/all-history view"),
      },
      annotations: { title: "Energy Purchase History", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ address, page, size }) => {
      try {
        const payer = address || await services.getWalletAddress();
        const history = await services.getEnergyPurchaseHistory(payer, { page, size });
        return { content: [{ type: "text", text: JSON.stringify({ address: payer, ...history }, null, 2) }] };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_payment_risk",
    {
      description:
        "Return unresolved direct-purchase payment risks for the configured wallet without replaying a signed payment. " +
        "If any result remains, do not sign a new payment.",
      inputSchema: {},
      annotations: { title: "Energy Payment Risk", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const payer = await services.getWalletAddress();
        const risks = await services.getEnergyPaymentRisks(payer);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              address: payer,
              blocked: risks.length > 0,
              risks: risks.map(publicPaymentRisk),
              instruction: risks.length
                ? "Do not create another signed payment until these transactions are reconciled."
                : "No unresolved payment risk.",
            }, null, 2),
          }],
        };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  // ============================================================================
  // ENERGY DIRECT PURCHASE (Write)
  // ============================================================================

  server.registerTool(
    "buy_energy_direct",
    {
      description:
        "VALUE-MOVING OPERATION. Buy energy by signing a native TRX payment. The MCP server never broadcasts " +
        "the payment locally; the configured energy service validates and may broadcast it. Call quote_energy_purchase " +
        "first, show the payer, receivers, duration, exact TRX amount and payment address, and set confirmPayment=true only " +
        "after the user explicitly confirms. Ambiguous submissions retry only the same signed transaction and block a new payment.",
      inputSchema: {
        receiverAddresses: z.array(tronAddress("Address that will receive energy")).min(1).describe("One or more energy receiver addresses"),
        energyPerReceiver: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe("Energy amount for each receiver"),
        duration: z.string().min(1).describe("Duration exactly as advertised by get_energy_purchase_config"),
        expectedAmountSun: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe("Exact total_sun from the quote explicitly confirmed by the user"),
        expectedPayAddress: tronAddress("Exact payment_address from the quote explicitly confirmed by the user"),
        confirmPayment: z.literal(true).describe("Must be true only after the user explicitly confirms this value-moving payment"),
        network: z.string().optional().describe("Signing network. Default: configured network"),
      },
      annotations: { title: "Buy Energy Direct", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ receiverAddresses, energyPerReceiver, duration, expectedAmountSun, expectedPayAddress, network = services.getGlobalNetwork() }) => {
      try {
        const result = await services.buyEnergyDirect({
          receivers: receiverAddresses,
          energyPerReceiver,
          duration,
          expectedAmountSun,
          expectedPayAddress,
          network,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error: any) {
        return energyPurchaseToolError(error);
      }
    },
  );

  // ============================================================================
  // ENERGY RENTAL (Read)
  // ============================================================================

  server.registerTool(
    "get_energy_rental_dashboard",
    {
      description:
        "Get JustLend energy rental market dashboard data including TRX price, exchange rate, " +
        "total APY, energy per TRX, total supply, and other market parameters. " +
        "On Nile or when the backend API is unavailable, falls back to on-chain global resources (energyStakePerTrx, energyLimit) " +
        "with isFallback=true, isPartial=true, and unread fields set to null (listed in unknownFields).",
      inputSchema: {
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Energy Rental Dashboard", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ network = services.getGlobalNetwork() }) => {
      try {
        const dashboard = await services.getEnergyRentalDashboard(network);
        return { content: [{ type: "text", text: JSON.stringify(dashboard, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_rental_params",
    {
      description:
        "Get verified on-chain energy rental parameters: liquidation threshold, fee ratio, min fee, " +
        "total delegated/frozen TRX, max rentable amount, rent paused status, and usage charge ratio. " +
        "Fails closed on mainnet and Nile if any on-chain parameter cannot be read.",
      inputSchema: {
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Energy Rental Parameters", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ network = services.getGlobalNetwork() }) => {
      try {
        const params = await services.getEnergyRentalParams(network);
        return { content: [{ type: "text", text: JSON.stringify(params, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "calculate_energy_rental_price",
    {
      description:
        "Calculate the cost to rent a specific amount of energy for a given duration from verified live on-chain inputs (fails closed if live parameters, rates, or existing-order state cannot be verified). " +
        "Returns TRX amount needed, rental rate, fee, total prepayment, security deposit, daily cost, per-field data sources, and executable rentEnergyParams when receiverAddress is provided (null when receiverAddress is omitted because existing orders are not checked). " +
        "For NEW rentals: provide energyAmount (min 300,000) and durationHours (min 1). " +
        "For RENEWALS (existing active rental to receiverAddress): provide energyAmount (min 50,000) and receiverAddress. " +
        "durationHours is OPTIONAL and ADDITIVE for renewals (default 0 = keep existing remaining duration; > 0 adds hours on top of remaining duration and increases renewal prepayment). " +
        "The returned durationHours ALWAYS matches the additive input safe to pass directly to rent_energy (totalDurationHours reports existingRemainingHours + additionalDurationHours). " +
        "Review added duration, total duration, and prepayment before calling rent_energy.",
      inputSchema: {
        energyAmount: strictFiniteNumber(50000).describe("Amount of energy to rent (minimum 300,000 for new rental, minimum 50,000 for renewal)"),
        durationHours: strictFiniteNumber(0).optional().describe("Rental duration in hours. Required for new rentals (minimum 1). Optional and ADDITIVE for renewals (default 0 = no additional time; > 0 adds hours to existing remaining duration and increases prepayment)."),
        receiverAddress: tronAddress("Receiver address. If provided, checks for existing rental to calculate renewal cost.").optional(),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Calculate Energy Rental Price", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ energyAmount, durationHours, receiverAddress, network = services.getGlobalNetwork() }) => {
      try {
        // Check if this is a renewal by looking for existing rental
        if (receiverAddress) {
          const walletAddress = await services.getWalletAddress();
          const existingRental = await services.getRentInfo(walletAddress, receiverAddress, network);

          if (existingRental.hasActiveRental) {
            const resolvedRemaining = await services.resolveExistingRentalRemainingSeconds(
              walletAddress,
              receiverAddress,
              existingRental,
              network,
            );
            const remainingSeconds = resolvedRemaining.remainingSeconds;
            const additionalHours = durationHours || 0;
            const additionalSeconds = additionalHours * 3600;

            if (remainingSeconds <= 0 && additionalSeconds <= 0) {
              throw new Error("Existing rental is expired. Specify durationHours (> 0) to extend.");
            }

            const estimate = await services.calculateRenewalPrice(
              energyAmount,
              existingRental.rentBalance,
              existingRental.securityDeposit,
              remainingSeconds,
              additionalSeconds,
              network,
            );
            const totalDurationSeconds = estimate.totalDurationSeconds ?? (remainingSeconds + additionalSeconds);
            const totalDurationHours = totalDurationSeconds / 3600;
            const existingRemainingHours = remainingSeconds / 3600;
            const quotedPrepaymentTrx =
              typeof estimate.quotedPrepaymentTrx === "number" && Number.isFinite(estimate.quotedPrepaymentTrx)
                ? estimate.quotedPrepaymentTrx
                : Math.ceil(Math.round(estimate.renewalPrepayment * 1e6 * 10) / 10) / 1e6;
            return {
              content: [{
                type: "text", text: JSON.stringify({
                  ...estimate,
                  isRenewal: true,
                  receiverChecked: true,
                  existingRemainingSeconds: remainingSeconds,
                  existingRemainingHours,
                  additionalDurationSeconds: additionalSeconds,
                  additionalDurationHours: additionalHours,
                  totalDurationSeconds,
                  totalDurationHours,
                  durationSeconds: additionalSeconds,
                  durationHours: additionalHours,
                  quotedPrepaymentTrx,
                  rentEnergyParams: {
                    receiverAddress,
                    energyAmount,
                    durationHours: additionalHours,
                    maxPrepaymentTrx: quotedPrepaymentTrx,
                    expectedIsRenewal: true,
                    network,
                  },
                  remainingSecondsSource: resolvedRemaining.source,
                  summary:
                    `Renewal preview: adding ${energyAmount} energy and +${additionalHours.toFixed(2)}h ` +
                    `(existing remaining: ${existingRemainingHours.toFixed(2)}h -> total duration: ${totalDurationHours.toFixed(2)}h) ` +
                    `costs ~${quotedPrepaymentTrx.toFixed(6)} TRX prepayment ` +
                    `(existing deposit: ${estimate.existingSecurityDeposit.toFixed(2)} TRX, ` +
                    `existing TRX: ${estimate.existingTrxAmount.toFixed(2)}, ` +
                    `total TRX after: ${estimate.totalTrxAmount}). ` +
                    `Confirm before calling rent_energy with durationHours=${additionalHours}, maxPrepaymentTrx=${quotedPrepaymentTrx}, and expectedIsRenewal=true (do not pass totalDurationHours).`,
                }, null, 2)
              }]
            };
          }
        }

        // New rental calculation
        if (energyAmount < 300000) {
          throw new Error("Minimum energy amount for new rentals is 300,000. For renewals, minimum is 50,000.");
        }
        if (!durationHours || durationHours < 1) {
          throw new Error("durationHours is required (minimum 1) for new rentals");
        }
        const durationSeconds = durationHours * 3600;
        const estimate = await services.calculateRentalPrice(energyAmount, durationSeconds, network);
        const quotedPrepaymentTrx =
          typeof estimate.quotedPrepaymentTrx === "number" && Number.isFinite(estimate.quotedPrepaymentTrx)
            ? estimate.quotedPrepaymentTrx
            : Math.ceil(Math.round(estimate.totalPrepayment * 1e6 * 10) / 10) / 1e6;
        if (receiverAddress) {
          return {
            content: [{
              type: "text", text: JSON.stringify({
                ...estimate,
                isRenewal: false,
                receiverChecked: true,
                durationSeconds,
                durationHours,
                totalDurationSeconds: durationSeconds,
                totalDurationHours: durationHours,
                quotedPrepaymentTrx,
                rentEnergyParams: {
                  receiverAddress,
                  energyAmount,
                  durationHours,
                  maxPrepaymentTrx: quotedPrepaymentTrx,
                  expectedIsRenewal: false,
                  network,
                },
                summary: `Renting ${energyAmount} energy for ${durationHours} hours costs ~${quotedPrepaymentTrx.toFixed(6)} TRX ` +
                  `(daily: ${estimate.dailyRentalCost.toFixed(2)} TRX, deposit: ${estimate.securityDeposit.toFixed(2)} TRX). ` +
                  `Pass receiverAddress=${receiverAddress}, maxPrepaymentTrx=${quotedPrepaymentTrx}, and expectedIsRenewal=false when confirming rent_energy.`,
              }, null, 2)
            }]
          };
        }

        return {
          content: [{
            type: "text", text: JSON.stringify({
              ...estimate,
              isRenewal: null,
              receiverChecked: false,
              durationSeconds,
              durationHours,
              totalDurationSeconds: durationSeconds,
              totalDurationHours: durationHours,
              quotedPrepaymentTrx,
              rentEnergyParams: null,
              summary: `Estimated cost for renting ${energyAmount} energy for ${durationHours} hours as a new rental: ~${quotedPrepaymentTrx.toFixed(6)} TRX ` +
                `(daily: ${estimate.dailyRentalCost.toFixed(2)} TRX, deposit: ${estimate.securityDeposit.toFixed(2)} TRX). ` +
                `receiverAddress was omitted, so existing active rentals were not checked and rentEnergyParams is null; re-run calculate_energy_rental_price with receiverAddress before calling rent_energy.`,
            }, null, 2)
          }]
        };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_rental_rate",
    {
      description:
        "Get the current energy rental rate for a given TRX amount from the Market Proxy contract. " +
        "Requires both _rentalRate and _stableRate on-chain and returns rentalRate, stableRate, and effectiveRate (max of both); fails closed if either read fails.",
      inputSchema: {
        trxAmount: z.number().finite().min(0).describe("TRX amount to check rate for (0 for base rate)"),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Energy Rental Rate", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ trxAmount, network = services.getGlobalNetwork() }) => {
      try {
        const rate = await services.getRentalRate(trxAmount, network);
        return { content: [{ type: "text", text: JSON.stringify(rate, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_user_energy_rental_orders",
    {
      description:
        "Get a user's energy rental orders from JustLend. Can filter by role: " +
        "'renter' (orders where user is renting out), 'receiver' (orders where user receives energy), or 'all'. " +
        "On Nile, when eventCursor is provided, or when the mainnet backend API fails on page 0, uses paginated on-chain RentResource event scanning and explicitly reports completeness ('complete' | 'incomplete'), hasMore, reachedEnd, isResumedSlice, and the next opaque continuation cursor. " +
        "Incomplete or resumed event-stream slices (as well as backend responses with missing/invalid pagination totals) report total=null and/or receiverTotal=null with complete=false. " +
        "Pass cursor verbatim as eventCursor to continue without switching data sources, losing orders across pageSize changes, or duplicating (renter, receiver) pairs across cursor batches; callers merging slices manually (or passing raw TronGrid cursors) should deduplicate by (renter, receiver) per role list.",
      inputSchema: {
        address: tronAddress("Address to query. Default: configured wallet").optional(),
        type: z.enum(["renter", "receiver", "all"]).optional().describe("Filter by role. Default: all"),
        page: z.number().int().min(0).optional().describe("Page number (0-indexed). Default: 0"),
        pageSize: z.number().int().positive().optional().describe("Results per page. Default: 10"),
        network: z.string().optional().describe("Network. Default: mainnet"),
        eventCursor: z.string().optional().describe("Optional opaque continuation cursor from a prior response's cursor field (a TronGrid event fingerprint/next-link or a server-issued continuation cursor) to paginate an on-chain event scan"),
      },
      annotations: { title: "User Energy Rental Orders", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ address, type = "all", page = 0, pageSize = 10, network = services.getGlobalNetwork(), eventCursor }) => {
      try {
        const addr = address || await services.getWalletAddress();
        const trimmedCursor = typeof eventCursor === "string" ? eventCursor.trim() : "";
        const orders = trimmedCursor
          ? await services.getUserRentalOrders(addr, type, page, pageSize, network, { cursor: trimmedCursor })
          : await services.getUserRentalOrders(addr, type, page, pageSize, network);
        return { content: [{ type: "text", text: JSON.stringify(orders, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_energy_rent_info",
    {
      description:
        "Get on-chain energy rental info for a specific renter-receiver pair. " +
        "Returns security deposit, rent balance, and whether an active rental exists.",
      inputSchema: {
        renterAddress: tronAddress("Renter address. Default: configured wallet").optional(),
        receiverAddress: tronAddress("Receiver address"),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Energy Rent Info", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ renterAddress, receiverAddress, network = services.getGlobalNetwork() }) => {
      try {
        const renter = renterAddress || await services.getWalletAddress();
        const info = await services.getRentInfo(renter, receiverAddress, network);
        return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_return_rental_info",
    {
      description:
        "Get estimated refund info for returning/canceling an energy rental. " +
        "Shows estimatedRefundTrx (deducting unrecovered energy fee using on-chain usageChargeRatio, matching JustLend app — " +
        "pass endOrderType='receiver' when the receiver initiates the return), " +
        "remaining rent, security deposit, usage rental cost, unrecovered energy, and daily rent cost; " +
        "marks unverified fields as null (listed in unknownFields) when the backend API or usageChargeRatio is unavailable.",
      inputSchema: {
        renterAddress: tronAddress("Renter address. Default: configured wallet").optional(),
        receiverAddress: tronAddress("Receiver address"),
        endOrderType: z
          .enum(["renter", "receiver"])
          .optional()
          .describe("Who initiates the return: 'renter' (default, renter ends order) or 'receiver' (receiver ends order)"),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Return Rental Info", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ renterAddress, receiverAddress, endOrderType = "renter", network = services.getGlobalNetwork() }) => {
      try {
        const renter = renterAddress || await services.getWalletAddress();
        const info = await services.getReturnRentalInfo(renter, receiverAddress, network, endOrderType);
        return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  // ============================================================================
  // ENERGY RENTAL (Write)
  // ============================================================================

  server.registerTool(
    "rent_energy",
    {
      description:
        "Rent energy from JustLend for a specified receiver address. " +
        "Automatically calculates TRX needed from verified live on-chain parameters and rates (fails closed if live inputs cannot be verified). " +
        "For NEW rentals: durationHours is required (minimum 1 hour), minimum energy is 300,000. " +
        "For RENEWALS (existing active rental to the same receiver): durationHours is OPTIONAL and ADDITIVE — " +
        "omit or pass 0 to keep the existing order's remaining duration, or pass > 0 to ADD extra hours onto the remaining duration " +
        "(totalDuration = existingRemaining + durationHours, included in renewal prepayment). Minimum energy for renewal is 50,000. " +
        "Always preview first with calculate_energy_rental_price (passing receiverAddress and the same durationHours — forward rentEnergyParams including durationHours, maxPrepaymentTrx, and expectedIsRenewal, never totalDurationHours) and confirm order type, added duration, total duration, and prepayment cap before calling rent_energy. " +
        "When provided (recommended; optional for 1.1.x backward compatibility), execution aborts BEFORE signing if live order existence disagrees with expectedIsRenewal or if live required prepayment exceeds maxPrepaymentTrx. " +
        "Pre-checks: rental not paused, expectedIsRenewal matches on-chain order state (if provided), amount within limits, live prepayment <= maxPrepaymentTrx (if provided), sufficient TRX balance.",
      inputSchema: {
        receiverAddress: tronAddress("Address that will receive the energy"),
        energyAmount: strictFiniteNumber(50000).describe("Amount of energy to rent (minimum 300,000 for new rental, minimum 50,000 for renewal)"),
        durationHours: strictFiniteNumber(0).optional().describe("Rental duration in hours. Required for NEW rentals (minimum 1 hour). For RENEWALS: optional ADDITIONAL hours added to the existing order's remaining duration (0 or omitted = keep current remaining duration; > 0 extends total duration and increases renewal prepayment; required > 0 if expired)."),
        maxPrepaymentTrx: strictFiniteNumber(0).optional().describe("Optional recommended user-confirmed maximum TRX prepayment ceiling from calculate_energy_rental_price (e.g. rentEnergyParams.maxPrepaymentTrx). When provided, aborts before signing if live prepayment exceeds this cap."),
        expectedIsRenewal: z.boolean().optional().describe("Optional recommended guard matching calculate_energy_rental_price's isRenewal / rentEnergyParams.expectedIsRenewal (true for renewal, false for new rental). When provided, aborts before signing if on-chain order state changed since preview."),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Rent Energy", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ receiverAddress, energyAmount, durationHours, maxPrepaymentTrx, expectedIsRenewal, network = services.getGlobalNetwork() }) => {
      try {
        if (
          maxPrepaymentTrx !== undefined &&
          (typeof maxPrepaymentTrx !== "number" || !Number.isFinite(maxPrepaymentTrx) || maxPrepaymentTrx < 0)
        ) {
          throw new Error(
            "maxPrepaymentTrx must be a non-negative finite number when provided",
          );
        }
        if (expectedIsRenewal !== undefined && typeof expectedIsRenewal !== "boolean") {
          throw new Error(
            "expectedIsRenewal must be a boolean when provided",
          );
        }
        const durationSeconds = durationHours !== undefined ? durationHours * 3600 : undefined;
        const result = await services.rentEnergy(receiverAddress, energyAmount, durationSeconds, network, {
          ...(maxPrepaymentTrx !== undefined ? { maxPrepaymentTrx } : {}),
          ...(expectedIsRenewal !== undefined ? { expectedIsRenewal } : {}),
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "return_energy_rental",
    {
      description:
        "Return (cancel) an active energy rental. As a renter, provide the receiver address. " +
        "As a receiver, provide the renter address. " +
        "Pre-checks: active rental must exist between the two addresses.",
      inputSchema: {
        counterpartyAddress: tronAddress("The other party's address (receiver if you are renter, renter if you are receiver)"),
        endOrderType: z.enum(["renter", "receiver"]).optional().describe("Your role: 'renter' (default) or 'receiver'"),
        network: z.string().optional().describe("Network. Default: mainnet"),
      },
      annotations: { title: "Return Energy Rental", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ counterpartyAddress, endOrderType = "renter", network = services.getGlobalNetwork() }) => {
      try {

        const result = await services.returnEnergyRental(counterpartyAddress, endOrderType, network);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error: any) {
        return toolError(error);
      }
    },
  );
}
