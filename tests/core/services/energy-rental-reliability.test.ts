import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TronWeb } from "tronweb";

const { mockGetTronWeb, mockGetSigningClient, mockSafeSend, mockCheckResourceSufficiency, mockWaitForTransaction } = vi.hoisted(() => ({
  mockGetTronWeb: vi.fn(),
  mockGetSigningClient: vi.fn(),
  mockSafeSend: vi.fn(),
  mockCheckResourceSufficiency: vi.fn(),
  mockWaitForTransaction: vi.fn(),
}));

vi.mock("../../../src/core/services/clients.js", () => ({
  getTronWeb: mockGetTronWeb,
}));

vi.mock("../../../src/core/services/wallet.js", () => ({
  getSigningClient: mockGetSigningClient,
}));

vi.mock("../../../src/core/services/contracts.js", () => ({
  safeSend: mockSafeSend,
}));

vi.mock("../../../src/core/services/lending.js", () => ({
  checkResourceSufficiency: mockCheckResourceSufficiency,
}));

vi.mock("../../../src/core/services/transactions.js", () => ({
  waitForTransaction: mockWaitForTransaction,
}));

import {
  getEnergyRentalDashboard,
  getEnergyRentalParams,
  getRentalRate,
  getRentInfo,
  getReturnRentalInfo,
  calculateRentalPrice,
  calculateRenewalPrice,
  resolveExistingRentalRemainingSeconds,
  getUserRentalOrders,
  rentEnergy,
  returnEnergyRental,
  computePrepaymentSun,
  trxToSunFloor,
} from "../../../src/core/services/energy-rental.js";

const padUint = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const pad3Words = (a: bigint | number, b: bigint | number = 0, c: bigint | number = 0) =>
  padUint(a) + padUint(b) + padUint(c);

const RENTER = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
const RECEIVER = "TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5";
const OTHER = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const RENTER_HEX = "0x" + "0".repeat(36) + "1111";
const RECEIVER_HEX = "0x" + "0".repeat(36) + "2222";
const OTHER_A_HEX = "0x" + "0".repeat(36) + "aaaa";
const OTHER_B_HEX = "0x" + "0".repeat(36) + "bbbb";

type SelectorResult =
  | string
  | null
  | Error
  | { rawResponse: any };

function makeTronWeb(
  selectorHandler: (
    selector: string,
    contractAddr?: string,
    parameters?: Array<{ type: string; value: string | number }>,
  ) => SelectorResult,
) {
  return {
    defaultAddress: { base58: RENTER, hex: "418840e6c55b9ada326d211d818c34a994aeced808" },
    sha3: vi.fn(() => "0xabcdef"),
    address: {
      fromHex: (hex: string) => {
        if (hex.toLowerCase().endsWith("1111")) return RENTER;
        if (hex.toLowerCase().endsWith("2222")) return RECEIVER;
        return OTHER;
      },
    },
    trx: {
      getBalance: vi.fn(async () => 50_000_000_000), // 50,000 TRX
      getAccountResources: vi.fn(async () => ({
        TotalEnergyLimit: 180_000_000_000,
        TotalEnergyWeight: 6_000_000_000,
      })),
    },
    transactionBuilder: {
      triggerSmartContract: vi.fn(
        async (
          contractAddr: string,
          selector: string,
          _options: any,
          parameters: Array<{ type: string; value: string | number }>,
        ) => {
          const res = selectorHandler(selector, contractAddr, parameters);
          if (res instanceof Error) throw res;
          if (res && typeof res === "object" && "rawResponse" in res) return res.rawResponse;
          if (res === null) return { result: { result: true }, constant_result: [] };
          return { result: { result: true }, constant_result: [res] };
        },
      ),
    },
  };
}

