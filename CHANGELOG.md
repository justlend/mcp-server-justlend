# Changelog

All notable changes to `@justlend/mcp-server-justlend` are documented here. Format inspired by [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) with [Semantic Versioning](https://semver.org/). Dates are approximate, derived from git history; see the repository log for exact commits.

## [1.1.4] — 2026-12-16

**Theme**: fail-closed energy rental reads, paginated event fallback with explicit completeness, unified additive renewal duration semantics, and optional pre-sign confirmation guards on `rent_energy`.

### Added

- **Optional pre-sign confirmation guards on `rent_energy` (`JL-068`)**: `calculate_energy_rental_price` (when `receiverAddress` is supplied) returns copy-safe `rentEnergyParams` including `maxPrepaymentTrx` and `expectedIsRenewal`, and `rent_energy` accepts optional `maxPrepaymentTrx` and `expectedIsRenewal` inputs (backward-compatible with existing `1.1.x` callers when omitted). When provided, execution aborts before signing if live prepayment exceeds `maxPrepaymentTrx` (exact SUN comparison) or on-chain order existence disagrees with `expectedIsRenewal`.

### Fixed

- **Energy rental order pagination & event fallback (`JL-067`)**: `getOrdersFromContractEvents` / `getUserRentalOrders` now paginate through TronGrid `RentResource` events using `meta.links.next` / `meta.fingerprint` (with `TRON-PRO-API-KEY` header on mainnet, validating next-page link origin/pathname/query before accepting any fingerprint and treating unusable/untrusted links or malformed `meta` as scan errors rather than end-of-stream), skip the unindexed backend API on Nile, refuse mid-pagination fallback (`page > 0`) on mainnet when the backend API fails (preventing sort-order mismatch duplication/omission), and emit compact opaque continuation cursors (`evtcur:v1:` stateless when within the size bound, spilling over to true-LRU bounded TTL `evtcur:m1:` handles for very large order sets so the server never rejects a cursor it just emitted) buffering remaining discovered counterparties and tracking already-emitted `(renter, receiver)` pairs across TronGrid cursor batches — so follow-up calls stay pinned to `on-chain-event-scan`, strictly honor `pageSize`, never re-scan a drifting descending TronGrid window when unrelated users emit new events, never skip orders if callers omit/change `pageSize`, never duplicate the same `(renter, receiver)` pair across continuation cursor batches (while explicitly instructing callers merging raw cursors/slices to deduplicate by `(renter, receiver)` per role list), and always report `total: null` / `receiverTotal: null` / `isResumedSlice: true` on continuation slices rather than echoing unverified totals from client-supplied cursors. Also treats missing or invalid backend pagination totals (e.g. `-1`, non-numeric strings, `null`) alongside empty lists as incomplete (`total: null` / `receiverTotal: null`, `complete: false`, `completeness: "incomplete"` with warning) instead of fabricating `total: 0, complete: true`, rejects oversized/inconsistent backend pages, merges self-rentals into `receiverOrders` only on complete single-page snapshots whose merged count still fits within `pageSize` (keeping `receiverTotal: null` alongside stable `backendReceiverTotal` whenever self-rentals are unmerged so pagination never shrinks a merged total across pages), tracks malformed/unparseable `RentResource` events (`unverifiedEvents`) so skipped events never yield a false `complete: true, total: 0`, and fails closed when order state cannot be determined.
- **Renewal `durationHours`, order-mode & prepayment-cap contract (`JL-068`)**: aligned `rent_energy`, `calculate_energy_rental_price`, and the `rent_energy` prompt to document and preview the actual **additive** renewal semantics (`totalDuration = existingRemaining + additionalDuration`, `durationHours: 0` or omitted keeps current remaining duration; `> 0` extends duration and increases renewal prepayment), returning executable `rentEnergyParams` (`receiverAddress`, additive `durationHours`, `maxPrepaymentTrx`, `expectedIsRenewal`) only when `receiverAddress` is provided (`null` when omitted) and using exact decimal TRX-to-SUN parsing (`computePrepaymentSun` / `trxToSunFloor`) so confirmed quotes never fail by 1 SUN from floating-point rounding. Added a `beforeSign` hook to `safeSend` executed immediately before `signTransactionWithWallet` (after simulation, resource checks, and unsigned tx construction) so `rentEnergy` and `returnEnergyRental` re-verify on-chain order existence and balance right at the signing boundary and abort with zero signer calls if an order mutates mid-flight. Fixed `resolveExistingRentalRemainingSeconds` on-chain inverse math to subtract the full `86400 + liquidateThreshold` reserve (preventing 24h orders from over-reporting as 36h).
- **Fail-closed energy rental reads & return receipts (`JL-069`)**: removed silent hardcoded fallbacks and the mismatched `energyRateModel` fallback across `getEnergyRentalParams`, `getRentalRate`, `getRentInfo`, `getEnergyRentalDashboard`, and `returnEnergyRental`. Both `_rentalRate` and `_stableRate` plus all 8 `getEnergyRentalParams` fields (including `usageChargeRatio()`) are strictly verified on-chain on mainnet and Nile with exact ABI word validation, boolean word checks, strict decimal-string/number parsing (rejecting coerced arrays/objects/hex), and `result.result === true` / `contractRet` checks; partial `getEnergyRentalDashboard` and `getReturnRentalInfo` responses mark missing/null fields as `null` / `unknownFields`, and `getReturnRentalInfo` aligns with the live `/strx/rent/quit` TRX/Energy units and JustLend app refund formula (deducting `unrecoveredEnergyFee = dailyRent * (effectiveUnrecoveredEnergy / rentAmount) * usageChargeRatio` with `+10,000` Energy when the return initiator is the energy receiver — either self-rental `renter === receiver` or `endOrderType: "receiver"` — instead of dividing TRX/Energy fields by `1e6` or expecting a non-existent `usageRental` API field); `returnEnergyRental` accepts TRON's official top-level `result: "SUCESS"` success code alongside `receipt.result: "SUCCESS"`, throws on explicit failed on-chain receipts, and requires full `ReturnResource` log identity verification (`log.address === market`, 3 topics with ABI-padded `renter`/`receiver`, 7-word `data` with `resourceType=1`) before confirming `returnedTrxAmount` (otherwise returning `null`); `waitForTransaction` now checks the FullNode receipt (`getUnconfirmedTransactionInfo`) first before falling back to SolidityNode (`getTransactionInfo`) so `return_energy_rental` resolves in ~3–6s instead of hitting MCP clients' 60s default timeout waiting for block solidification.

## [1.1.3] — 2026-08-19

**Theme**: secure energy direct purchase, versioned MCP structured outputs, and market-inventory reconciliation.

### Added

- Added six fail-closed energy direct-purchase tools for configuration discovery, authoritative quotes, public history, order recovery, payment-risk reconciliation, and confirmed purchases.
- All 104 tools now declare a common MCP `outputSchema` and return a versioned `structuredContent` envelope (`schemaVersion`, `tool`, `result`) on success while preserving legacy text content.
- The generated `mcp-api-list.md` now documents the output contract globally and on every tool.
- Registration and adapter tests lock output-schema coverage and backward-compatible text results.

### Fixed

- Reconciled the V1 roster to **24 markets (18 active + 6 legacy)** and restored active `jU` to the README table.
- Corrected stale tool-module and historical-record counts in the architecture reference.
- Hardened direct-purchase recovery with payer-scoped intents, cross-process serialization, duplicate-payment protection, and solidified-success confirmation before order creation.
- Blocked redirect forwarding for signed payments/order tokens, restored public payer history, and retained recovery state until history confirms tokenless idempotent orders.
- Updated the transitive `nanoid` override to the patched `3.3.18` release.

## [1.1.2] — 2026-07-15

**Theme**: TRX↔WTRX wrap/unwrap tools + USDT/USDC/USDJ approve reset-to-0 hardening.

### Added — WTRX wrap / unwrap

- New tools **`wrap_trx`** (native TRX → WTRX, 1:1 via the WTRX contract's payable `deposit()`) and **`unwrap_trx`** (WTRX → native TRX via `withdraw(uint256)`). Mirrors the app front-end's WTRX swap; runs on the hardened `safeSend` path (pre-flight simulation + mainnet fail-closed on `REVERT`) with non-negative/precision-guarded amounts and TRX/WTRX balance pre-checks. Tool count **96 → 98**.
- Both paths validate the on-chain WTRX `decimals()` against TRX's `6` before moving funds — the 1:1 mapping is only valid at 6 decimals, so a mismatch aborts (a transient read failure falls back to 6). `unwrap_trx` gained a symmetric TRX-for-gas pre-check (matching `wrap_trx`), and the tool descriptions now note wrap/unwrap are reversible.

### Fixed — approve allowance handling

- TetherToken-style tokens (**USDT / USDC / USDJ**) now reset the allowance to `0` before a new non-zero `approve`, so re-approving on a stale non-zero allowance no longer reverts. Applied across all five approve services (`approveUnderlying`, `approveMoolahVault`, `approveMoolahProxy`, `approveLiquidatorToken`, `approveTRC20`) via a shared `approveWithReset` helper (reset then await confirmation before the target approve, so its pre-flight simulation sees the zeroed allowance).
- `amount='0'` revoke is no longer swallowed by the sufficient-allowance short-circuit — it now sends `approve(0)`, so the revoke path the unlimited-approval warning points to actually works.
- The reset-to-0 step now waits for the reset tx to **succeed** (not merely be mined) before the target approve, via a new opt-in `requireSuccess` on `waitForTransaction`; a reverted reset aborts with the decoded reason instead of falling through.
- `approveTRC20` (the generic approve) now reads the token `symbol()` best-effort so a USDT/USDC/USDJ token whose address isn't in the mainnet reset list (e.g. a testnet mock) still gets the reset-to-0 treatment, and uses the known TRC20 ABI instead of an on-chain ABI fetch.

## [1.1.1] — 2026-06-26

**Theme**: New `jU` (U) V1 jToken market + dependency/security hardening + tooling-doc consistency.

### Added — jU market

- Registered the new **`jU`** mainnet jToken in `src/core/chains.ts`:
  - jToken delegator `TMz7vmyqoq4WKDiztrZpjAZPnzE9XgXaK4`
  - underlying **U** `TFNirp6PbqYE1ZTtWuCMUKJWLNZkoCoeFJ`, 18 underlying decimals (jToken decimals 8)
  - Source of truth: `GET https://openapi.just.network/lend/jtoken` (symbol `jU` / underlyingSymbol `U`).
- All market, account, and balance tools now surface `jU` automatically via `getJTokenInfo` / `getAllJTokens`. This brings the mainnet roster to **18 active + 6 legacy = 24 jToken markets**.

### Fixed

- npm audit advisories cleared and Moolah V2 amount/decimals validation hardened (folded in from the closed PR #23 audit branch).
- README directory-tree comment tool count `90 → 96` to match the actual tool registry (`server.tool` registrations, `mcp-api-list.md`, and the docs all agree on 96).

## [1.1.0] — 2026-06-16

**Theme**: JustLend V2 (Moolah) protocol support + historical records + gas estimation, plus AI-agent ergonomics (structured self-healing errors, self-describing amounts, hardened input schemas).

### Added — JustLend V2 (Moolah) core (M1)

- **Service layer** (6 modules, 42 exported functions):
  - `moolah-backend.ts` — REST wrapper for `zenvora.ablesdxd.link` (16 functions covering vault / market / position / liquidation / records / token endpoints)
  - `moolah-query.ts` — on-chain view reads: `getMoolahMarketState`, `getMoolahUserPosition`, `getMoolahMarketParams`, `isMoolahPositionHealthy`, vault totalAssets / maxWithdraw / convertToShares+Assets, and liquidation quote helper
  - `moolah-vault.ts` — ERC4626 vault write ops (deposit / withdraw / redeem / approve)
  - `moolah-market.ts` — supplyCollateral / withdrawCollateral / borrow / repay / composite supplyCollateralAndBorrow / approveMoolahProxy
  - `moolah-liquidation.ts` — `moolahLiquidate` + `approveLiquidatorToken`
  - `moolah-dashboard.ts` — `getMoolahDashboard`, `getMoolahUserSummary`, V2 vault/market history helpers
- **Contract ABIs** (4 new): `MOOLAH_CORE_ABI`, `TRX_PROVIDER_ABI`, `MOOLAH_VAULT_ABI`, `PUBLIC_LIQUIDATOR_ABI`
- **Contract addresses**: mainnet + nile Moolah core addresses (MoolahProxy, TrxProviderProxy, PublicLiquidatorProxy, WTRX, ResilientOracle, IRM) plus vault registry. Nile is missing USDD vault (not deployed there); only TRX and USDT vaults are registered.
- **MCP tools** (21 new):
  - Vault (6): `get_moolah_vault`, `get_moolah_vaults`, `approve_moolah_vault`, `moolah_vault_deposit`, `moolah_vault_withdraw`, `moolah_vault_redeem`
  - Market (8): `get_moolah_market`, `get_moolah_markets`, `get_moolah_user_position`, `approve_moolah_proxy`, `moolah_supply_collateral`, `moolah_withdraw_collateral`, `moolah_borrow`, `moolah_repay`
  - Liquidation (5): `get_moolah_pending_liquidations`, `get_moolah_liquidation_quote`, `get_moolah_liquidation_records`, `approve_liquidator_token`, `moolah_liquidate`
  - Dashboard (2): `get_moolah_dashboard`, `get_moolah_history`
- **AI prompts** (4 new): `moolah_supply`, `moolah_borrow`, `moolah_liquidate`, `moolah_portfolio`

### Added — historical records (M2, +6 tools)

- New service module `records.ts` wrapping the paginated history endpoints on `labc.ablesdxd.link` (mainnet-only):
  - `get_lending_records` → `/justlend/record/depositBorrow` (11 V1 action types)
  - `get_strx_records` → `/justlend/record/strx`
  - `get_vote_records` → `/justlend/record/vote`
  - `get_energy_rental_records` → `/justlend/record/rent`
  - `get_liquidation_records` → `/justlend/record/liquidate` (V1 liquidations)
- Plus V2 Moolah records: `get_moolah_records` → `/record/lend`
- Each service function enriches numeric action/op codes with human-readable names (`actionName` / `opName`) so callers don't need a local lookup table.

### Added — history time series + airdrop rewards (M3, +3 tools)

- `get_moolah_vault_history` → `/vault/history-data` (APY / TVL curves)
- `get_moolah_market_history` → `/market/history-data` (borrow/supply APY + utilization curves)
- `get_claimable_rewards` → `/sunProject/getAllUnClaimedAirDrop` (scans all JustLend merkle distributors; read-only — the write path `multiClaim()` is deferred until the live response's merkle-proof fields are verified against a real airdropped address)

### Added — Moolah gas estimator (M4, +1 tool)

- `estimate_moolah_energy` + `moolah-estimate.ts` service module. Returns historical typical values for all 11 Moolah write operations with TRX vs TRC20 route differentiation. On-chain simulation for Moolah's tuple-args ops is not yet wired (typical values used as fallback; status exposed via `source: "typical"`).

### Added — AI-agent ergonomics

- **Structured, self-healing tool errors**: every tool now returns errors via `toolError()`
  (`core/tools/shared.ts`) as JSON `{ error, errorCode?, hint? }` instead of a bare `Error: <msg>`
  string. `classifyError()` maps common failures (insufficient allowance/balance, wallet not
  configured, execution reverted, market not found, invalid address) to a machine-readable
  `errorCode` and an actionable `hint` (e.g. "Raise the allowance with approve_underlying first,
  then retry"), so an agent can self-heal without parsing prose. `isError: true` is preserved.

### Changed — AI-agent ergonomics

- **Self-describing amounts across the core read paths**: token-unit amount fields now carry a
  `{ raw, decimals, _unit, display }` object alongside the existing display string, so agents
  never re-apply decimals:
    - `get_token_balance` → `amount` (and `services.getTokenBalance` returns the raw balance);
    - `get_account_summary` positions → `supplyBalanceAmount`, `borrowBalanceAmount`,
      `jTokenBalanceAmount` (built from on-chain raw + per-market decimals in the service);
    - `get_market_data` / `get_all_markets` → `totalSupplyAmount`, `totalBorrowsAmount`,
      `totalReservesAmount`, `availableLiquidityAmount`;
    - sTRX stake account → `strxBalanceAmount`, `accountSupplyAmount` (both API and on-chain paths);
    - user vote status → `votesAmount` (on-chain path, the cast vote weight);
    - energy rental info → `rentBalanceAmount`, `securityDepositAmount`.
  All existing string fields are unchanged (additive). New `describeFromDisplay()` helper in
  `core/services/bigint-math.ts` reconstructs raw exactly from a de-scaled display string for
  paths that only expose the human-readable value. USD-value and rate/APY fields are already
  self-describing by field name and are intentionally left as-is; mining rewards are USD-denominated
  and similarly need no change.
- **Hardened tool input schemas**: TRON address parameters now validate against the Base58
  format (`/^T[1-9A-HJ-NP-Za-km-z]{33}$/`) and human-readable amount parameters against a
  decimal-string format (`/^\d+(\.\d+)?$/`, or `…|max` for tools that accept a full-balance
  `max` sentinel), via shared `tronAddress` / `amountString` / `amountOrMaxString` builders in
  `core/tools/shared.ts`. Previously these were bare `z.string()` with the format only hinted in
  the description. Agents that pass a malformed address or amount now get a schema-level rejection
  instead of a deeper runtime error. Tools accepting either a symbol **or** an address (e.g.
  `market`) are intentionally left unconstrained. The hardening adds no tools.
- **`mcp-api-list.md` surfaces input constraints**: the catalog generator
  (`scripts/gen-mcp-api-list.ts`) now introspects string `regex` / `min` / `max` checks (in
  addition to the existing numeric bounds and enums), so the offline tool catalog shows the exact
  format an agent must send (e.g. `string (pattern /^T[1-9A-HJ-NP-Za-km-z]{33}$/)`).

### Fixed — HIGH-severity audit findings

- **`Number(callValue)` precision**: all TRX-payable broadcast paths (`writeContract`, `safeSend`, and both `estimateEnergy` fallbacks) now go through a new exported `callValueToSafeNumber()` helper that rejects amounts above `Number.MAX_SAFE_INTEGER` (~9.007×10¹⁵ sun / ~9 B TRX) and negative values. Mirrors the existing guard in `transfer.ts`.
- **HTTP Bearer-token timing leak**: API-key comparison in `http-server.ts` is now routed through `crypto.timingSafeEqual` via a new `src/server/auth.ts` helper. Equal-length buffers only; short-circuit and length-difference leakages removed.

### Changed — backend type alignment

- Rewrote every interface in `moolah-backend.ts` after verifying real API response shapes against the live endpoints (the first-pass types were extrapolated from front-end store field names that differ from the wire format). All fields marked optional since `/index/vault/list` and `/vault/info` use different field names for the same vault data (`vaultAddress` vs `address`, `assetDecimals` plural vs `assetDecimal` singular, etc.).
- `fetchMoolahVaultList` and `fetchMoolahMarketList` flatten the nested `allVaults.list` / `allMarkets` envelopes into a consistent `{ list, total, userList, userTotal, ... }` shape for downstream consumers.
- `getMoolahDashboard` now enforces the requested `pageSize` client-side because `/index/market/list` ignores the server-side `pageSize` parameter.
- AI prompt copy: every reference to non-existent fields (`safePercent`, `healthFactor`, `maxBorrowableUSD`) replaced with the real `risk` (0–1 ratio) and `lltv` fields.

### Tests

- New files:
  - `moolah-config.test.ts` — chains.ts + helper validation (no network)
  - `moolah-query.test.ts` — mainnet on-chain reads (skipOn429)
  - `moolah-backend.test.ts` — mainnet REST reachability + shape (skipOn429)
  - `moolah-dashboard.test.ts` — dashboard composition (skipOn429)
  - `moolah-liquidation-logic.test.ts` — mocked input validation
  - `moolah-estimate.test.ts` — typical-resources table coverage
  - `records.test.ts` — all 5 V1 record endpoints + nile rejection
  - `describe-amount.test.ts` — self-describing amount construction / round-trip
  - `strx-precision.test.ts` — sTRX BigInt precision paths
  - `wallet-signature-validation.test.ts` — wallet signature validation coverage

### Docs

- `forTest/docs/v1.1.0/v1.1.0-development-plan.md` and `m1-moolah-dev-steps.md` revised to match shipped reality and annotated with a "分支代码落地情况" section that cross-checks plan against code via `grep`/`git log`/`npm test`.
- `forTest/audit/mcp-server-justlend-audit-report-v1.1.0-20260417.md` + 修改版 variant documenting the security audit and HIGH fixes.

---

## [1.0.8] - 2026-06-10

Security-hardening release: addresses the 2026-06-03 **and** 2026-06-09 full-audit
findings, plus dependency advisory cleanup. Tool surface unchanged (59 tools).

### Security
- Address 2026-06-03 full-audit findings (governance read-path data-integrity, energy-rental
  float-to-Sun construction review, dependency reachability).
- Clear transitive `npm audit` advisories via `overrides`: `qs` `6.15.2`, `ws` `8.20.1`
  (alongside the existing `fast-uri` `3.1.2`), and bump `hono` `4.12.18 → 4.12.25` (it was
  pinned to a vulnerable version; transitive via `@modelcontextprotocol/sdk`).
  `npm audit --omit=dev` no longer reports `hono`.
- **HTTP rate limiting**: add `express-rate-limit` — a per-IP general limiter (default 120/min,
  `/health` exempt, `MCP_RATE_LIMIT_PER_MIN`) plus a stricter new-session limiter on `/sse`
  (default 10/min, `MCP_SSE_RATE_LIMIT_PER_MIN`). Guards against abuse / RPC-quota & memory
  exhaustion if the API key leaks.
- Enable the security-guidance plugin in project settings.

### Fixed
- **Governance data integrity**: `getProposalList` no longer silently drops proposals whose
  on-chain `state()` read fails — it collects them into `failedProposals[]`, logs a warning, and
  surfaces them via the `get_proposal_list` tool, so callers can tell "no such proposal" from
  "read failed" (the returned list may be shorter than `total`).
- **Collateral safety**: `disableCollateral` no longer silently skips markets it fails to read
  (which could under-count borrows and make the pre-check look safe). It now warns per skip and
  fails closed — refusing to disable collateral on incomplete on-chain risk data.
- **Display precision**: `markets` price now computes `priceUSD` with BigInt scaling (oracle
  mantissa can exceed `Number.MAX_SAFE_INTEGER`), consistent with the account path.
- **Dead code**: remove the unused `writeContract` export from `contracts.ts` (`safeSend` is the
  real write path).
- **Resource cleanup**: the HTTP session-sweeper `setInterval` is now `unref()`'d so it never
  blocks process exit.

### Added
- `mcp-api-list.md` — machine-readable, offline-loadable catalog of all tools (input
  schemas, side-effect class, HITL guidance), generated from source via
  `npm run gen:api-list` (`scripts/gen-mcp-api-list.ts`).
- Self-describing units (`_unit` / `decimals` / `raw`) on the core balance tools.

### Unchanged
- Runtime deps: `@modelcontextprotocol/sdk` `1.29.0`, `tronweb` `6.2.2`,
  `@bankofai/agent-wallet` `2.3.0`, `tronlink-signer` `0.1.1`.

## [1.0.7]

### Added
- HTX market added to mainnet chains; README market table refreshed.

### Changed
- Dependency / runtime freshness; sTRX fallback precision expectations updated.
- Resolves the v1.0.7 audit findings. Keeps the 59-tool surface.

## [1.0.6]

### Fixed
- Address `audit-2026-05-13` findings: approve safety (explicit approval amounts, opt-in
  unlimited `max`), BigInt precision, typed broadcast handling.
- Expand scientific notation in BigInt parsing for high-TVL exchange rates.
- Degrade gracefully when the mining-rewards API is unavailable on Nile (fallback).

## [1.0.4]

### Fixed
- Address `audit-2026-05-07` high findings: timing-safe `MCP_API_KEY` comparison
  (`crypto.timingSafeEqual` + length check), callValue precision.
- Stop `safeSend` from broadcasting on a simulated `REVERT` (mainnet fail-closed); scope
  stdio session state.
- Resolve real `decimals` for `transfer_trc20` when given a raw token address.
- Zero the private-key buffer after use; bump `follow-redirects`.
- Use BigInt comparison for sTRX unstake balance check and safe float-to-Sun conversion.

### Changed
- Pin all dependency versions to exact installed versions.

## [1.0.3]

### Changed
- Browser-wallet signing via TronLink (sign-only mode); dual wallet mode: `browser`
  (recommended) or `agent` (encrypted local storage).
- Maintenance and dependency updates.

## [1.0.1]

### Changed
- Early post-release fixes.

## [1.0.0]

### Added
- Initial release: 59 MCP tools across Wallet & Network, Market Data, Account & Balances,
  Lending Operations, Mining & Rewards, JST Voting / Governance, Energy Rental, sTRX
  Staking, Transfers, and general TRON utilities. Dual-mode signing (browser TronLink via
  TIP-6963 or encrypted `@bankofai/agent-wallet`). stdio and HTTP/SSE transports.

[1.1.0]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.1.0
[1.0.8]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.8
[1.0.7]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.7
[1.0.6]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.6
[1.0.4]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.4
[1.0.3]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.3
[1.0.1]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.1
[1.0.0]: https://github.com/justlend/mcp-server-justlend/releases/tag/v1.0.0
