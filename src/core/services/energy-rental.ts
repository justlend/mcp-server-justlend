/**
 * JustLend Energy Rental Service (Facade)
 *
 * Re-exports the modular energy rental services while preserving the exact
 * public API surface for callers and tests:
 * - energy-rental-helpers.ts: shared types, numeric/ABI helpers, SUN math, view calls
 * - energy-rental-market.ts: dashboard, on-chain params, rates, pricing, getRentInfo
 * - energy-rental-events.ts: TronGrid paginated event scan and continuation cursor codec
 * - energy-rental-orders.ts: order queries, backend pagination, and event slice orchestration
 * - energy-rental-actions.ts: remaining-duration resolution, return info, rent/return writes
 */

export {
  trxToSunFloor,
  computePrepaymentSun,
  type DataCompleteness,
  type RentEnergyOptions,
  type EventScanOptions,
  type EnergyRentalParamsResult,
  type RentalRateResult,
  type RentInfoResult,
  type RentalPriceSources,
  type RentalPriceEstimate,
  type RenewalPriceEstimate,
  type EventOrderScanResult,
} from "./energy-rental-helpers.js";

export {
  getEnergyRentalDashboard,
  getEnergyRentalParams,
  getRentalRate,
  calculateRentalPrice,
  calculateRenewalPrice,
  getRentInfo,
} from "./energy-rental-market.js";

export {
  getOrdersFromContractEvents,
} from "./energy-rental-events.js";

export {
  getUserRentalOrders,
} from "./energy-rental-orders.js";

export {
  resolveExistingRentalRemainingSeconds,
  getReturnRentalInfo,
  rentEnergy,
  returnEnergyRental,
} from "./energy-rental-actions.js";
