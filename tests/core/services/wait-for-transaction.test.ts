import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the chain client so no network is touched — we drive FullNode/SolidityNode receipt lookups directly.
const getTransactionInfo = vi.fn();
let getUnconfirmedTransactionInfo: ReturnType<typeof vi.fn> | undefined;
vi.mock("../../../src/core/services/clients.js", () => ({
  getTronWeb: () => ({
    trx: {
      getTransactionInfo: (...a: any[]) => getTransactionInfo(...a),
      ...(getUnconfirmedTransactionInfo
        ? { getUnconfirmedTransactionInfo: (...a: any[]) => getUnconfirmedTransactionInfo!(...a) }
        : {}),
    },
  }),
}));

import { waitForTransaction } from "../../../src/core/services/transactions.js";

describe("waitForTransaction requireSuccess", () => {
  beforeEach(() => {
    getTransactionInfo.mockReset();
    getUnconfirmedTransactionInfo = undefined;
  });

  it("returns info on a SUCCESS receipt", async () => {
    getTransactionInfo.mockResolvedValue({ id: "abc", receipt: { result: "SUCCESS" } });
    const info = await waitForTransaction("abc", "nile", { requireSuccess: true });
    expect(info.id).toBe("abc");
  });

  it("throws with the decoded revert reason on a mined-but-reverted receipt", async () => {
    getTransactionInfo.mockResolvedValue({
      id: "abc",
      receipt: { result: "REVERT" },
      resMessage: Buffer.from("boom").toString("hex"),
    });
    await expect(
      waitForTransaction("abc", "nile", { requireSuccess: true }),
    ).rejects.toThrow(/failed on-chain: boom/);
  });

  it("throws with the status when there is no resMessage", async () => {
    getTransactionInfo.mockResolvedValue({ id: "abc", receipt: { result: "OUT_OF_ENERGY" } });
    await expect(
      waitForTransaction("abc", "nile", { requireSuccess: true }),
    ).rejects.toThrow(/failed on-chain: status OUT_OF_ENERGY/);
  });

  it("returns a reverted receipt when requireSuccess is off (default, unchanged behavior)", async () => {
    getTransactionInfo.mockResolvedValue({ id: "abc", receipt: { result: "REVERT" } });
    const info = await waitForTransaction("abc", "nile");
    expect(info.receipt.result).toBe("REVERT");
  });

  it("prefers FullNode getUnconfirmedTransactionInfo when available and skips SolidityNode", async () => {
    getUnconfirmedTransactionInfo = vi
      .fn()
      .mockResolvedValue({ id: "abc", receipt: { result: "SUCCESS" }, log: [] });
    const info = await waitForTransaction("abc", "nile", { requireSuccess: true });
    expect(info.id).toBe("abc");
    expect(getUnconfirmedTransactionInfo).toHaveBeenCalledWith("abc");
    expect(getTransactionInfo).not.toHaveBeenCalled();
  });

  it("falls back to SolidityNode getTransactionInfo when FullNode returns empty or throws", async () => {
    getUnconfirmedTransactionInfo = vi.fn().mockRejectedValue(new Error("fullnode hiccup"));
    getTransactionInfo.mockResolvedValue({ id: "abc", receipt: { result: "SUCCESS" } });
    const info = await waitForTransaction("abc", "nile", { requireSuccess: true });
    expect(info.id).toBe("abc");
    expect(getUnconfirmedTransactionInfo).toHaveBeenCalledWith("abc");
    expect(getTransactionInfo).toHaveBeenCalledWith("abc");
  });

  it("enforces requireSuccess on a reverted FullNode receipt without waiting for solidification", async () => {
    getUnconfirmedTransactionInfo = vi.fn().mockResolvedValue({
      id: "abc",
      receipt: { result: "REVERT" },
      resMessage: Buffer.from("fullnode-revert").toString("hex"),
    });
    await expect(
      waitForTransaction("abc", "nile", { requireSuccess: true }),
    ).rejects.toThrow(/failed on-chain: fullnode-revert/);
    expect(getTransactionInfo).not.toHaveBeenCalled();
  });
});
