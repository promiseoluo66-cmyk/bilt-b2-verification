/**
 * Bilt plan catalogue.
 *
 * Public-facing terminology is "AI credits". The model/provider name must
 * never be returned by API/UI code.
 */

export const PLANS = Object.freeze({
  free: Object.freeze({
    id: "free",
    priceUsdMonthly: 0,
    priceNgnMonthly: 0,
    creditsMonthly: 200_000,
    smallTasksPerDay: 0,
    smallTasksTotal: 1,
    heavyTasksPerDay: 0,
    maxLlmCallsPerTask: 10,
    maxTokensPerTask: 100_000,
    requestsPerMinute: 10,
    allowsHeavyTasks: false,
  }),
  starter: Object.freeze({
    id: "starter",
    priceUsdMonthly: 10,
    priceNgnMonthly: 8_000,
    creditsMonthly: 1_500_000,
    smallTasksPerDay: 20,
    smallTasksTotal: null,
    heavyTasksPerDay: 1,
    maxLlmCallsPerTask: 30,
    maxTokensPerTask: 600_000,
    requestsPerMinute: 30,
    allowsHeavyTasks: true,
  }),
  pro: Object.freeze({
    id: "pro",
    priceUsdMonthly: 20,
    priceNgnMonthly: 16_000,
    creditsMonthly: 3_000_000,
    smallTasksPerDay: 20,
    smallTasksTotal: null,
    heavyTasksPerDay: 5,
    maxLlmCallsPerTask: 60,
    maxTokensPerTask: 600_000,
    requestsPerMinute: 60,
    allowsHeavyTasks: true,
  }),
  max: Object.freeze({
    id: "max",
    priceUsdMonthly: 60,
    priceNgnMonthly: 35_000,
    creditsMonthly: 10_000_000,
    smallTasksPerDay: 200,
    smallTasksTotal: null,
    heavyTasksPerDay: 30,
    maxLlmCallsPerTask: 60,
    maxTokensPerTask: 600_000,
    requestsPerMinute: 120,
    allowsHeavyTasks: true,
  }),
});

export function getPlan(planId = "free") {
  return PLANS[planId] ?? PLANS.free;
}

export function getPlanPrice(planId, options = {}) {
  const plan = getPlan(planId);
  const currency = String(options.currency ?? "USD").toUpperCase();

  if (currency === "NGN") {
    return {
      currency: "NGN",
      amountMinor: plan.priceNgnMonthly * 100,
    };
  }

  if (currency !== "USD") {
    throw new RangeError("Unsupported currency.");
  }

  return {
    currency: "USD",
    amountMinor: Math.round(plan.priceUsdMonthly * 100),
    internalPriceUsd: plan.priceUsdMonthly,
  };
}

export function getTaskBudget(planId, taskType) {
  const plan = getPlan(planId);
  if (!["tiny", "small", "heavy"].includes(taskType)) {
    throw new RangeError("Invalid task type.");
  }
  if (taskType === "heavy" && !plan.allowsHeavyTasks) {
    return null;
  }

  // Per-task ceilings are safety caps, not additional plan credits.
  const maxTokens = taskType === "tiny"
    ? Math.min(10_000, plan.maxTokensPerTask)
    : taskType === "small"
      ? Math.min(100_000, plan.maxTokensPerTask)
      : plan.maxTokensPerTask;

  return Object.freeze({
    maxLlmCalls: plan.maxLlmCallsPerTask,
    maxTokens,
  });
}
