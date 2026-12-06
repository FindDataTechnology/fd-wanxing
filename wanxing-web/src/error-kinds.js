// Shared turn-error-kind vocabulary (classify-turn-failure-causes):
// single source of truth for backend classification and frontend labels.
// Keys cover BOTH the authoritative ERROR_KINDS (paas/server/fleet-events.js)
// that health.cause carries, and the runner's private turnErrorKind literals
// seen in raw usage_rows.error_kind. Keep in sync (see cross-check in scripts/).
export const ERROR_KINDS_VOCAB = {
  schema: "turn-error-kinds/v1",
  kinds: {
    // authoritative ERROR_KINDS (health.cause after mapping)
    runtime_not_ready: { zh: "运行位未就绪" },
    cell_restart: { zh: "执行中被重启" },
    timeout: { zh: "预算/超时" },
    tool_permission: { zh: "工具权限拒绝" },
    budget: { zh: "预算耗尽" },
    model_upstream: { zh: "模型/上游失败" },
    business_refused: { zh: "业务拒绝" },
    context_budget: { zh: "上下文超预算" },
    other: { zh: "原因未归类" },
    // runner-private turnErrorKind literals (raw error_kind before mapping)
    cold_start: { zh: "冷启动失败", src: "agent-runner cold-start failure (-32004)" },
    child_exit: { zh: "进程异常退出", src: "-32002" },
    llm_failed: { zh: "模型/上游失败", src: "-32003" },
    billing_unconfirmed: { zh: "账单门拒绝", src: "isBillingRejectionShape" },
    cancelled: { zh: "已取消", src: "caller abort" },
    unclassified: { zh: "原因未归类", src: "unknown error shape" },
    // legacy/alias labels the surface historically emitted (kept so nothing
    // regresses to "原因未归类"); not produced by the unified backend.
    upstream: { zh: "上游失败" },
    rate_limited: { zh: "被限流" },
  },
};
export default ERROR_KINDS_VOCAB;