describe("JL-069: energy-rental fail-closed reads, strict ABI checks & partial-dashboard honesty", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("getEnergyRentalDashboard marks unread fields as null/unknown with isFallback=true on Nile and on mainnet API failure", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => null));

    // Nile skips backend API and reads only global network resources
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not call backend on Nile");
    });
    globalThis.fetch = fetchSpy as any;

    const nileDash = await getEnergyRentalDashboard("nile");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nileDash.source).toBe("on-chain-resources");
    expect(nileDash.isFallback).toBe(true);
    expect(nileDash.isPartial).toBe(true);
    expect(nileDash.energyStakePerTrx).toBe(30);
    expect(nileDash.energyLimit).toBe(180_000_000_000);
    // Unread fields must be null (unknown), never fabricated 1:1 / 0 / 14 defaults
    expect(nileDash.trxPrice).toBeNull();
    expect(nileDash.exchangeRate).toBeNull();
    expect(nileDash.totalApy).toBeNull();
    expect(nileDash.voteApy).toBeNull();
    expect(nileDash.totalSupply).toBeNull();
    expect(nileDash.totalUnfreezable).toBeNull();
    expect(nileDash.unfreezeDelayDays).toBeNull();
    expect(nileDash.sTrx1Trx).toBeNull();
    expect(nileDash.trx1sTrx).toBeNull();
    expect(nileDash.unknownFields).toContain("exchangeRate");
    expect(nileDash.unknownFields).toContain("totalSupply");

    // Mainnet partial backend API response marks missing/null fields in unknownFields with isPartial=true
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: { energyStakePerTrx: 30, exchangeRate: "1050000000000000000", trxPrice: null },
      }),
    })) as any;
    const partialMainnet = await getEnergyRentalDashboard("mainnet");
    expect(partialMainnet.source).toBe("backend-api");
    expect(partialMainnet.isFallback).toBe(false);
    expect(partialMainnet.isPartial).toBe(true);
    expect(partialMainnet.trxPrice).toBeNull();
    expect(partialMainnet.totalSupply).toBeNull();
    expect(partialMainnet.unknownFields).toContain("trxPrice");
    expect(partialMainnet.unknownFields).toContain("totalSupply");

    // Mainnet fallback when backend API fails behaves identically
    globalThis.fetch = vi.fn(async () => {
      throw new Error("dashboard API down");
    }) as any;
    const mainnetFallback = await getEnergyRentalDashboard("mainnet");
    expect(mainnetFallback.source).toBe("on-chain-resources");
    expect(mainnetFallback.isFallback).toBe(true);
    expect(mainnetFallback.isPartial).toBe(true);
    expect(mainnetFallback.exchangeRate).toBeNull();
    expect(mainnetFallback.totalSupply).toBeNull();

    // Malformed array/object/hex numeric values (Number([])===0, Number([30])===30, Number("0x1e")===30) MUST be rejected
    for (const badPayload of [
      { energyStakePerTrx: [30], exchangeRate: [1e18], trxPrice: [] },
      { energyStakePerTrx: "0x1e", exchangeRate: "1000000000000000000", trxPrice: "0.25" },
      { energyStakePerTrx: { valueOf: () => 30 }, exchangeRate: 1e18 },
    ]) {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({ code: 0, data: badPayload }),
      })) as any;
      const rejected = await getEnergyRentalDashboard("mainnet");
      expect(rejected.source).toBe("on-chain-resources");
      expect(rejected.isFallback).toBe(true);
      expect(rejected.trxPrice).toBeNull();
    }
  });

  it("getEnergyRentalParams throws instead of returning hardcoded defaults when RPC fails or returns result.result=false / REVERT", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb(() => new Error("RPC node timeout")),
    );
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental parameters/,
    );

    // result: { result: false } is a truthy JS object and must be rejected
    mockGetTronWeb.mockReturnValue(
      makeTronWeb(() => ({
        rawResponse: {
          result: { result: false },
          constant_result: [padUint(1)],
        },
      })),
    );
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental parameters/,
    );

    // contractRet !== SUCCESS must be rejected
    mockGetTronWeb.mockReturnValue(
      makeTronWeb(() => ({
        rawResponse: {
          result: { result: true },
          transaction: { ret: [{ contractRet: "REVERT" }] },
          constant_result: [padUint(1)],
        },
      })),
    );
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental parameters/,
    );
  });

  it("getEnergyRentalParams fails closed when rentPaused or usageChargeRatio cannot be verified on mainnet or Nile", async () => {
    const baseHandler = (opts: { withUsageCharge?: boolean; withRentPaused?: boolean }) => (selector: string) => {
      if (selector === "liquidateThreshold()") return padUint(86400);
      if (selector === "feeRatio()") return padUint(13_500_000_000_000_000n); // 0.0135
      if (selector === "minFee()") return padUint(10_800_000); // 10.8 TRX
      if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
      if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
      if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
      if (selector === "rentPaused(uint256)") return opts.withRentPaused === false ? null : padUint(0);
      if (selector === "usageChargeRatio()") return opts.withUsageCharge === false ? null : padUint(135_000_000_000_000_000n);
      return null;
    };

    // Missing rentPaused fails closed
    mockGetTronWeb.mockReturnValue(makeTronWeb(baseHandler({ withRentPaused: false })));
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(/rentPaused/);

    // Missing usageChargeRatio fails closed on BOTH mainnet and Nile (no silent 0.5 default)
    mockGetTronWeb.mockReturnValue(makeTronWeb(baseHandler({ withUsageCharge: false })));
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(/usageChargeRatio/);
    await expect(getEnergyRentalParams("nile")).rejects.toThrow(/usageChargeRatio/);

    // Complete on-chain responses succeed on both mainnet and Nile with hasFallbackDefaults=false
    mockGetTronWeb.mockReturnValue(makeTronWeb(baseHandler({})));
    const nileParams = await getEnergyRentalParams("nile");
    expect(nileParams.source).toBe("on-chain");
    expect(nileParams.hasFallbackDefaults).toBe(false);
    expect(nileParams.usageChargeRatio).toBeCloseTo(0.135, 6);
    expect(nileParams.fieldSources.usageChargeRatio).toBe("on-chain");
  });

  it("getRentalRate requires BOTH _rentalRate and _stableRate on market proxy (no energyRateModel fallback)", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n); // 2e-8
        if (selector === "_stableRate(uint256)") return padUint(30_000_000_000n); // 3e-8
        return null;
      }),
    );
    const primary = await getRentalRate(10000, "mainnet");
    expect(primary.source).toBe("market-proxy-on-chain");
    expect(primary.isFallback).toBe(false);
    expect(primary.effectiveRate).toBeCloseTo(3e-8, 12);

    // If _stableRate fails even when energyRateModel would have returned a value, MUST fail closed
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n);
        if (selector === "_stableRate(uint256)") return null;
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "getRentalRate(uint256,uint256)") return padUint(25_000_000_000n);
        return null;
      }),
    );
    await expect(getRentalRate(10000, "mainnet")).rejects.toThrow(/_stableRate/);
    await expect(getRentalRate(10000, "nile")).rejects.toThrow(/_stableRate/);

    // If _rentalRate fails, MUST fail closed
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "_stableRate(uint256)") return padUint(30_000_000_000n);
        return null;
      }),
    );
    await expect(getRentalRate(10000, "nile")).rejects.toThrow(/_rentalRate/);
  });

  it("getRentInfo requires exact 3-word ABI payloads and throws on RPC errors or malformed responses", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => new Error("RPC down")));
    await expect(getRentInfo(RENTER, RECEIVER, "mainnet")).rejects.toThrow(
      /rental status is unknown/,
    );

    // 1-word truncated payload must be rejected
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return padUint(120_000_000);
        if (selector === "rentals(address,address,uint256)") return padUint(5_000_000_000);
        return null;
      }),
    );
    await expect(getRentInfo(RENTER, RECEIVER, "mainnet")).rejects.toThrow(
      /rental status is unknown/,
    );

    // Valid 3-word ABI payloads succeed
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(120_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(5_000_000_000, 120_000_000, 1);
        return null;
      }),
    );
    const info = await getRentInfo(RENTER, RECEIVER, "mainnet");
    expect(info.hasActiveRental).toBe(true);
    expect(info.liquidatable).toBe(false);
    expect(info.status).toBe("active");
    expect(info.source).toBe("on-chain");
  });

  it("calculateRentalPrice fails closed when params or rate fail and includes sources on success", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: { energyStakePerTrx: 30, exchangeRate: 1e18, trxPrice: 0.25 },
      }),
    })) as any;

    mockGetTronWeb.mockReturnValue(makeTronWeb(() => new Error("RPC unavailable")));
    await expect(calculateRentalPrice(300000, 86400, "mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental parameters/,
    );

    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "liquidateThreshold()") return padUint(86400);
        if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n);
        if (selector === "minFee()") return padUint(20_000_000);
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
        if (selector === "rentPaused(uint256)") return padUint(0);
        if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
        if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n);
        if (selector === "_stableRate(uint256)") return padUint(30_000_000_000n);
        return null;
      }),
    );
    const quote = await calculateRentalPrice(300000, 86400, "mainnet");
    expect(quote.sources).toEqual({
      energyStakePerTrx: "backend-api",
      params: "on-chain",
      usageChargeRatio: "on-chain",
      rate: "market-proxy-on-chain",
    });
  });

  it("getReturnRentalInfo marks unverified breakdown fields as null/unknown when API is unavailable", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("quit API down");
    }) as any;
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(150_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(5_000_000_000, 150_000_000, 1);
        return null;
      }),
    );

    const res = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
    expect(res.source).toBe("on-chain-upper-bound");
    expect(res.isEstimateComplete).toBe(false);
    expect(res.securityDeposit).toBe(150);
    expect(res.maxPossibleRefundTrx).toBe(150);
    expect(res.estimatedRefundTrx).toBeNull();
    expect(res.usageRental).toBeNull();
    expect(res.usageChargeRatio).toBeNull();
    expect(res.unknownFields).toEqual(
      expect.arrayContaining([
        "rentRemain",
        "usageRental",
        "dailyRent",
        "rentAmount",
        "unrecoveredEnergyAmount",
        "usageChargeRatio",
        "estimatedRefundTrx",
      ]),
    );

    // Null / array / object / hex securityDeposit/rentRemain MUST NOT coerce to 0 via Number([])===0 or Number(null)===0
    for (const badReturnData of [
      { securityDeposit: null, rentRemain: null },
      { securityDeposit: [], rentRemain: [] },
      { securityDeposit: [""], rentRemain: [0] },
      { securityDeposit: "0x0", rentRemain: "0x0" },
    ]) {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          code: 0,
          data: badReturnData,
        }),
      })) as any;
      const badResp = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
      expect(badResp.source).toBe("on-chain-upper-bound");
      expect(badResp.estimatedRefundTrx).toBeNull();
      expect(badResp.isEstimateComplete).toBe(false);
    }

    // Partial backend return-info response marks missing breakdown fields null and isEstimateComplete=false
    // (never claims estimatedRefundTrx = securityDeposit + rentRemain without knowing unrecovered energy deduction)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: { securityDeposit: "100", rentRemain: "50" },
      }),
    })) as any;
    const partialQuit = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
    expect(partialQuit.source).toBe("backend-api");
    expect(partialQuit.securityDeposit).toBe(100);
    expect(partialQuit.rentRemain).toBe(50);
    expect(partialQuit.maxPossibleRefundTrx).toBe(150);
    expect(partialQuit.estimatedRefundTrx).toBeNull();
    expect(partialQuit.usageRental).toBeNull();
    expect(partialQuit.dailyRent).toBeNull();
    expect(partialQuit.isEstimateComplete).toBe(false);
    expect(partialQuit.unknownFields).toEqual(
      expect.arrayContaining([
        "dailyRent",
        "rentAmount",
        "unrecoveredEnergyAmount",
        "usageChargeRatio",
        "usageRental",
        "estimatedRefundTrx",
      ]),
    );
  });

  it("getReturnRentalInfo uses live TRX/Energy units and deducts unrecovered energy fee matching app-justlend", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(47_198_415, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(206_500_342_384, 47_198_415, 1);
        // usageChargeRatio = 0.5 (5e17)
        if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
        return null;
      }),
    );

    // Live mainnet /strx/rent/quit shape: TRX for deposit/remain/dailyRent, Energy for rentAmount/unrecoveredEnergyAmount
    const liveQuitPayload = {
      code: 0,
      message: "SUCCESS",
      data: {
        securityDeposit: "47.198415",
        rentRemain: "232.109640",
        unrecoveredEnergyAmount: "1341057.11932421",
        dailyRent: "108.793658",
        rentAmount: "2000346.17391127",
      },
    };
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => liveQuitPayload,
    })) as any;

    // 1. Third-party rental (renter !== receiver): no +10,000 self-tx energy adjustment
    const thirdParty = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
    expect(thirdParty.source).toBe("backend-api");
    expect(thirdParty.isEstimateComplete).toBe(true);
    expect(thirdParty.unknownFields).toEqual([]);
    expect(thirdParty.securityDeposit).toBeCloseTo(47.198415, 6);
    expect(thirdParty.rentRemain).toBeCloseTo(232.10964, 6);
    expect(thirdParty.dailyRent).toBeCloseTo(108.793658, 6);
    expect(thirdParty.rentAmount).toBeCloseTo(2000346.17391127, 4);
    expect(thirdParty.unrecoveredEnergyAmount).toBeCloseTo(1341057.11932421, 4);
    expect(thirdParty.usageChargeRatio).toBe(0.5);
    const expectedThirdPartyFee = 108.793658 * (1341057.11932421 / 2000346.17391127) * 0.5;
    expect(thirdParty.usageRental).toBeCloseTo(expectedThirdPartyFee, 6);
    expect(thirdParty.estimatedRefundTrx).toBeCloseTo(47.198415 + 232.10964 - expectedThirdPartyFee, 6);
    expect(thirdParty.maxPossibleRefundTrx).toBeCloseTo(279.308055, 6);

    // 2. Self-rental (A -> A, A returns): adds 10,000 Energy to unrecoveredEnergyAmount (matching EndOrderModal.jsx)
    const selfRental = await getReturnRentalInfo(RENTER, RENTER, "mainnet");
    expect(selfRental.isEstimateComplete).toBe(true);
    expect(selfRental.unknownFields).toEqual([]);
    const expectedSelfFee = 108.793658 * ((1341057.11932421 + 10_000) / 2000346.17391127) * 0.5;
    expect(selfRental.usageRental).toBeCloseTo(expectedSelfFee, 6);
    expect(selfRental.estimatedRefundTrx).toBeCloseTo(47.198415 + 232.10964 - expectedSelfFee, 6);

    // 2b. Receiver-initiated return (A -> B, B returns): caller IS receiver, so +10,000 Energy applies identically to app
    const receiverInitiated = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet", "receiver");
    expect(receiverInitiated.isEstimateComplete).toBe(true);
    expect(receiverInitiated.unknownFields).toEqual([]);
    expect(receiverInitiated.usageRental).toBeCloseTo(expectedSelfFee, 6);
    expect(receiverInitiated.estimatedRefundTrx).toBeCloseTo(47.198415 + 232.10964 - expectedSelfFee, 6);
    expect(receiverInitiated.estimatedRefundTrx!).toBeLessThan(thirdParty.estimatedRefundTrx!);

    await expect(
      getReturnRentalInfo(RENTER, RECEIVER, "mainnet", "invalid" as any),
    ).rejects.toThrow("endOrderType must be 'renter' or 'receiver'");

    // 3. Fee capped at securityDeposit + rentRemain (never negative estimatedRefundTrx)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          securityDeposit: "10",
          rentRemain: "5",
          unrecoveredEnergyAmount: "2000000",
          dailyRent: "100",
          rentAmount: "1000000",
        },
      }),
    })) as any;
    const capped = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
    expect(capped.isEstimateComplete).toBe(true);
    expect(capped.usageRental).toBe(15);
    expect(capped.estimatedRefundTrx).toBe(0);

    // 4. Division-by-zero (rentAmount=0 with unrecoveredEnergyAmount>0) marks usageRental/estimatedRefundTrx unknown
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          securityDeposit: "10",
          rentRemain: "5",
          unrecoveredEnergyAmount: "1000",
          dailyRent: "10",
          rentAmount: "0",
        },
      }),
    })) as any;
    const zeroRent = await getReturnRentalInfo(RENTER, RECEIVER, "mainnet");
    expect(zeroRent.isEstimateComplete).toBe(false);
    expect(zeroRent.usageRental).toBeNull();
    expect(zeroRent.estimatedRefundTrx).toBeNull();
    expect(zeroRent.unknownFields).toEqual(expect.arrayContaining(["usageRental", "estimatedRefundTrx"]));
  });

  it("returnEnergyRental throws on explicit on-chain failure and sets returnedTrxAmount=null when receipt is unconfirmed", async () => {
    const tronWeb = makeTronWeb((selector) => {
      if (selector === "getRentInfo(address,address,uint256)") return pad3Words(150_000_000, 1, 0);
      if (selector === "rentals(address,address,uint256)") return pad3Words(5_000_000_000, 150_000_000, 1);
      return null;
    });
    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);
    mockSafeSend.mockResolvedValue({ txID: "tx_return_fail" });

    // Explicit REVERT receipt MUST throw, never return a returnedTrxAmount
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_return_fail",
      receipt: { result: "REVERT" },
      resMessage: Buffer.from("order already closed", "utf8").toString("hex"),
      log: [],
    });
    await expect(returnEnergyRental(RECEIVER, "renter", "mainnet")).rejects.toThrow(
      /failed on-chain \(REVERT: order already closed\)/,
    );

    // Top-level FAILED receipt MUST throw too
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_return_fail",
      result: "FAILED",
      log: [],
    });
    await expect(returnEnergyRental(RECEIVER, "renter", "mainnet")).rejects.toThrow(
      /failed on-chain \(FAILED\)/,
    );

    // Unconfirmed receipt timeout MUST NOT fabricate returnedTrxAmount = pre-tx rentBalance
    mockSafeSend.mockResolvedValue({ txID: "tx_return_unconfirmed" });
    mockWaitForTransaction.mockRejectedValue(new Error("receipt timeout"));

    const res = await returnEnergyRental(RECEIVER, "renter", "mainnet");
    expect(res.txId).toBe("tx_return_unconfirmed");
    expect(res.receiptParsed).toBe(false);
    expect(res.confirmationStatus).toBe("unconfirmed");
    expect(res.returnedTrxAmount).toBeNull();
    expect(res.usageRental).toBeNull();
    expect(res.refundedDeposit).toBeNull();
    expect(res.requestedReturnTrxAmount).toBe(5000);
    expect(res.preTxSecurityDeposit).toBe(150);
  });

  it("returnEnergyRental requires complete ReturnResource log identity (market address + 3 topics with ABI-padded renter/receiver) before confirming returnedTrxAmount", async () => {
    const returnTopic = TronWeb.sha3(
      "ReturnResource(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
    ).replace(/^0x/i, "").toLowerCase();
    const marketHex = TronWeb.address.toHex("TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd").replace(/^41/i, "").toLowerCase();
    const otherContractHex = TronWeb.address.toHex(OTHER).replace(/^41/i, "").toLowerCase();
    const renterHex = TronWeb.address.toHex(RENTER).replace(/^41/i, "").toLowerCase();
    const receiverHex = TronWeb.address.toHex(RECEIVER).replace(/^41/i, "").toLowerCase();
    const otherAddrHex = TronWeb.address.toHex(OTHER).replace(/^41/i, "").toLowerCase();
    const padTopicAddr = (hex40: string) => "0".repeat(24) + hex40;

    // 7 uint256 words: subedAmount=5000 TRX, resourceType=1, usageRental=12 TRX, subedSecurityDeposit=138 TRX, amount=0, securityDeposit=0, rentIndex=1
    const validReturnData =
      padUint(5_000_000_000) +
      padUint(1) +
      padUint(12_000_000) +
      padUint(138_000_000) +
      padUint(0) +
      padUint(0) +
      padUint(1);

    const tronWeb = {
      ...makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(150_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(5_000_000_000, 150_000_000, 1);
        return null;
      }),
      sha3: vi.fn((sig: string) => TronWeb.sha3(sig)),
    };
    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);
    mockSafeSend.mockResolvedValue({ txID: "tx_return_identity" });

    // 1. Missing log.address MUST NOT confirm returnedTrxAmount
    // 2. Missing indexed renter/receiver topics (topics.length < 3) MUST NOT confirm returnedTrxAmount
    // 3. Malformed non-zero-padded topic1 MUST NOT confirm returnedTrxAmount
    // 4. Wrong emitting contract address MUST NOT confirm returnedTrxAmount
    // 5. Wrong renter/receiver pair in topics MUST NOT confirm returnedTrxAmount
    const badLogs = [
      { topics: [returnTopic, padTopicAddr(renterHex), padTopicAddr(receiverHex)], data: validReturnData },
      { address: marketHex, topics: [returnTopic], data: validReturnData },
      { address: marketHex, topics: [returnTopic, padTopicAddr(renterHex)], data: validReturnData },
      { address: marketHex, topics: [returnTopic, "1".repeat(24) + renterHex, padTopicAddr(receiverHex)], data: validReturnData },
      { address: otherContractHex, topics: [returnTopic, padTopicAddr(renterHex), padTopicAddr(receiverHex)], data: validReturnData },
      { address: marketHex, topics: [returnTopic, padTopicAddr(otherAddrHex), padTopicAddr(receiverHex)], data: validReturnData },
    ];

    for (const badLog of badLogs) {
      mockWaitForTransaction.mockResolvedValue({
        id: "tx_return_identity",
        receipt: { result: "SUCCESS" },
        log: [badLog],
      });
      const unverified = await returnEnergyRental(RECEIVER, "renter", "mainnet");
      expect(unverified.receiptParsed).toBe(false);
      expect(unverified.confirmationStatus).toBe("confirmed-no-event-log");
      expect(unverified.returnedTrxAmount).toBeNull();
      expect(unverified.usageRental).toBeNull();
      expect(unverified.refundedDeposit).toBeNull();
    }

    // 6. Full valid identity with TRON's official top-level `result: "SUCESS"` (single C) + `receipt.result: "SUCCESS"`
    //    MUST succeed and confirm amounts (never throw on official TRON `SUCESS` code)
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_return_identity",
      result: "SUCESS",
      receipt: { result: "SUCCESS" },
      log: [
        {
          address: marketHex,
          topics: [returnTopic, padTopicAddr(renterHex), padTopicAddr(receiverHex)],
          data: validReturnData,
        },
      ],
    });
    const verified = await returnEnergyRental(RECEIVER, "renter", "mainnet");
    expect(verified.receiptParsed).toBe(true);
    expect(verified.confirmationStatus).toBe("confirmed");
    expect(verified.returnedTrxAmount).toBe(5000);
    expect(verified.usageRental).toBe(12);
    expect(verified.refundedDeposit).toBe(138);

    // 7. Top-level `result: "SUCESS"` with `receipt.result: "REVERT"` MUST still throw
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_return_identity",
      result: "SUCESS",
      receipt: { result: "REVERT" },
      log: [],
    });
    await expect(returnEnergyRental(RECEIVER, "renter", "mainnet")).rejects.toThrow(
      /failed on-chain \(REVERT\)/,
    );

    // 8. Mismatched receipt tx ID is ignored (returns unconfirmed while preserving submitted txId)
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_completely_different",
      result: "SUCESS",
      receipt: { result: "SUCCESS" },
      log: [
        {
          address: marketHex,
          topics: [returnTopic, padTopicAddr(renterHex), padTopicAddr(receiverHex)],
          data: validReturnData,
        },
      ],
    });
    const mismatchedId = await returnEnergyRental(RECEIVER, "renter", "mainnet");
    expect(mismatchedId.txId).toBe("tx_return_identity");
    expect(mismatchedId.receiptParsed).toBe(false);
    expect(mismatchedId.confirmationStatus).toBe("unconfirmed");
    expect(mismatchedId.returnedTrxAmount).toBeNull();
  });
});

