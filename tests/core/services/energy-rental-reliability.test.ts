import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockGetTronWeb, mockGetSigningClient, mockSafeSend, mockCheckResourceSufficiency } = vi.hoisted(() => ({
  mockGetTronWeb: vi.fn(),
  mockGetSigningClient: vi.fn(),
  mockSafeSend: vi.fn(),
  mockCheckResourceSufficiency: vi.fn(),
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

import {
  getEnergyRentalParams,
  getRentalRate,
  getRentInfo,
  getReturnRentalInfo,
  calculateRentalPrice,
  calculateRenewalPrice,
  getUserRentalOrders,
  rentEnergy,
} from "../../../src/core/services/energy-rental.js";

const padUint = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

const RENTER = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
const RECEIVER = "TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5";
const OTHER = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

function makeTronWeb(selectorHandler: (selector: string, contractAddr?: string) => string | null | Error) {
  return {
    defaultAddress: { base58: RENTER, hex: "418840e6c55b9ada326d211d818c34a994aeced808" },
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
      triggerSmartContract: vi.fn(async (contractAddr: string, selector: string) => {
        const res = selectorHandler(selector, contractAddr);
        if (res instanceof Error) throw res;
        if (res === null) return { result: { result: true }, constant_result: [] };
        return { result: { result: true }, constant_result: [res] };
      }),
    },
  };
}

describe("JL-069: energy-rental fail-closed reads & provenance", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("getEnergyRentalParams throws instead of returning hardcoded defaults when RPC fails", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb(() => new Error("RPC node timeout")),
    );
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental parameters/,
    );
  });

  it("getEnergyRentalParams fails closed when rentPaused cannot be verified", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector.startsWith("rentPaused")) return null;
        if (selector === "liquidateThreshold()") return padUint(86400);
        if (selector === "feeRatio()") return padUint(50_000_000_000_000_000n);
        if (selector === "minFee()") return padUint(20_000_000);
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
        if (selector === "usageChargeRatio()") return padUint(500_000_000_000_000_000n);
        return null;
      }),
    );
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(/rentPaused/);
  });

  it("getEnergyRentalParams returns on-chain provenance on mainnet and marks nile-protocol-default when usageChargeRatio is absent on Nile", async () => {
    const baseHandler = (withUsageCharge: boolean) => (selector: string) => {
      if (selector === "liquidateThreshold()") return padUint(86400);
      if (selector === "feeRatio()") return padUint(10_000_000_000_000_000n); // 0.01
      if (selector === "minFee()") return padUint(20_000_000); // 20 TRX
      if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
      if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
      if (selector === "maxRentableOfType(uint256)") return padUint(200_000_000_000n);
      if (selector === "rentPaused(uint256)") return padUint(0);
      if (selector === "usageChargeRatio()") return withUsageCharge ? padUint(500_000_000_000_000_000n) : null;
      return null;
    };

    mockGetTronWeb.mockReturnValue(makeTronWeb(baseHandler(true)));
    const mainnetParams = await getEnergyRentalParams("mainnet");
    expect(mainnetParams.source).toBe("on-chain");
    expect(mainnetParams.hasFallbackDefaults).toBe(false);
    expect(mainnetParams.fieldSources.usageChargeRatio).toBe("on-chain");

    // Mainnet must fail closed if usageChargeRatio is empty
    mockGetTronWeb.mockReturnValue(makeTronWeb(baseHandler(false)));
    await expect(getEnergyRentalParams("mainnet")).rejects.toThrow(/usageChargeRatio/);

    // Nile explicitly marks nile-protocol-default when usageChargeRatio() is absent
    const nileParams = await getEnergyRentalParams("nile");
    expect(nileParams.hasFallbackDefaults).toBe(true);
    expect(nileParams.fieldSources.usageChargeRatio).toBe("nile-protocol-default");
  });

  it("getRentalRate throws instead of returning hardcoded 4e-8 when both rate paths fail", async () => {
    mockGetTronWeb.mockReturnValue(
      makeTronWeb(() => new Error("rate RPC unavailable")),
    );
    await expect(getRentalRate(10000, "mainnet")).rejects.toThrow(
      /Failed to read on-chain energy rental rate/,
    );
  });

  it("getRentalRate labels market-proxy vs energy-rate-model provenance", async () => {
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

    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "totalDelegatedOfType(uint256)") return padUint(100_000_000_000n);
        if (selector === "totalFrozenOfType(uint256)") return padUint(500_000_000_000n);
        if (selector === "getRentalRate(uint256,uint256)") return padUint(25_000_000_000n);
        return null;
      }),
    );
    const modelRate = await getRentalRate(10000, "nile");
    expect(modelRate.source).toBe("energy-rate-model-on-chain");
    expect(modelRate.isFallback).toBe(true);
    expect(modelRate.effectiveRate).toBeCloseTo(2.5e-8, 12);
  });

  it("getRentInfo throws instead of returning hasActiveRental=false on RPC error or empty payload", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => new Error("RPC down")));
    await expect(getRentInfo(RENTER, RECEIVER, "mainnet")).rejects.toThrow(
      /rental status is unknown/,
    );

    mockGetTronWeb.mockReturnValue(makeTronWeb(() => null));
    await expect(getRentInfo(RENTER, RECEIVER, "mainnet")).rejects.toThrow(
      /rental status is unknown/,
    );

    mockGetTronWeb.mockReturnValue(
      makeTronWeb((selector) => {
        if (selector === "getRentInfo(address,address,uint256)") return padUint(120_000_000);
        if (selector === "rentals(address,address,uint256)") return padUint(5_000_000_000);
        return null;
      }),
    );
    const info = await getRentInfo(RENTER, RECEIVER, "mainnet");
    expect(info.hasActiveRental).toBe(true);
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
        if (selector === "getRentInfo(address,address,uint256)") return padUint(150_000_000);
        if (selector === "rentals(address,address,uint256)") return padUint(5_000_000_000);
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
    expect(res.unknownFields).toContain("estimatedRefundTrx");
  });
});

