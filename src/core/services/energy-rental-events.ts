/**
 * Paginated TronGrid RentResource event scanning and continuation cursor codec
 * (`evtcur:v1:` stateless base64url + `evtcur:m1:` bounded in-memory spillover).
 */

import { randomBytes } from "crypto";
import { TronWeb } from "tronweb";
import { getTronWeb } from "./clients.js";
import { getJustLendAddresses, getNetworkConfig } from "../chains.js";
import { fetchWithTimeout } from "./http.js";
import {
  TRON_ADDRESS_RE,
  DEFAULT_EVENT_SCAN_MAX_PAGES,
  isNileNetwork,
  parseNonNegativeInteger,
  logEnergyRentalFallback,
  type EventScanOptions,
  type EventOrderScanResult,
} from "./energy-rental-helpers.js";
import { getRentInfo } from "./energy-rental-market.js";

export const CONTINUATION_CURSOR_PREFIX = "evtcur:v1:";
export const MEMORY_CURSOR_PREFIX = "evtcur:m1:";
const MAX_CONTINUATION_CURSOR_LEN = 131_072;
const MAX_MEMORY_CURSORS = 64;
const MEMORY_CURSOR_TTL_MS = 15 * 60 * 1000; // 15 minutes

export interface EventEndpointConfig {
  marketAddress: string;
  allowedPathname: string;
  baseEventUrl: string;
  allowedOrigin: string;
}

export interface EventContinuationCursorPayload {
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

export interface DecodedEventContinuationCursorPayload extends EventContinuationCursorPayload {
  sr: string[];
  sv: string[];
}

const memoryContinuationCursors = new Map<
  string,
  { payload: EventContinuationCursorPayload; expiresAt: number }
>();

export function buildEventEndpointConfig(network: string): EventEndpointConfig {
  const addrs = getJustLendAddresses(network);
  const marketAddress = addrs.strx.market;
  const networkConfig = getNetworkConfig(network);
  const allowedPathname = `/v1/contracts/${marketAddress}/events`;
  const baseEventUrl =
    `${networkConfig.fullNode}${allowedPathname}` +
    `?event_name=RentResource&only_confirmed=true&limit=200`;
  const allowedOrigin = new URL(networkConfig.fullNode).origin;
  return { marketAddress, allowedPathname, baseEventUrl, allowedOrigin };
}

// ============================================================================
// TronGrid Event Pagination & URL Validation
// ============================================================================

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
  const { allowedPathname, baseEventUrl, allowedOrigin } = buildEventEndpointConfig(network);
  const maxPages =
    typeof options.maxPages === "number" && Number.isInteger(options.maxPages) && options.maxPages > 0
      ? options.maxPages
      : DEFAULT_EVENT_SCAN_MAX_PAGES;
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

// ============================================================================
// Continuation Cursor Codec (`evtcur:v1:` / `evtcur:m1:`)
// ============================================================================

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

export function encodeContinuationCursor(payload: EventContinuationCursorPayload): string {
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

export function decodeContinuationCursor(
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
