/**
 * User energy rental order queries: backend API pagination, buffered continuation
 * cursor serving, and event-scan page/slice orchestration.
 */

import { getApiHost } from "../chains.js";
import { fetchWithTimeout } from "./http.js";
import {
  isNileNetwork,
  parseNonNegativeInteger,
  logEnergyRentalFallback,
  validateTronAddress,
  type DataCompleteness,
  type EventScanOptions,
  type EventOrderScanResult,
} from "./energy-rental-helpers.js";
import { getRentInfo } from "./energy-rental-market.js";
import {
  CONTINUATION_CURSOR_PREFIX,
  MEMORY_CURSOR_PREFIX,
  buildEventEndpointConfig,
  encodeContinuationCursor,
  decodeContinuationCursor,
  getOrdersFromContractEvents,
} from "./energy-rental-events.js";

async function serveContinuationCursorBatch(
  normalizedCursor: string,
  address: string,
  canonicalNetwork: "mainnet" | "nile",
  type: "renter" | "receiver" | "all",
  page: number,
  pageSize: number,
  network: string,
) {
  const { allowedPathname, baseEventUrl, allowedOrigin } = buildEventEndpointConfig(network);
  const decoded = decodeContinuationCursor(
    normalizedCursor,
    address,
    canonicalNetwork,
    type,
    baseEventUrl,
    allowedOrigin,
    allowedPathname,
  );

  if (decoded.pr.length === 0 && decoded.pv.length === 0) {
    // Buffered pairs are already drained; advance to the next TronGrid event window while skipping
    // counterparties already emitted in earlier batches.
    return {
      kind: "advance" as const,
      eventScanCursor: decoded.next!,
      priorSeenRenterReceivers: decoded.sr,
      priorSeenReceiverRenters: decoded.sv,
      priorUnverifiedEvents: decoded.ue,
      priorUnverifiedPairs: decoded.up,
    };
  }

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
    kind: "response" as const,
    response: {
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
    },
  };
}

async function fetchBackendRentalOrders(
  address: string,
  type: "renter" | "receiver" | "all",
  page: number,
  pageSize: number,
  network: string,
) {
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
        kind: "response" as const,
        response: {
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
        },
      };
    }

    return {
      kind: "response" as const,
      response: {
        total: type === "receiver" ? 0 : effectiveTotal,
        receiverTotal: effectiveReceiverTotal,
        backendReceiverTotal: effectiveBackendReceiverTotal,
        ...(omittedSelfRentalsCount > 0 && mergedReceiverTotal !== null ? { mergedReceiverTotal } : {}),
        orders: type === "receiver" ? [] : renterOrders,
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
      },
    };
  } catch (error: any) {
    const apiError = error?.message || String(error);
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
    return { kind: "fallback" as const, apiError };
  }
}

function buildCompleteEventScanPage(
  address: string,
  canonicalNetwork: "mainnet" | "nile",
  type: "renter" | "receiver" | "all",
  page: number,
  pageSize: number,
  filteredRenterOrders: any[],
  filteredReceiverOrders: any[],
  pagesScanned: number,
) {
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
    pagesScanned,
    unverifiedEvents: 0,
    unverifiedPairs: 0,
  };
}

function buildIncompleteEventScanSlice(
  address: string,
  canonicalNetwork: "mainnet" | "nile",
  type: "renter" | "receiver" | "all",
  page: number,
  pageSize: number,
  normalizedCursor: string,
  resumedFromContinuationCursor: boolean,
  priorSeenRenterReceivers: string[],
  priorSeenReceiverRenters: string[],
  priorUnverifiedEvents: number,
  priorUnverifiedPairs: number,
  filteredRenterOrders: any[],
  filteredReceiverOrders: any[],
  eventOrders: EventOrderScanResult,
) {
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

  // Serve buffered continuation cursors (`evtcur:v1:...` or `evtcur:m1:...`) directly or advance to TronGrid.
  if (
    normalizedCursor.startsWith(CONTINUATION_CURSOR_PREFIX) ||
    normalizedCursor.startsWith(MEMORY_CURSOR_PREFIX)
  ) {
    const continuation = await serveContinuationCursorBatch(
      normalizedCursor,
      address,
      canonicalNetwork,
      type,
      page,
      pageSize,
      network,
    );
    if (continuation.kind === "response") {
      return continuation.response;
    }
    resumedFromContinuationCursor = true;
    eventScanCursor = continuation.eventScanCursor;
    priorSeenRenterReceivers = continuation.priorSeenRenterReceivers;
    priorSeenReceiverRenters = continuation.priorSeenReceiverRenters;
    priorUnverifiedEvents = continuation.priorUnverifiedEvents;
    priorUnverifiedPairs = continuation.priorUnverifiedPairs;
  }

  if (!normalizedCursor && !isNileNetwork(network)) {
    const backend = await fetchBackendRentalOrders(address, type, page, pageSize, network);
    if (backend.kind === "response") {
      return backend.response;
    }
    apiError = backend.apiError;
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
    return buildCompleteEventScanPage(
      address,
      canonicalNetwork,
      type,
      page,
      pageSize,
      filteredRenterOrders,
      filteredReceiverOrders,
      eventOrders.pagesScanned,
    );
  }

  return buildIncompleteEventScanSlice(
    address,
    canonicalNetwork,
    type,
    page,
    pageSize,
    normalizedCursor,
    resumedFromContinuationCursor,
    priorSeenRenterReceivers,
    priorSeenReceiverRenters,
    priorUnverifiedEvents,
    priorUnverifiedPairs,
    filteredRenterOrders,
    filteredReceiverOrders,
    eventOrders,
  );
}
