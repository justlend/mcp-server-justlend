/**
 * End-to-end signing-boundary regression tests for rentEnergy and returnEnergyRental
 * running against the REAL `safeSend` implementation (contracts.ts) with a mocked
 * wallet signer (`signTransactionWithWallet`).
 *
 * Verifies that order-state mutations occurring INSIDE `safeSend` (during
 * `getAccountResources`, `getAccount`, `getResourcePrices`, or unsigned
 * `triggerSmartContract` construction) are caught by `beforeSign` right at the
 * signing boundary so `signTransactionWithWallet` is called 0 times.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockGetTronWeb,
  mockGetSigningClient,
  mockSignTransactionWithWallet,
  mockGetResourcePrices,
  mockCheckResourceSufficiency,
  mockWaitForTransaction,
} = vi.hoisted(() => ({
  mockGetTronWeb: vi.fn(),
  mockGetSigningClient: vi.fn(),
  mockSignTransactionWithWallet: vi.fn(),
  mockGetResourcePrices: vi.fn(),
  mockCheckResourceSufficiency: vi.fn(),
  mockWaitForTransaction: vi.fn(),
}));

vi.mock("../../../src/core/services/clients.js", () => ({
  getTronWeb: mockGetTronWeb,
}));

vi.mock("../../../src/core/services/wallet.js", () => ({
  getSigningClient: mockGetSigningClient,
  signTransactionWithWallet: mockSignTransactionWithWallet,
}));

vi.mock("../../../src/core/services/resource-prices.js", () => ({
  getResourcePrices: mockGetResourcePrices,
}));

vi.mock("../../../src/core/services/lending.js", () => ({
  checkResourceSufficiency: mockCheckResourceSufficiency,
}));

vi.mock("../../../src/core/services/transactions.js", () => ({
  waitForTransaction: mockWaitForTransaction,
}));

import { rentEnergy, returnEnergyRental } from "../../../src/core/services/energy-rental.js";

const padUint = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const pad3Words = (a: bigint | number, b: bigint | number = 0, c: bigint | number = 0) =>
  padUint(a) + padUint(b) + padUint(c);

const RENTER = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
const RECEIVER = "TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5";

describe("JL-068: real safeSend beforeSign guard at signing boundary", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetResourcePrices.mockResolvedValue({
      energyPriceSun: "100",
      bandwidthPriceSun: "1000",
    });
    mockCheckResourceSufficiency.mockResolvedValue({
      energyBurnTRX: "5",
      bandwidthBurnTRX: "0",
    });
    mockSignTransactionWithWallet.mockImplementation(async (tx: any) => ({
      ...tx,
      signature: ["0xsig"],
    }));
    mockWaitForTransaction.mockResolvedValue({
      id: "tx_broadcast_ok",
      receipt: { result: "SUCCESS" },
      log: [],
    });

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
              orders: [{ renter: RENTER, receiver: RECEIVER, canRentSeconds: 36000 }],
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
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeHarness(opts: {
    onGetAccountResources?: () => void;
    onBuildUnsignedTx?: () => void;
    getOrderState: () => { active: boolean; rentBalanceSun: bigint };
  }) {
    const sendRawTransaction = vi.fn(async () => ({ result: true, txid: "tx_broadcast_ok" }));

    const tronWeb = {
      defaultAddress: { base58: RENTER, hex: "418840e6c55b9ada326d211d818c34a994aeced808" },
      trx: {
        getBalance: vi.fn(async () => 50_000_000_000),
        getAccount: vi.fn(async () => ({ balance: 50_000_000_000 })),
        getAccountResources: vi.fn(async () => {
          opts.onGetAccountResources?.();
          return {
            EnergyLimit: 50_000_000,
            EnergyUsed: 0,
            freeNetLimit: 6000,
            freeNetUsed: 0,
            NetLimit: 0,
            NetUsed: 0,
            TotalEnergyLimit: 180_000_000_000,
            TotalEnergyWeight: 6_000_000_000,
          };
        }),
        sendRawTransaction,
      },
      transactionBuilder: {
        triggerConstantContract: vi.fn(async () => ({
          result: { result: true },
          energy_used: 50_000,
        })),
        triggerSmartContract: vi.fn(async (_addr: string, selector: string, options: any) => {
          // Unsigned write transaction build inside safeSend
          if (!options?._isConstant) {
            opts.onBuildUnsignedTx?.();
            return {
              result: { result: true },
              transaction: { txID: "unsigned_tx_123" },
            };
          }

          const state = opts.getOrderState();
          if (selector === "getRentInfo(address,address,uint256)") {
            return {
              result: { result: true },
              constant_result: [state.active ? pad3Words(100_000_000, 1, 0) : pad3Words(0, 1, 0)],
            };
          }
          if (selector === "rentals(address,address,uint256)") {
            return {
              result: { result: true },
              constant_result: [state.active ? pad3Words(state.rentBalanceSun, 100_000_000, 1) : pad3Words(0, 0, 1)],
            };
          }
          if (selector === "liquidateThreshold()") return { result: { result: true }, constant_result: [padUint(86400)] };
          if (selector === "feeRatio()") return { result: { result: true }, constant_result: [padUint(10_000_000_000_000_000n)] };
          if (selector === "minFee()") return { result: { result: true }, constant_result: [padUint(20_000_000)] };
          if (selector === "totalDelegatedOfType(uint256)") return { result: { result: true }, constant_result: [padUint(100_000_000_000n)] };
          if (selector === "totalFrozenOfType(uint256)") return { result: { result: true }, constant_result: [padUint(500_000_000_000n)] };
          if (selector === "maxRentableOfType(uint256)") return { result: { result: true }, constant_result: [padUint(200_000_000_000n)] };
          if (selector === "rentPaused(uint256)") return { result: { result: true }, constant_result: [padUint(0)] };
          if (selector === "usageChargeRatio()") return { result: { result: true }, constant_result: [padUint(500_000_000_000_000_000n)] };
          if (selector === "_rentalRate(uint256,uint256)") return { result: { result: true }, constant_result: [padUint(20_000_000_000n)] };
          if (selector === "_stableRate(uint256)") return { result: { result: true }, constant_result: [padUint(20_000_000_000n)] };
          return { result: { result: true }, constant_result: [] };
        }),
      },
    };

    mockGetTronWeb.mockReturnValue(tronWeb);
    mockGetSigningClient.mockResolvedValue(tronWeb);
    return { tronWeb, sendRawTransaction };
  }

  it("aborts BEFORE signTransactionWithWallet (0 signer calls) when order closes during safeSend's internal resource check", async () => {
    let active = true;
    const { sendRawTransaction } = makeHarness({
      onGetAccountResources: () => {
        active = false;
      },
      getOrderState: () => ({ active, rentBalanceSun: 10_000_000_000n }),
    });

    await expect(
      rentEnergy(RECEIVER, 100000, 7200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: true,
      }),
    ).rejects.toThrow(/^Active rental for .* closed before signing/);

    expect(mockSignTransactionWithWallet).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it("aborts BEFORE signTransactionWithWallet (0 signer calls) when order closes or balance changes during unsigned tx construction", async () => {
    let rentBalanceSun = 10_000_000_000n;
    const { sendRawTransaction } = makeHarness({
      onBuildUnsignedTx: () => {
        rentBalanceSun = 5_000_000_000n;
      },
      getOrderState: () => ({ active: true, rentBalanceSun }),
    });

    await expect(
      rentEnergy(RECEIVER, 100000, 7200, "mainnet", {
        maxPrepaymentTrx: 10000,
        expectedIsRenewal: true,
      }),
    ).rejects.toThrow(/^Existing rental balance for .* changed before signing/);

    expect(mockSignTransactionWithWallet).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it("proceeds to signTransactionWithWallet and broadcast when order state remains intact through safeSend", async () => {
    const { sendRawTransaction } = makeHarness({
      getOrderState: () => ({ active: true, rentBalanceSun: 10_000_000_000n }),
    });

    const result = await rentEnergy(RECEIVER, 100000, 7200, "mainnet", {
      maxPrepaymentTrx: 10000,
      expectedIsRenewal: true,
    });

    expect(result.txId).toBe("tx_broadcast_ok");
    expect(mockSignTransactionWithWallet).toHaveBeenCalledTimes(1);
    expect(sendRawTransaction).toHaveBeenCalledTimes(1);
  });

  it("returnEnergyRental also aborts BEFORE signTransactionWithWallet when order closes during safeSend resource check", async () => {
    let active = true;
    const { sendRawTransaction } = makeHarness({
      onGetAccountResources: () => {
        active = false;
      },
      getOrderState: () => ({ active, rentBalanceSun: 10_000_000_000n }),
    });

    await expect(returnEnergyRental(RECEIVER, "renter", "mainnet")).rejects.toThrow(
      /^Active energy rental from renter .* closed before signing/,
    );

    expect(mockSignTransactionWithWallet).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });
});