describe("JL-067: getUserRentalOrders paginated event fallback, completeness & resumed-slice safety", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("follows TronGrid next-page fingerprint to find active orders beyond the first 200 events", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(100_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(2_000_000_000, 100_000_000, 1);
        return null;
      }),
    );

    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes("/strx/rent/allOrderList")) {
        throw new Error("backend API down");
      }
      if (!u.includes("fingerprint=page2fp")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [{ result: { renter: OTHER_A_HEX, receiver: OTHER_B_HEX } }],
            meta: {
              fingerprint: "page2fp",
              links: {
                next: "https://api.trongrid.io/v1/contracts/TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd/events?event_name=RentResource&only_confirmed=true&limit=200&fingerprint=page2fp",
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [{ result: { renter: RENTER_HEX, receiver: RECEIVER_HEX } }],
          meta: {},
        }),
      };
    }) as any;

    const res = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet");
    expect(requestedUrls.some((u) => u.includes("fingerprint=page2fp"))).toBe(true);
    expect(res.source).toBe("on-chain-event-scan");
    expect(res.complete).toBe(true);
    expect(res.completeness).toBe("complete");
    expect(res.cursor).toBeNull();
    expect(res.total).toBe(1);
    expect(res.orders).toHaveLength(1);
    expect(res.orders[0].receiver).toBe(RECEIVER);
  });

  it("returns backend-api directly on valid empty mainnet response without running a conflicting event scan, and never overwrites incomplete event scans", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    // Case 1: valid empty mainnet backend response returns directly without event scan
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: { total: 0, receiverTotal: 0, orders: [], receiverOrders: [] },
        }),
      };
    }) as any;
    const validEmpty = await getUserRentalOrders(RENTER, "all", 0, 10, "mainnet");
    expect(validEmpty.source).toBe("backend-api");
    expect(validEmpty.complete).toBe(true);
    expect(validEmpty.total).toBe(0);
    expect(calls).toHaveLength(1);

    // Case 1b: paginated mainnet backend response reports hasMore=true on page 0 and hasMore=false on the final page (and past end)
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("page=2")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              total: 25,
              receiverTotal: 0,
              orders: Array.from({ length: 5 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_last_${i}` })),
              receiverOrders: [],
            },
          }),
        };
      }
      if (u.includes("page=3")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              total: 25,
              receiverTotal: 0,
              orders: [],
              receiverOrders: [],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            total: 25,
            receiverTotal: 0,
            orders: Array.from({ length: 10 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_${i}` })),
            receiverOrders: [],
          },
        }),
      };
    }) as any;
    const pagedFirst = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet");
    expect(pagedFirst.source).toBe("backend-api");
    expect(pagedFirst.total).toBe(25);
    expect(pagedFirst.complete).toBe(false);
    expect(pagedFirst.completeness).toBe("incomplete");
    expect((pagedFirst as any).hasMore).toBe(true);

    const pagedLast = await getUserRentalOrders(RENTER, "renter", 2, 10, "mainnet");
    expect(pagedLast.source).toBe("backend-api");
    expect(pagedLast.total).toBe(25);
    expect(pagedLast.orders).toHaveLength(5);
    expect(pagedLast.complete).toBe(false);
    expect((pagedLast as any).hasMore).toBe(false);

    const pagedPastEnd = await getUserRentalOrders(RENTER, "renter", 3, 10, "mainnet");
    expect(pagedPastEnd.source).toBe("backend-api");
    expect(pagedPastEnd.orders).toHaveLength(0);
    expect((pagedPastEnd as any).hasMore).toBe(false);

    // Case 2: malformed backend response (missing orders arrays) falls back to event scan and preserves incomplete status (never overwrites with total=0)
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        return { ok: true, json: async () => ({ code: 0, data: {} }) };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [{ result: { renter: OTHER_A_HEX, receiver: OTHER_B_HEX } }],
          meta: { fingerprint: "moreEventsFp" },
        }),
      };
    }) as any;

    const incompleteFallback = await getUserRentalOrders(RENTER, "all", 0, 10, "mainnet", { maxPages: 1 });
    expect(incompleteFallback.source).toBe("on-chain-event-scan");
    expect(incompleteFallback.complete).toBe(false);
    expect(incompleteFallback.completeness).toBe("incomplete");
    expect(incompleteFallback.total).toBeNull();
    expect(incompleteFallback.cursor).toBe("moreEventsFp");

    // Case 3: Nile skips backend API altogether and uses paginated event scan directly
    const nileCalls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      nileCalls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [],
          meta: { fingerprint: "nileNextFp" },
        }),
      };
    }) as any;
    const nileIncomplete = await getUserRentalOrders(RENTER, "all", 0, 10, "nile", { maxPages: 1 });
    expect(nileCalls.every((u) => !u.includes("allOrderList"))).toBe(true);
    expect(nileIncomplete.complete).toBe(false);
    expect(nileIncomplete.total).toBeNull();
    expect(nileIncomplete.cursor).toBe("nileNextFp");
  });

  it("never reports a resumed eventCursor final slice count as global total (even when reaching stream end)", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(100_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(2_000_000_000, 100_000_000, 1);
        return null;
      }),
    );

    // Non-empty final resumed slice reaching end of event stream
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [{ result: { renter: RENTER_HEX, receiver: RECEIVER_HEX } }],
        meta: {},
      }),
    })) as any;

    const resumedFinal = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet", {
      cursor: "fp_last_page",
    });
    expect(resumedFinal.source).toBe("on-chain-event-scan");
    expect(resumedFinal.isResumedSlice).toBe(true);
    expect(resumedFinal.reachedEnd).toBe(true);
    expect(resumedFinal.complete).toBe(false);
    expect(resumedFinal.completeness).toBe("incomplete");
    expect(resumedFinal.cursor).toBeNull();
    expect(resumedFinal.total).toBeNull();
    expect(resumedFinal.receiverTotal).toBeNull();
    expect(resumedFinal.scannedOrderCount).toBe(1);
    expect(resumedFinal.orders).toHaveLength(1);
    expect(resumedFinal.warning).toMatch(/merge with earlier slices/i);

    // Empty final resumed slice reaching end of event stream must ALSO keep total=null, complete=false
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [],
        meta: {},
      }),
    })) as any;

    const resumedEmptyFinal = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet", {
      cursor: "fp_tail_empty",
    });
    expect(resumedEmptyFinal.isResumedSlice).toBe(true);
    expect(resumedEmptyFinal.reachedEnd).toBe(true);
    expect(resumedEmptyFinal.complete).toBe(false);
    expect(resumedEmptyFinal.total).toBeNull();
    expect(resumedEmptyFinal.scannedOrderCount).toBe(0);
  });

  it("never reports complete=true or total=0 when RentResource events are malformed or unparseable", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [
          { result: { renter: RENTER_HEX } }, // missing receiver
          { result: { renter: "not-a-valid-hex", receiver: RECEIVER_HEX } }, // invalid hex
          null,
        ],
        meta: {},
      }),
    })) as any;

    const res = await getUserRentalOrders(RENTER, "all", 0, 10, "nile");
    expect(res.source).toBe("on-chain-event-scan");
    expect(res.complete).toBe(false);
    expect(res.completeness).toBe("incomplete");
    expect(res.total).toBeNull();
    expect(res.receiverTotal).toBeNull();
    expect((res as any).unverifiedEvents).toBe(3);
    expect(res.warning).toMatch(/malformed or unparseable/i);
  });

  it("treats unusable, cross-origin, or tampered meta.links.next as incomplete scan error rather than stream end", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    for (const badMeta of [
      { links: { next: "https://evil.example/v1/contracts/T/events?page=2" } },
      { links: { next: "https://evil.example/v1/contracts/T/events?fingerprint=stolen_fp" } },
      { links: { next: "http://[::1" } },
      { links: { next: "https://nile.trongrid.io/v1/contracts/TSos1xxjqMrGKBxycVmtgrnFvv9M6FDFUX/events?event_name=OtherEvent&only_confirmed=true&limit=200" } },
      { links: { next: "https://nile.trongrid.io/v1/contracts/TSos1xxjqMrGKBxycVmtgrnFvv9M6FDFUX/events?event_name=OtherEvent&fingerprint=tampered_fp" } },
      { links: { next: "   " } },
      { links: "not-an-object" },
      { fingerprint: 12345 },
      "not-an-object-meta",
    ]) {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          success: true,
          data: [],
          meta: badMeta,
        }),
      })) as any;

      const res = await getUserRentalOrders(RENTER, "all", 0, 10, "nile");
      expect(res.source).toBe("on-chain-event-scan");
      expect(res.complete).toBe(false);
      expect(res.completeness).toBe("incomplete");
      expect((res as any).reachedEnd).toBe(false);
      expect(res.total).toBeNull();
      expect(res.receiverTotal).toBeNull();
    }
  });

  it("merges self-rentals into receiverOrders only on complete single-page responses to prevent cross-page duplication or omission", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    // Single-page complete: merges unique self-rental cleanly on page 0;
    // flipping to page 1 of the exact same batch reports receiverTotal=null (never shrinks from 2 to 1)
    // alongside stable backendReceiverTotal=1 on both pages.
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      const isPage1 = u.includes("page=1");
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            total: 1,
            receiverTotal: 1,
            orders: isPage1 ? [] : [{ renter: RENTER, receiver: RENTER }],
            receiverOrders: isPage1 ? [] : [{ renter: OTHER, receiver: RENTER }],
          },
        }),
      };
    }) as any;
    const singlePage = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
    expect(singlePage.complete).toBe(true);
    expect((singlePage as any).selfRentalsMerged).toBe(true);
    expect(singlePage.receiverOrders).toHaveLength(2);
    expect(singlePage.receiverTotal).toBe(2);
    expect((singlePage as any).backendReceiverTotal).toBe(1);

    const sameBatchPage1 = await getUserRentalOrders(RENTER, "receiver", 1, 10, "mainnet");
    expect(sameBatchPage1.complete).toBe(false);
    expect((sameBatchPage1 as any).selfRentalsMerged).toBe(false);
    expect(sameBatchPage1.receiverOrders).toHaveLength(0);
    expect(sameBatchPage1.receiverTotal).toBeNull();
    expect((sameBatchPage1 as any).backendReceiverTotal).toBe(1);

    // Same 1+1 batch with pageSize=1 (merged overflows pageSize): both page 0 and page 1 keep receiverTotal=null
    // and stable backendReceiverTotal=1 (page 0 exposes mergedReceiverTotal=2 and omittedSelfRentalsCount=1)
    const overflowPage0 = await getUserRentalOrders(RENTER, "receiver", 0, 1, "mainnet");
    expect(overflowPage0.receiverOrders).toHaveLength(1);
    expect(overflowPage0.receiverTotal).toBeNull();
    expect((overflowPage0 as any).backendReceiverTotal).toBe(1);
    expect((overflowPage0 as any).mergedReceiverTotal).toBe(2);
    expect((overflowPage0 as any).omittedSelfRentalsCount).toBe(1);
    expect(overflowPage0.complete).toBe(false);

    const overflowPage1 = await getUserRentalOrders(RENTER, "receiver", 1, 1, "mainnet");
    expect(overflowPage1.receiverOrders).toHaveLength(0);
    expect(overflowPage1.receiverTotal).toBeNull();
    expect((overflowPage1 as any).backendReceiverTotal).toBe(1);
    expect(overflowPage1.complete).toBe(false);

    // Multi-page: does NOT splice page-0 self-rental into receiverOrders (prevents cross-page duplication)
    // and keeps combined receiverTotal=null alongside stable backendReceiverTotal=15
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          total: 15,
          receiverTotal: 15,
          orders: [
            { renter: RENTER, receiver: RENTER },
            ...Array.from({ length: 9 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_${i}` })),
          ],
          receiverOrders: Array.from({ length: 10 }, (_, i) => ({ renter: `${OTHER}_${i}`, receiver: RENTER })),
        },
      }),
    })) as any;
    const multiPage = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
    expect(multiPage.complete).toBe(false);
    expect((multiPage as any).hasMore).toBe(true);
    expect((multiPage as any).selfRentalsMerged).toBe(false);
    expect(multiPage.receiverOrders).toHaveLength(10);
    expect(multiPage.receiverTotal).toBeNull();
    expect((multiPage as any).backendReceiverTotal).toBe(15);
    expect((multiPage as any).warning).toMatch(/self-rental/i);

    // Multi-page receiverOrders with total=0 renter orders: no self-rental can exist, so receiverTotal stays exact (15) across pages
    globalThis.fetch = vi.fn(async (url: any) => {
      const isPage1 = String(url).includes("page=1");
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            total: 0,
            receiverTotal: 15,
            orders: [],
            receiverOrders: Array.from({ length: isPage1 ? 5 : 10 }, (_, i) => ({
              renter: `${OTHER}_${isPage1 ? i + 10 : i}`,
              receiver: RENTER,
            })),
          },
        }),
      };
    }) as any;
    const zeroRenterPage0 = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
    expect(zeroRenterPage0.receiverTotal).toBe(15);
    expect((zeroRenterPage0 as any).backendReceiverTotal).toBe(15);
    expect((zeroRenterPage0 as any).selfRentalsMerged).toBe(true);
    expect((zeroRenterPage0 as any).hasMore).toBe(true);
    expect((zeroRenterPage0 as any).warning).toBeUndefined();
    const zeroRenterPage1 = await getUserRentalOrders(RENTER, "receiver", 1, 10, "mainnet");
    expect(zeroRenterPage1.receiverTotal).toBe(15);
    expect((zeroRenterPage1 as any).backendReceiverTotal).toBe(15);
    expect((zeroRenterPage1 as any).hasMore).toBe(false);

    // Multi-page orders + small receiverOrders: does NOT falsely claim complete=true (self-rental could be on orders page 1)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          total: 15,
          receiverTotal: 2,
          orders: Array.from({ length: 10 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_${i}` })),
          receiverOrders: [
            { renter: OTHER, receiver: RENTER },
            { renter: RECEIVER, receiver: RENTER },
          ],
        },
      }),
    })) as any;
    const multiOrdersSmallReceiver = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
    expect(multiOrdersSmallReceiver.complete).toBe(false);
    expect((multiOrdersSmallReceiver as any).hasMore).toBe(false);
    expect((multiOrdersSmallReceiver as any).selfRentalsMerged).toBe(false);
    expect(multiOrdersSmallReceiver.receiverOrders).toHaveLength(2);
    expect(multiOrdersSmallReceiver.receiverTotal).toBeNull();
    expect((multiOrdersSmallReceiver as any).backendReceiverTotal).toBe(2);
    expect((multiOrdersSmallReceiver as any).warning).toMatch(/self-rental/i);

    // Single-page indexes that EXCEED pageSize after merging (10 receiver orders + 1 unique self-rental = 11 > pageSize 10):
    // MUST NOT overflow pageSize or claim complete=true
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          total: 10,
          receiverTotal: 10,
          orders: [
            { renter: RENTER, receiver: RENTER },
            ...Array.from({ length: 9 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_${i}` })),
          ],
          receiverOrders: Array.from({ length: 10 }, (_, i) => ({ renter: `${OTHER}_${i}`, receiver: RENTER })),
        },
      }),
    })) as any;
    const mergedOverflow = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
    expect(mergedOverflow.receiverOrders).toHaveLength(10);
    expect(mergedOverflow.receiverTotal).toBeNull();
    expect((mergedOverflow as any).backendReceiverTotal).toBe(10);
    expect((mergedOverflow as any).mergedReceiverTotal).toBe(11);
    expect(mergedOverflow.complete).toBe(false);
    expect(mergedOverflow.completeness).toBe("incomplete");
    expect((mergedOverflow as any).hasMore).toBe(false);
    expect((mergedOverflow as any).selfRentalsMerged).toBe(false);
    expect((mergedOverflow as any).omittedSelfRentalsCount).toBe(1);
    expect((mergedOverflow as any).warning).toMatch(/pageSize >= 11/);

    // Same dataset queried with pageSize=11 fits cleanly on one page and merges completely
    const mergedFits = await getUserRentalOrders(RENTER, "receiver", 0, 11, "mainnet");
    expect(mergedFits.receiverOrders).toHaveLength(11);
    expect(mergedFits.receiverTotal).toBe(11);
    expect(mergedFits.complete).toBe(true);
    expect(mergedFits.completeness).toBe("complete");
    expect((mergedFits as any).selfRentalsMerged).toBe(true);

    // type='receiver' on page 0 MUST reject inconsistent empty `orders` when `total > 0` (falls back to event scan)
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              total: 3,
              receiverTotal: 1,
              orders: [],
              receiverOrders: [{ renter: OTHER, receiver: RENTER }],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [],
          meta: { fingerprint: "fallback_fp" },
        }),
      };
    }) as any;
    const inconsistentReceiver = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet", { maxPages: 1 });
    expect(inconsistentReceiver.source).toBe("on-chain-event-scan");
    expect(inconsistentReceiver.complete).toBe(false);

    // Oversized backend page (orders.length > pageSize) MUST be rejected as inconsistent pagination
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              total: 5,
              receiverTotal: 0,
              orders: Array.from({ length: 5 }, (_, i) => ({ renter: RENTER, receiver: `${RECEIVER}_${i}` })),
              receiverOrders: [],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [],
          meta: {},
        }),
      };
    }) as any;
    const oversizedFallback = await getUserRentalOrders(RENTER, "renter", 0, 2, "mainnet");
    expect(oversizedFallback.source).toBe("on-chain-event-scan");
  });

  it("applies deterministic page/pageSize slicing on complete event scans and never repeats page 0 orders on subsequent pages", async () => {
    const R1 = "TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5";
    const R2 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
    const R3 = "TMwFHYXLJaRUPeW6421aqXL4ZEzPRFGkGT";
    const R1_HEX = "0x" + "0".repeat(36) + "2222";
    const R2_HEX = "0x" + "0".repeat(36) + "3333";
    const R3_HEX = "0x" + "0".repeat(36) + "4444";

    const tronWeb = {
      ...makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(100_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(2_000_000_000, 100_000_000, 1);
        return null;
      }),
      address: {
        fromHex: (hex: string) => {
          const low = hex.toLowerCase();
          if (low.endsWith("1111")) return RENTER;
          if (low.endsWith("2222")) return R1;
          if (low.endsWith("3333")) return R2;
          if (low.endsWith("4444")) return R3;
          return OTHER;
        },
      },
    };
    mockGetTronWeb.mockReturnValue(tronWeb);

    // Complete event scan with 3 active renter orders
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [
          { result: { renter: RENTER_HEX, receiver: R1_HEX } },
          { result: { renter: RENTER_HEX, receiver: R2_HEX } },
          { result: { renter: RENTER_HEX, receiver: R3_HEX } },
        ],
        meta: {},
      }),
    })) as any;

    const p0 = await getUserRentalOrders(RENTER, "renter", 0, 2, "nile");
    expect(p0.source).toBe("on-chain-event-scan");
    expect(p0.total).toBe(3);
    expect(p0.orders).toHaveLength(2);
    expect((p0 as any).hasMore).toBe(true);
    expect((p0 as any).eventScanComplete).toBe(true);
    expect(p0.complete).toBe(false);
    expect((p0 as any).page).toBe(0);
    expect((p0 as any).pageSize).toBe(2);

    const p1 = await getUserRentalOrders(RENTER, "renter", 1, 2, "nile");
    expect(p1.total).toBe(3);
    expect(p1.orders).toHaveLength(1);
    expect((p1 as any).hasMore).toBe(false);
    expect((p1 as any).page).toBe(1);

    // Page 0 and Page 1 must be disjoint and together cover all 3 orders
    const allReceivers = [...p0.orders, ...p1.orders].map((o: any) => o.receiver);
    expect(new Set(allReceivers)).toEqual(new Set([R1, R2, R3]));

    // Out-of-range page 2 must return empty array (never repeat earlier orders)
    const p2 = await getUserRentalOrders(RENTER, "renter", 2, 2, "nile");
    expect(p2.total).toBe(3);
    expect(p2.orders).toHaveLength(0);
    expect((p2 as any).hasMore).toBe(false);

    // Incomplete event scan with offset page > 0 (and no eventCursor) must NOT repeat page 0's partial orders
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [{ result: { renter: RENTER_HEX, receiver: R1_HEX } }],
        meta: { fingerprint: "more_events_fp" },
      }),
    })) as any;
    const incompleteP1 = await getUserRentalOrders(RENTER, "renter", 1, 2, "nile", { maxPages: 1 });
    expect(incompleteP1.source).toBe("on-chain-event-scan");
    expect(incompleteP1.complete).toBe(false);
    expect(incompleteP1.total).toBeNull();
    expect(incompleteP1.orders).toHaveLength(0);
    expect(incompleteP1.cursor).toBe("more_events_fp");
    expect(incompleteP1.warning).toMatch(/eventCursor/i);

    // Incomplete event scan returning MORE orders than pageSize MUST bound results to pageSize
    // and buffer remaining pairs in an opaque `evtcur:v1:` cursor so unrelated new events drifting
    // TronGrid's descending page-1 window NEVER drop orders on follow-up calls
    let unrelatedEventInserted = false;
    let tronGridFetchCount = 0;
    globalThis.fetch = vi.fn(async (url: any) => {
      tronGridFetchCount += 1;
      const u = String(url);
      if (u.includes("fingerprint=fp_page2")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [],
            meta: {},
          }),
        };
      }
      // After Call 1, simulate another user adding a new event that shifts page 1 and pushes an order out
      if (unrelatedEventInserted) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              { result: { renter: OTHER_A_HEX, receiver: OTHER_B_HEX } },
              { result: { renter: RENTER_HEX, receiver: R1_HEX } },
            ],
            meta: { fingerprint: "fp_shifted" },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [
            { result: { renter: RENTER_HEX, receiver: R1_HEX } },
            { result: { renter: RENTER_HEX, receiver: R2_HEX } },
            { result: { renter: RENTER_HEX, receiver: R3_HEX } },
          ],
          meta: { fingerprint: "fp_page2" },
        }),
      };
    }) as any;

    const boundedFirst = await getUserRentalOrders(RENTER, "renter", 0, 2, "nile", { maxPages: 1 });
    expect(boundedFirst.source).toBe("on-chain-event-scan");
    expect(boundedFirst.complete).toBe(false);
    expect(boundedFirst.total).toBeNull();
    expect(boundedFirst.orders).toHaveLength(2); // strictly bounded to pageSize=2
    expect((boundedFirst as any).truncatedInSlice).toBe(true);
    expect((boundedFirst as any).hasMore).toBe(true);
    expect(boundedFirst.cursor).toMatch(/^evtcur:v1:/);
    expect(tronGridFetchCount).toBe(1);

    // Unrelated user inserts a new event at head of descending TronGrid stream before Call 2
    unrelatedEventInserted = true;
    const boundedSecond = await getUserRentalOrders(RENTER, "renter", 0, 2, "nile", {
      maxPages: 1,
      cursor: boundedFirst.cursor!,
    });
    // Must NOT re-fetch TronGrid page 1 (zero drift risk) and must still deliver the 3rd order, then advance to fp_page2
    // via an `evtcur:v1:` cursor that remembers already-emitted pairs for cross-batch deduplication.
    expect(tronGridFetchCount).toBe(1);
    expect(boundedSecond.orders).toHaveLength(1);
    expect((boundedSecond as any).isResumedSlice).toBe(true);
    expect(boundedSecond.cursor).toMatch(/^evtcur:v1:/);
    expect(new Set([...boundedFirst.orders, ...boundedSecond.orders].map((o: any) => o.receiver))).toEqual(
      new Set([R1, R2, R3]),
    );

    const boundedThird = await getUserRentalOrders(RENTER, "renter", 0, 2, "nile", {
      maxPages: 1,
      cursor: boundedSecond.cursor!,
    });
    expect(tronGridFetchCount).toBe(2);
    expect(boundedThird.orders).toHaveLength(0);
    expect((boundedThird as any).reachedEnd).toBe(true);
    expect(boundedThird.cursor).toBeNull();

    // Continuation call omitting optional `pageSize` (defaults to 10 after an initial pageSize=1 call)
    // MUST deliver all remaining orders instead of silently skipping them via page * defaultPageSize
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: [
          { result: { renter: RENTER_HEX, receiver: R1_HEX } },
          { result: { renter: RENTER_HEX, receiver: R2_HEX } },
          { result: { renter: RENTER_HEX, receiver: R3_HEX } },
        ],
        meta: {},
      }),
    })) as any;
    const smallFirst = await getUserRentalOrders(RENTER, "renter", 0, 1, "nile");
    expect(smallFirst.orders).toHaveLength(1);
    expect(smallFirst.total).toBe(3);
    expect((smallFirst as any).hasMore).toBe(true);
    expect(smallFirst.cursor).toMatch(/^evtcur:v1:/);

    // Follow-up call uses default pageSize=10 (caller omitted pageSize!)
    // Continuation slices ALWAYS report total=null / receiverTotal=null (never trust unverified totals from a cursor)
    const defaultSizeFollowUp = await getUserRentalOrders(RENTER, "renter", 0, 10, "nile", {
      cursor: smallFirst.cursor!,
    });
    expect(defaultSizeFollowUp.orders).toHaveLength(2);
    expect(defaultSizeFollowUp.total).toBeNull();
    expect(defaultSizeFollowUp.receiverTotal).toBeNull();
    expect((defaultSizeFollowUp as any).scannedOrderCount).toBe(2);
    expect((defaultSizeFollowUp as any).hasMore).toBe(false);
    expect(defaultSizeFollowUp.cursor).toBeNull();
    expect((defaultSizeFollowUp as any).reachedEnd).toBe(true);
    expect(new Set([...smallFirst.orders, ...defaultSizeFollowUp.orders].map((o: any) => o.receiver))).toEqual(
      new Set([R1, R2, R3]),
    );

    // Tampered / cross-address / cross-network / smuggled-URL evtcur:v1 cursors MUST be rejected,
    // and forged `totR` inside a valid cursor MUST NOT produce a numeric `total`
    await expect(
      getUserRentalOrders(OTHER, "renter", 0, 10, "nile", { cursor: smallFirst.cursor! }),
    ).rejects.toThrow(/cursor address does not match/i);
    await expect(
      getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet", { cursor: smallFirst.cursor! }),
    ).rejects.toThrow(/cursor network does not match/i);
    await expect(
      getUserRentalOrders(RENTER, "receiver", 0, 10, "nile", { cursor: smallFirst.cursor! }),
    ).rejects.toThrow(/cursor role filter does not match/i);
    const smuggledCursor =
      "evtcur:v1:" +
      Buffer.from(
        JSON.stringify({
          v: 1,
          addr: RENTER,
          net: "nile",
          type: "renter",
          pr: [R1],
          pv: [],
          next: "https://evil.example/v1/contracts/X/events",
          done: false,
          ue: 0,
          up: 0,
        }),
        "utf8",
      ).toString("base64url");
    await expect(
      getUserRentalOrders(RENTER, "renter", 0, 10, "nile", { cursor: smuggledCursor }),
    ).rejects.toThrow(/Invalid eventCursor/i);

    const forgedTotalCursor =
      "evtcur:v1:" +
      Buffer.from(
        JSON.stringify({
          v: 1,
          addr: RENTER,
          net: "nile",
          type: "renter",
          pr: [R1],
          pv: [],
          next: null,
          done: true,
          scanOk: true,
          totR: 9999,
          totV: 0,
          ue: 0,
          up: 0,
        }),
        "utf8",
      ).toString("base64url");
    const forgedResp = await getUserRentalOrders(RENTER, "renter", 0, 10, "nile", {
      cursor: forgedTotalCursor,
    });
    expect(forgedResp.total).toBeNull();
    expect(forgedResp.receiverTotal).toBeNull();
    expect(forgedResp.orders).toHaveLength(1);

    // Large order set (3,000 orders exceeding stateless cursor length limit) MUST spill over to bounded
    // `evtcur:m1:` handle and NEVER emit a cursor that the service rejects on the next call
    const largeTronWeb = {
      ...makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return pad3Words(100_000_000, 1, 0);
        if (selector === "rentals(address,address,uint256)") return pad3Words(2_000_000_000, 100_000_000, 1);
        return null;
      }),
      address: {
        fromHex: (hex: string) => TronWeb.address.fromHex(hex),
      },
    };
    mockGetTronWeb.mockReturnValue(largeTronWeb);
    const largeRenterHex = TronWeb.address.toHex(RENTER);
    const largeEvents = Array.from({ length: 3000 }, (_, i) => ({
      result: {
        renter: largeRenterHex,
        receiver: "0x" + (i + 1).toString(16).padStart(40, "0"),
      },
    }));
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        data: largeEvents,
        meta: {},
      }),
    })) as any;

    const largeP0 = await getUserRentalOrders(RENTER, "renter", 0, 10, "nile");
    expect(largeP0.total).toBe(3000);
    expect(largeP0.orders).toHaveLength(10);
    expect((largeP0 as any).hasMore).toBe(true);
    expect(largeP0.cursor).toMatch(/^evtcur:m1:[0-9a-f]{32}$/);

    // Follow-up with the emitted `evtcur:m1:` cursor MUST succeed (not reject its own cursor)
    const largeP1 = await getUserRentalOrders(RENTER, "renter", 0, 10, "nile", {
      cursor: largeP0.cursor!,
    });
    expect(largeP1.orders).toHaveLength(10);
    expect(largeP1.total).toBeNull();
    expect(largeP1.receiverTotal).toBeNull();
    expect((largeP1 as any).hasMore).toBe(true);
    const p0Receivers = new Set(largeP0.orders.map((o: any) => o.receiver));
    expect(largeP1.orders.every((o: any) => !p0Receivers.has(o.receiver))).toBe(true);

    // Cross-address reuse or unknown `evtcur:m1:` handle MUST be rejected
    await expect(
      getUserRentalOrders(OTHER, "renter", 0, 10, "nile", { cursor: largeP0.cursor! }),
    ).rejects.toThrow(/cursor address does not match/i);
    await expect(
      getUserRentalOrders(RENTER, "renter", 0, 10, "nile", {
        cursor: "evtcur:m1:" + "0".repeat(32),
      }),
    ).rejects.toThrow(/expired or unknown/i);

    // Restore smaller mock tronWeb for remaining mainnet fallback assertions below
    mockGetTronWeb.mockReturnValue(tronWeb);

    // Mid-pagination source switch on mainnet: if backend API succeeded on page 0 and FAILS on page 1,
    // MUST throw instead of silently switching to event scan (different sort order would duplicate/omit orders)
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        if (u.includes("page=0")) {
          return {
            ok: true,
            json: async () => ({
              code: 0,
              data: {
                total: 2,
                receiverTotal: 0,
                orders: [{ renter: RENTER, receiver: R1 }], // newest-first backend ordering
                receiverOrders: [],
              },
            }),
          };
        }
        throw new Error("backend API 503 on page 1");
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [
            { result: { renter: RENTER_HEX, receiver: R1_HEX } },
            { result: { renter: RENTER_HEX, receiver: R3_HEX } },
          ],
          meta: {},
        }),
      };
    }) as any;

    const mainnetBackendP0 = await getUserRentalOrders(RENTER, "renter", 0, 1, "mainnet");
    expect(mainnetBackendP0.source).toBe("backend-api");
    expect(mainnetBackendP0.orders).toHaveLength(1);
    expect((mainnetBackendP0 as any).hasMore).toBe(true);

    await expect(getUserRentalOrders(RENTER, "renter", 1, 1, "mainnet")).rejects.toThrow(
      /refusing to switch to on-chain event scan mid-pagination/i,
    );

    // Conversely, if mainnet backend is already down on page 0, the event scan emits a pinned `evtcur:v1:` cursor
    // so page 1 stays pinned to `on-chain-event-scan` even if backend recovers mid-pagination (zero duplicates/omissions)
    let backendRecovered = false;
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        if (!backendRecovered) throw new Error("backend API down on page 0");
        throw new Error("should NOT switch back to backend-api when continuation cursor is passed");
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [
            { result: { renter: RENTER_HEX, receiver: R1_HEX } },
            { result: { renter: RENTER_HEX, receiver: R3_HEX } },
          ],
          meta: {},
        }),
      };
    }) as any;

    const fallbackP0 = await getUserRentalOrders(RENTER, "renter", 0, 1, "mainnet");
    expect(fallbackP0.source).toBe("on-chain-event-scan");
    expect(fallbackP0.orders).toHaveLength(1);
    expect((fallbackP0 as any).hasMore).toBe(true);
    expect(fallbackP0.cursor).toMatch(/^evtcur:v1:/);

    backendRecovered = true;
    const fallbackP1 = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet", {
      cursor: fallbackP0.cursor!,
    });
    expect(fallbackP1.source).toBe("on-chain-event-scan");
    expect(fallbackP1.orders).toHaveLength(1);
    expect((fallbackP1 as any).hasMore).toBe(false);
    expect(fallbackP1.cursor).toBeNull();
    expect(new Set([...fallbackP0.orders, ...fallbackP1.orders].map((o: any) => o.receiver))).toEqual(
      new Set([R1, R3]),
    );
  });

  it("treats invalid or missing backend pagination totals (e.g. -1, non-numeric, null) with empty lists as incomplete instead of total=0, complete=true", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    for (const badTotal of [-1, "abc", "", null, 1.5, NaN, undefined]) {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            ...(badTotal !== undefined ? { total: badTotal } : {}),
            receiverTotal: 0,
            orders: [],
            receiverOrders: [],
          },
        }),
      })) as any;

      const allRes = await getUserRentalOrders(RENTER, "all", 0, 10, "mainnet");
      expect(allRes.source).toBe("backend-api");
      expect(allRes.complete).toBe(false);
      expect(allRes.completeness).toBe("incomplete");
      expect(allRes.total).toBeNull();
      expect(allRes.receiverTotal).toBeNull();
      expect((allRes as any).selfRentalsMerged).toBe(false);
      expect((allRes as any).warning).toMatch(/missing or invalid pagination total/i);

      const renterRes = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet");
      expect(renterRes.source).toBe("backend-api");
      expect(renterRes.complete).toBe(false);
      expect(renterRes.completeness).toBe("incomplete");
      expect(renterRes.total).toBeNull();
      expect((renterRes as any).warning).toMatch(/missing or invalid pagination total/i);

      const receiverRes = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
      expect(receiverRes.source).toBe("backend-api");
      expect(receiverRes.complete).toBe(false);
      expect(receiverRes.completeness).toBe("incomplete");
      expect(receiverRes.receiverTotal).toBeNull();
      expect((receiverRes as any).selfRentalsMerged).toBe(false);
      expect((receiverRes as any).warning).toMatch(/missing or invalid pagination total/i);
    }

    // Invalid receiverTotal with valid total=0 and empty lists MUST also mark type='all' / type='receiver' incomplete
    for (const badReceiverTotal of [-1, "not-a-number", null]) {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            total: 0,
            receiverTotal: badReceiverTotal,
            orders: [],
            receiverOrders: [],
          },
        }),
      })) as any;

      const allRes = await getUserRentalOrders(RENTER, "all", 0, 10, "mainnet");
      expect(allRes.complete).toBe(false);
      expect(allRes.completeness).toBe("incomplete");
      expect(allRes.total).toBe(0);
      expect(allRes.receiverTotal).toBeNull();
      expect((allRes as any).backendReceiverTotal).toBeNull();
      expect((allRes as any).warning).toMatch(/receiverTotal=/i);

      const receiverRes = await getUserRentalOrders(RENTER, "receiver", 0, 10, "mainnet");
      expect(receiverRes.complete).toBe(false);
      expect(receiverRes.completeness).toBe("incomplete");
      expect(receiverRes.receiverTotal).toBeNull();
      expect((receiverRes as any).backendReceiverTotal).toBeNull();

      // Explicitly malformed receiverTotal on type='renter' also prevents false complete=true
      const renterRes = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet");
      expect(renterRes.complete).toBe(false);
      expect(renterRes.completeness).toBe("incomplete");
      expect((renterRes as any).warning).toMatch(/receiverTotal=/i);
    }
  });

  it("deduplicates repeated (renter, receiver) pairs across TronGrid event cursor batches and validates seen-set cursors", async () => {
    const R1 = "TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5";
    const R2 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
    const R3 = "TMwFHYXLJaRUPeW6421aqXL4ZEzPRFGkGT";
    const R1_HEX = "0x" + "0".repeat(36) + "2222";
    const R2_HEX = "0x" + "0".repeat(36) + "3333";
    const R3_HEX = "0x" + "0".repeat(36) + "4444";

    let getRentInfoCalls = 0;
    const tronWeb = {
      ...makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") {
          getRentInfoCalls += 1;
          return pad3Words(100_000_000, 1, 0);
        }
        if (selector === "rentals(address,address,uint256)") return pad3Words(2_000_000_000, 100_000_000, 1);
        return null;
      }),
      address: {
        fromHex: (hex: string) => {
          const low = hex.toLowerCase();
          if (low.endsWith("1111")) return RENTER;
          if (low.endsWith("2222")) return R1;
          if (low.endsWith("3333")) return R2;
          if (low.endsWith("4444")) return R3;
          return OTHER;
        },
      },
    };
    mockGetTronWeb.mockReturnValue(tronWeb);

    // Batch 1 (page 1) discovers R1 + self-rental (RENTER, RENTER) and stops at maxPages=1 with fingerprint=fp_batch2.
    // Batch 2 (page 2) contains older renewal events for BOTH R1 and self-rental (RENTER, RENTER), plus a new order R2,
    // and stops with fingerprint=fp_batch3.
    // Batch 3 (page 3) contains only a repeated R2 event plus a new order R3 and reaches end of stream.
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("fingerprint=fp_batch3")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              { result: { renter: RENTER_HEX, receiver: R2_HEX } }, // duplicate from Batch 2
              { result: { renter: RENTER_HEX, receiver: R3_HEX } }, // new in Batch 3
            ],
            meta: {},
          }),
        };
      }
      if (u.includes("fingerprint=fp_batch2")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              { result: { renter: RENTER_HEX, receiver: R1_HEX } }, // duplicate from Batch 1
              { result: { renter: RENTER_HEX, receiver: RENTER_HEX } }, // duplicate self-rental from Batch 1
              { result: { renter: RENTER_HEX, receiver: R2_HEX } }, // new in Batch 2
            ],
            meta: { fingerprint: "fp_batch3" },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [
            { result: { renter: RENTER_HEX, receiver: R1_HEX } },
            { result: { renter: RENTER_HEX, receiver: RENTER_HEX } },
          ],
          meta: { fingerprint: "fp_batch2" },
        }),
      };
    }) as any;

    const batch1 = await getUserRentalOrders(RENTER, "all", 0, 10, "nile", { maxPages: 1 });
    expect(batch1.orders.map((o: any) => o.receiver).sort()).toEqual([RENTER, R1].sort());
    expect(batch1.receiverOrders.map((o: any) => o.renter)).toEqual([RENTER]);
    expect(batch1.cursor).toMatch(/^evtcur:v1:/);
    expect(getRentInfoCalls).toBe(2); // R1 + self-rental

    const batch2 = await getUserRentalOrders(RENTER, "all", 0, 10, "nile", {
      maxPages: 1,
      cursor: batch1.cursor!,
    });
    // Must skip R1 and self-rental (already emitted in Batch 1) without re-emitting or re-calling getRentInfo
    expect(batch2.orders.map((o: any) => o.receiver)).toEqual([R2]);
    expect(batch2.receiverOrders).toHaveLength(0);
    expect(batch2.cursor).toMatch(/^evtcur:v1:/);
    expect(getRentInfoCalls).toBe(3); // only +1 for R2

    const batch3 = await getUserRentalOrders(RENTER, "all", 0, 10, "nile", {
      maxPages: 1,
      cursor: batch2.cursor!,
    });
    expect(batch3.orders.map((o: any) => o.receiver)).toEqual([R3]);
    expect(batch3.receiverOrders).toHaveLength(0);
    expect((batch3 as any).reachedEnd).toBe(true);
    expect(batch3.cursor).toBeNull();
    expect(getRentInfoCalls).toBe(4); // only +1 for R3

    // Concatenating all 3 batches has zero duplicates and exact coverage
    const allRenterReceivers = [...batch1.orders, ...batch2.orders, ...batch3.orders].map((o: any) => o.receiver);
    expect(allRenterReceivers).toHaveLength(4);
    expect(new Set(allRenterReceivers)).toEqual(new Set([RENTER, R1, R2, R3]));
    const allReceiverRenters = [...batch1.receiverOrders, ...batch2.receiverOrders, ...batch3.receiverOrders].map(
      (o: any) => o.renter,
    );
    expect(allReceiverRenters).toEqual([RENTER]);

    // Reject malformed seen-set / empty continuation cursor with next=null
    const emptyNoNextCursor =
      "evtcur:v1:" +
      Buffer.from(
        JSON.stringify({ v: 1, addr: RENTER, net: "nile", type: "renter", pr: [], pv: [], sr: [R1], sv: [], next: null, done: true, ue: 0, up: 0 }),
        "utf8",
      ).toString("base64url");
    await expect(
      getUserRentalOrders(RENTER, "renter", 0, 10, "nile", { cursor: emptyNoNextCursor }),
    ).rejects.toThrow(/no pending items or next event page/i);

    const wrongRoleSeenCursor =
      "evtcur:v1:" +
      Buffer.from(
        JSON.stringify({ v: 1, addr: RENTER, net: "nile", type: "renter", pr: [], pv: [], sr: [], sv: [R1], next: "fp_batch2", done: false, ue: 0, up: 0 }),
        "utf8",
      ).toString("base64url");
    await expect(
      getUserRentalOrders(RENTER, "renter", 0, 10, "nile", { cursor: wrongRoleSeenCursor }),
    ).rejects.toThrow(/unexpected receiver pairs/i);
  });

  it("rejects cross-origin eventCursor URLs and throws instead of returning total=0 when both backend API and event scan fail", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => pad3Words(0, 0, 0)));

    await expect(
      getUserRentalOrders(RENTER, "all", 0, 10, "mainnet", { cursor: "https://evil.example/events" }),
    ).rejects.toThrow(/Invalid eventCursor/);

    await expect(
      getUserRentalOrders(RENTER, "all", 0, 10, "mainnet", {
        cursor: "https://api.trongrid.io/v1/contracts/TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd/events?event_name=OtherEvent&fingerprint=fp_bad",
      }),
    ).rejects.toThrow(/Invalid eventCursor/);

    globalThis.fetch = vi.fn(async () => {
      throw new Error("network unreachable");
    }) as any;

    await expect(getUserRentalOrders(RENTER, "all", 0, 10, "mainnet")).rejects.toThrow(
      /order state is unknown/,
    );
  });
});

describe("JL-068: additive renewal durationHours contract across preview and execution", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckResourceSufficiency.mockResolvedValue({ energyBurnTRX: "5", bandwidthBurnTRX: "0" });
    mockSafeSend.mockResolvedValue({ txID: "tx_renewal_123" });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("calculateRenewalPrice exposes additive durationSeconds and combined totalDurationSeconds", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 0,
        data: { energyStakePerTrx: 30, exchangeRate: 1e18, trxPrice: 0.25 },
      }),
    })) as any;

    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "liquidateThreshold()") return padUint(86400);
        if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n);
        if (selector === "minFee()") return padUint(20_000_000);
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
        if (selector === "rentPaused(uint256)") return padUint(0);
        if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
        if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n);
        if (selector === "_stableRate(uint256)") return padUint(30_000_000_000n);
        return null;
      }),
    );

    const keepOnly = await calculateRenewalPrice(100000, 10000, 100, 86400, 0, "mainnet");
    const addOneDay = await calculateRenewalPrice(100000, 10000, 100, 86400, 86400, "mainnet");

    expect(keepOnly.durationSeconds).toBe(0);
    expect(keepOnly.totalDurationSeconds).toBe(86400);
    expect(keepOnly.existingRemainingHours).toBe(24);
    expect(keepOnly.additionalDurationHours).toBe(0);
    expect(keepOnly.totalDurationHours).toBe(24);

    expect(addOneDay.durationSeconds).toBe(86400);
    expect(addOneDay.totalDurationSeconds).toBe(172800);
    expect(addOneDay.existingRemainingHours).toBe(24);
    expect(addOneDay.additionalDurationHours).toBe(24);
    expect(addOneDay.totalDurationHours).toBe(48);
    expect(addOneDay.renewalPrepayment).toBeGreaterThan(keepOnly.renewalPrepayment);
  });

  it("resolveExistingRentalRemainingSeconds inverts the prepayment formula accurately (24h order resolves to 24h, not 36h) and queries _rentalRate(0, 1)", async () => {
    const rentalRateArgs: Array<string | number> = [];
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector, _addr, params) => {
        if (selector === "liquidateThreshold()") return padUint(3600);
        if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n); // 0.01
        if (selector === "minFee()") return padUint(20_000_000); // 20 TRX
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
        if (selector === "rentPaused(uint256)") return padUint(0);
        if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n); // 0.5
        if (selector === "_rentalRate(uint256,uint256)") {
          if (params?.[0]) rentalRateArgs.push(params[0].value);
          return padUint(10_000_000_000n); // 1e-8
        }
        if (selector === "_stableRate(uint256)") return padUint(10_000_000_000n); // 1e-8
        return null;
      }),
    );

    const fetchSpy = vi.fn(async () => {
      throw new Error("should not call fetch on Nile");
    });
    globalThis.fetch = fetchSpy as any;

    // Create a fresh 24-hour (86,400s) quote; on-chain securityDeposit equals totalPrepayment at creation.
    const fresh24hQuote = await calculateRentalPrice(300000, 86400, "nile");
    rentalRateArgs.length = 0;

    const resolved = await resolveExistingRentalRemainingSeconds(
      RENTER,
      RECEIVER,
      { rentBalance: fresh24hQuote.trxAmount, securityDeposit: fresh24hQuote.totalPrepayment },
      "nile",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rentalRateArgs).toEqual(["0"]);
    expect(resolved.source).toBe("on-chain-estimate");
    // Must invert back to exact 24 hours (86400s), NEVER 36 hours (129600s)
    expect(resolved.remainingSeconds).toBe(86400);

    // Zero-extension, zero-energy renewal on the fresh 24h order must cost 0 additional prepayment
    const zeroRenewal = await calculateRenewalPrice(
      0,
      fresh24hQuote.trxAmount,
      fresh24hQuote.totalPrepayment,
      resolved.remainingSeconds,
      0,
      "nile",
    );
    expect(zeroRenewal.renewalPrepayment).toBeCloseTo(0, 6);
  });

  it("rentEnergy enforces confirmed maxPrepaymentTrx before signing when rates increase between preview and execution", async () => {
    let activeRateMantissa = 20_000_000_000n; // 2e-8 initially
    const tronWeb = makeTronWeb((selector) => {
      if (selector === "getRentInfo(address,address,uint256)") return pad3Words(100_000_000, 1, 0);
      if (selector === "rentals(address,address,uint256)") return pad3Words(10_000_000_000, 100_000_000, 1);
      if (selector === "liquidateThreshold()") return padUint(86400);
      if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n);
      if (selector === "minFee()") return padUint(20_000_000);
      if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
      if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
      if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
      if (selector === "rentPaused(uint256)") return padUint(0);
      if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
      if (selector === "_rentalRate(uint256,uint256)") return padUint(activeRateMantissa);
      if (selector === "_stableRate(uint256)") return padUint(activeRateMantissa);
      return null;
    });
    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);

    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              total: 1,
              receiverTotal: 0,
              orders: [{ renter: RENTER, receiver: RECEIVER, canRentSeconds: 36000 }], // 10h
              receiverOrders: [],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: { energyStakePerTrx: 30, exchangeRate: 1e18, trxPrice: 0.25 },
        }),
      };
    }) as any;

    // 1. Preview renewal at initial rate
    const preview = await calculateRenewalPrice(100000, 10000, 100, 36000, 7200, "mainnet");
    const confirmedCap = preview.quotedPrepaymentTrx;

    // 2. Rate doubles between preview and execution -> MUST abort BEFORE safeSend
    activeRateMantissa = 40_000_000_000n;
    await expect(
      rentEnergy(RECEIVER, 100000, 7200, "mainnet", { maxPrepaymentTrx: confirmedCap, expectedIsRenewal: true }),
    ).rejects.toThrow(/exceeds confirmed maxPrepaymentTrx/);
    expect(mockSafeSend).not.toHaveBeenCalled();

    // 3. When rate is back within confirmed cap, execution proceeds and reports durations cleanly
    activeRateMantissa = 20_000_000_000n;
    const result = await rentEnergy(RECEIVER, 100000, 7200, "mainnet", {
      maxPrepaymentTrx: confirmedCap,
      expectedIsRenewal: true,
    });
    expect(mockSafeSend).toHaveBeenCalledTimes(1);
    expect(result.isRenewal).toBe(true);
    expect(result.existingRemainingSeconds).toBe(36000);
    expect(result.additionalDurationSeconds).toBe(7200);
    expect(result.durationSeconds).toBe(7200);
    expect(result.totalDurationSeconds).toBe(43200);
    expect(result.maxPrepaymentTrx).toBe(confirmedCap);
    expect(result.txId).toBe("tx_renewal_123");

    // 4. If an active order closes between preview and execution, expectedIsRenewal=true MUST abort
    //    even when the new-rental price would be well below maxPrepaymentTrx (never convert renewal -> new rental)
    mockSafeSend.mockClear();
    const closedOrderTronWeb = makeTronWeb((selector) => {
      if (selector === "getRentInfo(address,address,uint256)") return pad3Words(0, 1, 0);
      if (selector === "rentals(address,address,uint256)") return pad3Words(0, 0, 1);
      if (selector === "liquidateThreshold()") return padUint(86400);
      if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n);
      if (selector === "minFee()") return padUint(20_000_000);
      if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
      if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
      if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
      if (selector === "rentPaused(uint256)") return padUint(0);
      if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
      if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n);
      if (selector === "_stableRate(uint256)") return padUint(20_000_000_000n);
      return null;
    });
    mockGetTronWeb.mockReturnValue(closedOrderTronWeb);
    mockGetSigningClient.mockResolvedValue(closedOrderTronWeb);

    await expect(
      rentEnergy(RECEIVER, 300000, 43200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: true,
      }),
    ).rejects.toThrow(/Expected an active rental to renew/);
    expect(mockSafeSend).not.toHaveBeenCalled();

    // 5. Conversely, if expectedIsRenewal=false (new rental) but an active rental exists on-chain, MUST abort
    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);
    await expect(
      rentEnergy(RECEIVER, 300000, 43200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: false,
      }),
    ).rejects.toThrow(/Expected a new rental/);
    expect(mockSafeSend).not.toHaveBeenCalled();

    // 6. TOCTOU guard: if active order closes DURING checkResourceSufficiency (right before safeSend), MUST abort!
    let orderClosedMidFlight = false;
    let partialReturnMidFlight = false;
    const midFlightTronWeb = makeTronWeb((selector) => {
      if (selector === "getRentInfo(address,address,uint256)") {
        return orderClosedMidFlight ? pad3Words(0, 1, 0) : pad3Words(100_000_000, 1, 0);
      }
      if (selector === "rentals(address,address,uint256)") {
        if (orderClosedMidFlight) return pad3Words(0, 0, 1);
        if (partialReturnMidFlight) return pad3Words(5_000_000_000, 100_000_000, 1);
        return pad3Words(10_000_000_000, 100_000_000, 1);
      }
      if (selector === "liquidateThreshold()") return padUint(86400);
      if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n);
      if (selector === "minFee()") return padUint(20_000_000);
      if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
      if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
      if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
      if (selector === "rentPaused(uint256)") return padUint(0);
      if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
      if (selector === "_rentalRate(uint256,uint256)") return padUint(20_000_000_000n);
      if (selector === "_stableRate(uint256)") return padUint(20_000_000_000n);
      return null;
    });
    mockGetTronWeb.mockReturnValue(midFlightTronWeb);
    mockGetSigningClient.mockResolvedValue(midFlightTronWeb);
    mockCheckResourceSufficiency.mockImplementationOnce(async () => {
      orderClosedMidFlight = true;
      return { energyBurnTRX: "5", bandwidthBurnTRX: "0" };
    });

    await expect(
      rentEnergy(RECEIVER, 300000, 7200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: true,
      }),
    ).rejects.toThrow(/closed before signing/);
    expect(mockSafeSend).not.toHaveBeenCalled();

    // 7. TOCTOU guard: if existing order's rentBalance changes during resource check, MUST abort!
    orderClosedMidFlight = false;
    mockCheckResourceSufficiency.mockImplementationOnce(async () => {
      partialReturnMidFlight = true;
      return { energyBurnTRX: "5", bandwidthBurnTRX: "0" };
    });

    await expect(
      rentEnergy(RECEIVER, 300000, 7200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: true,
      }),
    ).rejects.toThrow(/balance.*changed before signing/i);
    expect(mockSafeSend).not.toHaveBeenCalled();

    // Renewal below minimum 50,000 energy must reject at service layer too
    orderClosedMidFlight = false;
    partialReturnMidFlight = false;
    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);
    await expect(
      rentEnergy(RECEIVER, 10000, 0, "mainnet", { maxPrepaymentTrx: 1000, expectedIsRenewal: true }),
    ).rejects.toThrow(/50,000/);
  });

  it("trxToSunFloor and computePrepaymentSun round-trip quotedPrepaymentTrx without 1-SUN floating-point rejection", () => {
    // Values where `Math.floor(Math.round(x * 1e6 * 1e4) / 1e4)` lost 1 SUN due to IEEE-754 overflow
    const precisionCases: bigint[] = [
      0n,
      1n,
      182_800_001n,
      1_050_794_123_456n, // 1,050,794.123456 TRX
      8_500_000_000_004n, // 8,500,000.000004 TRX
      1_000_000_000_000_005n, // 1,000,000,000.000005 TRX
    ];
    for (const sun of precisionCases) {
      const quotedTrx = Number(sun) / 1e6;
      expect(computePrepaymentSun(quotedTrx)).toBe(sun);
      expect(trxToSunFloor(quotedTrx)).toBe(sun);
    }

    // Sub-sun fractional ceiling must NEVER round up above user-confirmed cap
    expect(trxToSunFloor(182.8000019)).toBe(182_800_001n);
    expect(trxToSunFloor(182.8000019999)).toBe(182_800_001n);
    expect(trxToSunFloor(1e-7)).toBe(0n);
    expect(trxToSunFloor(1e-6)).toBe(1n);

    // IEEE-754 representation dust just above/below an integer sun snaps cleanly in computePrepaymentSun
    expect(computePrepaymentSun(20.086400000000003)).toBe(20_086_400n);
    expect(computePrepaymentSun(182.79999999999998)).toBe(182_800_000n);
    expect(computePrepaymentSun(100.0000001)).toBe(100_000_001n);
  });
});