describe("JL-067: getUserRentalOrders paginated event fallback & completeness", () => {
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
        if (selector === "getRentInfo(address,address,uint256)") return padUint(100_000_000);
        if (selector === "rentals(address,address,uint256)") return padUint(2_000_000_000);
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
            data: [{ result: { renter: "0xaaaa", receiver: "0xbbbb" } }],
            meta: {
              fingerprint: "page2fp",
              links: {
                next: "https://api.trongrid.io/v1/contracts/TMarket/events?event_name=RentResource&only_confirmed=true&limit=200&fingerprint=page2fp",
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [{ result: { renter: "0x1111", receiver: "0x2222" } }],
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

  it("marks scan incomplete with cursor and total=null when maxPages cap stops before end of events", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => padUint(0)));

    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/strx/rent/allOrderList")) throw new Error("backend API down");
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: [{ result: { renter: "0xaaaa", receiver: "0xbbbb" } }],
          meta: { fingerprint: "nextCursorToken" },
        }),
      };
    }) as any;

    const res = await getUserRentalOrders(RENTER, "renter", 0, 10, "mainnet", { maxPages: 1 });
    expect(res.complete).toBe(false);
    expect(res.completeness).toBe("incomplete");
    expect(res.total).toBeNull();
    expect(res.cursor).toBe("nextCursorToken");
    expect(res.warning).toMatch(/incomplete/i);
  });

  it("throws instead of returning total=0 when both backend API and event scan fail", async () => {
    mockGetTronWeb.mockReturnValue(makeTronWeb(() => padUint(0)));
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

  it("calculateRenewalPrice adds additionalDurationSeconds onto existingRemainingSeconds and increases prepayment", async () => {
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

    expect(keepOnly.existingRemainingHours).toBe(24);
    expect(keepOnly.additionalDurationHours).toBe(0);
    expect(keepOnly.totalDurationHours).toBe(24);

    expect(addOneDay.existingRemainingHours).toBe(24);
    expect(addOneDay.additionalDurationHours).toBe(24);
    expect(addOneDay.totalDurationHours).toBe(48);
    expect(addOneDay.renewalPrepayment).toBeGreaterThan(keepOnly.renewalPrepayment);
  });

  it("rentEnergy reports existingRemainingSeconds, additionalDurationSeconds, and totalDurationSeconds on renewal", async () => {
    const tronWeb = makeTronWeb((selector) => {
      if (selector === "getRentInfo(address,address,uint256)") return padUint(100_000_000);
      if (selector === "rentals(address,address,uint256)") return padUint(10_000_000_000);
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

    const result = await rentEnergy(RECEIVER, 100000, 7200, "mainnet"); // +2h
    expect(result.isRenewal).toBe(true);
    expect(result.existingRemainingSeconds).toBe(36000);
    expect(result.additionalDurationSeconds).toBe(7200);
    expect(result.totalDurationSeconds).toBe(43200);
    expect(result.durationSeconds).toBe(43200);
    expect(result.txId).toBe("tx_renewal_123");
  });
});
